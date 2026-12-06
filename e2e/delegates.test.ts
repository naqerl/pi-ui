import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ContextView, ToolExecutionApi } from "@earendil-works/pi-durable";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  activeSubagents,
  BackgroundJobsCounts,
  BackgroundJobsSheet,
} from "../src/client/BackgroundJobs.js";
import {
  type BillionContextInline,
  biliForkPrefix,
  biliIdentityForHead,
  biliScopedIdentity,
  biliScopedModel,
  createIdentityFetch,
  withBiliScope,
} from "../src/server/billion-context.js";
import { forkPoint, inheritedMessageCount, seedDrafts } from "../src/server/delegate-context.js";
import { createAcpDelegateTools } from "../src/server/delegate-tools.js";
import {
  DELEGATE_RESTART_ERROR,
  DELEGATE_TOOLS,
  DelegateManager,
  type DelegateSession,
  type DelegateTurnResult,
  delegatePrompt,
  delegateReadTools,
  MAX_IDLE_DELEGATES,
} from "../src/server/delegates.js";
import { parseNotice } from "../src/shared/notices.js";
import type { DelegateRunView } from "../src/shared/types.js";

const models = {} as ModelRuntime;

interface Harness {
  readonly manager: DelegateManager;
  readonly chips: string[];
  /** Job notices delivered into an open sub-agent turn. */
  readonly jobNotices: string[];
  finish(id: string, result: DelegateTurnResult): void;
  /** Resolves with the prompt once that run's current turn has started. */
  submitted(id: string): Promise<string>;
}

async function harness(
  dir: string,
  overrides: { readonly bili?: BillionContextInline } = {},
): Promise<Harness> {
  const finishes = new Map<string, (result: DelegateTurnResult) => void>();
  const prompts = new Map<string, string>();
  const waiters = new Map<string, (prompt: string) => void>();
  const jobNotices: string[] = [];
  const manager = new DelegateManager({
    dataDir: dir,
    cwd: dir,
    models,
    model: undefined,
    ...(overrides.bili === undefined ? {} : { bili: overrides.bili }),
    openSession: (run) => {
      let cancelPending = false;
      const session: DelegateSession = {
        submit(prompt: string) {
          const waiter = waiters.get(run.id);
          if (waiter === undefined) prompts.set(run.id, prompt);
          else {
            waiters.delete(run.id);
            waiter(prompt);
          }
          return new Promise((resolve) => {
            if (cancelPending) {
              cancelPending = false;
              resolve({ text: "", cancelled: true, error: "Cancelled by the parent." });
              return;
            }
            finishes.set(run.id, resolve);
          });
        },
        async submitNotice(text: string) {
          jobNotices.push(text);
        },
        abort() {
          const resolve = finishes.get(run.id);
          if (resolve === undefined) {
            cancelPending = true;
            return;
          }
          finishes.delete(run.id);
          resolve({ text: "", cancelled: true, error: "Cancelled by the parent." });
        },
        async close() {},
      };
      return Promise.resolve(session);
    },
  });
  const chips: string[] = [];
  manager.setNotifier((text) => {
    chips.push(text);
  });
  return {
    manager,
    chips,
    jobNotices,
    finish(id, result) {
      const resolve = finishes.get(id);
      if (resolve === undefined) throw new Error(`sub-agent ${id} is not in a turn`);
      finishes.delete(id);
      resolve(result);
    },
    submitted(id) {
      const prompt = prompts.get(id);
      if (prompt !== undefined) {
        prompts.delete(id);
        return Promise.resolve(prompt);
      }
      return new Promise((resolve) => {
        waiters.set(id, resolve);
      });
    },
  };
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a sub-agent");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function userMessage(text: string): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function assistantMessage(text: string): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai",
    provider: "test",
    model: "test",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
  } as Message;
}

function toolCallMessage(id: string): Message {
  return {
    ...assistantMessage("calling"),
    content: [{ type: "toolCall", id, name: "read", arguments: {} }],
  } as Message;
}

function contextView(entries: Array<{ kind: string; messages: Message[] }>): ContextView {
  return {
    head: undefined,
    entries: entries.map((entry, index) => ({
      id: (index + 1) as never,
      conversationId: 1 as never,
      kind: entry.kind,
      model: entry.messages,
    })),
    contributions: entries.map((entry) => entry.messages),
    messages: entries.flatMap((entry) => entry.messages),
  };
}

