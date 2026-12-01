import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function acquireWriterLock(configured: string | undefined) {
  if (!configured || !isAbsolute(configured)) {
    throw new Error('PLUGIN_DATA 必须指向可写的数据目录（绝对路径）。');
  }
  const { tryLock, unlock } = await import('fs-native-extensions').catch((error: Error) => {
    throw new Error(`GraviWeave 无法加载文件锁依赖 fs-native-extensions（${process.platform}-${process.arch}）：${error.message}`);
  });
  mkdirSync(configured, { recursive: true });
  const directory = realpathSync.native(configured);
  // Keep the same file across restarts. Replacing it would create a second lock.
  const fd = openSync(join(directory, 'writer.lock'), 'a+', 0o600);
  try {
    const deadline = performance.now() + 1500;
    while (!tryLock(fd)) {
      if (performance.now() >= deadline) throw new Error(`另一个 GraviWeave 服务正在使用此数据目录：${directory}`);
      await delay(100);
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return {
    directory,
    release() {
      try { unlock(fd); } finally { closeSync(fd); }
    },
  };
}
