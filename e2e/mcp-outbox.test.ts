import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ChatService,
  mcpDeliveryTexts,
  mcpEventEnvelope,
  mcpEventText,
} from "../src/server/chat-service.js";
import { DurableExtensionShim } from "../src/server/durable-extensions.js";
import { McpEventFeed } from "../src/server/mcp-events.js";
import { OutageQuiet } from "../src/server/mcp-outage-quiet.js";
import {
  MAX_SEEN_PER_STABLE_ID,
  type McpDelivery,
  McpIntake,
  McpOutbox,
  mergeDeliveryTexts,
} from "../src/server/mcp-outbox.js";
import { deliverPlanReviewNotice } from "../src/server/task-agent.js";
import { MCP_EVENTS_HEAD, MCP_STATUS_HEAD, scribeReviewTopic } from "../src/shared/notices.js";
import type { Task } from "../src/shared/types.js";

const event = (id: string) => ({
  server: "hub",
  subscription_id: "s1",
  event: {
    eventId: id,
    name: "hub",
    timestamp: "2020-01-01T00:00:00.000Z",
    data: { kind: "hub.job", status: "completed" },
  },
});

test("preboot unseen IDs are news; A then [A,B,B] selects exactly B without advancing during selection", () => {
  const feed = new McpEventFeed(undefined, { startedAt: Date.now() });
  const a = event("A");
  const b = event("B");
  assert.deepEqual(feed.novelEvents([a]), [a]);
  assert.deepEqual(feed.novelEvents([a]), [a]);
  feed.ingest({ customType: "mcp-events", details: { events: [a] } });
  // Ingest only observes; the chip commit is what removes an id from novelty.
  feed.markDelivered([a]);
  assert.deepEqual(feed.novelEvents([a, b, b]), [b]);
  const text = mcpEventText({ head: MCP_EVENTS_HEAD, items: [], dropped: 0 }, [b]);
  assert.deepEqual(mcpEventEnvelope(text)?.items, [b]);
});

test("failed delivery survives restart with the same id, and completed IDs survive registry lag", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  let attempted!: McpDelivery;
  const first = new McpOutbox(path, async (item) => {
    attempted = item;
    throw new Error("injected submission failure");
  });
  await first.load();
  await first.enqueue("news", ["stable/A"]);
  first.start();
  // close waits for the in-flight attempt without discarding its durable record.
  await new Promise((resolve) => setTimeout(resolve, 25));
  await first.close();
  assert.equal(JSON.parse(await readFile(path, "utf8")).pending.length, 1);
  const delivered: McpDelivery[] = [];
  const second = new McpOutbox(path, async (item) => {
    delivered.push(item);
  });
  await second.load();
  assert.equal(second.has("stable/A"), true);
  second.start();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await second.close();
  assert.equal(delivered[0]?.id, attempted.id);
  assert.equal(JSON.parse(await readFile(path, "utf8")).pending.length, 0);
  const third = new McpOutbox(path, async () => {});
  await third.load();
  assert.equal(third.has("stable/A"), true);
  await third.close();
});

test("MCP retries use a stable durable request key and notice identity", async () => {
  const calls: unknown[] = [];
  const fake = {
    submit: async (...args: unknown[]) => {
      calls.push(args);
    },
  };
  const item = { id: "delivery-1", text: "news", at: "2026-01-01T00:00:00Z" };
  await ChatService.prototype.submitMcpDelivery.call(fake as unknown as ChatService, item);
  await ChatService.prototype.submitMcpDelivery.call(fake as unknown as ChatService, item);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(
    (calls[0] as unknown[])[2] && ((calls[0] as unknown[])[2] as { requestId: string }).requestId,
    "mcp-delivery:delivery-1",
  );
});

test("boot-time events and the provider's replay-truncation warning reach the sink", async () => {
  const shim = new DurableExtensionShim();
  const texts: string[] = [];
  shim.on("session_start", (_event, context) => {
    context.ui.notify("hub: replay is truncated for hub; some events are unavailable.", "warning");
  });
  shim.sendMessage({ customType: "mcp-events", content: "early event" });
  await shim.dispatch("session_start");
  shim.setMessageSink((text) => {
    texts.push(text);
  });
  assert.equal(texts[0], "early event");
  assert.equal(
    texts[1],
    `${MCP_STATUS_HEAD}\nhub: replay is truncated for hub; some events are unavailable.`,
  );
});

