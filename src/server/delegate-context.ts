import type { Message } from "@earendil-works/pi-ai";
import type { ContextView, EntryDraft, EntryRecord } from "@earendil-works/pi-durable";

export interface DelegateSeed {
  readonly drafts: readonly EntryDraft[];
  readonly entries: number;
  readonly characters: number;
  readonly messages: number;
  readonly forkable: boolean;
  readonly reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function holdsUserMessage(messages: readonly Message[]): boolean {
  return messages.some((message) => message.role === "user");
}

function cutIndex(view: ContextView): number | undefined {
  for (let index = view.entries.length - 1; index >= 0; index--) {
    if (holdsUserMessage(view.contributions[index] ?? [])) return index;
  }
  return undefined;
}

export function forkPoint(view: ContextView): EntryRecord | undefined {
  const index = cutIndex(view);
  return index === undefined ? undefined : view.entries[index];
}

function toolCallIds(message: Message): string[] {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  const ids: string[] = [];
  for (const part of message.content) {
    if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string") {
      ids.push(part.id);
    }
  }
  return ids;
}

function withoutDanglingToolCalls(messages: readonly Message[]): Message[] {
  const results = new Set<string>();
  for (const message of messages) {
    if (message.role === "toolResult") results.add(message.toolCallId);
  }
  return messages.filter((message) => {
    const calls = toolCallIds(message);
    return calls.every((id) => results.has(id));
  });
}

function inheritedRawMessages(view: ContextView): Message[] {
  const index = cutIndex(view);
  if (index === undefined) return [];
  const messages: Message[] = [];
  for (let cursor = 0; cursor <= index; cursor++) {
    messages.push(...(view.contributions[cursor] ?? []));
  }
  return messages;
}

function inheritedMessages(view: ContextView): Message[] {
  return withoutDanglingToolCalls(inheritedRawMessages(view));
}

export function inheritedMessageCount(view: ContextView): number {
  return inheritedMessages(view).length;
}

export function inheritedRawMessageCount(view: ContextView): number {
  return inheritedRawMessages(view).length;
}

export function inheritedCharacterCount(view: ContextView): number {
  return inheritedMessages(view).reduce((sum, message) => sum + JSON.stringify(message).length, 0);
}

export function seedDrafts(view: ContextView): EntryDraft[] {
  const index = cutIndex(view);
  if (index === undefined) return [];
  const inherited = new Set(inheritedMessages(view));
  const drafts: EntryDraft[] = [];
  for (let cursor = 0; cursor <= index; cursor++) {
    const original = view.contributions[cursor] ?? [];
    const contribution = original.filter((message) => inherited.has(message));
    const entry = view.entries[cursor];
    if (entry === undefined) continue;
    if (original.length > 0 && contribution.length === 0) continue;
    drafts.push({
      kind: entry.kind,
      ...(contribution.length === 0 ? {} : { model: contribution }),
    });
  }
  return drafts;
}

export function inheritedSeed(view: ContextView): DelegateSeed {
  const cut = forkPoint(view);
  if (cut === undefined) {
    return {
      drafts: [],
      entries: 0,
      characters: 0,
      messages: 0,
      forkable: true,
      reason: "The chat has no operator message to inherit.",
    };
  }
  const drafts = seedDrafts(view);
  const messages = inheritedMessageCount(view);
  const forkable = messages === inheritedRawMessageCount(view);
  return {
    drafts,
    entries: drafts.length,
    characters: inheritedCharacterCount(view),
    messages,
    forkable,
    ...(forkable
      ? {}
      : { reason: "The seed dropped a dangling tool call, so the parent prefix cannot match." }),
  };
}
