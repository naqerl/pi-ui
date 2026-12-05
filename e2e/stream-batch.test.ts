import assert from "node:assert/strict";
import { test } from "node:test";
import { frameBatch, reduceDraft, refreshBatch } from "../src/client/stream-batch.js";
import { superviseStream } from "../src/client/stream-supervisor.js";
import { ChatService } from "../src/server/chat-service.js";
import type { StreamTextDelta } from "../src/shared/types.js";

test("a burst paints once in order; snapshots/completion cancel pending paints", () => {
  const scheduled = new Map<number, () => void>();
  let id = 0;
  let paints = 0;
  let draft = "";
  const batch = frameBatch<StreamTextDelta>(
    (items) => {
      paints++;
      draft = reduceDraft(draft, items);
    },
    (run) => {
      scheduled.set(++id, run);
      return id;
    },
    (key) => scheduled.delete(key),
  );
  batch.push({ text: "a" });
  batch.push({ text: "b" });
  batch.push({ text: "", full: "corrected" });
  batch.push({ text: "!" });
  assert.equal(scheduled.size, 1);
  scheduled.get(id)?.();
  assert.equal(draft, "corrected!");
  assert.equal(paints, 1);
  batch.push({ text: " stale" });
  batch.clear();
  assert.equal(scheduled.size, 0);
  assert.equal(draft, "corrected!");
  batch.push({ text: " new" });
  batch.flush();
  assert.equal(draft, "corrected! new");
  assert.equal(paints, 2);
});

test("refresh bursts share a read, with one trailing read for events during the request", async () => {
  let reads = 0;
  let release!: () => void;
  const queue = refreshBatch(async () => {
    reads++;
    if (reads === 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
  }, 1);
  const a = queue.request();
  const b = queue.request();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(reads, 1);
  const c = queue.request();
  const d = queue.request();
  release();
  await Promise.all([a, b, c, d]);
  assert.equal(reads, 2);
  queue.close();
  queue.open();
  await queue.request();
  assert.equal(reads, 3);
  queue.close();
});

test("stream replacements send the prefix once, while reconnect uses authoritative draft sync", () => {
  const frames: Array<{ event: string; data: unknown }> = [];
  const fake = {
    currentText: "a".repeat(10_000),
    currentThinking: "thinking",
    bumpDraft: () => 5,
    hub: { broadcast: (frame: { event: string; data: unknown }) => frames.push(frame) },
  };
  // Exercise the actual server publisher without constructing a provider/session.
  const publisher = ChatService.prototype as unknown as { broadcastText(this: unknown): void };
  publisher.broadcastText.call(fake);
  assert.deepEqual(frames[0]?.data, { text: "", full: fake.currentText, revision: 5 });
  assert.equal(reduceDraft("old", [frames[0]?.data as StreamTextDelta]), fake.currentText);
});

class FakeStream {
  readyState = 0;
  onopen: ((this: EventSource, event: Event) => unknown) | null = null;
  onerror: ((this: EventSource, event: Event) => unknown) | null = null;
  readonly listeners = new Map<string, Set<(event: Event) => void>>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (listener === null) return;
    const registered = this.listeners.get(type) ?? new Set<(event: Event) => void>();
    registered.add((event) => {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    });
    this.listeners.set(type, registered);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (listener === null) return;
    this.listeners.delete(type);
  }

  close(): void {
    this.readyState = 2;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.call(this as unknown as EventSource, new Event("open"));
  }

  fail(): void {
    this.readyState = 2;
    this.onerror?.call(this as unknown as EventSource, new Event("error"));
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener(new Event(type));
  }
}

function stubBrowserGlobals(): { online: () => void; restore: () => void } {
  const online = new Set<() => void>();
  const documentStub = {
    visibilityState: "visible",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const windowStub = {
    addEventListener: (type: string, listener: () => void) => {
      if (type === "online") online.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (type === "online") online.delete(listener);
    },
  };
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "document", { value: documentStub, configurable: true });
  Object.defineProperty(globalThis, "window", { value: windowStub, configurable: true });
  return {
    online: () => {
      for (const listener of online) listener();
    },
    restore: () => {
      if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else Object.defineProperty(globalThis, "document", previousDocument);
      if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else Object.defineProperty(globalThis, "window", previousWindow);
    },
  };
}

test("the stream supervisor reopens a closed source with capped backoff", (t) => {
  const globals = stubBrowserGlobals();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  const sources: FakeStream[] = [];
  const health: boolean[] = [];
  const stream = superviseStream(
    () => {
      const source = new FakeStream();
      sources.push(source);
      return source as unknown as EventSource;
    },
    (healthy) => health.push(healthy),
  );
  t.after(() => {
    stream.close();
    globals.restore();
  });

  sources[0]?.open();
  assert.equal(health.at(-1), true);
  sources[0]?.fail();
  assert.equal(health.at(-1), false);
  assert.equal(sources.length, 1);

  t.mock.timers.tick(999);
  assert.equal(sources.length, 1);
  t.mock.timers.tick(1);
  assert.equal(sources.length, 2);

  sources[1]?.fail();
  t.mock.timers.tick(1_999);
  assert.equal(sources.length, 2);
  t.mock.timers.tick(1);
  assert.equal(sources.length, 3);
});

test("the stream supervisor reopens online at once and replaces a silent stream", (t) => {
  const globals = stubBrowserGlobals();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  const sources: FakeStream[] = [];
  const health: boolean[] = [];
  const stream = superviseStream(
    () => {
      const source = new FakeStream();
      sources.push(source);
      return source as unknown as EventSource;
    },
    (healthy) => health.push(healthy),
  );
  t.after(() => {
    stream.close();
    globals.restore();
  });

  sources[0]?.open();
  sources[0]?.fail();
  globals.online();
  t.mock.timers.tick(0);
  assert.equal(sources.length, 2);
  sources[1]?.open();
  assert.equal(health.at(-1), true);

  t.mock.timers.tick(64_999);
  assert.equal(sources.length, 2);
  t.mock.timers.tick(1);
  t.mock.timers.tick(0);
  assert.equal(sources.length, 3);
  assert.equal(health.at(-1), false);
});