test("heartbeat, status and list metadata cannot skip past accepted push events", () => {
  const feed = new McpEventFeed();
  const subscription = { id: "s1", server: "hub", name: "hub", status: "active", cursor: "start" };
  feed.ingest({
    customType: "mcp-events-tool",
    details: { args: { action: "subscribe" }, result: { subscription } },
  });
  const a = event("A");
  feed.ingest({
    customType: "mcp-events",
    details: { events: [{ ...a, event: { ...a.event, cursor: "accepted-A" } }] },
  });
  feed.ingest({
    customType: "mcp-events-traffic",
    details: { subscription_id: "s1", cursor: "unseen-tail" },
  });
  feed.ingest({
    customType: "mcp-events-status",
    details: { subscriptions: [{ ...subscription, cursor: "unseen-tail" }] },
  });
  feed.ingest({
    customType: "mcp-events-tool",
    details: {
      args: { action: "list" },
      result: { subscriptions: [{ ...subscription, cursor: "unseen-tail" }] },
    },
  });
  assert.equal(feed.state.subscriptions[0]?.cursor, "accepted-A");
});

test("idle replay bursts form one bounded delivery; busy bursts preserve per-event queue IDs", () => {
  const envelope = {
    head: MCP_EVENTS_HEAD,
    items: Array.from({ length: 22 }, (_, i) => event(String(i))),
    dropped: 0,
  };
  assert.equal(mcpDeliveryTexts(envelope, false).length, 1);
  assert.equal(mcpDeliveryTexts(envelope, true).length, 22);
  assert.equal(mcpEventEnvelope(mcpDeliveryTexts(envelope, false)[0] ?? "")?.items.length, 22);
});

test("an over-cap merge keeps the split contract, its order and one carry summary per part", () => {
  const events = Array.from({ length: 5 }, (_, index) => ({
    ...event(`huge-${index + 1}`),
    event: {
      ...event(`huge-${index + 1}`).event,
      data: { kind: "stub-huge.event", text: "x".repeat(7_000) },
    },
  }));
  const texts = mergeDeliveryTexts(
    events.map((item) =>
      mcpEventText({ head: MCP_EVENTS_HEAD, items: [item], dropped: 0 }, [item]),
    ),
  );
  assert.ok(texts.length >= 3, `expected several bounded parts, got ${texts.length}`);

  let carried = 0;
  const ids: string[] = [];
  for (const text of texts) {
    const summary = /carries (\d+) of (\d+) merged events; (\d+) remain\./.exec(text);
    assert.ok(summary !== null, "every part names what it carries and what remains");
    const count = Number(summary[1]);
    assert.equal(Number(summary[2]), events.length);
    assert.equal(Number(summary[3]), events.length - (carried + count));
    carried += count;
    const envelope = mcpEventEnvelope(text);
    assert.equal(envelope?.items.length, count);
    ids.push(
      ...(envelope?.items ?? []).map(
        (item) => (item as { event: { eventId: string } }).event.eventId,
      ),
    );
  }
  assert.equal(carried, events.length);
  assert.deepEqual(
    ids,
    events.map((item) => item.event.eventId),
  );
  assert.equal(new Set(ids).size, ids.length);
});

test("an over-cap merge drains every part in order under one logical delivery id", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-parts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const events = Array.from({ length: 5 }, (_, index) => ({
    ...event(`parts-${index + 1}`),
    event: {
      ...event(`parts-${index + 1}`).event,
      data: { kind: "stub-huge.event", text: "x".repeat(7_000) },
    },
  }));
  const delivered: McpDelivery[] = [];
  const outbox = new McpOutbox(path, async (item) => {
    delivered.push(item);
  });
  await outbox.load();
  await outbox.enqueueMany(
    events.map((item) =>
      mcpEventText({ head: MCP_EVENTS_HEAD, items: [item], dropped: 0 }, [item]),
    ),
    events.map((item) => item.event.eventId),
  );
  outbox.start();
  for (let attempt = 0; attempt < 200 && delivered.length < 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();

  assert.ok(delivered.length >= 3, `expected several parts, got ${delivered.length}`);
  const logicalIds = new Set(delivered.map((item) => item.id.replace(/:part:\d+$/, "")));
  assert.equal(logicalIds.size, 1, "every part names the same logical delivery");
  assert.deepEqual(
    delivered.map((item) => /:part:(\d+)$/.exec(item.id)?.[1]),
    delivered.map((_, index) => String(index)),
    "parts are submitted in order",
  );
  let carried = 0;
  const ids: string[] = [];
  for (const item of delivered) {
    const summary = /carries (\d+) of (\d+) merged events; (\d+) remain\./.exec(item.text);
    assert.ok(summary !== null, "each part carries its own remainder summary");
    const count = Number(summary[1]);
    assert.equal(Number(summary[2]), events.length);
    assert.equal(Number(summary[3]), events.length - (carried + count));
    carried += count;
    const envelope = mcpEventEnvelope(item.text);
    assert.equal(envelope?.items.length, count);
    ids.push(
      ...(envelope?.items ?? []).map(
        (eventItem) => (eventItem as { event: { eventId: string } }).event.eventId,
      ),
    );
  }
  assert.equal(carried, events.length);
  assert.deepEqual(
    ids,
    events.map((item) => item.event.eventId),
  );
  assert.equal(JSON.parse(await readFile(path, "utf8")).pending.length, 0);
});

