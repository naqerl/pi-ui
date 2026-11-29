import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AssistantEntry,
  type EntryRecord,
  ResetEntry,
  ToolResultEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import {
  buildTranscript,
  INTERRUPTED_RUN_RESTART_NOTE,
  JOB_NOTICE_ENTRY_KIND,
  TranscriptBuilder,
} from "../src/server/session.js";
const diagramId = "abcdefghij";
function jobText(id = "j12", marker = "built in 3.21s"): string {
  return [
    `[background job ${id} finished] ${id} exited 0 after 12s: build`,
    "Command: npm run build",
    "Last output:",
    "```",
    marker,
    "```",
    `Read more with job_output id=${id}.`,
  ].join("\n");
}
function mcpStatus(status: string): string {
  return [
    "MCP subscription status follows.",
    JSON.stringify({ subscriptions: [{ server: "tracer", name: "session", status }] }),
  ].join("\n");
}
function conversation(): EntryRecord[] {
  const entries: unknown[] = [
    { id: 10, kind: UserEntry.kind, model: [{ role: "user", content: "hello", timestamp: 1 }] },
    {
      id: 11,
      kind: AssistantEntry.kind,
      model: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "drawing it" },
            { type: "toolCall", id: "call-1", name: "draw_diagram", arguments: { source: "x" } },
          ],
          timestamp: 2,
        },
      ],
    },
    {
      id: 12,
      kind: ToolResultEntry.kind,
      model: [
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "draw_diagram",
          content: [{ type: "text", text: "drawn" }],
          details: { diagram: { id: diagramId, revision: 1 }, title: "Flow" },
          timestamp: 3,
        },
      ],
    },
    {
      id: 13,
      kind: "ui.queue",
      data: { key: "queue-1", createdAt: "2026-01-01T00:00:00.000Z" },
      model: [{ role: "user", content: "queued input", timestamp: 4 }],
    },
    {
      id: 14,
      kind: "ui.task-decision",
      data: {
        proposalId: "p1",
        taskId: "t1",
        taskTitle: "Ship it",
        decision: "approved",
        text: "Approved",
        queueKey: "queue-1",
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    },
    {
      id: 15,
      kind: "ui.mcp-notice",
      data: {
        noticeId: "notice-1",
        key: "mcp/status",
        text: mcpStatus("connected"),
        at: "2026-01-01T00:00:02.000Z",
        createdAt: "2026-01-01T00:00:02.000Z",
      },
      model: [{ role: "user", content: mcpStatus("connected"), timestamp: 5 }],
    },
    {
      id: 16,
      kind: "ui.mcp-notice",
      data: {
        noticeId: "notice-1",
        key: "mcp/status",
        text: mcpStatus("connected, list refreshed"),
        at: "2026-01-01T00:00:03.000Z",
        createdAt: "2026-01-01T00:00:03.000Z",
      },
    },
    {
      id: 17,
      kind: AssistantEntry.kind,
      model: [
        {
          role: "assistant",
          content: [{ type: "text", text: "cut off here" }],
          timestamp: 6,
        },
      ],
    },
    {
      id: 18,
      kind: "ui.run-interrupted",
      data: {
        markerKey: "run-1",
        partialEntryId: 17,
        note: INTERRUPTED_RUN_RESTART_NOTE,
        stopped: false,
        createdAt: "2026-01-01T00:00:04.000Z",
      },
    },
  ];
  return entries as EntryRecord[];
}
test("appending one entry at a time equals the whole-list build", () => {
  const entries = conversation();
  const whole = buildTranscript(entries);
  const builder = new TranscriptBuilder();
  const incremental = [];
  for (const entry of entries) {
    builder.append(entry);
    incremental.push(structuredClone(builder.build()));
  }
  for (let end = 1; end <= entries.length; end++) {
    assert.deepEqual(incremental[end - 1], buildTranscript(entries.slice(0, end)));
  }
  assert.deepEqual(incremental.at(-1), whole);
});
test("a finished job is one chat chip and one activity row", () => {
  const entry = {
    id: 31,
    conversationId: 1,
    kind: JOB_NOTICE_ENTRY_KIND,
    data: { text: jobText(), createdAt: "2026-01-01T00:00:05.000Z" },
  } as unknown as EntryRecord;
  const transcript = buildTranscript([entry]);
  assert.equal(transcript.messages.length, 1);
  assert.equal(transcript.messages[0]?.id, "m-31");
  assert.equal(transcript.messages[0]?.role, "system");
  assert.equal(transcript.messages[0]?.text, jobText());
  assert.equal(transcript.messages[0]?.notice?.kind, "job");
  assert.equal(transcript.activity.length, 1);
  assert.equal(transcript.activity[0]?.id, "j-31");
  assert.equal(transcript.activity[0]?.kind, "job");
});
test("a queued job chip keeps its queue id while the activity row keeps the entry id", () => {
  const entry = {
    id: 32,
    conversationId: 1,
    kind: JOB_NOTICE_ENTRY_KIND,
    data: {
      text: jobText("j13"),
      createdAt: "2026-01-01T00:00:06.000Z",
      queueKey: "job-queue-1",
    },
  } as unknown as EntryRecord;
  const transcript = buildTranscript([entry]);
  assert.equal(transcript.messages[0]?.id, "m-job-queue-1");
  assert.equal(transcript.messages[0]?.notice?.kind, "job");
  assert.equal(transcript.activity[0]?.id, "j-32");
});
test("a legacy stored job notice also renders one chip instead of a user bubble", () => {
  const text = jobText("j14");
  const entry = {
    id: 33,
    conversationId: 1,
    kind: UserEntry.kind,
    model: [{ role: "user", content: text, timestamp: 7 }],
  } as unknown as EntryRecord;
  const transcript = buildTranscript([entry]);
  assert.equal(transcript.messages.length, 1);
  assert.equal(transcript.messages[0]?.id, "m-33");
  assert.equal(transcript.messages[0]?.role, "system");
  assert.equal(transcript.messages[0]?.notice?.kind, "job");
  assert.equal(transcript.activity.length, 1);
  assert.equal(transcript.activity[0]?.id, "j-33");
});
test("replaying job entries incrementally matches a reload without extra chips", () => {
  const entries = [
    {
      id: 34,
      conversationId: 1,
      kind: JOB_NOTICE_ENTRY_KIND,
      data: { text: jobText("j15"), createdAt: "2026-01-01T00:00:08.000Z" },
    } as unknown as EntryRecord,
    {
      id: 35,
      conversationId: 1,
      kind: JOB_NOTICE_ENTRY_KIND,
      data: { text: jobText("j16"), createdAt: "2026-01-01T00:00:09.000Z" },
    } as unknown as EntryRecord,
  ];
  const builder = new TranscriptBuilder();
  for (const entry of entries) builder.append(entry);
  assert.deepEqual(builder.build(), buildTranscript(entries));
  assert.equal(
    builder.build().messages.filter((message) => message.notice?.kind === "job").length,
    2,
  );
  assert.equal(builder.build().activity.filter((item) => item.kind === "job").length, 2);
});
test("a later MCP notice updates the one row its group already shows", () => {
  const transcript = buildTranscript(conversation());
  const notices = transcript.messages.filter((message) => message.id === "m-15");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.text, mcpStatus("connected, list refreshed"));
  assert.equal(notices[0]?.timestamp, "2026-01-01T00:00:03.000Z");
});
test("a decision drops the queued copy it shares a key with", () => {
  const transcript = buildTranscript(conversation());
  const shared = transcript.messages.filter((message) => message.id === "m-queue-1");
  assert.equal(shared.length, 1);
  assert.equal(shared[0]?.notice?.kind, "decision");
  assert.equal(
    transcript.messages.some((message) => message.text === "queued input"),
    false,
  );
});
test("an interrupt marks the reply it cut off as partial", () => {
  const transcript = buildTranscript(conversation());
  const partial = transcript.messages.find((message) => message.id === "m-17");
  assert.equal(partial?.partial, true);
});
test("a legacy question-answer entry still renders its recorded rows", () => {
  const transcript = buildTranscript([
    {
      id: 1,
      kind: "ui.task-question-answers",
      data: {
        setId: "set-1",
        taskId: "task-1",
        text: "Answers sent",
        answers: [
          {
            id: "layout",
            prompt: "Which layout?",
            kind: "single",
            values: ["split"],
            labels: ["Split layout"],
            text: "",
          },
          {
            id: "notes",
            prompt: "Anything else?",
            kind: "text",
            values: [],
            labels: [],
            text: "Keep it compact",
          },
        ],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    },
  ] as unknown as EntryRecord[]);
  const notice = transcript.messages[0]?.notice;
  if (notice === undefined || !("answers" in notice)) {
    return assert.fail("expected a question notice");
  }
  assert.equal(notice.kind, "questions");
  assert.equal(notice.setId, "set-1");
  assert.equal(notice.count, 2);
  assert.equal(notice.summary, "Answers recorded · 2 questions");
  assert.deepEqual(
    notice.answers.map((answer) => [answer.id, answer.labels, answer.text]),
    [
      ["layout", ["Split layout"], ""],
      ["notes", [], "Keep it compact"],
    ],
  );
});
test("a replaced drawing raises the revision of the row already shown", () => {
  let revision = 1;
  const builder = new TranscriptBuilder(undefined, (id) =>
    id === diagramId ? revision : undefined,
  );
  for (const entry of conversation()) builder.append(entry);
  const before = builder.build().messages.find((message) => message.id === "m-12");
  assert.equal(before?.parts?.[0]?.kind === "diagram" ? before.parts[0].diagram.revision : 0, 1);
  revision = 2;
  assert.equal(builder.refreshDiagrams(), true);
  const after = builder.build().messages.find((message) => message.id === "m-12");
  assert.equal(after?.parts?.[0]?.kind === "diagram" ? after.parts[0].diagram.revision : 0, 2);
  assert.equal(builder.refreshDiagrams(), false);
});
test("a reset hides everything the transcript showed before it", () => {
  const transcript = buildTranscript([
    { id: 1, kind: UserEntry.kind, model: [{ role: "user", content: "gone", timestamp: 1 }] },
    { id: 2, kind: ResetEntry.kind, model: [{ role: "system", content: "", timestamp: 2 }] },
    { id: 3, kind: UserEntry.kind, model: [{ role: "user", content: "kept", timestamp: 3 }] },
  ] as unknown as EntryRecord[]);
  assert.equal(
    transcript.messages.some((message) => message.text === "gone"),
    false,
  );
  assert.equal(
    transcript.messages.some((message) => message.text === "kept"),
    true,
  );
  assert.equal(
    transcript.messages.some((message) => message.kind === "session-reset"),
    true,
  );
});
