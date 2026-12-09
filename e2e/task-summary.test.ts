import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { taskSummary } from "../src/server/task-summary.js";
import { byProposedAsc, compareTasks } from "../src/shared/tasks.js";
import type { Task, TaskLedger, TaskStatus } from "../src/shared/types.js";

const ALLOWED_KEYS = new Set(["id", "title", "project", "status", "planned"]);

function task(id: string, patch: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    status: "open",
    parentId: null,
    blockedBy: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    completion: null,
    ...patch,
  };
}

function ledger(tasks: Task[], revision = 1): TaskLedger {
  return { tasks, revision };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function bodyBytes(summary: ReturnType<typeof taskSummary>): number {
  return Buffer.byteLength(JSON.stringify(summary));
}

test("the summary envelope is tasks alone and every row keeps only compact keys", () => {
  const summary = taskSummary(
    ledger([
      task("p1", { status: "proposed", proposedAt: "2026-01-01T00:00:01.000Z" }),
      task("d1", { status: "planning", project: "pi-ui" }),
      task("o1", { status: "open" }),
      task("w1", { status: "working", project: "pi-ui" }),
      task("b1", { status: "open", blockedBy: ["o1"] }),
      task("k1", { status: "backlog" }),
      task("done1", { status: "done", completedAt: "2026-01-02T00:00:00.000Z" }),
    ]),
  );
  assert.deepEqual(Object.keys(summary), ["tasks"]);
  assert.equal(summary.tasks.length, 6);
  for (const row of summary.tasks) {
    for (const key of Object.keys(row)) {
      assert.ok(ALLOWED_KEYS.has(key), `unexpected key ${key} on ${row.id}`);
      assert.notEqual(row[key as keyof typeof row], null);
    }
    assert.equal("planned" in row, row.status === "planning", `planned only on drafts: ${row.id}`);
  }
});

test("finished history is omitted entirely and does not change the payload", () => {
  const open = Array.from({ length: 40 }, (_, index) =>
    task(`open-${String(index).padStart(2, "0")}`, {
      title: `Open task ${index}`,
      status: index % 3 === 0 ? "working" : "open",
      project: index % 2 === 0 ? "pi-ui" : undefined,
    }),
  );
  const done = Array.from({ length: 600 }, (_, index) =>
    task(`done-${String(index).padStart(3, "0")}`, {
      title: `Finished task ${index}`,
      status: "done",
      completedAt: "2026-01-02T00:00:00.000Z",
      body: "x".repeat(2_000),
      completion: { evidence: "y".repeat(2_000) },
    }),
  );
  const small = taskSummary(ledger(open));
  const large = taskSummary(ledger([...open, ...done]));
  assert.equal(large.tasks.length, 40);
  assert.ok(large.tasks.every((row) => row.status !== "done"));
  assert.equal(bodyBytes(large), bodyBytes(small));
});

test("proposals come first in sent order, then the tasks page's own ordering", () => {
  const tasks = [
    task("p2", { status: "proposed", proposedAt: "2026-01-01T00:00:04.000Z" }),
    task("pb", { status: "proposed", proposedAt: "2026-01-01T00:00:03.000Z" }),
    task("pa", { status: "proposed", proposedAt: "2026-01-01T00:00:03.000Z" }),
    task("p0", {
      status: "proposed",
      proposedAt: null,
      createdAt: "2026-01-01T00:00:00.500Z",
    }),
    task("d1", { status: "planning", createdAt: "2026-01-01T00:00:05.000Z" }),
    task("w1", { status: "working", createdAt: "2026-01-01T00:00:06.000Z" }),
    task("o2", { status: "open", createdAt: "2026-01-01T00:00:07.000Z" }),
    task("b1", { status: "open", blockedBy: ["o2"], createdAt: "2026-01-01T00:00:01.000Z" }),
    task("k1", { status: "backlog", createdAt: "2026-01-01T00:00:00.000Z" }),
  ];
  assert.deepEqual(
    taskSummary(ledger(tasks)).tasks.map((row) => row.id),
    ["p0", "pa", "pb", "p2", "d1", "w1", "o2", "b1", "k1"],
  );
  assert.deepEqual(
    tasks
      .filter((item) => item.status === "proposed")
      .sort(byProposedAsc)
      .map((item) => item.id),
    ["p0", "pa", "pb", "p2"],
  );
  assert.deepEqual(
    [...tasks].sort((a, b) => compareTasks(tasks, a, b)).map((item) => item.id),
    ["p2", "pa", "pb", "p0", "d1", "w1", "o2", "b1", "k1"],
  );
});

test("a 200-task ledger stays under the byte ceiling and under 1 KB per row", () => {
  const statuses: TaskStatus[] = ["open", "working", "planning", "proposed", "backlog"];
  const tasks = Array.from({ length: 200 }, (_, index) =>
    task(`task-${String(index).padStart(3, "0")}`, {
      title: `Task ${index} `.padEnd(60, "long title padding"),
      status: statuses[index % statuses.length] ?? "open",
      project: `project-${index % 12}`,
      ...(index % 7 === 0
        ? { proposedAt: `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z` }
        : {}),
      ...(index % 11 === 0
        ? { blockedBy: [`task-${String((index + 1) % 200).padStart(3, "0")}`] }
        : {}),
    }),
  );
  const summary = taskSummary(ledger(tasks));
  const bytes = bodyBytes(summary);
  assert.equal(summary.tasks.length, 200);
  assert.ok(bytes < 100 * 1024, `${bytes} bytes should be under 100 KB`);
  assert.ok(bytes / summary.tasks.length < 1024, `${bytes / summary.tasks.length} bytes per row`);
});

test("long prose cannot leak back into a compact row", () => {
  const canaries = ["BODY-CANARY-731", "RATIONALE-CANARY-732", "EVIDENCE-CANARY-733"];
  const summary = taskSummary(
    ledger([
      task("canary", {
        title: "A short row",
        status: "working",
        project: "pi-ui",
        body: canaries[0]?.repeat(200),
        rationale: canaries[1]?.repeat(200),
        completion: { evidence: canaries[2]?.repeat(200) },
      }),
    ]),
  );
  const serialized = JSON.stringify(summary);
  for (const canary of canaries) assert.equal(serialized.includes(canary ?? ""), false);
  assert.deepEqual(Object.keys(summary.tasks[0] ?? {}), ["id", "title", "project", "status"]);
});

test("a blocked task keeps the ledger status and carries no blocker id", () => {
  const summary = taskSummary(
    ledger([
      task("blocker", { status: "open" }),
      task("blocked", { status: "open", blockedBy: ["blocker"] }),
    ]),
  );
  const row = summary.tasks.find((item) => item.id === "blocked");
  assert.equal(row?.status, "open");
  assert.equal("blockedBy" in (row ?? {}), false);
});

test("a plan draft is marked and an approved task is not", () => {
  const summary = taskSummary(
    ledger([task("draft", { status: "planning" }), task("approved", { status: "open" })]),
  );
  const draft = summary.tasks.find((item) => item.id === "draft");
  const approved = summary.tasks.find((item) => item.id === "approved");
  assert.equal(draft?.planned, true);
  assert.equal("planned" in (approved ?? {}), false);
});

test("projection leaves a deep-frozen ledger untouched", () => {
  const frozen = deepFreeze(
    ledger([
      task("p1", { status: "proposed", proposedAt: "2026-01-01T00:00:01.000Z", body: "body" }),
      task("d1", { status: "planning", project: "pi-ui" }),
      task("b1", { status: "open", blockedBy: ["d1"] }),
    ]),
  );
  const snapshot = structuredClone(frozen);
  assert.doesNotThrow(() => taskSummary(frozen));
  assert.deepEqual(frozen, snapshot);
});

test("the route reads the ledger and touches nothing durable", async () => {
  const source = await readFile(new URL("../src/server/index.ts", import.meta.url), "utf8");
  const start = source.indexOf('app.get("/api/tasks/summary"');
  assert.ok(start >= 0, "the summary route exists");
  const end = source.indexOf("app.get(", start + 1);
  const route = source.slice(start, end === -1 ? undefined : end);
  assert.match(route, /"Cache-Control": "no-store"/);
  const calls = [...route.matchAll(/taskStore\.([A-Za-z0-9_]+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(calls)], ["ledger"]);
});
