import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { TaskRecord, TaskStatus, ThreadMessage } from "./schema.js";

export interface TaskFilter {
  agentId?: string;
  threadId?: string;
  resourceId?: string;
  status?: TaskStatus;
  parentTaskId?: string;
}

export interface TaskStore {
  saveTask(task: TaskRecord): Promise<void>;
  getTask(taskId: string): Promise<TaskRecord | null>;
  listTasks(filter?: TaskFilter): Promise<TaskRecord[]>;
}

export interface ThreadStore {
  appendMessage(threadId: string, message: ThreadMessage): Promise<void>;
  getMessages(threadId: string, limit?: number): Promise<ThreadMessage[]>;
  clearThread(threadId: string): Promise<void>;
}

export type MicroStore = TaskStore & ThreadStore;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function matchesFilter(task: TaskRecord, filter?: TaskFilter): boolean {
  if (!filter) return true;
  if (filter.agentId && task.agentId !== filter.agentId) return false;
  if (filter.threadId && task.threadId !== filter.threadId) return false;
  if (filter.resourceId && task.resourceId !== filter.resourceId) return false;
  if (filter.status && task.status !== filter.status) return false;
  if (filter.parentTaskId && task.parentTaskId !== filter.parentTaskId) return false;
  return true;
}

/**
 * Zero-dependency in-memory store for tests, demos, and ephemeral workers.
 */
export class InMemoryStore implements MicroStore {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly threads = new Map<string, ThreadMessage[]>();

  async saveTask(task: TaskRecord): Promise<void> {
    this.tasks.set(task.id, clone(task));
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const task = this.tasks.get(taskId);
    return task ? clone(task) : null;
  }

  async listTasks(filter?: TaskFilter): Promise<TaskRecord[]> {
    const out: TaskRecord[] = [];
    for (const task of this.tasks.values()) {
      if (matchesFilter(task, filter)) {
        out.push(clone(task));
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async appendMessage(threadId: string, message: ThreadMessage): Promise<void> {
    const list = this.threads.get(threadId) ?? [];
    list.push(clone(message));
    this.threads.set(threadId, list);
  }

  async getMessages(threadId: string, limit?: number): Promise<ThreadMessage[]> {
    const list = this.threads.get(threadId) ?? [];
    const sliced = limit && limit > 0 ? list.slice(-limit) : list;
    return clone(sliced);
  }

  async clearThread(threadId: string): Promise<void> {
    this.threads.delete(threadId);
  }
}

interface PersistedSnapshot {
  tasks: Record<string, TaskRecord>;
  threads: Record<string, ThreadMessage[]>;
}

/**
 * Atomic JSON-file backed store for local CLI workflows, unattended agent runs, and demos.
 * Serializes mutations in-process to prevent concurrent write races.
 */
export class JsonFileStore implements MicroStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  private async readSnapshot(): Promise<PersistedSnapshot> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedSnapshot>;
      return {
        tasks: parsed.tasks ?? {},
        threads: parsed.threads ?? {},
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { tasks: {}, threads: {} };
      }
      throw err;
    }
  }

  private async mutate(fn: (snapshot: PersistedSnapshot) => void): Promise<void> {
    const next = this.writeChain.then(async () => {
      const snapshot = await this.readSnapshot();
      fn(snapshot);
      await mkdir(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
      await rename(tmpPath, this.filePath);
    });
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  async saveTask(task: TaskRecord): Promise<void> {
    await this.mutate((snap) => {
      snap.tasks[task.id] = clone(task);
    });
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    await this.writeChain;
    const snap = await this.readSnapshot();
    const task = snap.tasks[taskId];
    return task ? clone(task) : null;
  }

  async listTasks(filter?: TaskFilter): Promise<TaskRecord[]> {
    await this.writeChain;
    const snap = await this.readSnapshot();
    return Object.values(snap.tasks)
      .filter((t) => matchesFilter(t, filter))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(clone);
  }

  async appendMessage(threadId: string, message: ThreadMessage): Promise<void> {
    await this.mutate((snap) => {
      const list = snap.threads[threadId] ?? [];
      list.push(clone(message));
      snap.threads[threadId] = list;
    });
  }

  async getMessages(threadId: string, limit?: number): Promise<ThreadMessage[]> {
    await this.writeChain;
    const snap = await this.readSnapshot();
    const list = snap.threads[threadId] ?? [];
    const sliced = limit && limit > 0 ? list.slice(-limit) : list;
    return clone(sliced);
  }

  async clearThread(threadId: string): Promise<void> {
    await this.mutate((snap) => {
      delete snap.threads[threadId];
    });
  }
}