test("a failed removal after the last part never re-submits an earlier part", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-parts-removal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const temp = `${path}.tmp`;
  const events = Array.from({ length: 5 }, (_, index) => ({
    ...event(`parts-removal-${index + 1}`),
    event: {
      ...event(`parts-removal-${index + 1}`).event,
      data: { kind: "stub-huge.event", text: "x".repeat(7_000) },
    },
  }));
  const delivered: string[] = [];
  const outbox = new McpOutbox(
    path,
    async (item) => {
      delivered.push(item.id);
      if (/; 0 remain\./.test(item.text)) await mkdir(temp);
    },
    10,
  );
  await outbox.load();
  await outbox.enqueueMany(
    events.map((item) =>
      mcpEventText({ head: MCP_EVENTS_HEAD, items: [item], dropped: 0 }, [item]),
    ),
  );
  outbox.start();
  for (let attempt = 0; attempt < 200 && delivered.length < 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const submitted = [...delivered];
  // Let the removal retry run while the temp path is still a directory.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(delivered, submitted, "a failed removal never replays a submitted part");
  assert.equal(new Set(delivered).size, delivered.length);

  await rm(temp, { recursive: true, force: true });
  outbox.start();
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const pending = JSON.parse(await readFile(path, "utf8")) as { pending: McpDelivery[] };
    if (pending.pending.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();
  assert.deepEqual(delivered, submitted, "the removal retry only removes the delivered item");
});

test("a persistence failure blocks later cursor acknowledgments until retry succeeds", async () => {
  const intake = new McpIntake(1);
  const acknowledged: string[] = [];
  let attempts = 0;
  intake.enqueue(async () => {
    if (++attempts === 1) throw new Error("injected disk failure");
    acknowledged.push("A");
  });
  intake.enqueue(async () => {
    acknowledged.push("B");
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await intake.close();
  assert.deepEqual(acknowledged, ["A", "B"]);
  assert.equal(attempts, 2);
});

test("a busy burst drains as one delivery, with nothing left novel", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-busy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const feed = new McpEventFeed();
  feed.ingest({
    customType: "mcp-events-tool",
    details: {
      args: { action: "subscribe" },
      result: { subscription: { id: "s1", server: "hub", name: "hub", status: "active" } },
    },
  });
  const items = Array.from({ length: 5 }, (_, index) => event(`busy-${index}`));
  const delivered: McpDelivery[] = [];
  const outbox = new McpOutbox(join(dir, "outbox.json"), async (item) => {
    delivered.push(item);
    const envelope = mcpEventEnvelope(item.text);
    if (envelope !== null) feed.markDelivered(envelope.items);
  });
  await outbox.load();

  const novel = feed.novelEvents(items);
  assert.equal(novel.length, items.length);
  const texts = mcpDeliveryTexts({ head: MCP_EVENTS_HEAD, items: novel, dropped: 0 }, true);
  assert.equal(texts.length, items.length, "busy events still arrive as separate texts");
  await outbox.enqueueMany(
    texts,
    novel.map((item) => feed.eventKey(item)),
  );
  feed.ingest({ customType: "mcp-events", details: { events: items } });
  outbox.start();

  for (let attempt = 0; attempt < 100 && delivered.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();
  assert.equal(delivered.length, 1, "one drain pass submits the whole burst");
  assert.equal(mcpEventEnvelope(delivered[0]?.text ?? "")?.items.length, items.length);
  assert.deepEqual(feed.novelEvents(items), [], "every committed id leaves the novel set");

  feed.ingest({ customType: "mcp-events", details: { events: items } });
  assert.equal(delivered.length, 1, "duplicates add no chip");
});

test("ten events arriving during one delivery become one new batch", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-fold-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const delivered: McpDelivery[] = [];
  const outbox = new McpOutbox(path, async (item) => {
    delivered.push(item);
    if (delivered.length === 1) {
      started();
      await gate;
    }
  });
  await outbox.load();
  const first = event("first");
  await outbox.enqueue(
    mcpEventText({ head: MCP_EVENTS_HEAD, items: [first], dropped: 0 }, [first]),
  );
  outbox.start();
  await firstStarted;
  assert.equal(delivered.length, 1);

  const burst = Array.from({ length: 10 }, (_, index) => event(`fold-${index}`));
  await outbox.enqueueMany(
    burst.map((item) => mcpEventText({ head: MCP_EVENTS_HEAD, items: [item], dropped: 0 }, [item])),
    burst.map((item) => `fold-${item.event.eventId}`),
  );
  const during = JSON.parse(await readFile(path, "utf8")) as { pending: McpDelivery[] };
  assert.equal(during.pending.length, 2, "one in-flight item and one waiting item");
  assert.equal(mcpEventEnvelope(during.pending[1]?.text ?? "")?.items.length, 10);

  release();
  for (let attempt = 0; attempt < 100 && delivered.length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();
  assert.equal(delivered.length, 2, "the burst is one delivery after the in-flight one");
  const envelope = mcpEventEnvelope(delivered[1]?.text ?? "");
  assert.deepEqual(
    envelope?.items.map((item) => (item as { event: { eventId: string } }).event.eventId),
    burst.map((item) => item.event.eventId),
  );
  assert.equal(JSON.parse(await readFile(path, "utf8")).pending.length, 0);
});

test("an enqueue racing the start of a restored delivery is not lost", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-race-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const first = event("restored-a");
  const second = event("racing-b");
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      pending: [
        {
          id: "delivery-a",
          text: mcpEventText({ head: MCP_EVENTS_HEAD, items: [first], dropped: 0 }, [first]),
          at: "2026-01-01T00:00:00.000Z",
        },
      ],
      seen: [],
    }),
  );
  const delivered: McpDelivery[] = [];
  const outbox = new McpOutbox(path, async (item) => {
    delivered.push(item);
  });
  await outbox.load();
  outbox.start();
  // The drain yields before it takes the restored item. This enqueue must not
  // be folded into the request id whose old text is already being delivered.
  await outbox.enqueue(
    mcpEventText({ head: MCP_EVENTS_HEAD, items: [second], dropped: 0 }, [second]),
    ["racing-b"],
  );
  for (let attempt = 0; attempt < 100 && delivered.length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();
  assert.equal(delivered.length, 2);
  const ids = delivered.map(
    (item) =>
      (mcpEventEnvelope(item.text)?.items[0] as { event: { eventId: string } } | undefined)?.event
        .eventId,
  );
  assert.deepEqual(ids, ["restored-a", "racing-b"]);
  assert.equal(JSON.parse(await readFile(path, "utf8")).pending.length, 0);
});

