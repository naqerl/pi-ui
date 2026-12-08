import { randomInt } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { TaskDecisionNoticeRecord } from "../shared/notices.js";
import { PAGE_PATHS } from "../shared/pages.js";
import { normalizeProject, PROJECT_MAX_LENGTH, sameProject } from "../shared/project.js";
import {
  dependencyCyclePath,
  descendantIds,
  hasOpenDescendant,
  isActiveStatus,
  isReleasedTask,
  parseReleaseReason,
  parseReopenReason,
  TASK_ATTACHMENTS_MAX,
  TASK_BODY_MAX_LENGTH,
} from "../shared/tasks.js";
import type {
  Task,
  TaskCompletion,
  TaskDurationProjectStats,
  TaskDurationStats,
  TaskLedger,
  TaskReopen,
  TaskReopenProjectStats,
  TaskReopenStats,
  TaskStatus,
} from "../shared/types.js";
import { clampPushText, MAX_BODY_CHARS, notify, type PushNotification } from "./push.js";

const ALPHABET = "abcdefghijkmnopqrstuvwxyz23456789";
export const TASK_LIMIT = 500;

function unfinishedCount(tasks: readonly Task[]): number {
  let count = 0;
  for (const task of tasks) {
    if (task.status !== "done") count += 1;
  }
  return count;
}

function archiveFileFor(file: string): string {
  return file.endsWith(".json") ? `${file.slice(0, -5)}-archive.json` : `${file}-archive.json`;
}
/** Changes closer together than this become one push notification. */
export const TASK_PUSH_WINDOW_MS = 3_000;
/** A burst replaces the previous burst notification instead of piling up. */
export const TASK_PUSH_TAG = "ledger";

export class TaskError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "TaskError";
  }
}

/** Older ledgers also stored self-reported time and tokens; only the evidence is kept. */
function readCompletion(value: unknown): TaskCompletion | null {
  if (typeof value !== "object" || value === null) return null;
  const evidence = (value as Record<string, unknown>).evidence;
  return typeof evidence === "string" ? { evidence } : null;
}

function readReopens(value: unknown): TaskReopen[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(
      (item): item is TaskReopen =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>).at === "string" &&
        typeof (item as Record<string, unknown>).reason === "string" &&
        ((item as Record<string, unknown>).by === "operator" ||
          (item as Record<string, unknown>).by === "agent"),
    )
    .map((item) => ({ at: item.at, reason: item.reason, by: item.by }));
}

function cloneTask(task: Task): Task {
  const reopens = readReopens(task.reopens);
  return {
    ...task,
    blockedBy: [...task.blockedBy],
    ...(task.attachments === undefined ? {} : { attachments: [...task.attachments] }),
    completedAt: typeof task.completedAt === "string" ? task.completedAt : null,
    completion: readCompletion(task.completion),
    ...(reopens === undefined ? {} : { reopens }),
    reopenedAt:
      typeof task.reopenedAt === "string"
        ? task.reopenedAt
        : reopens === undefined || reopens.length === 0
          ? null
          : reopens[reopens.length - 1]?.at,
  };
}

/**
 * The project a task gets: `undefined` falls back to `inherited`, null clears it, and a
 * string must be a valid project name.
 */
function chooseProject(
  value: string | null | undefined,
  tasks: readonly Task[],
  inherited?: string,
): string | undefined {
  if (value === undefined) return inherited;
  if (value === null) return undefined;
  const name = normalizeProject(value);
  if (name === null) {
    throw new TaskError(
      `Project must be a short name (letters, digits, . _ -, up to ${PROJECT_MAX_LENGTH} characters)`,
      400,
    );
  }
  // Reuse a live task's spelling so `PI-UI` and `pi-ui` stay one project. Closed,
  // proposed and parked tasks are not part of the project vocabulary.
  return (
    tasks.find(
      (task) =>
        isActiveStatus(task.status) &&
        task.project !== undefined &&
        sameProject(task.project, name),
    )?.project ?? name
  );
}

function withProject(task: Task, project: string | undefined): Task {
  const { project: _drop, ...rest } = task;
  return project === undefined ? rest : { ...rest, project };
}

function withBody(task: Task, body: string | undefined): Task {
  const { body: _drop, ...rest } = task;
  return body === undefined ? rest : { ...rest, body };
}

function withAttachments(task: Task, attachments: readonly string[]): Task {
  const { attachments: _drop, ...rest } = task;
  return attachments.length === 0 ? rest : { ...rest, attachments: [...attachments] };
}

function withoutWorkingSince(task: Task): Task {
  const { workingSince: _drop, ...rest } = task;
  return rest;
}

function withoutRelease(task: Task): Task {
  const { releasedAt: _releasedAt, releaseReason: _releaseReason, ...rest } = task;
  return rest;
}

/** A title the ledger can store, or a 400 that names the field. */
function normalizeTitle(value: unknown): string {
  if (typeof value !== "string") throw new TaskError("title must be a string", 400);
  const title = value.trim();
  if (title.length === 0) throw new TaskError("title must not be empty", 400);
  return title;
}

/** A trimmed body, or undefined for an empty one, with the length cap enforced. */
function normalizeBody(value: unknown): string | undefined {
  if (typeof value !== "string") throw new TaskError("body must be a string", 400);
  const body = value.trim();
  if (body.length > TASK_BODY_MAX_LENGTH) {
    throw new TaskError(`body must be at most ${TASK_BODY_MAX_LENGTH} characters`, 400);
  }
  return body.length === 0 ? undefined : body;
}

