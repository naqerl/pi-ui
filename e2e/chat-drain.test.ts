import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatService } from "../src/server/chat-service.js";
import { JOB_NOTICE_ENTRY_KIND, TASK_DECISION_ENTRY_KIND } from "../src/server/session.js";
import type { DurableRunFacts } from "../src/shared/run-health.js";
import type { StreamMessageDone, StreamNotice } from "../src/shared/types.js";
type InternalChat = {
  runState: string;
  queued: Map<string, unknown>;
  durableRunFacts(): Promise<DurableRunFacts>;
  handleEvent(event: { type: "run_end" }): Promise<void>;
  drainQueuedInputs(facts?: DurableRunFacts): Promise<void>;
};
function makeChat(facts: DurableRunFacts) {
  const submitted: unknown[] = [];
  const frames: {
    event: string;
    data: unknown;
  }[] = [];
  const conversation = {
    id: 1,
    submit: async (submission: unknown) => {
      submitted.push(submission);
      return { id: submitted.length };
    },
  };
  const chat = new ChatService(
    {} as never,
    conversation as never,
    {
      broadcast: (
        frame:
          | {
              event: string;
              data: unknown;
            }
          | {
              event: string;
              data: unknown;
            }[],
      ) => frames.push(...(Array.isArray(frame) ? frame : [frame])),
    } as never,
    undefined,
    false,
    { clear: async () => undefined, write: async () => undefined } as never,
    undefined,
    { servers: [], unavailable: [] },
    {} as never,
    undefined,
    {} as never,
    {} as never,
    async () => undefined,
    () => undefined,
    () => [],
  );
  const internal = chat as unknown as InternalChat;
  internal.durableRunFacts = async () => facts;
  return { chat, internal, submitted, frames };
}
test("a finished run starts the inputs it left queued instead of waiting for a nudge", async () => {
  const { chat, internal, submitted } = makeChat({ run: false, inbox: 1, submitting: 0 });
  try {
    internal.runState = "running";
    internal.queued.set("7", {});
    await internal.handleEvent({ type: "run_end" });
    assert.deepEqual(submitted, [{ type: "continue" }]);
  } finally {
    await chat.close();
  }
});
test("a live run or an empty inbox never asks for a continue", async () => {
  for (const facts of [
    { run: true, inbox: 2, submitting: 0 },
    { run: false, inbox: 0, submitting: 0 },
  ] satisfies DurableRunFacts[]) {
    const { chat, internal, submitted } = makeChat(facts);
    try {
      internal.runState = "idle";
      internal.queued.set("7", {});
      await internal.drainQueuedInputs();
      assert.deepEqual(submitted, []);
    } finally {
      await chat.close();
    }
  }
});
test("an approval chip is pushed when its entry is placed, before the run ends", async () => {
  const { chat, internal, frames } = makeChat({ run: true, inbox: 0, submitting: 0 });
  try {
    const entry = {
      id: 42,
      conversationId: 1,
      kind: TASK_DECISION_ENTRY_KIND,
      data: {
        proposalId: "p1",
        taskId: "p1",
        taskTitle: "Ship the drain",
        decision: "approved",
        text: "Task proposal p1 was approved and is now task p1: Ship the drain.",
        createdAt: "2026-11-11T00:00:00.000Z",
      },
      model: [
        {
          role: "user",
          content: "Task proposal p1 was approved and is now task p1: Ship the drain.",
          timestamp: "2026-11-11T00:00:00.000Z",
        },
      ],
    };
    await (
      internal as unknown as {
        handleEvent(event: unknown): Promise<void>;
      }
    ).handleEvent({
      type: "message_end",
      entry,
    });
    const pushed = frames.find(
      (frame) =>
        frame.event === "message.done" && (frame.data as StreamMessageDone).message !== null,
    );
    assert.ok(pushed);
    const message = (pushed.data as StreamMessageDone).message;
    assert.equal(message?.notice?.kind, "decision");
    const notice = message?.notice as
      | {
          proposalId?: string;
        }
      | undefined;
    assert.equal(notice?.proposalId, "p1");
  } finally {
    await chat.close();
  }
});
test("a delivered job result is submitted to the model exactly once", async () => {
  const { chat } = makeChat({ run: true, inbox: 0, submitting: 0 });
  const calls: Array<{
    text: string;
    entry?: {
      kind?: string;
    };
  }> = [];
  const internalSubmit = chat as unknown as {
    submit(
      text: string,
      mode: string,
      options: {
        entry?: {
          kind?: string;
        };
      },
    ): Promise<unknown>;
  };
  internalSubmit.submit = async (text, _mode, options) => {
    calls.push({ text, ...(options.entry === undefined ? {} : { entry: options.entry }) });
    return {};
  };
  try {
    const text = "[background job j12 finished] j12 exited 0 after 12s: build";
    await chat.submitJobNotice(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.text, text);
    assert.equal(calls[0]?.entry?.kind, JOB_NOTICE_ENTRY_KIND);
  } finally {
    await chat.close();
  }
});
test("a queued job notice is pushed with the pending chip's id when placed", async () => {
  const { chat, internal, frames } = makeChat({ run: true, inbox: 0, submitting: 0 });
  try {
    const entry = {
      id: 43,
      conversationId: 1,
      kind: JOB_NOTICE_ENTRY_KIND,
      data: {
        text: "[background job j12 finished] j12 exited 0 after 12s: build",
        createdAt: "2026-11-11T00:00:00.000Z",
        queueKey: "job-q3",
      },
      model: [
        {
          role: "user",
          content: "[background job j12 finished] j12 exited 0 after 12s: build",
          timestamp: "2026-11-11T00:00:00.000Z",
        },
      ],
    };
    await (
      internal as unknown as {
        handleEvent(event: unknown): Promise<void>;
      }
    ).handleEvent({
      type: "message_end",
      entry,
    });
    const pushed = frames.filter(
      (frame) =>
        frame.event === "message.done" && (frame.data as StreamMessageDone).message !== null,
    );
    assert.equal(pushed.length, 1);
    const message = (pushed[0]?.data as StreamMessageDone).message;
    assert.equal(message?.id, "m-job-q3");
    assert.equal(message?.notice?.kind, "job");
  } finally {
    await chat.close();
  }
});
test("a recorded job notice pushes both its chat chip and its activity row", async () => {
  const { chat, internal, frames } = makeChat({ run: false, inbox: 0, submitting: 0 });
  try {
    const entry = {
      id: 44,
      conversationId: 1,
      kind: JOB_NOTICE_ENTRY_KIND,
      data: {
        text: "[background job j12 finished] j12 exited 0 after 12s: build",
        createdAt: "2026-11-11T00:00:00.000Z",
      },
    };
    await (
      internal as unknown as {
        handleEvent(event: unknown): Promise<void>;
      }
    ).handleEvent({
      type: "entry_appended",
      entry,
    });
    const pushed = frames.filter((frame) => frame.event === "notice");
    assert.equal(pushed.length, 1);
    assert.equal(frames.some((frame) => frame.event === "message.done"), false);
    const message = (pushed[0]?.data as StreamNotice).message;
    assert.equal(message?.id, "m-44");
    assert.equal(message?.notice?.kind, "job");
    const activity = frames.find((frame) => frame.event === "activity")?.data as
      | {
          activity: {
            kind: string;
            id: string;
          };
        }
      | undefined;
    assert.equal(activity?.activity.kind, "job");
    assert.equal(activity?.activity.id, "j-44");
  } finally {
    await chat.close();
  }
});
test("an early-returning drain does not poison the next wake", async () => {
  const { chat, internal, submitted } = makeChat({ run: false, inbox: 0, submitting: 0 });
  try {
    internal.runState = "idle";
    internal.queued.set("7", {});
    await internal.drainQueuedInputs({ run: false, inbox: 0, submitting: 0 });
    assert.deepEqual(submitted, []);
    internal.durableRunFacts = async () => ({ run: false, inbox: 1, submitting: 0 });
    await internal.drainQueuedInputs();
    assert.deepEqual(submitted, [{ type: "continue" }]);
  } finally {
    await chat.close();
  }
});
test("a drain already in flight is shared instead of submitting twice", async () => {
  let release: (() => void) | undefined;
  const { chat, internal, submitted } = makeChat({ run: false, inbox: 1, submitting: 0 });
  const conversation = (
    chat as unknown as {
      conversation: {
        submit(submission: unknown): Promise<unknown>;
      };
    }
  ).conversation;
  conversation.submit = async (submission: unknown) => {
    submitted.push(submission);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { id: submitted.length };
  };
  try {
    internal.runState = "idle";
    internal.queued.set("7", {});
    const first = internal.drainQueuedInputs();
    const second = internal.drainQueuedInputs();
    await new Promise((resolve) => setImmediate(resolve));
    release?.();
    await Promise.all([first, second]);
    assert.deepEqual(submitted, [{ type: "continue" }]);
  } finally {
    await chat.close();
  }
});