test("restoring two pending items keeps a distinct request id for the tail", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-restore-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const first = event("durable-a");
  const second = event("undelivered-b");
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      pending: [
        {
          id: "delivery-a",
          text: mcpEventText({ head: MCP_EVENTS_HEAD, items: [first], dropped: 0 }, [first]),
          at: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "delivery-b",
          text: mcpEventText({ head: MCP_EVENTS_HEAD, items: [second], dropped: 0 }, [second]),
          at: "2026-01-01T00:00:01.000Z",
        },
      ],
      seen: [],
    }),
  );
  const delivered: McpDelivery[] = [];
  const outbox = new McpOutbox(path, async (item) => {
    delivered.push(item);
    // The first request may already be durable; replaying its id is a no-op.
    // The tail must still arrive under a fresh id rather than A's.
  });
  await outbox.load();
  outbox.start();
  for (let attempt = 0; attempt < 100 && delivered.length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0]?.id, "delivery-a");
  assert.equal(delivered[1]?.id, "delivery-b");
  assert.equal(mcpEventEnvelope(delivered[0]?.text ?? "")?.items.length, 1);
  assert.deepEqual(
    (
      mcpEventEnvelope(delivered[1]?.text ?? "")?.items[0] as
        | { event: { eventId: string } }
        | undefined
    )?.event.eventId,
    "undelivered-b",
    "the tail carries only the event it restored",
  );
});

