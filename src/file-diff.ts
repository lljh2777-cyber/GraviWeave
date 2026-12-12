import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { contains, gitEnvironment, type WorkingChange } from './workspaces.js';

type FileDiff = { kind: 'diff' | 'preview' | 'message'; text: string; truncated: boolean };
const byteLimit = 64 * 1024;
const message = (text: string): FileDiff => ({ kind: 'message', text, truncated: false });

function render(kind: 'diff' | 'preview', bytes: Buffer, truncated: boolean): FileDiff {
  let text: string;
  try {
    // A byte-limited prefix may end in the middle of a UTF-8 character.
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated });
  } catch {
    return message('此文件包含非 UTF-8 内容，无法预览。');
  }
  if (text.includes('\0') || (kind === 'diff' && /^Binary files .* differ$/m.test(text))) {
    return message('二进制文件，无法预览。');
  }
  if (!text) return message(kind === 'diff' ? '相对 HEAD 无净变化。' : '空文件。');
  return { kind, text, truncated };
}

async function checkedPath(root: string, path: string) {
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /^\.git$/i.test(part)) ||
      (process.platform === 'win32' && /[:\\]/.test(path))) {
    throw new Error('请指定工作树内的文件。');
  }
  let file = root;
  for (const part of parts) {
    file = join(file, part);
    try {
      const entry = await lstat(file);
      if (entry.isSymbolicLink()) throw new Error('无法预览符号链接或目录联接。');
      if (!entry.isDirectory() && !entry.isFile()) throw new Error('只能预览普通文件。');
    } catch (error) {
      // Deletions and the old side of a rename can have missing parent directories.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  if (!contains(root, await realpath(file))) throw new Error('文件已超出工作树范围。');
  return file;
}

async function preview(root: string, file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    const entry = await lstat(file);
    if (!info.isFile() || !entry.isFile() || info.dev !== entry.dev || info.ino !== entry.ino ||
        !contains(root, await realpath(file))) throw new Error('文件已变化，请刷新后重试。');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(byteLimit));
    return render('preview', buffer.subarray(0, bytesRead), info.size > bytesRead);
  } finally {
    await handle.close();
  }
}

export async function readFileDiff(worktree: string, change: WorkingChange): Promise<FileDiff> {
  const paths = [change.path];
  if (change.status.includes('R') && change.original_path) paths.push(change.original_path);
  for (const path of paths) {
    const file = await checkedPath(worktree, path);
    if (file && (await lstat(file)).isDirectory()) return message('目录或子模块无法预览。');
    if (change.status === '??') {
      if (!file) return message('文件已变化，请刷新后重试。');
      return preview(worktree, file);
    }
  }

  const args = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotePath=false',
    'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', 'HEAD', '--', ...paths];
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: worktree, env: gitEnvironment(), windowsHide: true,
      encoding: 'buffer', timeout: 5000, maxBuffer: byteLimit }, (error, stdout, stderr) => {
      if (!error) return resolve(render('diff', stdout, false));
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && stdout.length === byteLimit) {
        return resolve(render('diff', stdout, true));
      }
      if (error.code === 128 && stderr.toString().includes("bad revision 'HEAD'")) {
        return resolve(message('仓库尚无初始提交，无法与 HEAD 比较。'));
      }
      reject(new Error(error.killed ? '读取差异超时，请重试。' : '无法读取差异，请刷新后重试。'));
    });
  });
}