function view(overrides: Partial<DelegateRunView> = {}): DelegateRunView {
  return {
    id: "del_1",
    agent: "subagent",
    task: "edit sshd_config",
    taskFirstLine: "edit sshd_config",
    context: "inherit",
    cwd: "/tmp",
    status: "running",
    queuedAt: "2026-11-16T00:00:00.000Z",
    startedAt: "2026-11-16T00:00:01.000Z",
    endedAt: null,
    durationMs: 1_000,
    duration: "1s",
    resultPath: "/tmp/del_1.out",
    activityPath: "/tmp/del_1.activity",
    resultUrl: "/api/delegates/del_1/result",
    activityUrl: "/api/delegates/del_1/activity",
    ...overrides,
  };
}

const toolApi = {} as ToolExecutionApi;

async function cleanup(manager: DelegateManager | undefined, dir: string): Promise<void> {
  await manager?.shutdown();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

test("acp_delegate returns while the sub-agent is still working", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const box = await harness(dir);
    manager = box.manager;
    const tools = createAcpDelegateTools(box.manager);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["acp_delegate", "acp_delegate_continue", "acp_delegate_cancel"],
    );
    const started = tools[0]?.execute({ prompt: "edit sshd_config" }, toolApi, BACKGROUND_CONTEXT);
    const result = await started;
    const body = (result?.output ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    const run = box.manager.list()[0];
    assert.ok(run !== undefined);
    assert.match(body, new RegExp(run.id));
    assert.match(body, /Do not poll or wait/);
    assert.doesNotMatch(body, /acp_delegate_wait/);
    assert.equal(run.status, "running");
    assert.equal(activeSubagents(box.manager.list()).length, 1);
    await box.submitted(run.id);

    box.finish(run.id, { text: "sshd_config now allows the group" });
    await waitFor(() => box.manager.get(run.id).status === "idle");
    assert.equal(activeSubagents(box.manager.list()).length, 0);
    assert.equal(box.manager.get(run.id).lastOutcome, "completed");
  } finally {
    await cleanup(manager, dir);
  }
});

test("a delegate exposes the job tools and keeps a handed-off command cancellable", () => {
  assert.deepEqual(
    DELEGATE_TOOLS.filter((name) => name.startsWith("job_")),
    ["job_list", "job_output", "job_cancel"],
  );
  assert.equal(DELEGATE_TOOLS.includes("bash"), true);
  assert.equal(DELEGATE_TOOLS.includes("job_start" as never), false);
});

test("a job notice reaches an open turn without starting another", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const box = await harness(dir);
    manager = box.manager;
    const run = await box.manager.start({ prompt: "run the build" });
    await box.submitted(run.id);

    assert.equal(await box.manager.submitJobNotice(run.id, "job j1 finished"), true);
    assert.deepEqual(box.jobNotices, ["job j1 finished"]);
    assert.equal(box.manager.get(run.id).status, "running");
    assert.equal(box.chips.length, 0, "a notice does not finish the turn");

    box.finish(run.id, { text: "build done" });
    await waitFor(() => box.manager.get(run.id).status === "idle");
    assert.equal(box.chips.length, 1, "only the finished turn chips");
  } finally {
    await cleanup(manager, dir);
  }
});

test("a finished turn is not idle until its chip is recorded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const box = await harness(dir);
    manager = box.manager;
    let waiting = false;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    box.manager.setNotifier(async (text) => {
      waiting = true;
      await held;
      box.chips.push(text);
    });
    const run = await box.manager.start({ prompt: "run the build" });
    await box.submitted(run.id);

    box.finish(run.id, { text: "build done" });
    await waitFor(() => waiting);
    assert.equal(box.chips.length, 0);
    assert.equal(box.manager.get(run.id).status, "running", "a run with no chip is not idle");
    await assert.rejects(() => box.manager.continue(run.id, "again"), /finishing/);

    release();
    await waitFor(() => box.manager.get(run.id).status === "idle");
    assert.equal(box.chips.length, 1);
  } finally {
    await cleanup(manager, dir);
  }
});

