import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFileDiff } from '../dist/file-diff.js';
import { projectDirectory, readWorkingChanges } from '../dist/workspaces.js';

const trash = fileURLToPath(new URL('../.agent-trash/', import.meta.url));
mkdirSync(trash, { recursive: true });
const fixture = projectDirectory(mkdtempSync(join(trash, 'file-diff-')));
const root = join(fixture, 'repo');
mkdirSync(root);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
const write = (path, text) => writeFileSync(join(root, path), text);
const find = async (path) => {
  const change = (await readWorkingChanges(root)).find((entry) => entry.path === path);
  assert.ok(change, path);
  return readFileDiff(root, change);
};

test('diff uses the current HEAD, literal paths and both sides of a rename', async () => {
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  git('config', 'status.renames', 'true');
  write('a[bc].txt', 'original\n');
  write('ab.txt', 'other\n');
  write('binary', Buffer.from([0, 1, 2]));
  write('large', 'small\n');
  git('add', '.');
  assert.match((await find('ab.txt')).text, /尚无初始提交/);
  // Seed deleted and renamed paths in the index only, leaving the filesystem intact.
  const blob = git('rev-parse', ':ab.txt');
  git('update-index', '--add', '--cacheinfo', '100644,' + blob + ',gone/deleted.txt');
  git('update-index', '--add', '--cacheinfo', '100644,' + git('rev-parse', ':large') + ',old.txt');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed');
  write('新 name.txt', 'small\n');
  git('add', '-A');
  const renamed = await find('新 name.txt');
  assert.equal(renamed.kind, 'diff');
  assert.match(renamed.text, /rename from old.txt/);
  assert.match(renamed.text, /rename to 新 name.txt/);
  assert.match((await find('gone/deleted.txt')).text, /-other/);

  write('ab.txt', 'unrelated\n');
  write('a[bc].txt', 'staged\n');
  git('--literal-pathspecs', 'add', '--', 'a[bc].txt');
  write('a[bc].txt', 'latest\n');
  git('config', 'diff.external', 'missing-external-driver');
  write('.gitattributes', '*.txt diff=custom\n');
  git('config', 'diff.custom.textconv', 'missing-textconv-driver');
  const diff = await find('a[bc].txt');
  assert.match(diff.text, /-original\n\+latest/);
  assert.doesNotMatch(diff.text, /unrelated|staged/);
  write('a[bc].txt', 'original\n');
  assert.match((await find('a[bc].txt')).text, /无净变化/);
  write('binary', Buffer.from([0, 4, 5]));
  assert.match((await find('binary')).text, /二进制/);
  write('large', '中文'.repeat(20000));
  const large = await find('large');
  assert.equal(large.kind, 'diff');
  assert.equal(large.truncated, true);
  assert.ok(Buffer.byteLength(large.text) <= 65536);
  assert.ok(!large.text.includes('�'));
});

test('untracked preview reads only a bounded UTF-8 prefix and rejects escaping links', async () => {
  const preview = (path) => readFileDiff(root, { status: '??', path });
  write('new.txt', '界'.repeat(30000));
  assert.deepEqual(await preview('new.txt'), { kind: 'preview', text: '界'.repeat(21845), truncated: true });
  write('image', Buffer.from([1, 0, 3]));
  assert.match((await preview('image')).text, /二进制/);
  write('unsupported', Buffer.from([255, 255]));
  assert.match((await preview('unsupported')).text, /非 UTF-8/);
  const outside = join(fixture, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  symlinkSync(outside, join(root, 'jump'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(preview('jump/secret.txt'), /联接/);
  await assert.rejects(preview('../outside/secret.txt'), /工作树内/);
  await assert.rejects(preview('.git/config'), /工作树内/);
  await assert.rejects(preview(join(outside, 'secret.txt')), /工作树内/);
});
