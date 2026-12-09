import type { Task, TaskCompletion } from "./types.js";

/** The longest task body the ledger and the API accept, in characters. */
export const TASK_BODY_MAX_LENGTH = 20_000;

/** The most images one task can carry after creation; creation itself keeps the composer cap. */
export const TASK_ATTACHMENTS_MAX = 12;

/** Placeholder title for a task created from the plus button, until the first message or the task agent names it. */
export const DEFAULT_NEW_TASK_TITLE = "New task";

/** Placeholder title for an agent-proposed draft, until its plan agent names it. */
export function proposedDraftTitle(id: string): string {
  return `Proposed ${id}`;
}

/** True when a title is still the placeholder an agent-proposed draft starts with. */
export function isProposedDraftTitle(title: string): boolean {
  return /^Proposed [abcdefghijkmnopqrstuvwxyz23456789]{4,8}$/.test(title);
}

export function descendantIds(tasks: readonly Task[], id: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.parentId === null) continue;
    const list = children.get(task.parentId);
    if (list === undefined) children.set(task.parentId, [task.id]);
    else list.push(task.id);
  }
  const out = new Set<string>();
  const stack = [...(children.get(id) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || out.has(current)) continue;
    out.add(current);
    for (const child of children.get(current) ?? []) stack.push(child);
  }
  return out;
}

export function ancestorIds(tasks: readonly Task[], id: string): Set<string> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const out = new Set<string>();
  let current = byId.get(id);
  while (current?.parentId != null) {
    if (out.has(current.parentId)) break;
    out.add(current.parentId);
    current = byId.get(current.parentId);
  }
  return out;
}

/** True while a task is still in flight: open, or explicitly marked working. */
export function isActiveStatus(status: string): boolean {
  return status === "open" || status === "working";
}

/**
 * True when a dependency still gates a task: `open`, `working` or `planning`.
 * Done, backlog, proposed and missing ids are not gates.
 */
export function isPendingStatus(status: string): boolean {
  return status === "open" || status === "working" || status === "planning";
}

/**
 * True when the task's last ledger transition was a release back to open. The idle nudge treats
 * a released task as parked: the release's old activity stamps and naming row must not revive it.
 */
export function isReleasedTask(task: {
  status: string;
  releasedAt?: string;
  releaseReason?: string;
}): boolean {
  return (
    task.status === "open" && (task.releasedAt !== undefined || task.releaseReason !== undefined)
  );
}

/**
 * The ids whose published status was `working` and whose current ledger status is not.
 * A release, a closure and a reopen all invalidate the nudge's naming row for the task.
 */
export function leftWorking(
  previous: Readonly<Record<string, string>>,
  tasks: readonly Task[],
): string[] {
  return tasks
    .filter((task) => previous[task.id] === "working" && task.status !== "working")
    .map((task) => task.id);
}

/** Pending tasks in `blockedBy`. A done, backlog or proposed dependency does not gate. */
export function liveBlockerIds(tasks: readonly Task[], task: Task): string[] {
  const pending = new Set(
    tasks.filter((item) => isPendingStatus(item.status)).map((item) => item.id),
  );
  return task.blockedBy.filter((id) => pending.has(id));
}

export function hasOpenDescendant(tasks: readonly Task[], id: string): boolean {
  const descendants = descendantIds(tasks, id);
  return tasks.some((task) => descendants.has(task.id) && isActiveStatus(task.status));
}

/**
 * The dependency path that adding `taskId` → `blockerId` would close, starting at
 * `blockerId` and ending at `blockerId` again. Empty when the edge is safe.
 */
export function dependencyCyclePath(
  tasks: readonly Task[],
  taskId: string,
  blockerId: string,
): string[] {
  if (taskId === blockerId) return [taskId, blockerId];
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const previous = new Map<string, string>();
  const seen = new Set<string>();
  const stack = [blockerId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || seen.has(current)) continue;
    if (current === taskId) {
      const path = [current];
      let step = previous.get(current);
      while (step !== undefined) {
        path.unshift(step);
        step = previous.get(step);
      }
      return [...path, blockerId];
    }
    seen.add(current);
    const task = byId.get(current);
    if (task === undefined) continue;
    for (const upstream of task.blockedBy) {
      if (seen.has(upstream)) continue;
      if (!previous.has(upstream)) previous.set(upstream, current);
      stack.push(upstream);
    }
  }
  return [];
}

/**
 * True when `blockerId` already depends on `taskId`, so "blocked by blockerId"
 * would close a cycle. Self-block is a cycle.
 */
export function blockerClosesCycle(
  tasks: readonly Task[],
  taskId: string,
  blockerId: string,
): boolean {
  return dependencyCyclePath(tasks, taskId, blockerId).length > 0;
}