test("a job notice falls back to the parent when the run is not open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const box = await harness(dir);
    manager = box.manager;
    const run = await box.manager.start({ prompt: "run the build" });
    await box.submitted(run.id);
    box.finish(run.id, { text: "build done" });
    await waitFor(() => box.manager.get(run.id).status === "idle");
    assert.equal(await box.manager.submitJobNotice(run.id, "late job"), false);
    assert.deepEqual(box.jobNotices, []);
    assert.equal(await box.manager.submitJobNotice("del_missing", "late job"), false);
  } finally {
    await cleanup(manager, dir);
  }
});

test("continue resumes the same sub-agent and refuses a second prompt while it works", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const box = await harness(dir);
    manager = box.manager;
    const run = await box.manager.start({ prompt: "write the unit file" });
    await box.submitted(run.id);
    box.finish(run.id, { text: "wrote app.service" });
    await waitFor(() => box.chips.length === 1);
    assert.match(box.chips[0] ?? "", /acp_delegate_continue/);
    assert.match(box.chips[0] ?? "", /wrote app\.service/);
    assert.doesNotMatch(box.chips[0] ?? "", /continue your original task/);
    const notice = parseNotice(box.chips[0] ?? "");
    assert.equal(notice?.kind, "delegate");
    if (notice?.kind === "delegate") {
      assert.equal(notice.runId, run.id);
      assert.equal(notice.status, "completed");
      assert.equal(notice.excerpt, "wrote app.service");
    }

    const again = await box.manager.continue(run.id, "reload the unit");
    assert.equal(again.id, run.id);
    await waitFor(() => box.manager.get(run.id).status === "running");
    assert.equal(activeSubagents(box.manager.list()).length, 1);
    await assert.rejects(() => box.manager.continue(run.id, "again"), /still running/);
    await box.submitted(run.id);
    box.finish(run.id, { text: "reloaded" });
    await waitFor(() => box.chips.length === 2);
    assert.equal(box.manager.get(run.id).status, "idle");
    assert.equal(activeSubagents(box.manager.list()).length, 0);
  } finally {
    await cleanup(manager, dir);
  }
});

test("a restart requeues a saved sub-agent instead of failing the turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const id = "del_boot";
    await mkdir(join(dir, "delegates", id), { recursive: true });
    await writeFile(join(dir, "delegates", id, "pi.sqlite3"), "");
    await writeFile(
      join(dir, "delegates", "delegates.json"),
      `${JSON.stringify({
        runs: [
          {
            id,
            task: "fix the config",
            cwd: dir,
            status: "running",
            queuedAt: "2026-11-16T00:00:00.000Z",
            startedAt: "2026-11-16T00:00:00.000Z",
            endedAt: null,
            timeoutMinutes: 30,
          },
        ],
      })}\n`,
    );
    const box = await harness(dir);
    manager = box.manager;
    await box.manager.load();
    assert.equal(box.manager.restartInterrupted(), 1);
    assert.equal(await box.submitted(id), "fix the config");
    assert.equal(box.manager.get(id).status, "running");
    assert.equal(box.manager.get(id).lastOutcome, undefined);
    await box.manager.flushBootNotices();
    assert.equal(box.chips.length, 0);
    box.finish(id, { text: "config written" });
    await waitFor(() => box.manager.get(id).status === "idle");
    assert.equal(box.manager.get(id).lastOutcome, "completed");
  } finally {
    await cleanup(manager, dir);
  }
});

test("a restart without a saved session tells the chat to start a new sub-agent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    await mkdir(join(dir, "delegates"), { recursive: true });
    await writeFile(
      join(dir, "delegates", "delegates.json"),
      `${JSON.stringify({
        runs: [
          {
            id: "del_old",
            task: "fix the config",
            cwd: dir,
            status: "running",
            queuedAt: "2026-11-16T00:00:00.000Z",
            startedAt: "2026-11-16T00:00:00.000Z",
            endedAt: null,
            timeoutMinutes: 30,
          },
        ],
      })}\n`,
    );
    const box = await harness(dir);
    manager = box.manager;
    await box.manager.load();
    assert.equal(box.manager.get("del_old").status, "idle");
    assert.match(box.manager.get("del_old").error ?? "", new RegExp(DELEGATE_RESTART_ERROR));
    await box.manager.flushBootNotices();
    assert.match(box.chips[0] ?? "", /Start a new one with acp_delegate/);
    await assert.rejects(() => box.manager.continue("del_old", "again"), /was closed/);
  } finally {
    await cleanup(manager, dir);
  }
});