/** A deduplicated media-id list, or a 400 when the shape or cap is wrong. */
function normalizeAttachments(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) {
    throw new TaskError("attachments must be a list of media ids", 400);
  }
  const attachments = [...new Set(value)];
  if (attachments.length > TASK_ATTACHMENTS_MAX) {
    throw new TaskError(`At most ${TASK_ATTACHMENTS_MAX} images can be attached`, 400);
  }
  return attachments;
}

function newId(taken: Set<string>): string {
  for (let length = 4; length <= 8; length++) {
    for (let attempt = 0; attempt < 8; attempt++) {
      let id = "";
      for (let index = 0; index < length; index++) id += ALPHABET[randomInt(ALPHABET.length)];
      if (!taken.has(id)) return id;
    }
  }
  throw new TaskError("Could not allocate a task id", 500);
}

function isTask(value: unknown): value is Task {
  if (typeof value !== "object" || value === null) return false;
  const task = value as Record<string, unknown>;
  return (
    typeof task.id === "string" &&
    task.id.length > 0 &&
    task.id.length <= 16 &&
    typeof task.title === "string" &&
    (task.status === "open" ||
      task.status === "working" ||
      task.status === "done" ||
      task.status === "proposed" ||
      task.status === "backlog" ||
      task.status === "planning") &&
    (task.parentId === null || typeof task.parentId === "string") &&
    Array.isArray(task.blockedBy) &&
    task.blockedBy.every((id) => typeof id === "string") &&
    typeof task.createdAt === "string" &&
    (task.proposedAt === undefined ||
      task.proposedAt === null ||
      typeof task.proposedAt === "string") &&
    (task.rationale === undefined || typeof task.rationale === "string") &&
    (task.body === undefined || typeof task.body === "string") &&
    (task.project === undefined || typeof task.project === "string") &&
    (task.createdBy === undefined || task.createdBy === "operator" || task.createdBy === "agent") &&
    (task.lastWorkedAt === undefined ||
      task.lastWorkedAt === null ||
      typeof task.lastWorkedAt === "string") &&
    (task.workingSince === undefined || typeof task.workingSince === "string") &&
    (task.releasedAt === undefined || typeof task.releasedAt === "string") &&
    (task.releaseReason === undefined || typeof task.releaseReason === "string") &&
    (task.attachments === undefined ||
      (Array.isArray(task.attachments) &&
        task.attachments.every((id) => typeof id === "string"))) &&
    (task.completedAt === undefined ||
      task.completedAt === null ||
      typeof task.completedAt === "string") &&
    (task.completion === undefined ||
      task.completion === null ||
      readCompletion(task.completion) !== null) &&
    (task.reopens === undefined ||
      (Array.isArray(task.reopens) && readReopens(task.reopens)?.length === task.reopens.length)) &&
    (task.reopenedAt === undefined ||
      task.reopenedAt === null ||
      typeof task.reopenedAt === "string")
  );
}

function sanitize(tasks: Task[], knownIds: Iterable<string> = []): Task[] {
  const ids = new Set([...tasks.map((task) => task.id), ...knownIds]);
  return tasks.map((task) => {
    const proposed = task.status === "proposed";
    const project = normalizeProject(task.project) ?? undefined;
    const body = typeof task.body === "string" ? task.body.trim() : "";
    const reopens = readReopens(task.reopens);
    return withBody(
      {
        ...withProject(task, project),
        ...(reopens === undefined ? {} : { reopens }),
        reopenedAt:
          typeof task.reopenedAt === "string"
            ? task.reopenedAt
            : reopens === undefined || reopens.length === 0
              ? null
              : reopens[reopens.length - 1]?.at,
        parentId: proposed
          ? null
          : task.parentId !== null && ids.has(task.parentId)
            ? task.parentId
            : null,
        blockedBy: proposed
          ? []
          : [...new Set(task.blockedBy.filter((id) => id !== task.id && ids.has(id)))],
      },
      body.length > 0 && body.length <= TASK_BODY_MAX_LENGTH ? body : undefined,
    );
  });
}

export type TaskNotifier = (notification: PushNotification) => Promise<void> | void;

/** Where a proposal decision is delivered to the chat and the model. */
export type TaskNoticeRecorder = (record: TaskDecisionNoticeRecord) => Promise<void> | void;

export interface TaskStoreOptions {
  /** Where a status change is announced. Tests replace the web push sender. */
  readonly notify?: TaskNotifier;
  /** Where a proposal approval or decline is delivered as a chat notice. */
  readonly notice?: TaskNoticeRecorder;
  /** Alias for callers that name the chat method. */
  readonly recordOperatorNotice?: TaskNoticeRecorder;
  /** Alias for callers that describe the recorded action. */
  readonly recordNotice?: TaskNoticeRecorder;
  /** How long a burst may keep growing before it is sent. Zero disables coalescing. */
  readonly pushWindowMs?: number;
  /** Alias for callers that describe the window as a burst window. */
  readonly burstWindowMs?: number;
  /** Alias for callers that describe the wait as a coalescing window. */
  readonly coalesceMs?: number;
  /** Alias for callers that describe the wait as a plain window. */
  readonly windowMs?: number;
  /** Why this task cannot be approved or sent to a worker, or null when it can. */
  readonly workingBlocker?: (taskId: string) => string | null;
}

type PendingTaskKind = "proposal" | "done" | "working" | "approved" | "declined";

interface PendingTaskChange {
  readonly task: Task;
  readonly kind: PendingTaskKind;
}