test("a failed removal write never folds a new event into the delivered id", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-removal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const temp = `${path}.tmp`;
  const first = event("delivered-a");
  const second = event("after-removal-b");
  const delivered: McpDelivery[] = [];
  const outbox = new McpOutbox(path, async (item) => {
    delivered.push(item);
    if (delivered.length === 1) {
      // The submission succeeds; the following removal write fails because
      // the temp path is now a directory.
      await mkdir(temp);
    }
  });
  await outbox.load();
  await outbox.enqueue(
    mcpEventText({ head: MCP_EVENTS_HEAD, items: [first], dropped: 0 }, [first]),
    ["delivered-a"],
  );
  outbox.start();
  for (let attempt = 0; attempt < 100 && delivered.length < 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Let the successful delivery reach its failed removal write.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const failed = JSON.parse(await readFile(path, "utf8")) as { pending: McpDelivery[] };
  assert.equal(failed.pending.length, 1, "the delivered item remains for its removal retry");
  assert.equal(failed.pending[0]?.id, delivered[0]?.id);
  assert.equal(
    mcpEventEnvelope(failed.pending[0]?.text ?? "")?.items.length,
    1,
    "the first item was not merged before the new event arrived",
  );

  await rm(temp, { recursive: true, force: true });
  await outbox.enqueue(
    mcpEventText({ head: MCP_EVENTS_HEAD, items: [second], dropped: 0 }, [second]),
    ["after-removal-b"],
  );
  outbox.start();
  for (let attempt = 0; attempt < 100 && delivered.length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();
  assert.equal(delivered.length, 2, "the retry removes the old item, then delivers the new one");
  assert.notEqual(delivered[1]?.id, delivered[0]?.id);
  assert.deepEqual(
    delivered.map(
      (item) =>
        (mcpEventEnvelope(item.text)?.items[0] as { event: { eventId: string } } | undefined)?.event
          .eventId,
    ),
    ["delivered-a", "after-removal-b"],
  );
  assert.equal(JSON.parse(await readFile(path, "utf8")).pending.length, 0);
});

test("a status notice waits beside an event batch without corrupting it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-status-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const status = `${MCP_STATUS_HEAD}\n${JSON.stringify({
    subscriptions: [{ id: "s1", server: "hub", name: "hub", status: "reconnecting" }],
    dropped_statuses: 0,
  })}`;
  const delivered: McpDelivery[] = [];
  const outbox = new McpOutbox(join(dir, "outbox.json"), async (item) => {
    delivered.push(item);
  });
  await outbox.load();
  const item = event("status-mix");
  await outbox.enqueue(mcpEventText({ head: MCP_EVENTS_HEAD, items: [item], dropped: 0 }, [item]), [
    JSON.stringify(["hub/hub", "status-mix"]),
  ]);
  await outbox.enqueue(status);
  outbox.start();
  for (let attempt = 0; attempt < 100 && delivered.length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();
  assert.equal(delivered.length, 2);
  const eventDelivery = delivered.find((entry) => mcpEventEnvelope(entry.text) !== null);
  assert.ok(eventDelivery !== undefined, "the event text still parses as an envelope");
  assert.equal(mcpEventEnvelope(eventDelivery.text)?.items.length, 1);
  assert.ok(delivered.some((entry) => entry.text.startsWith(MCP_STATUS_HEAD)));
});

test("outbox delivery keeps the recovery the intake already accepted", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-recovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 1_000;
  const now = () => clock;
  const feed = new McpEventFeed(undefined, {
    now,
    outageQuiet: new OutageQuiet(now, 1_000),
  });
  feed.ingest({
    customType: "mcp-events-tool",
    details: {
      args: { action: "subscribe" },
      result: { subscription: { id: "b-live", server: "hub", name: "hub", status: "active" } },
    },
  });
  const submitted: string[] = [];
  const fake = {
    eventFeed: feed,
    submit: async (text: string) => {
      submitted.push(text);
    },
  };
  const outbox = new McpOutbox(join(dir, "outbox.json"), async (item) => {
    await ChatService.prototype.submitMcpDelivery.call(fake as unknown as ChatService, item);
  });
  await outbox.load();
  const queued: Promise<void>[] = [];
  const shim = new DurableExtensionShim();
  shim.setObserver((notice) => {
    feed.ingest(notice);
  });
  shim.setMessageSink((text, options) => {
    const gate = feed.filterStatusNotice(text, options.details, options.customType);
    if (gate.mode === "deliver") queued.push(outbox.enqueue(gate.text));
  });
  const notice = (status: string) => ({
    customType: "mcp-events-status",
    content: `${MCP_STATUS_HEAD}\n${JSON.stringify({
      subscriptions: [{ id: "b-live", server: "hub", name: "hub", status }],
    })}`,
    details: { subscriptions: [{ id: "b-live", server: "hub", name: "hub", status }] },
  });
  const waitFor = async (check: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !check(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(check());
  };

  try {
    shim.sendMessage(notice("reconnecting"));
    await Promise.all(queued.splice(0));
    assert.equal(queued.length, 0, "a chip never enters the durable outbox");
    assert.equal(submitted.length, 0, "and it never starts a turn");

    // The window expires with the row still down: now the intake accepts.
    clock += 1_000;
    shim.sendMessage(notice("reconnecting"));
    await Promise.all(queued.splice(0));
    outbox.start();
    await waitFor(() => submitted.length === 1);

    shim.sendMessage(notice("active"));
    await Promise.all(queued.splice(0));
    outbox.start();
    await waitFor(() => submitted.length === 2);

    // The intake still drops a repeated healthy status after the recovery.
    shim.sendMessage(notice("active"));
    assert.equal(queued.length, 0);
  } finally {
    await outbox.close();
  }

  assert.match(submitted[0] ?? "", /reconnecting/);
  assert.match(submitted[1] ?? "", /active/);
});

test("a scribe review batch keeps its topic, intent and pages through delivery text", () => {
  const review = (eventId: string, page: number) => ({
    server: "scribe",
    subscription_id: "scribe/review",
    event: {
      eventId,
      name: "review.annotation",
      timestamp: "2020-01-01T00:00:00.000Z",
      data: {
        topic_id: "t_route",
        revision: 2,
        intent: "implement",
        pages: [{ page, heading: "Requirements", crop_url: `https://x/${page}.png` }],
      },
    },
  });
  const items = [review("r1", 3), review("r2", 4)];
  const envelope = { head: MCP_EVENTS_HEAD, items, dropped: 0 };
  const text = mcpEventText(envelope, items);
  assert.equal(scribeReviewTopic(text), "t_route");
  assert.match(text, /"intent":"implement"/);
  assert.match(text, /"pages":\[\{"page":3/);
  assert.deepEqual(mcpDeliveryTexts(envelope, true).map(scribeReviewTopic), ["t_route", "t_route"]);
});