test("idle sessions past the cap are closed and the newest can still continue", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const box = await harness(dir);
    manager = box.manager;
    const ids: string[] = [];
    for (let index = 0; index < MAX_IDLE_DELEGATES + 1; index++) {
      const run = await box.manager.start({ prompt: `edit file ${index}` });
      ids.push(run.id);
      await box.submitted(run.id);
      box.finish(run.id, { text: `done ${index}` });
      await waitFor(
        () =>
          box.manager.get(run.id).status === "idle" ||
          box.manager.get(run.id).lastOutcome === "completed",
      );
    }
    await waitFor(() => box.chips.length === MAX_IDLE_DELEGATES + 1);
    await assert.rejects(() => box.manager.continue(ids[0] ?? "", "more"), /was closed/);
    const newest = ids.at(-1) ?? "";
    const continued = await box.manager.continue(newest, "one more edit");
    assert.equal(continued.id, newest);
    await waitFor(() => box.manager.get(newest).status === "running");
  } finally {
    await cleanup(manager, dir);
  }
});

test("the dock counts a working sub-agent and shows its prompt", () => {
  const running = view();
  const idle = view({
    id: "del_2",
    status: "idle",
    lastOutcome: "completed",
    taskFirstLine: "done",
  });
  assert.equal(activeSubagents([running, idle]).length, 1);
  const counts = renderToStaticMarkup(
    createElement(BackgroundJobsCounts, {
      jobs: [],
      delegates: [running, idle],
      onOpen: () => undefined,
      visible: true,
    }),
  );
  assert.match(counts, /1 subagent/);
  assert.doesNotMatch(counts, /2 subagents/);
  const hidden = renderToStaticMarkup(
    createElement(BackgroundJobsCounts, {
      jobs: [],
      delegates: [idle],
      onOpen: () => undefined,
      visible: true,
    }),
  );
  assert.equal(hidden, "");
  const sheet = renderToStaticMarkup(
    createElement(BackgroundJobsSheet, {
      kind: "subagents",
      jobs: [],
      delegates: [running],
      onOpenItem: () => undefined,
      onClose: () => undefined,
    }),
  );
  assert.match(sheet, /edit sshd_config/);
  assert.doesNotMatch(sheet, /reviewer|worker|planner|oracle/);
});

test("the cut is the newest operator message and later tool calls are not inherited", () => {
  const view = contextView([
    { kind: "pi.user", messages: [userMessage("make a widget")] },
    { kind: "pi.assistant", messages: [assistantMessage("planning")] },
    { kind: "pi.user", messages: [userMessage("add the third series")] },
    { kind: "pi.assistant", messages: [toolCallMessage("call-1")] },
  ]);
  const cut = forkPoint(view);
  assert.equal(cut?.kind, "pi.user");
  assert.equal(inheritedMessageCount(view), 3);
  const drafts = seedDrafts(view);
  assert.deepEqual(
    drafts.map((draft) => draft.kind),
    ["pi.user", "pi.assistant", "pi.user"],
  );
  assert.equal(
    JSON.stringify(drafts).includes("call-1"),
    false,
    "a current-turn tool call after the cut is not inherited",
  );
});

test("a dangling tool call before the cut is dropped", () => {
  const view = contextView([
    { kind: "pi.user", messages: [userMessage("first")] },
    { kind: "pi.assistant", messages: [toolCallMessage("call-2")] },
    { kind: "pi.user", messages: [userMessage("second")] },
  ]);
  const drafts = seedDrafts(view);
  assert.deepEqual(
    drafts.map((draft) => draft.kind),
    ["pi.user", "pi.user"],
  );
  assert.equal(inheritedMessageCount(view), 2);
});

test("a chat with no operator message seeds nothing", () => {
  const view = contextView([{ kind: "pi.assistant", messages: [assistantMessage("hello")] }]);
  assert.equal(forkPoint(view), undefined);
  assert.deepEqual(seedDrafts(view), []);
  assert.equal(inheritedMessageCount(view), 0);
});