function pushTitle(kind: PendingTaskKind): string {
  switch (kind) {
    case "proposal":
      return "New proposal";
    case "done":
      return "Task done";
    case "working":
      return "Task started";
    case "approved":
      return "Proposal approved";
    case "declined":
      return "Proposal declined";
  }
}

/** A decision is shown in the chat but never rings the operator's phone. */
function pushes(kind: PendingTaskKind): kind is "proposal" | "done" | "working" {
  return kind === "proposal" || kind === "done" || kind === "working";
}

const defaultTaskNotifier: TaskNotifier = async (notification) => {
  await notify(notification);
};

async function readTaskLedger(
  file: string,
  label: string,
): Promise<{ tasks: Task[]; revision: number }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : "";
    if (code !== "ENOENT") {
      console.error(`[pi] ${label} could not be read; continuing without it`, error);
    }
    return { tasks: [], revision: 0 };
  }
  if (typeof parsed !== "object" || parsed === null) return { tasks: [], revision: 0 };
  const record = parsed as Record<string, unknown>;
  const tasks = Array.isArray(record.tasks) ? record.tasks.filter(isTask).map(cloneTask) : [];
  const revision = record.revision;
  return {
    tasks,
    revision:
      typeof revision === "number" && Number.isInteger(revision) && revision >= 0 ? revision : 0,
  };
}

/** Durable todo ledger at `DATA_DIR/tasks.json`. One list, shared by every client. */
export class TaskStore {
  private tasks: Task[] = [];
  private archiveList: Task[] = [];
  private readonly archiveFile: string;
  private revision = 0;
  private chain: Promise<void> = Promise.resolve();
  private readonly notifyTask: TaskNotifier;
  private readonly recordTaskNotice: TaskNoticeRecorder | undefined;
  private readonly pushWindowMs: number;
  private readonly workingBlocker: ((taskId: string) => string | null) | undefined;
  private queuedCommits = 0;
  private pendingChanges = new Map<string, PendingTaskChange>();
  private flushTimer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | undefined;

  constructor(
    private readonly file: string,
    options: TaskStoreOptions = {},
  ) {
    this.archiveFile = archiveFileFor(file);
    this.notifyTask = options.notify ?? defaultTaskNotifier;
    this.recordTaskNotice = options.notice ?? options.recordOperatorNotice ?? options.recordNotice;
    this.pushWindowMs =
      options.pushWindowMs ??
      options.burstWindowMs ??
      options.coalesceMs ??
      options.windowMs ??
      TASK_PUSH_WINDOW_MS;
    this.workingBlocker = options.workingBlocker;
  }

  ledger(): TaskLedger {
    return { tasks: this.tasks.map(cloneTask), revision: this.revision };
  }

  archivedCount(): number {
    return this.archiveList.length;
  }

  archived(query?: string): Task[] {
    const needle = query?.trim().toLocaleLowerCase("en-US") ?? "";
    const tasks =
      needle.length === 0
        ? this.archiveList
        : this.archiveList.filter((task) => {
            const text = [
              task.id,
              task.title,
              task.body,
              task.rationale,
              task.project,
              task.completion?.evidence,
              task.releaseReason,
              ...(task.reopens ?? []).map((reopen) => reopen.reason),
            ]
              .filter((value): value is string => typeof value === "string")
              .join("\n")
              .toLocaleLowerCase("en-US");
            return text.includes(needle);
          });
    return tasks.map(cloneTask);
  }

  /** Move every finished task into the archive, keeping the active ledger untouched otherwise. */
  archiveDone(): Promise<{ ledger: TaskLedger; archived: number }> {
    return this.schedule(async () => {
      const finished = this.tasks.filter((task) => task.status === "done");
      if (finished.length === 0) return { ledger: this.ledger(), archived: 0 };
      const previousTasks = this.tasks;
      const previousRevision = this.revision;
      const previousArchive = this.archiveList;
      const merged = new Map(previousArchive.map((task) => [task.id, cloneTask(task)]));
      for (const task of finished) merged.set(task.id, cloneTask(task));
      const nextArchive = [...merged.values()];
      const nextTasks = this.tasks.filter((task) => task.status !== "done");
      await this.saveArchive(nextArchive);
      this.archiveList = nextArchive;
      this.tasks = nextTasks;
      this.revision += 1;
      try {
        await this.save();
      } catch (error) {
        this.tasks = previousTasks;
        this.revision = previousRevision;
        this.archiveList = previousArchive;
        await this.saveArchive(previousArchive).catch((restoreError: unknown) => {
          console.error("[pi] could not restore the tasks archive:", restoreError);
        });
        throw error;
      }
      return { ledger: this.ledger(), archived: finished.length };
    });
  }

  /**
   * Remember that a tool call was attributed to this task. Only open work is touched: a closed
   * task keeps its empty stamp, and a call that finishes after `task_done` must not revive it.
   * A released task is open but no longer working, so a late call must not revive it either.
   */
  noteWorked(id: string, at: number | string | Date = Date.now()): Promise<TaskLedger> {
    const date = at instanceof Date ? at : new Date(at);
    if (!Number.isFinite(date.getTime())) return Promise.reject(new TaskError("Invalid time", 400));
    const stamp = date.toISOString();
    return this.commit((tasks) => {
      const index = tasks.findIndex((task) => task.id === id);
      const current = tasks[index];
      if (current === undefined || !isActiveStatus(current.status) || isReleasedTask(current)) {
        return tasks;
      }
      if (current.lastWorkedAt === stamp) return tasks;
      const copy = tasks.slice();
      copy[index] = { ...current, lastWorkedAt: stamp };
      return copy;
    });
  }