test("the outbox routes scribe reviews to the claiming plan, delivers a duplicate once and leaves fallback exact", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-scribe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const claim = (id: string, body: string): Task =>
    ({
      id,
      title: id,
      status: "open",
      parentId: null,
      blockedBy: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      completedAt: null,
      completion: null,
      body,
    }) as Task;
  const tasks = [claim("live", "topic_id=t_route"), claim("closed", "topic_id=t_closed")];
  const reviews = (eventId: string, intent: string, topic: string, page = 3) =>
    `${MCP_EVENTS_HEAD}\n${JSON.stringify({
      events: [
        {
          server: "scribe",
          subscription_id: "scribe/review",
          event: {
            eventId,
            name: "review.annotation",
            timestamp: "2020-01-01T00:00:00.000Z",
            data: {
              topic_id: topic,
              revision: 2,
              intent,
              pages: [{ page, heading: "Requirements", crop_url: `https://x/${page}.png` }],
            },
          },
        },
      ],
    })}`;
  const plan: Array<{ taskId: string; text: string }> = [];
  const main: McpDelivery[] = [];
  const outbox = new McpOutbox(join(dir, "outbox.json"), async (item) => {
    const routed = await deliverPlanReviewNotice(item, tasks, async (taskId, text) => {
      if (taskId !== "live") return false;
      plan.push({ taskId, text });
      return true;
    });
    if (!routed) main.push(item);
  });
  await outbox.load();
  const waitFor = async (check: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !check(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(check());
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  try {
    const revise = reviews("r1", "revise", "t_route");
    await outbox.enqueueMany([revise, revise]);
    outbox.start();
    await waitFor(() => plan.length === 1);
    await settle();
    assert.equal(plan.length, 1, "a duplicate event id is delivered once");

    const implement = reviews("r2", "implement", "t_route", 4);
    await outbox.enqueue(implement);
    outbox.start();
    await waitFor(() => plan.length === 2);
    await settle();

    const missing = reviews("r3", "revise", "t_missing");
    await outbox.enqueue(missing);
    outbox.start();
    await waitFor(() => main.length === 1);
    await settle();

    const closed = reviews("r4", "implement", "t_closed");
    await outbox.enqueue(closed);
    outbox.start();
    await waitFor(() => main.length === 2);
    await settle();

    assert.deepEqual(
      plan.map((item) => [item.taskId, scribeReviewTopic(item.text)]),
      [
        ["live", "t_route"],
        ["live", "t_route"],
      ],
    );
    assert.match(plan[0]?.text ?? "", /"intent":"revise"/);
    assert.match(plan[1]?.text ?? "", /"intent":"implement"/);
    assert.match(plan[1]?.text ?? "", /"pages":\[\{"page":4/);
    assert.equal(main[0]?.text, missing, "no claiming task falls back with the exact item");
    assert.equal(main[1]?.text, closed, "no live plan session falls back with the exact item");
  } finally {
    await outbox.close();
  }
});

test("a duplicate event id in one waiting batch appears once", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-dedupe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const delivered: McpDelivery[] = [];
  const outbox = new McpOutbox(join(dir, "outbox.json"), async (item) => {
    delivered.push(item);
  });
  await outbox.load();
  const twice = event("same");
  const text = mcpEventText({ head: MCP_EVENTS_HEAD, items: [twice], dropped: 0 }, [twice]);
  await outbox.enqueueMany([text, text], ["same"]);
  outbox.start();
  for (let attempt = 0; attempt < 100 && delivered.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();
  assert.equal(delivered.length, 1);
  assert.equal(mcpEventEnvelope(delivered[0]?.text ?? "")?.items.length, 1);
});

test("a burst above the bound keeps the newest events and reports the drop", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-bound-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const delivered: McpDelivery[] = [];
  const outbox = new McpOutbox(path, async (item) => {
    delivered.push(item);
  });
  await outbox.load();
  const burst = Array.from({ length: 60 }, (_, index) => event(`bound-${index}`));
  await outbox.enqueueMany(
    burst.map((item) => mcpEventText({ head: MCP_EVENTS_HEAD, items: [item], dropped: 0 }, [item])),
  );
  outbox.start();
  for (let attempt = 0; attempt < 100 && delivered.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await outbox.close();
  assert.equal(delivered.length, 1);
  const envelope = mcpEventEnvelope(delivered[0]?.text ?? "");
  assert.equal(envelope?.items.length, 50);
  assert.equal(envelope?.dropped, 10);
  assert.match(delivered[0]?.text ?? "", /10 older events dropped from this batch\./);
  assert.deepEqual(
    envelope?.items.map((item) => (item as { event: { eventId: string } }).event.eventId),
    burst.slice(10).map((item) => item.event.eventId),
  );
  assert.equal(JSON.parse(await readFile(path, "utf8")).pending.length, 0);
});

test("a failed notice submission leaves ids novel, and the retry commits the chip", async () => {
  const item = event("retry-1");
  const text = mcpEventText({ head: MCP_EVENTS_HEAD, items: [item], dropped: 0 }, [item]);
  const marked: unknown[] = [];
  let attempts = 0;
  const fake = {
    eventFeed: { markDelivered: (items: readonly unknown[]) => marked.push(...items) },
    submit: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("injected submission failure");
    },
  };
  const delivery = { id: "delivery-retry", text, at: "2026-01-01T00:00:00Z" };
  await assert.rejects(
    ChatService.prototype.submitMcpDelivery.call(fake as unknown as ChatService, delivery),
  );
  assert.equal(marked.length, 0, "a failed submission cannot remove an id from novelty");
  await ChatService.prototype.submitMcpDelivery.call(fake as unknown as ChatService, delivery);
  assert.deepEqual(marked, [item], "the successful retry commits the chip");
});

test("seen keeps the newest 500 keys for one stable id and persists the trim", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-seen-bound-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const outbox = new McpOutbox(path, async () => {});
  await outbox.load();
  const keys = Array.from({ length: 600 }, (_, index) =>
    JSON.stringify(["hub/hub", "daemon-a", `hub:${index + 1}`]),
  );
  await outbox.enqueueMany([], keys);
  assert.equal(outbox.has(keys[0] ?? ""), false, "the oldest key was trimmed");
  assert.equal(outbox.has(keys.at(-1) ?? ""), true, "the newest key survives");
  const saved = JSON.parse(await readFile(path, "utf8")) as { seen: string[] };
  assert.equal(saved.seen.length, MAX_SEEN_PER_STABLE_ID);
  assert.equal(saved.seen[0], keys[100], "the trim keeps the newest window");
  await outbox.close();
});

test("a generation change clears that stable id's seen and pending entries only", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-generation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const outbox = new McpOutbox(path, async () => {});
  await outbox.load();
  const oldKey = JSON.stringify(["hub/a", "daemon-a", "hub:1"]);
  const siblingKey = JSON.stringify(["hub/b", "daemon-a", "hub:1"]);
  const oldItem = event("generation-old");
  const siblingItem = { ...event("generation-sibling"), event: { ...event("x").event, name: "b" } };
  await outbox.enqueueMany(
    [
      mcpEventText({ head: MCP_EVENTS_HEAD, items: [oldItem], dropped: 0 }, [oldItem]),
      mcpEventText({ head: MCP_EVENTS_HEAD, items: [siblingItem], dropped: 0 }, [siblingItem]),
    ],
    [oldKey, siblingKey],
  );
  assert.equal(outbox.has(oldKey), true);
  assert.equal(outbox.has(siblingKey), true);

  await outbox.forgetStable("hub/a");
  assert.equal(outbox.has(oldKey), false);
  assert.equal(outbox.has(siblingKey), true, "another stable id keeps its key");
  const saved = JSON.parse(await readFile(path, "utf8")) as {
    pending: McpDelivery[];
    seen: string[];
  };
  assert.equal(saved.seen.includes(oldKey), false);
  assert.equal(saved.seen.includes(siblingKey), true);
  assert.equal(saved.pending.length, 1, "only the old generation's pending batch was dropped");
  assert.deepEqual(mcpEventEnvelope(saved.pending[0]?.text ?? "")?.items[0], siblingItem);
  await outbox.close();
});

test("a generation change removes a forgotten event from later split text parts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-generation-split-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const a = event("a:1");
  const b = event("b:1");
  const firstText = mcpEventText({ head: MCP_EVENTS_HEAD, items: [a], dropped: 0 }, [a]);
  const secondText = mcpEventText({ head: MCP_EVENTS_HEAD, items: [b], dropped: 0 }, [b]);
  const aKey = JSON.stringify(["hub/a", "daemon-a", "a:1"]);
  const bKey = JSON.stringify(["hub/b", "daemon-a", "b:1"]);
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      pending: [
        {
          id: "delivery-split",
          text: firstText,
          texts: [firstText, secondText],
          at: "2026-01-01T00:00:00.000Z",
          keys: [aKey, bKey],
        },
      ],
      seen: [aKey, bKey],
    }),
  );
  const outbox = new McpOutbox(path, async () => {});
  await outbox.load();
  await outbox.forgetStable("hub/b");
  const saved = JSON.parse(await readFile(path, "utf8")) as {
    pending: McpDelivery[];
    seen: string[];
  };
  assert.equal(saved.pending.length, 1);
  const pending = saved.pending[0];
  assert.ok(pending !== undefined);
  assert.equal(pending.texts, undefined, "the two-part delivery collapsed to one text");
  assert.deepEqual(
    mcpEventEnvelope(pending.text)?.items.map(
      (item) => (item as { event: { eventId: string } }).event.eventId,
    ),
    ["a:1"],
    "the forgotten event was only in texts[1]",
  );
  assert.doesNotMatch(JSON.stringify(pending), /b:1/);
  assert.deepEqual(pending.keys, [aKey]);
  assert.deepEqual(saved.seen, [aKey]);
  await outbox.close();
});

test("a generation change keeps a sibling whose event was merged by id", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-generation-merged-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const outbox = new McpOutbox(path, async () => {});
  await outbox.load();
  const shared = event("hub:1");
  const aKey = JSON.stringify(["hub/a", "daemon-a", "hub:1"]);
  const bKey = JSON.stringify(["hub/b", "daemon-a", "hub:1"]);
  await outbox.enqueueMany(
    [
      mcpEventText({ head: MCP_EVENTS_HEAD, items: [shared], dropped: 0 }, [shared]),
      mcpEventText({ head: MCP_EVENTS_HEAD, items: [shared], dropped: 0 }, [shared]),
    ],
    [aKey, bKey],
  );
  const before = JSON.parse(await readFile(path, "utf8")) as { pending: McpDelivery[] };
  assert.equal(mcpEventEnvelope(before.pending[0]?.text ?? "")?.items.length, 1);
  assert.equal(
    before.pending[0]?.keys?.length,
    2,
    "the merge deduped the event but kept both keys",
  );

  await outbox.forgetStable("hub/b");
  const saved = JSON.parse(await readFile(path, "utf8")) as {
    pending: McpDelivery[];
    seen: string[];
  };
  assert.equal(saved.pending.length, 1);
  assert.deepEqual(
    mcpEventEnvelope(saved.pending[0]?.text ?? "")?.items.map(
      (item) => (item as { event: { eventId: string } }).event.eventId,
    ),
    ["hub:1"],
    "the sibling's pending event survives its own key",
  );
  assert.deepEqual(saved.pending[0]?.keys, [aKey]);
  assert.deepEqual(saved.seen, [aKey]);
  await outbox.close();
});

test("merge keeps the same cursor from two generations when items carry one", () => {
  const old = { ...event("hub:7"), generation: "daemon-a" };
  const next = { ...event("hub:7"), generation: "daemon-b" };
  const merged = mergeDeliveryTexts([
    mcpEventText({ head: MCP_EVENTS_HEAD, items: [old], dropped: 0 }, [old]),
    mcpEventText({ head: MCP_EVENTS_HEAD, items: [next], dropped: 0 }, [next]),
  ]);
  assert.equal(merged.length, 1);
  const envelope = mcpEventEnvelope(merged[0] ?? "");
  assert.deepEqual(
    envelope?.items.map((item) => (item as { generation: string }).generation),
    ["daemon-a", "daemon-b"],
    "the outbox merge does not dedupe a renumbered cursor against the old epoch",
  );
});

test("a generation clear never drops a pending status notice", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-outbox-generation-notice-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "outbox.json");
  const status = `${MCP_STATUS_HEAD}\n${JSON.stringify({
    subscriptions: [{ id: "b", server: "hub", name: "b", status: "reconnecting" }],
    dropped_statuses: 0,
  })}`;
  const a = event("hub:9");
  const aKey = JSON.stringify(["hub/a", "daemon-a", "hub:9"]);
  const outbox = new McpOutbox(path, async () => {});
  await outbox.load();
  await outbox.enqueue(status);
  await outbox.enqueueMany(
    [mcpEventText({ head: MCP_EVENTS_HEAD, items: [a], dropped: 0 }, [a])],
    [aKey],
  );
  const before = JSON.parse(await readFile(path, "utf8")) as { pending: McpDelivery[] };
  const notice = before.pending.find((item) => item.text.startsWith(MCP_STATUS_HEAD));
  assert.ok(notice !== undefined);
  assert.equal(notice.keys, undefined, "an event key is not stamped onto a notice row");

  await outbox.forgetStable("hub/a");
  const after = JSON.parse(await readFile(path, "utf8")) as {
    pending: McpDelivery[];
    seen: string[];
  };
  assert.equal(after.pending.length, 1);
  assert.match(after.pending[0]?.text ?? "", /reconnecting/);
  assert.deepEqual(after.seen, []);
  await outbox.close();

  // A row written by the previous code can already carry the event key.
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      pending: [
        { id: "legacy-notice", text: status, at: "2026-01-01T00:00:00.000Z", keys: [aKey] },
      ],
      seen: [aKey],
    }),
  );
  const restored = new McpOutbox(path, async () => {});
  await restored.load();
  await restored.forgetStable("hub/a");
  const legacy = JSON.parse(await readFile(path, "utf8")) as {
    pending: McpDelivery[];
    seen: string[];
  };
  assert.equal(legacy.pending.length, 1, "the non-event delivery survives");
  assert.equal(legacy.pending[0]?.keys, undefined, "only the forgotten key is stripped");
  assert.deepEqual(legacy.seen, []);
  await restored.close();
});