test("an inherit hand-off reports the seed and a brief hand-off stays blind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const box = await harness(dir);
    manager = box.manager;
    const context = contextView([
      { kind: "pi.user", messages: [userMessage("build the widget")] },
      { kind: "pi.assistant", messages: [assistantMessage("what file?")] },
      { kind: "pi.user", messages: [userMessage("src/widget.ts")] },
    ]);
    manager.setContextSource(async () => context);
    const tools = createAcpDelegateTools(manager);

    const inherited = await tools[0]?.execute(
      { prompt: "add the third series", deliverable: "three series render" },
      toolApi,
      BACKGROUND_CONTEXT,
    );
    const inheritedBody = (inherited?.output ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    assert.match(inheritedBody, /Deliverable: three series render/);
    assert.match(inheritedBody, /Context: inherit \(3 entries, \d+ characters; engine cold/);
    const inheritedRun = manager.list()[0];
    assert.ok(inheritedRun !== undefined);
    assert.equal(inheritedRun.context, "inherit");
    assert.equal(inheritedRun.taskFirstLine, "three series render");
    assert.equal(inheritedRun.inheritedEntries, 3);
    await box.submitted(inheritedRun.id);
    box.finish(inheritedRun.id, { text: "three series done" });
    await waitFor(() => box.chips.length === 1);
    assert.match(box.chips[0] ?? "", /three series render/);
    assert.doesNotMatch(box.chips[0] ?? "", /add the third series/);

    const blind = await tools[0]?.execute(
      { prompt: "write the whole brief", context: "brief" },
      toolApi,
      BACKGROUND_CONTEXT,
    );
    const blindBody = (blind?.output ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    assert.match(
      blindBody,
      /Context: brief \(blind start, no inherited entries, no engine tools\)/,
    );
    const blindRun = manager.list().find((run) => run.id !== inheritedRun.id);
    assert.equal(blindRun?.context, "brief");
    assert.equal(blindRun?.inheritedEntries, undefined);
    await box.submitted(blindRun?.id ?? "");
    box.finish(blindRun?.id ?? "", { text: "brief done" });
    await waitFor(() => box.chips.length === 2);
  } finally {
    await cleanup(manager, dir);
  }
});

test("a restart before the conversation is committed re-seeds an inherit run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const id = "del_seed_restart";
    await mkdir(join(dir, "delegates", id), { recursive: true });
    await writeFile(join(dir, "delegates", id, "pi.sqlite3"), "");
    await writeFile(
      join(dir, "delegates", "delegates.json"),
      `${JSON.stringify({
        runs: [
          {
            id,
            task: "add the third series",
            context: "inherit",
            deliverable: "three series render",
            cwd: dir,
            status: "running",
            queuedAt: "2026-11-16T00:00:00.000Z",
            startedAt: "2026-11-16T00:00:00.000Z",
            endedAt: null,
          },
        ],
      })}\n`,
    );
    const box = await harness(dir);
    manager = box.manager;
    await box.manager.load();
    box.manager.setContextSource(async () =>
      contextView([
        { kind: "pi.user", messages: [userMessage("build the widget")] },
        { kind: "pi.user", messages: [userMessage("add the third series")] },
      ]),
    );
    assert.equal(box.manager.restartInterrupted(), 1);
    assert.equal(await box.submitted(id), "add the third series");
    assert.equal(box.manager.get(id).context, "inherit");
    assert.equal(box.manager.get(id).inheritedEntries, 2);
    assert.equal(box.manager.get(id).taskFirstLine, "three series render");
  } finally {
    await cleanup(manager, dir);
  }
});

