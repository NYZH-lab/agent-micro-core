import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryStore, JsonFileStore, TaskRecord } from "../src/index.js";

function sampleTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = "2026-12-25T20:00:00.000Z";
  return {
    id: "tsk_1",
    agentId: "supervisor",
    threadId: "thr_1",
    resourceId: "shop:main",
    depth: 0,
    status: "completed",
    input: "Hello",
    output: "Hi there",
    pendingApprovals: [],
    trace: [],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("InMemoryStore", () => {
  it("clones tasks defensively and supports filtering", async () => {
    const store = new InMemoryStore();
    const t1 = sampleTask({ id: "tsk_1", status: "completed", agentId: "comms" });
    const t2 = sampleTask({
      id: "tsk_2",
      status: "input-required",
      agentId: "supervisor",
      createdAt: "2026-12-25T20:01:00.000Z",
    });

    await store.saveTask(t1);
    await store.saveTask(t2);
    t1.status = "failed"; // mutating original must not mutate stored snapshot

    const loaded = await store.getTask("tsk_1");
    expect(loaded?.status).toBe("completed");

    const waiting = await store.listTasks({ status: "input-required" });
    expect(waiting.map((t) => t.id)).toEqual(["tsk_2"]);
  });

  it("tracks thread history with limit and clear", async () => {
    const store = new InMemoryStore();
    await store.appendMessage("thr_1", {
      id: "m1",
      role: "user",
      content: "first",
      createdAt: "2026-12-25T20:00:00.000Z",
    });
    await store.appendMessage("thr_1", {
      id: "m2",
      role: "assistant",
      content: "second",
      createdAt: "2026-12-25T20:00:01.000Z",
    });
    await store.appendMessage("thr_1", {
      id: "m3",
      role: "user",
      content: "third",
      createdAt: "2026-12-25T20:00:02.000Z",
    });

    const lastTwo = await store.getMessages("thr_1", 2);
    expect(lastTwo.map((m) => m.content)).toEqual(["second", "third"]);

    await store.clearThread("thr_1");
    expect(await store.getMessages("thr_1")).toEqual([]);
  });
});

describe("JsonFileStore", () => {
  it("persists tasks and threads across separate store instances and concurrent writes", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "micro-core-store-"));
    const filePath = path.join(tmpDir, "state.json");

    try {
      const storeA = new JsonFileStore(filePath);
      await Promise.all([
        storeA.saveTask(sampleTask({ id: "tsk_a" })),
        storeA.saveTask(sampleTask({ id: "tsk_b", createdAt: "2026-12-25T20:02:00.000Z" })),
        storeA.appendMessage("thr_persist", {
          id: "m1",
          role: "user",
          content: "survives restart",
          createdAt: "2026-12-25T20:00:00.000Z",
        }),
      ]);

      // Fresh instance simulating a process restart
      const storeB = new JsonFileStore(filePath);
      const tasks = await storeB.listTasks();
      expect(tasks.map((t) => t.id)).toEqual(["tsk_a", "tsk_b"]);

      const msgs = await storeB.getMessages("thr_persist");
      expect(msgs).toHaveLength(1);
      expect(msgs[0]?.content).toBe("survives restart");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
