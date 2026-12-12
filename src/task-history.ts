import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type TaskResultFields = {
  prompt?: string;
  codex_summary?: string;
  full_error?: string;
  changed_files?: string[];
  commands?: {
    command: string;
    exit_code: number | null;
    output_tail?: string;
    output_truncated?: true;
  }[];
};

type TaskRecord = TaskResultFields & { task_id: string; detail_slot?: number };
const inlineLimit = 64 * 1024;

export class TaskHistory<T extends TaskRecord> {
  private readonly file: string;
  private readonly resultDir: string;
  private committedSlots = new Set<number>();
  // null means the measured result fits inline. A number identifies its published file.
  private readonly measured = new WeakMap<T, number | null>();

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true });
    this.file = join(directory, 'tasks.json');
    this.resultDir = join(directory, 'task-results');
  }

  read(): T[] {
    let rows: T[];
    try {
      rows = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    if (!Array.isArray(rows)) throw new Error('任务记录必须是 JSON 数组。');
    for (const row of rows) {
      if (row.detail_slot !== undefined) this.committedSlots.add(row.detail_slot);
    }
    return rows;
  }

  details(task: T): TaskResultFields {
    const slot = task.detail_slot;
    if (slot === undefined) return task;
    try {
      if (!Number.isSafeInteger(slot) || slot < 1) throw new Error('无效的详情文件编号。');
      const data = JSON.parse(readFileSync(join(this.resultDir, slot + '.json'), 'utf8'));
      if (data.task_id !== task.task_id) throw new Error('详情文件的任务 ID 不匹配。');
      return data;
    } catch (error) {
      throw new Error(`无法读取任务 ${task.task_id} 的详情。${error instanceof Error ? error.message : String(error)}`);
    }
  }

  write(tasks: T[], changedResult?: T) {
    if (changedResult) this.measured.delete(changedResult);
    const measured = new Map<T, number | null>();
    const nextSlots = new Set<number>();
    let freeSlot = 1;
    const rows = tasks.map((task) => {
      const { prompt, codex_summary, full_error, changed_files, commands, ...header } = task;
      let slot = task.detail_slot ?? this.measured.get(task);
      if (slot === undefined) {
        const body = JSON.stringify({ task_id: task.task_id, prompt, codex_summary, full_error, changed_files, commands });
        slot = null;
        if (Buffer.byteLength(body, 'utf8') > inlineLimit) {
          // Never overwrite a file reachable from the last committed tasks.json.
          while (this.committedSlots.has(freeSlot)) freeSlot++;
          slot = freeSlot++;
          mkdirSync(this.resultDir, { recursive: true });
          writeFileSync(join(this.resultDir, slot + '.json'), body, 'utf8');
        }
        measured.set(task, slot);
      }
      if (slot === null) return task;
      nextSlots.add(slot);
      return { ...header, detail_slot: slot };
    });
    const pending = this.file + '.pending';
    writeFileSync(pending, JSON.stringify(rows, null, 2) + '\n', 'utf8');
    renameSync(pending, this.file);
    this.committedSlots = nextSlots;
    for (const [task, slot] of measured) this.measured.set(task, slot);
  }
}