test("the delegate identity differs from the chat and moves with its head marker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-identity-"));
  try {
    const current = join(dir, "current.json");
    const chat = "chat-9";
    const first = biliIdentityForHead(current, "del_1", "10");
    const again = biliIdentityForHead(current, "del_1", "10");
    const moved = biliIdentityForHead(current, "del_1", "11");
    assert.notEqual(first, chat);
    assert.match(first, /^del_1@10$/);
    assert.equal(again, first);
    assert.notEqual(moved, first);
    assert.match(moved, /^del_1@11$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an inherit delegate registers the engine read tools without compress", async () => {
  const calls: string[] = [];
  const bili = {
    enabled: true,
    manifest: async () => [
      { name: "bili_search_context", inputSchema: { type: "object", properties: {} } },
      { name: "bili_decompress", inputSchema: { type: "object", properties: {} } },
      { name: "bili_status", inputSchema: { type: "object", properties: {} } },
      { name: "bili_compress", inputSchema: { type: "object", properties: {} } },
    ],
    callTool: async (_id: string, tool: string) => {
      calls.push(tool);
      return { text: "", failed: false };
    },
  } as unknown as BillionContextInline;
  const tools = await delegateReadTools(bili);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["bili_search_context", "bili_decompress", "bili_status"],
  );
  assert.equal(calls.length, 0);
});

test("the delegate conversation is actually offered the inherit read tools", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const bili = {
      enabled: true,
      currentConversationId: () => undefined,
      manifest: async () => [
        { name: "bili_search_context", inputSchema: { type: "object", properties: {} } },
        { name: "bili_decompress", inputSchema: { type: "object", properties: {} } },
        { name: "bili_status", inputSchema: { type: "object", properties: {} } },
        { name: "bili_compress", inputSchema: { type: "object", properties: {} } },
      ],
      registerIdentity: async () => true,
      callTool: async () => ({ text: "", failed: false }),
    } as unknown as BillionContextInline;
    const runtime = await ModelRuntime.create({ refreshOnCreate: false });
    manager = new DelegateManager({
      dataDir: dir,
      cwd: dir,
      models: runtime,
      model: undefined,
      bili,
    });
    manager.setContextSource(async () =>
      contextView([{ kind: "pi.user", messages: [userMessage("build the widget")] }]),
    );

    async function toolNamesFor(id: string): Promise<string[]> {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const sessions = (
          manager as unknown as {
            sessions: Map<string, { toolNames?: () => Promise<string[]> }>;
          }
        ).sessions;
        const session = sessions.get(id);
        if (session?.toolNames !== undefined) return session.toolNames();
        if (Date.now() > deadline) throw new Error("the delegate conversation did not open");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    const inherited = await manager.start({ prompt: "add the third series", context: "inherit" });
    const inheritedTools = await toolNamesFor(inherited.id);
    assert.deepEqual(inheritedTools.filter((name) => name.startsWith("bili_")).sort(), [
      "bili_decompress",
      "bili_search_context",
      "bili_status",
    ]);
    manager.cancel(inherited.id);

    const blind = await manager.start({ prompt: "write the whole brief", context: "brief" });
    const blindTools = await toolNamesFor(blind.id);
    assert.equal(
      blindTools.some((name) => name.startsWith("bili_")),
      false,
    );
    manager.cancel(blind.id);
  } finally {
    await cleanup(manager, dir);
  }
});

test("a head move re-forks from the previous child's full raw prefix", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const forks: Array<{ parentId: string; childId: string; branchPoint?: number }> = [];
    const bili = {
      enabled: true,
      currentConversationId: () => "chat-9@21",
      forkConversation: async (request: {
        parentId: string;
        childId: string;
        branchPoint?: number;
      }) => {
        forks.push(request);
        return { state: "forked" as const };
      },
      registerIdentity: async () => true,
    } as unknown as BillionContextInline;
    const box = await harness(dir, { bili });
    manager = box.manager;
    manager.setContextSource(async () =>
      contextView([
        { kind: "pi.user", messages: [userMessage("one")] },
        { kind: "pi.assistant", messages: [assistantMessage("two")] },
        { kind: "pi.user", messages: [userMessage("three")] },
      ]),
    );
    const run = await manager.start({ prompt: "keep going", context: "inherit" });
    assert.equal(forks[0]?.branchPoint, 3);
    const internal = (manager as unknown as { runs: Map<string, unknown> }).runs.get(run.id);
    const compacted = {
      head: { id: 99 },
      entries: [],
      contributions: [],
      messages: [userMessage("summary")],
    };
    const conversation = {
      context: async () => compacted,
    };
    await (
      manager as unknown as {
        prepareEngine: (run: unknown, conversation: unknown) => Promise<string | undefined>;
      }
    ).prepareEngine(internal, conversation);
    assert.equal(forks.length, 2);
    assert.equal(forks[1]?.parentId, forks[0]?.childId);
    assert.equal(
      forks[1]?.childId,
      biliIdentityForHead(join(dir, "delegates", run.id, "current.json"), run.id, "99"),
    );
    assert.equal(
      Object.hasOwn(forks[1] ?? {}, "branchPoint"),
      false,
      "a re-fork asks for the previous child's full prefix, never the compacted count",
    );
    await box.submitted(run.id);
    box.finish(run.id, { text: "done" });
    await waitFor(() => box.chips.length === 1);
  } finally {
    await cleanup(manager, dir);
  }
});