  async load(): Promise<void> {
    const active = await readTaskLedger(this.file, "tasks.json");
    const archived = await readTaskLedger(this.archiveFile, "tasks archive");
    const known = new Set([...active.tasks, ...archived.tasks].map((task) => task.id));
    this.tasks = sanitize(active.tasks, known);
    this.archiveList = sanitize(archived.tasks, known);
    this.revision = active.revision;
  }

  private async insertTaskResult(
    title: string,
    parentId: string | null,
    attachments: readonly string[],
    project: string | null | undefined,
    body: string | null | undefined,
    options: {
      status: TaskStatus;
      rationale?: string;
      createdBy: NonNullable<Task["createdBy"]>;
      titleFromId?: (id: string) => string;
    },
  ): Promise<{ ledger: TaskLedger; task: Task }> {
    const text = title.trim();
    if (options.titleFromId === undefined && text.length === 0) {
      return Promise.reject(new TaskError("Task title is required", 400));
    }
    let content: string | undefined;
    try {
      content = body === undefined || body === null ? undefined : normalizeBody(body);
    } catch (error) {
      return Promise.reject(error);
    }
    const reason = typeof options.rationale === "string" ? options.rationale.trim() : "";
    if (options.status === "proposed" && reason.length < 20) {
      return Promise.reject(
        new TaskError(
          "A proposal needs a rationale of at least 20 characters so a human can judge why it is worth doing",
          400,
        ),
      );
    }
    let createdId: string | undefined;
    const ledger = await this.commit((tasks) => {
      if (unfinishedCount(tasks) >= TASK_LIMIT) {
        throw new TaskError("Task list is full", 400);
      }
      let parent: Task | undefined;
      if (parentId !== null) {
        parent = tasks.find((task) => task.id === parentId);
        if (parent === undefined) throw new TaskError("Unknown task", 404);
        if (parent.status === "done") throw new TaskError("Task is done", 409);
        if (parent.status === "proposed") {
          throw new TaskError("Task is not open; a proposal must be approved first", 409);
        }
      }
      const now = new Date().toISOString();
      const proposed = options.status === "proposed";
      const name = chooseProject(project, tasks, proposed ? undefined : parent?.project);
      const id = newId(new Set(tasks.map((item) => item.id)));
      const task: Task = {
        id,
        title: options.titleFromId === undefined ? text : options.titleFromId(id),
        status: options.status,
        parentId: proposed ? null : parentId,
        blockedBy: [],
        createdAt: now,
        ...(proposed ? { proposedAt: now, rationale: reason } : {}),
        completedAt: null,
        completion: null,
        ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
        ...(name === undefined ? {} : { project: name }),
        ...(content === undefined ? {} : { body: content }),
        createdBy: options.createdBy,
      };
      createdId = task.id;
      return [...tasks, task];
    });
    const created = ledger.tasks.find((task) => task.id === createdId);
    if (created === undefined) throw new TaskError("Created task is missing", 500);
    return { ledger, task: created };
  }

  private async insertTask(
    title: string,
    parentId: string | null,
    attachments: readonly string[],
    project: string | null | undefined,
    body: string | null | undefined,
    options: {
      status: TaskStatus;
      rationale?: string;
      createdBy: NonNullable<Task["createdBy"]>;
    },
  ): Promise<TaskLedger> {
    return (await this.insertTaskResult(title, parentId, attachments, project, body, options))
      .ledger;
  }

  /** Create a task and return the exact row this call inserted, even under concurrent writes. */
  createWithResult(
    title: string,
    parentId: string | null,
    attachments: readonly string[] = [],
    project?: string | null,
    body?: string | null,
    mode?:
      | TaskStatus
      | {
          status?: TaskStatus;
          backlog?: boolean;
          createdBy?: NonNullable<Task["createdBy"]>;
          titleFromId?: (id: string) => string;
        }
      | boolean,
  ): Promise<{ ledger: TaskLedger; task: Task }> {
    let status: TaskStatus;
    try {
      status = createStatus(mode);
    } catch (error) {
      return Promise.reject(error);
    }
    const createdBy =
      typeof mode === "object" && mode !== null ? (mode.createdBy ?? "operator") : "operator";
    const titleFromId = typeof mode === "object" && mode !== null ? mode.titleFromId : undefined;
    return this.insertTaskResult(title, parentId, attachments, project, body, {
      status,
      createdBy,
      ...(titleFromId === undefined ? {} : { titleFromId }),
    });
  }

  create(
    title: string,
    parentId: string | null,
    attachments: readonly string[] = [],
    project?: string | null,
    body?: string | null,
    mode?: TaskStatus | { status?: TaskStatus; backlog?: boolean } | boolean,
  ): Promise<TaskLedger> {
    return this.createWithResult(title, parentId, attachments, project, body, mode).then(
      (result) => result.ledger,
    );
  }

  /** Record a task idea for human approval. It is not open work until approved. */
  propose(
    title: string,
    rationale: string,
    attachments: readonly string[] = [],
    project?: string | null,
    body?: string | null,
    createdBy: NonNullable<Task["createdBy"]> = "agent",
  ): Promise<TaskLedger> {
    return this.insertTask(title, null, attachments, project, body, {
      status: "proposed",
      rationale,
      createdBy,
    });
  }