/** Proposals in the order they were sent, oldest first, with ties broken by id. */
export function byProposedAsc(a: Task, b: Task): number {
  const left = a.proposedAt ?? a.createdAt;
  const right = b.proposedAt ?? b.createdAt;
  return left === right ? (a.id < b.id ? -1 : 1) : left < right ? -1 : 1;
}

/** Proposals first, then ready work, then blocked, then done, with parked backlog last. */
export function compareTasks(tasks: readonly Task[], a: Task, b: Task): number {
  const rank = (task: Task) => {
    if (task.status === "proposed") return 0;
    if (task.status === "planning") return 1;
    if (task.status === "backlog") return 5;
    if (task.status === "done") return 4;
    if (liveBlockerIds(tasks, task).length > 0) return 3;
    return 2;
  };
  const delta = rank(a) - rank(b);
  if (delta !== 0) return delta;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** A short token count for a dense ledger or card line, such as `120k`. */
export function formatTokenCount(tokens: number): string {
  const compact = (value: number, suffix: string) => {
    const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
    return `${rounded}${suffix}`;
  };
  if (tokens < 1_000) return String(tokens);
  if (tokens < 1_000_000) return compact(tokens / 1_000, "k");
  return compact(tokens / 1_000_000, "m");
}

/** Active time for a stats cell, such as `42s`, `18m` or `1h 05m`. */
export function formatActiveTime(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Provider cost in USD, with cents below a dollar and a floor for tiny amounts. */
export function formatCost(usd: number): string {
  if (usd <= 0) return "$0";
  if (usd < 0.01) return "<$0.01";
  return `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(1)}`;
}

export type CompletionParseResult =
  | { ok: true; completion: TaskCompletion }
  | { ok: false; error: string };

const EVIDENCE_TARGET = "a commit sha, file path, screenshot path or sentence a reviewer can check";

/**
 * Validate a completion for the task tool and the HTTP API. Only evidence is reported; time,
 * tokens and cost are measured from the runs that worked on the task.
 */
export function parseCompletion(input: unknown): CompletionParseResult {
  if (typeof input !== "object" || input === null) {
    return { ok: false, error: `completion must contain evidence; point at ${EVIDENCE_TARGET}` };
  }
  const record = input as Record<string, unknown>;
  if (record.evidence === undefined || record.evidence === null) {
    return { ok: false, error: `evidence is required; point at ${EVIDENCE_TARGET}` };
  }
  if (typeof record.evidence !== "string") {
    return { ok: false, error: `evidence must point at ${EVIDENCE_TARGET}` };
  }
  const evidence = record.evidence.trim();
  if (evidence.length < 8) {
    return {
      ok: false,
      error: `evidence must be at least 8 characters and point at ${EVIDENCE_TARGET}`,
    };
  }
  return { ok: true, completion: { evidence } };
}

/** The longest reopen reason the ledger, the tool and the API accept, in characters. */
export const TASK_REOPEN_REASON_MAX_LENGTH = 500;

export type ReopenReasonParseResult = { ok: true; reason: string } | { ok: false; error: string };

/** Validate the reason a finished task is coming back: trimmed, 1–500 characters. */
export function parseReopenReason(input: unknown): ReopenReasonParseResult {
  if (typeof input !== "string" || input.trim().length === 0) {
    return { ok: false, error: "A reopen needs a reason" };
  }
  const reason = input.trim();
  if (reason.length > TASK_REOPEN_REASON_MAX_LENGTH) {
    return {
      ok: false,
      error: `reason must be at most ${TASK_REOPEN_REASON_MAX_LENGTH} characters`,
    };
  }
  return { ok: true, reason };
}

/** The shortest release reason the ledger, the tool and the API accept, in characters. */
export const TASK_RELEASE_REASON_MIN_LENGTH = 3;
/** The longest release reason the ledger, the tool and the API accept, in characters. */
export const TASK_RELEASE_REASON_MAX_LENGTH = 500;

export type ReleaseReasonParseResult = { ok: true; reason: string } | { ok: false; error: string };

/** Validate why a working task is being released: trimmed, 3–500 characters. */
export function parseReleaseReason(input: unknown): ReleaseReasonParseResult {
  if (typeof input !== "string" || input.trim().length === 0) {
    return { ok: false, error: "A release needs a reason" };
  }
  const reason = input.trim();
  if (reason.length < TASK_RELEASE_REASON_MIN_LENGTH) {
    return {
      ok: false,
      error: `reason must be at least ${TASK_RELEASE_REASON_MIN_LENGTH} characters`,
    };
  }
  if (reason.length > TASK_RELEASE_REASON_MAX_LENGTH) {
    return {
      ok: false,
      error: `reason must be at most ${TASK_RELEASE_REASON_MAX_LENGTH} characters`,
    };
  }
  return { ok: true, reason };
}