test("a seed that drops a dangling call never sends a mismatched fork prefix", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const forks: unknown[] = [];
    const bili = {
      enabled: true,
      currentConversationId: () => "chat-9@21",
      forkConversation: async (request: unknown) => {
        forks.push(request);
        return { state: "forked" as const };
      },
      registerIdentity: async () => true,
    } as unknown as BillionContextInline;
    const box = await harness(dir, { bili });
    manager = box.manager;
    manager.setContextSource(async () =>
      contextView([
        { kind: "pi.user", messages: [userMessage("first")] },
        { kind: "pi.assistant", messages: [toolCallMessage("call-2")] },
        { kind: "pi.user", messages: [userMessage("second")] },
      ]),
    );
    const run = await manager.start({ prompt: "second", context: "inherit" });
    assert.equal(forks.length, 0);
    assert.equal(run.engine, "degraded");
    assert.match(run.engineReason ?? "", /dangling tool call/);
    assert.equal(run.inheritedEntries, 2);
    await box.submitted(run.id);
    box.finish(run.id, { text: "done" });
    await waitFor(() => box.chips.length === 1);
  } finally {
    await cleanup(manager, dir);
  }
});

test("the delegate's stamped identity and model metadata come from its own scope", async () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const underlying = (async (input: unknown, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const fetchWithIdentity = createIdentityFetch(
    underlying,
    () => biliScopedIdentity() ?? "chat-9@21",
    [],
    () => biliScopedModel() ?? { model: "delegate-model", contextWindow: 32_000, maxOutput: 1_024 },
  );

  await fetchWithIdentity("https://api.example.com/v1/chat/completions", { method: "POST" });
  const chatHeaders = new Headers(seen[0]?.init?.headers);
  assert.equal(chatHeaders.get("x-bili-plugin-conversation"), "chat-9@21");

  await withBiliScope(
    {
      conversationId: "del_1@10",
      model: { model: "delegate-model", contextWindow: 64_000, maxOutput: 2_048 },
    },
    () => fetchWithIdentity("https://api.example.com/v1/chat/completions", { method: "POST" }),
  );
  const delegateHeaders = new Headers(seen[1]?.init?.headers);
  assert.equal(delegateHeaders.get("x-bili-plugin-conversation"), "del_1@10");
  assert.equal(delegateHeaders.get("x-bili-plugin-model"), "delegate-model");
  assert.equal(delegateHeaders.get("x-bili-plugin-context-window"), "64000");
  assert.equal(delegateHeaders.get("x-bili-plugin-max-output"), "2048");
});

test("a disabled engine still gives an inherited delegate its transported transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const box = await harness(dir, {
      bili: { enabled: false } as unknown as BillionContextInline,
    });
    manager = box.manager;
    manager.setContextSource(async () =>
      contextView([{ kind: "pi.user", messages: [userMessage("build the widget")] }]),
    );
    const result = await createAcpDelegateTools(manager)[0]?.execute(
      { prompt: "add the third series" },
      toolApi,
      BACKGROUND_CONTEXT,
    );
    const body = (result?.output ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    assert.match(body, /1 entries/);
    assert.match(body, /engine cold/);
    const run = manager.list()[0];
    assert.equal(run?.engine, "cold");
    await box.submitted(run?.id ?? "");
    box.finish(run?.id ?? "", { text: "done" });
    await waitFor(() => box.chips.length === 1);
  } finally {
    await cleanup(manager, dir);
  }
});