  /** Create a new open task and append it to `id`'s blockers. */
  addBlocker(
    id: string,
    title: string,
    project?: string | null,
    body?: string | null,
  ): Promise<TaskLedger> {
    const text = title.trim();
    if (text.length === 0) return Promise.reject(new TaskError("Task title is required", 400));
    let content: string | undefined;
    try {
      content = body === undefined || body === null ? undefined : normalizeBody(body);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.commit((tasks) => {
      const index = tasks.findIndex((task) => task.id === id);
      const current = tasks[index];
      if (current === undefined) throw new TaskError("Unknown task", 404);
      if (unfinishedCount(tasks) >= TASK_LIMIT) {
        throw new TaskError("Task list is full", 400);
      }
      const name = chooseProject(project, tasks, current.project);
      const blocker: Task = {
        id: newId(new Set(tasks.map((item) => item.id))),
        title: text,
        status: "open",
        parentId: null,
        blockedBy: [],
        createdAt: new Date().toISOString(),
        completedAt: null,
        completion: null,
        ...(name === undefined ? {} : { project: name }),
        ...(content === undefined ? {} : { body: content }),
        createdBy: "agent",
      };
      const withBlocker = [...tasks, blocker];
      const next = {
        ...current,
        blockedBy: normalizeBlockers(withBlocker, id, [...current.blockedBy, blocker.id]),
      };
      const copy = withBlocker.slice();
      copy[index] = next;
      return copy;
    });
  }

  update(
    id: string,
    patch: {
      /** A new title; trimmed and refused when empty. */
      title?: string;
      /** Free markdown, or an empty string to clear it. */
      body?: string;
      status?: TaskStatus;
      blockedBy?: string[];
      completion?: TaskCompletion;
      /** A new project name, or null to clear it. */
      project?: string | null;
      /** Replaces the task's images; an empty list removes them all. */
      attachments?: string[];
      /** Why a done task is coming back; required only when moving done to open. */
      reopenReason?: string;
      /** Why a working task is being parked; required only when releasing to open. */
      releaseReason?: string;
      /** Who reopened it. The tool passes "agent"; the HTTP API defaults to the operator. */
      reopenedBy?: TaskReopen["by"];
    },
  ): Promise<TaskLedger> {
    if (
      patch.title === undefined &&
      patch.body === undefined &&
      patch.status === undefined &&
      patch.blockedBy === undefined &&
      patch.project === undefined &&
      patch.attachments === undefined
    ) {
      return Promise.reject(new TaskError("Nothing to update", 400));
    }
    if (patch.releaseReason !== undefined && patch.status !== "open") {
      return Promise.reject(new TaskError('releaseReason requires status "open"', 400));
    }
    return this.commit((tasks) => {
      const index = tasks.findIndex((task) => task.id === id);
      const current = tasks[index];
      if (current === undefined) throw new TaskError("Unknown task", 404);
      let next = current;
      if (patch.title !== undefined) {
        next = { ...next, title: normalizeTitle(patch.title) };
      }
      if (patch.body !== undefined) {
        next = withBody(next, normalizeBody(patch.body));
      }
      if (patch.status !== undefined) {
        if (
          patch.status !== "open" &&
          patch.status !== "working" &&
          patch.status !== "done" &&
          patch.status !== "proposed" &&
          patch.status !== "backlog" &&
          patch.status !== "planning"
        ) {
          throw new TaskError(
            'Status must be "open", "working", "done", "proposed", "backlog" or "planning"',
            400,
          );
        }
        if (patch.status === "planning") {
          throw new TaskError("A task cannot be moved to planning", 409);
        }
        // A finished task can only come back through the audited open-plus-reason path.
        if (current.status === "done" && patch.status !== "done" && patch.status !== "open") {
          throw new TaskError("Task is done; use task_reopen with a reason to reopen it", 409);
        }
        if (patch.status === "working" && current.status === "backlog") {
          throw new TaskError("Unknown task", 404);
        }
        if (patch.status === "working" && current.status === "proposed") {
          throw new TaskError("Task is not open; a proposal must be approved first", 409);
        }
        if (patch.status === "working" && current.status === "planning") {
          throw new TaskError("Task is still being planned; approve it first", 409);
        }
        if (patch.status === "proposed" && current.status !== "proposed") {
          throw new TaskError("Only a proposal can be moved to proposed", 409);
        }
        const blocking =
          patch.status === "working" ||
          (patch.status === "open" &&
            (current.status === "planning" || current.status === "proposed"));
        if (blocking) {
          const blocker = this.workingBlocker?.(id) ?? null;
          if (blocker !== null) throw new TaskError(blocker, 409);
        }
        if (patch.status === "done" && current.status === "proposed") {
          throw new TaskError("Task is not open; a proposal must be approved first", 409);
        }
        if (patch.status === "done" && current.status === "planning") {
          throw new TaskError("Task is still being planned; approve it first", 409);
        }
        // A parent stays open until every subtask is done, same as kata's close rule.
        if (patch.status === "done" && hasOpenDescendant(tasks, id)) {
          throw new TaskError("Open subtasks", 409);
        }
        if (patch.status === "open" && current.status === "done") {
          const parsed = parseReopenReason(patch.reopenReason);
          if (!parsed.ok) throw new TaskError(parsed.error, 400);
          const at = new Date().toISOString();
          next = {
            ...next,
            status: "open",
            completedAt: null,
            // The old report stays as history until the task is closed again.
            completion: current.completion,
            lastWorkedAt: null,
            reopens: [
              ...(current.reopens ?? []),
              { at, reason: parsed.reason, by: patch.reopenedBy ?? "operator" },
            ],
            reopenedAt: at,
          };
          next = withoutWorkingSince(next);
          next = withoutRelease(next);
        } else if (patch.status === "done") {
          next = {
            ...next,
            status: "done",
            completedAt:
              current.status === "done" && current.completedAt !== null
                ? current.completedAt
                : new Date().toISOString(),
            // A human closing a task may not leave evidence; keep what was there.
            completion:
              patch.completion === undefined
                ? current.status === "done"
                  ? current.completion
                  : null
                : { ...patch.completion },
            lastWorkedAt: null,
          };
          next = withoutWorkingSince(next);
          next = withoutRelease(next);
        } else if (patch.status === "proposed") {
          next = {
            ...next,
            status: "proposed",
            parentId: null,
            blockedBy: [],
            proposedAt: current.proposedAt ?? new Date().toISOString(),
            completedAt: null,
            lastWorkedAt: null,
          };
          next = withoutWorkingSince(next);
          next = withoutRelease(next);
        } else if (patch.status === "working") {
          const stamp = new Date().toISOString();
          next = {
            ...next,
            status: "working",
            completedAt: null,
            // Repeating the call keeps the original start; moving back starts a new one.
            workingSince:
              current.status === "working" && typeof current.workingSince === "string"
                ? current.workingSince
                : stamp,
            lastWorkedAt: stamp,
            ...(current.status === "proposed" ? { proposedAt: null } : {}),
          };
          next = withoutRelease(next);
        } else {
          let releaseReason: string | undefined;
          if (patch.status === "open" && patch.releaseReason !== undefined) {
            if (current.status !== "working") {
              throw new TaskError("Only a working task can be released", 409);
            }
            const parsed = parseReleaseReason(patch.releaseReason);
            if (!parsed.ok) throw new TaskError(parsed.error, 400);
            releaseReason = parsed.reason;
          }
          next = {
            ...next,
            status: patch.status,
            completedAt: null,
            // Reopening starts an untouched task; an already-open task keeps its stamp.
            ...(current.status === "open" ? {} : { lastWorkedAt: null }),
            ...(current.status === "proposed" ? { proposedAt: null } : {}),
            ...(releaseReason === undefined
              ? {}
              : { releasedAt: new Date().toISOString(), releaseReason }),
          };
          next = withoutWorkingSince(next);
          if (releaseReason === undefined) next = withoutRelease(next);
        }
      }
      if (patch.blockedBy !== undefined) {
        next = { ...next, blockedBy: normalizeBlockers(tasks, id, patch.blockedBy) };
      }
      if (patch.project !== undefined)
        next = withProject(next, chooseProject(patch.project, tasks));
      if (patch.attachments !== undefined) {
        next = withAttachments(next, normalizeAttachments(patch.attachments));
      }
      const copy = tasks.slice();
      copy[index] = next;
      return copy;
    });
  }

  remove(id: string): Promise<TaskLedger> {
    return this.commit((tasks) => {
      if (!tasks.some((task) => task.id === id)) throw new TaskError("Unknown task", 404);
      const drop = descendantIds(tasks, id);
      drop.add(id);
      return tasks
        .filter((task) => !drop.has(task.id))
        .map((task) => ({
          ...task,
          blockedBy: task.blockedBy.filter((blocker) => !drop.has(blocker)),
        }));
    });
  }

  private schedule<T>(work: () => Promise<T>): Promise<T> {
    this.queuedCommits += 1;
    const run = this.chain.then(work).finally(() => {
      this.queuedCommits -= 1;
    });
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private commit(change: (tasks: Task[]) => Task[]): Promise<TaskLedger> {
    return this.schedule(async () => {
      const previous = this.tasks;
      const previousRevision = this.revision;
      const next = change(previous.map(cloneTask));
      this.tasks = next;
      this.revision += 1;
      try {
        await this.save();
      } catch (error) {
        this.tasks = previous;
        this.revision = previousRevision;
        throw error;
      }
      await this.announce(previous, this.tasks);
      return this.ledger();
    });
  }

  /**
   * One push when a proposal appears, a task starts working or a task moves to
   * done. Approving or declining a proposal records the chat notice only. A
   * repeat write, or deleting anything that was not a proposal, stays quiet.
   */
  private async announce(previous: readonly Task[], next: readonly Task[]): Promise<void> {
    const before = new Map(previous.map((task) => [task.id, task]));
    const present = new Set(next.map((task) => task.id));
    const changes: PendingTaskChange[] = [];
    for (const task of next) {
      const old = before.get(task.id);
      if (old?.status === "proposed" && task.status !== "proposed") {
        // Approving makes it open; approving and completing in one step makes it done.
        changes.push({ task, kind: "approved" });
      } else if (task.status === "proposed" && old?.status !== "proposed") {
        changes.push({ task, kind: "proposal" });
      } else if (task.status === "done" && old !== undefined && old.status !== "done") {
        changes.push({ task, kind: "done" });
      } else if (task.status === "working" && old !== undefined && old.status !== "working") {
        changes.push({ task, kind: "working" });
      } else if (
        old !== undefined &&
        old.status !== task.status &&
        this.pendingChanges.has(task.id)
      ) {
        // The task left the state that was queued (for example a proposal was
        // approved before the burst flushed), so the old summary would be wrong.
        this.pendingChanges.delete(task.id);
      }
    }
    for (const old of previous) {
      if (old.status !== "proposed" || present.has(old.id)) continue;
      // Deleting a proposal is how a decline is expressed. Cancel its pending
      // "New proposal" entry so the burst cannot describe the old state.
      this.pendingChanges.delete(old.id);
      changes.push({ task: old, kind: "declined" });
    }
    if (changes.length === 0) return;

    // The ledger is already saved. Place the decision's chat entry before returning: the
    // two writes are separate commits by design (a notice failure must not undo the task),
    // but the caller now returns only after the queue owns the entry. A busy run still
    // queues it immediately; the model reads it at the next boundary.
    const decisions = changes.map((change) => this.recordDecisionNotice(change));

    // A decision stays in the chat. Drop its proposal's pending push, which
    // would otherwise describe a state the ledger has already left.
    const notifiable = changes.filter((change) => {
      if (pushes(change.kind)) return true;
      this.pendingChanges.delete(change.task.id);
      return false;
    });
    if (notifiable.length > 0) {
      // A write that arrives while another write is already queued belongs to a
      // burst. A lone change still goes out with the write that caused it.
      if (this.pushWindowMs > 0 && (this.pendingChanges.size > 0 || this.queuedCommits > 1)) {
        this.queueBurst(notifiable, next);
      } else {
        await Promise.all(notifiable.map((change) => this.sendIndividual(change)));
      }
    }
    await Promise.all(decisions);
  }

  private queueBurst(changes: readonly PendingTaskChange[], next: readonly Task[]): void {
    for (const change of changes) this.pendingChanges.set(change.task.id, change);

    // Ledger order, not arrival order, and one entry per task even if it moved twice.
    const ordered = new Map<string, PendingTaskChange>();
    for (const task of next) {
      const change = this.pendingChanges.get(task.id);
      if (change !== undefined) ordered.set(task.id, change);
    }
    // A declined proposal is no longer in the ledger, so it has no ledger position.
    for (const [id, change] of this.pendingChanges) {
      if (change.kind === "declined") ordered.set(id, change);
    }
    this.pendingChanges = ordered;

    if (this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flushBurst();
    }, this.pushWindowMs);
    this.flushTimer.unref?.();
  }

  private sendIndividual(change: PendingTaskChange): Promise<void> {
    return this.deliver({
      title: pushTitle(change.kind),
      body: clampPushText(change.task.title, MAX_BODY_CHARS),
      tag: change.task.id,
      url: PAGE_PATHS.tasks,
    });
  }

  private async recordDecisionNotice(change: PendingTaskChange): Promise<void> {
    if (change.kind !== "approved" && change.kind !== "declined") return;
    if (this.recordTaskNotice === undefined) return;
    const approved = change.kind === "approved";
    try {
      await this.recordTaskNotice({
        title: pushTitle(change.kind),
        body: `${pushTitle(change.kind)}: ${change.task.title}`,
        reason: approved
          ? "A human approved this proposal on the tasks page."
          : "A human declined this proposal on the tasks page.",
        proposalId: change.task.id,
        taskId: change.task.id,
        taskTitle: change.task.title,
        decision: approved ? "approved" : "declined",
      });
    } catch (error) {
      // A notice failure must never fail the ledger write that caused it.
      console.error(`[pi] task notice failed for ${change.task.id}:`, error);
    }
  }

  private async deliver(notification: PushNotification): Promise<void> {
    try {
      await this.notifyTask(notification);
    } catch (error) {
      // A push failure must never fail the write that caused it.
      console.error(`[pi] task push failed for ${notification.tag}:`, error);
    }
  }

  /** Sends the accumulated burst once its window closes. */
  private flushBurst(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    const changes = [...this.pendingChanges.values()];
    this.pendingChanges.clear();
    if (changes.length === 0) return Promise.resolve();
    const run =
      changes.length === 1
        ? this.sendIndividual(changes[0] as PendingTaskChange)
        : this.sendBurst(changes);
    this.flushing = run;
    return run.finally(() => {
      if (this.flushing === run) this.flushing = undefined;
    });
  }

  private sendBurst(changes: readonly PendingTaskChange[]): Promise<void> {
    const body = clampPushText(
      changes.map((change) => `${pushTitle(change.kind)}: ${change.task.title}`).join(" · "),
      MAX_BODY_CHARS,
    );
    return this.deliver({
      title: `${changes.length} task${changes.length === 1 ? "" : "s"} updated`,
      body: body || "Ledger updated",
      tag: TASK_PUSH_TAG,
      url: PAGE_PATHS.tasks,
    });
  }

  /** Flushes a pending burst so shutdown does not silently drop it. */
  async flush(): Promise<void> {
    await this.flushBurst();
    await this.flushing;
  }

  /** Alias with the plural that reads naturally at shutdown call sites. */
  flushNotifications(): Promise<void> {
    return this.flush();
  }

  async close(): Promise<void> {
    await this.flush();
  }

  private async saveArchive(tasks: readonly Task[]): Promise<void> {
    await mkdir(dirname(this.archiveFile), { recursive: true });
    const temporary = `${this.archiveFile}.${process.pid}.${randomInt(1_000_000_000)}.tmp`;
    const body = `${JSON.stringify({ tasks })}\n`;
    await writeFile(temporary, body, "utf8");
    await rename(temporary, this.archiveFile);
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.${randomInt(1_000_000_000)}.tmp`;
    const body = `${JSON.stringify({ revision: this.revision, tasks: this.tasks })}\n`;
    await writeFile(temporary, body, "utf8");
    await rename(temporary, this.file);
  }
}

/** Resolve the create API's status, `backlog` boolean, or options object. */
function createStatus(
  mode:
    | TaskStatus
    | { status?: TaskStatus; backlog?: boolean; createdBy?: NonNullable<Task["createdBy"]> }
    | boolean
    | undefined,
): TaskStatus {
  const status =
    mode === undefined
      ? "open"
      : typeof mode === "boolean"
        ? mode
          ? "backlog"
          : "open"
        : typeof mode === "string"
          ? mode
          : (mode.status ?? (mode.backlog === true ? "backlog" : "open"));
  if (status !== "open" && status !== "backlog" && status !== "planning") {
    throw new TaskError('A new task must be "open", "backlog" or "planning"', 400);
  }
  return status;
}

function normalizeBlockers(
  tasks: readonly Task[],
  id: string,
  blockedBy: readonly unknown[],
): string[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const next: string[] = [];
  for (const entry of blockedBy) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new TaskError("Blockers must be task ids", 400);
    }
    const blocker = byId.get(entry);
    if (blocker === undefined) throw new TaskError("Unknown blocker", 400);
    // A proposal is not work, so it can never gate another task.
    if (blocker.status === "proposed") continue;
    if (next.includes(entry)) continue;
    const cycle = dependencyCyclePath(tasks, id, entry);
    if (cycle.length > 0) {
      throw new TaskError(`Blockers would cycle: ${cycle.join(" → ")}`, 409);
    }
    next.push(entry);
  }
  return next;
}

/** Start of the current week, Monday 00:00 UTC, so stats do not depend on the browser. */
function startOfWeek(now: number): number {
  const date = new Date(now);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.getTime();
}

/** Count reopened tasks and this week's reopens, grouped by the task's project. */
export function taskReopenStats(tasks: readonly Task[], now: number = Date.now()): TaskReopenStats {
  const weekStart = startOfWeek(now);
  const projects = new Map<string, TaskReopenProjectStats>();
  let totalReopenedTasks = 0;
  let totalReopens = 0;
  let reopensThisWeek = 0;
  for (const task of tasks) {
    const reopens = task.reopens ?? [];
    if (reopens.length === 0) continue;
    totalReopenedTasks += 1;
    totalReopens += reopens.length;
    const key = task.project?.toLocaleLowerCase("en-US") ?? "";
    const row = projects.get(key) ?? {
      project: task.project ?? null,
      reopenedTasks: 0,
      reopens: 0,
      reopensThisWeek: 0,
    };
    row.reopenedTasks += 1;
    row.reopens += reopens.length;
    for (const reopen of reopens) {
      const at = Date.parse(reopen.at);
      if (!Number.isFinite(at) || at < weekStart) continue;
      reopensThisWeek += 1;
      row.reopensThisWeek += 1;
    }
    projects.set(key, row);
  }
  return {
    totalReopenedTasks,
    totalReopens,
    reopensThisWeek,
    projects: [...projects.values()].sort(
      (a, b) =>
        b.reopensThisWeek - a.reopensThisWeek ||
        b.reopenedTasks - a.reopenedTasks ||
        (a.project ?? "").localeCompare(b.project ?? ""),
    ),
  };
}

/** The ledger spell for a task's close time; `completedAt` is the current field. */
function taskClosedAt(task: Task): string | null {
  const legacy = (task as Task & { closedAt?: unknown }).closedAt;
  if (typeof legacy === "string") return legacy;
  return typeof task.completedAt === "string" ? task.completedAt : null;
}

/**
 * Nearest-rank percentile over an ascending list: rank = ceil(p * n), then the
 * value at that one-based rank. With no samples the result is zero.
 */
function nearestRank(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? 0;
}

/** Closed-task durations and their p50/p90/average, grouped by the task's project. */
export function taskDurationStats(
  tasks: readonly Task[],
  now: number = Date.now(),
): TaskDurationStats {
  // Mirrors taskReopenStats' clock argument; a duration does not depend on when it is read.
  void now;
  const durations: number[] = [];
  const projects = new Map<string, { project: string; durations: number[] }>();
  for (const task of tasks) {
    if (task.status !== "done") continue;
    const closed = taskClosedAt(task);
    if (closed === null) continue;
    const created = Date.parse(task.createdAt);
    const finished = Date.parse(closed);
    if (!Number.isFinite(created) || !Number.isFinite(finished)) continue;
    const minutes = (finished - created) / 60_000;
    if (!(minutes > 0)) continue;
    durations.push(minutes);
    const project = task.project?.trim() ? task.project : "(none)";
    const key = project.toLocaleLowerCase("en-US");
    const row = projects.get(key) ?? { project, durations: [] };
    row.durations.push(minutes);
    projects.set(key, row);
  }
  durations.sort((a, b) => a - b);
  const total = durations.reduce((sum, value) => sum + value, 0);
  const projectRows: TaskDurationProjectStats[] = [...projects.values()]
    .map((row) => {
      row.durations.sort((a, b) => a - b);
      const sum = row.durations.reduce((acc, value) => acc + value, 0);
      return {
        project: row.project,
        count: row.durations.length,
        avgMinutes: sum / row.durations.length,
        p90Minutes: nearestRank(row.durations, 0.9),
      };
    })
    .sort((a, b) => b.count - a.count || a.project.localeCompare(b.project));
  return {
    count: durations.length,
    avgMinutes: durations.length === 0 ? 0 : total / durations.length,
    p50Minutes: nearestRank(durations, 0.5),
    p90Minutes: nearestRank(durations, 0.9),
    longestMinutes: durations.at(-1) ?? 0,
    projects: projectRows,
  };
}