test("both delegate prompts keep the no-question rule and the BLOCKED report", () => {
  for (const mode of ["inherit", "brief"] as const) {
    const prompt = delegatePrompt(mode);
    assert.match(prompt, /Do not ask the operator a question/);
    assert.match(prompt, /open your report with BLOCKED:/);
  }
});

test("a branch point past the parent snapshot is not truncated", () => {
  const ordered = [{ rawId: "a" }, { rawId: "b" }];
  assert.equal(biliForkPrefix(ordered, "full-hash", 3), undefined);
  assert.equal(biliForkPrefix(ordered, "full-hash", 0), undefined);
  const partial = biliForkPrefix(ordered, "full-hash", 1);
  assert.deepEqual(partial?.prefix, [{ rawId: "a" }]);
  assert.notEqual(partial?.orderHash, "full-hash");
  const full = biliForkPrefix(ordered, "full-hash", 2);
  assert.equal(full?.orderHash, "full-hash");
});

test("a forked engine and a degraded engine both keep the transported transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ui-delegate-"));
  let manager: DelegateManager | undefined;
  try {
    const forks: Array<{ parentId: string; childId: string; branchPoint: number }> = [];
    const bili = {
      enabled: true,
      currentConversationId: () => "chat-9@21",
      forkConversation: async (request: {
        parentId: string;
        childId: string;
        branchPoint: number;
      }) => {
        forks.push(request);
        return { state: "forked" as const };
      },
      registerIdentity: async () => true,
    } as unknown as BillionContextInline;
    const box = await harness(dir, { bili });
    manager = box.manager;
    manager.setContextSource(async () =>
      contextView([
        { kind: "pi.user", messages: [userMessage("build the widget")] },
        { kind: "pi.assistant", messages: [assistantMessage("ok")] },
        { kind: "pi.user", messages: [userMessage("add the third series")] },
      ]),
    );
    const tools = createAcpDelegateTools(manager);
    const result = await tools[0]?.execute(
      { prompt: "add the third series" },
      toolApi,
      BACKGROUND_CONTEXT,
    );
    const body = (result?.output ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    assert.match(body, /engine forked/);
    assert.equal(forks.length, 1);
    assert.equal(forks[0]?.parentId, "chat-9@21");
    assert.match(forks[0]?.childId ?? "", /^del_/);
    assert.equal(forks[0]?.branchPoint, 3);
    const run = manager.list()[0];
    assert.equal(run?.engine, "forked");
    await box.submitted(run?.id ?? "");
    box.finish(run?.id ?? "", { text: "done" });
    await waitFor(() => box.chips.length === 1);

    const degraded = new DelegateManager({
      dataDir: dir,
      cwd: dir,
      models,
      model: undefined,
      bili: {
        ...bili,
        forkConversation: async () => ({ state: "degraded", reason: "PARENT_NOT_FOUND" }),
      } as unknown as BillionContextInline,
      openSession: () =>
        Promise.resolve({
          submit: async () => ({ text: "ok" }),
          abort() {},
          close: async () => {},
        }),
    });
    manager = degraded;
    degraded.setContextSource(async () =>
      contextView([{ kind: "pi.user", messages: [userMessage("one more")] }]),
    );
    const shifted = await createAcpDelegateTools(degraded)[0]?.execute(
      { prompt: "continue" },
      toolApi,
      BACKGROUND_CONTEXT,
    );
    const shiftedBody = (shifted?.output ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    assert.match(shiftedBody, /engine degraded \(PARENT_NOT_FOUND\)/);
    assert.match(shiftedBody, /1 entries/);
  } finally {
    await cleanup(manager, dir);
  }
});

test("an older role chip still parses", () => {
  const legacy = parseNotice(
    [
      "[acp_delegate completed] **worker** (runId `del_x`) completed after 3s.",
      "Task: edit the file",
      "Result: /tmp/del_x.out",
      "Activity: /tmp/del_x.activity",
      "Tokens: 10 in, 2 out.",
    ].join("\n"),
  );
  assert.equal(legacy?.kind, "delegate");
  if (legacy?.kind === "delegate") {
    assert.equal(legacy.agent, "worker");
    assert.equal(legacy.runId, "del_x");
    assert.equal(legacy.status, "completed");
    assert.equal(legacy.task, "edit the file");
    assert.equal(legacy.excerpt, null);
  }
});
