import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { BotInput, BotPatch } from "./bot-body.js";
import {
  type BotSeed,
  DEFAULT_BOTS,
  isBotToolName,
  JOB_HUNTER_PROMPT,
  JOB_HUNTER_TOOLS,
  LEGACY_JOB_HUNTER_PROMPT,
  LEGACY_JOB_HUNTER_TOOLS,
} from "./bot-defaults.js";
import { BotError, DuplicateBotIdError, UnknownBotError } from "./bot-error.js";

export interface BotDefinition {
  readonly id: string;
  readonly name: string;
  readonly systemPrompt: string;
  readonly tools: readonly string[];
  readonly model?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BotStoreOptions {
  readonly now?: () => Date;
  /** Bots written to a fresh file. Defaults to the shipped Job hunter. */
  readonly seed?: readonly BotSeed[];
  /**
   * Runs after the complete document is on disk and before its rename. Tests use
   * it to fail a write at the last moment and prove the old document survives.
   */
  readonly beforeRename?: () => void | Promise<void>;
}

const BOT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const NAME_MAX = 80;
const PROMPT_MAX = 100_000;
/** The document version this release writes after every migration has run. */
export const STORE_VERSION = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function clone(bot: BotDefinition): BotDefinition {
  return { ...bot, tools: [...bot.tools] };
}

function sameTools(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

/** A document without a usable version is the first released shape. */
function documentVersion(value: unknown): number {
  if (!isRecord(value)) return 1;
  const version = value.version;
  return typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : 1;
}

/**
 * Write a complete JSON document beside its destination, then rename it into
 * place. A reader therefore sees the old document or the new one, never a
 * half-written mix, and a failed write leaves the destination untouched.
 */
export async function writeJsonAtomic(
  path: string,
  text: string,
  options: { beforeRename?: () => void | Promise<void> } = {},
): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, text, "utf8");
    await options.beforeRename?.();
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function normalizeId(value: string): string {
  const id = value.trim().toLowerCase();
  if (!BOT_ID.test(id)) {
    throw new BotError(
      "A bot id must be 1-64 lowercase letters, digits, hyphens or underscores",
      400,
      "invalid-id",
    );
  }
  return id;
}

function normalizeName(value: string): string {
  const name = value.trim();
  if (name.length === 0) throw new BotError("A bot name is required", 400, "invalid-bot");
  if (name.length > NAME_MAX) {
    throw new BotError(`A bot name must be at most ${NAME_MAX} characters`, 400, "invalid-bot");
  }
  return name;
}

function normalizePrompt(value: string): string {
  const prompt = value.trim();
  if (prompt.length === 0) throw new BotError("A system prompt is required", 400, "invalid-bot");
  if (prompt.length > PROMPT_MAX) {
    throw new BotError(
      `A system prompt must be at most ${PROMPT_MAX} characters`,
      400,
      "invalid-bot",
    );
  }
  return prompt;
}

function normalizeTools(value: readonly string[]): string[] {
  const tools: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new BotError("Every tool must be a non-empty name", 400, "invalid-bot");
    }
    const name = item.trim();
    if (!isBotToolName(name)) {
      throw new BotError(`Unknown bot tool "${name}"`, 400, "unknown-tool");
    }
    if (!tools.includes(name)) tools.push(name);
  }
  return tools;
}

function normalizeModel(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  const model = value.trim();
  return model.length === 0 ? undefined : model;
}

function seedDefinition(seed: BotSeed, stamp: string): BotDefinition {
  const model = normalizeModel(seed.model);
  return {
    id: normalizeId(seed.id),
    name: normalizeName(seed.name),
    systemPrompt: normalizePrompt(seed.systemPrompt),
    tools: normalizeTools(seed.tools),
    ...(model === undefined ? {} : { model }),
    createdAt: stamp,
    updatedAt: stamp,
  };
}

interface NormalizedInput {
  readonly id?: string;
  readonly name: string;
  readonly systemPrompt: string;
  readonly tools: string[];
  readonly model?: string;
}

function normalizeInput(input: BotInput): NormalizedInput {
  const model = normalizeModel(input.model);
  return {
    ...(input.id === undefined ? {} : { id: normalizeId(input.id) }),
    name: normalizeName(input.name),
    systemPrompt: normalizePrompt(input.systemPrompt),
    tools: normalizeTools(input.tools),
    ...(model === undefined ? {} : { model }),
  };
}

function idFromName(name: string, existing: ReadonlySet<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "bot";
  if (!existing.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }
}

function readStoredDefinition(value: unknown): BotDefinition | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.systemPrompt !== "string" ||
    !Array.isArray(value.tools)
  ) {
    return undefined;
  }
  let id: string;
  let name: string;
  let systemPrompt: string;
  try {
    id = normalizeId(value.id);
    name = normalizeName(value.name);
    systemPrompt = normalizePrompt(value.systemPrompt);
  } catch {
    return undefined;
  }
  const tools = value.tools
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
  const createdAt =
    typeof value.createdAt === "string" ? value.createdAt : new Date().toISOString();
  const updatedAt = typeof value.updatedAt === "string" ? value.updatedAt : createdAt;
  return {
    id,
    name,
    systemPrompt,
    tools: [...new Set(tools)],
    ...(typeof value.model === "string" && value.model.length > 0 ? { model: value.model } : {}),
    createdAt,
    updatedAt,
  };
}

/**
 * The bot ledger: one JSON document, written whole and atomically. Every
 * mutation is serialized, so two concurrent creates cannot both claim one id.
 */
export class BotStore {
  private bots: BotDefinition[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private readonly now: () => Date;
  private readonly seed: readonly BotSeed[];
  private readonly beforeRename: (() => void | Promise<void>) | undefined;

  constructor(
    private readonly file: string,
    options: BotStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.seed = options.seed ?? DEFAULT_BOTS;
    this.beforeRename = options.beforeRename;
  }

  /** Read bots.json, or write the shipped definitions when it does not exist yet. */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        console.error("[pi] bots.json could not be read; starting with no bots", error);
        return;
      }
      const stamp = this.stamp();
      this.bots = this.seed.map((seed) => seedDefinition(seed, stamp));
      await this.persist(this.bots);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      console.error("[pi] bots.json is not valid JSON; starting with no bots", error);
      return;
    }
    const items = isRecord(parsed) && Array.isArray(parsed.bots) ? parsed.bots : [];
    let bots: BotDefinition[] = [];
    for (const item of items) {
      const bot = readStoredDefinition(item);
      if (bot === undefined) {
        console.error("[pi] bots.json: skipped a malformed bot");
        continue;
      }
      if (bots.some((existing) => existing.id === bot.id)) {
        console.error(`[pi] bots.json: skipped duplicate bot id "${bot.id}"`);
        continue;
      }
      bots.push(bot);
    }
    const version = documentVersion(parsed);
    // A file older than the store runs every missing migration in order, then is
    // written once. A current file is never migrated, so a deleted seed stays gone.
    let changed = version < STORE_VERSION;
    for (const migration of this.migrations()) {
      if (version >= migration.version) continue;
      const migrated = migration.apply(bots);
      bots = migrated.bots;
      changed = changed || migrated.changed;
    }
    this.bots = bots;
    if (changed) await this.persist(this.bots);
  }

  private migrations(): readonly {
    readonly version: number;
    readonly apply: (bots: readonly BotDefinition[]) => {
      readonly bots: BotDefinition[];
      readonly changed: boolean;
    };
  }[] {
    return [
      { version: 2, apply: (bots) => this.migrateLegacyJobHunter(bots) },
      { version: 3, apply: (bots) => this.migrateStoryteller(bots) },
    ];
  }

  /**
   * An install that still carries the triage definition is upgraded in place;
   * one the operator edited is left byte-identical and reported once.
   */
  private migrateLegacyJobHunter(bots: readonly BotDefinition[]): {
    bots: BotDefinition[];
    changed: boolean;
  } {
    const index = bots.findIndex((bot) => bot.id === "job-hunter");
    if (index < 0) return { bots: [...bots], changed: false };
    const current = bots[index] as BotDefinition;
    const legacy =
      current.systemPrompt === LEGACY_JOB_HUNTER_PROMPT &&
      sameTools(current.tools, LEGACY_JOB_HUNTER_TOOLS);
    if (legacy) {
      const next = [...bots];
      next[index] = {
        ...current,
        systemPrompt: JOB_HUNTER_PROMPT,
        tools: [...JOB_HUNTER_TOOLS],
        createdAt: current.createdAt,
        updatedAt: this.stamp(),
      };
      console.info("[pi] bots.json: replaced the legacy job-hunter definition");
      return { bots: next, changed: true };
    }
    if (current.systemPrompt !== JOB_HUNTER_PROMPT || !sameTools(current.tools, JOB_HUNTER_TOOLS)) {
      console.info(
        "[pi] bots.json: job-hunter differs from the shipped definition; left unchanged",
      );
    }
    return { bots: [...bots], changed: false };
  }

  /** Add the Storyteller once, when an install crosses version 3. */
  private migrateStoryteller(bots: readonly BotDefinition[]): {
    bots: BotDefinition[];
    changed: boolean;
  } {
    if (bots.some((bot) => bot.id === "storyteller")) {
      return { bots: [...bots], changed: false };
    }
    const seed =
      this.seed.find((item) => item.id === "storyteller") ??
      DEFAULT_BOTS.find((item) => item.id === "storyteller");
    if (seed === undefined) return { bots: [...bots], changed: false };
    const stamp = this.stamp();
    console.info("[pi] bots.json: added the storyteller definition");
    return { bots: [...bots, seedDefinition(seed, stamp)], changed: true };
  }

  list(): BotDefinition[] {
    return this.bots.map(clone);
  }

  get(id: string): BotDefinition | undefined {
    const key = id.trim().toLowerCase();
    const bot = this.bots.find((item) => item.id === key);
    return bot === undefined ? undefined : clone(bot);
  }

  create(input: BotInput): Promise<BotDefinition> {
    return this.serialized(async () => {
      const normalized = normalizeInput(input);
      const id =
        normalized.id ?? idFromName(normalized.name, new Set(this.bots.map((item) => item.id)));
      if (this.bots.some((item) => item.id === id)) throw new DuplicateBotIdError(id);
      const stamp = this.stamp();
      const bot: BotDefinition = {
        id,
        name: normalized.name,
        systemPrompt: normalized.systemPrompt,
        tools: normalized.tools,
        ...(normalized.model === undefined ? {} : { model: normalized.model }),
        createdAt: stamp,
        updatedAt: stamp,
      };
      const next = [...this.bots, bot];
      await this.persist(next);
      this.bots = next;
      return clone(bot);
    });
  }

  update(id: string, patch: BotPatch): Promise<BotDefinition> {
    return this.serialized(async () => {
      const key = id.trim().toLowerCase();
      const index = this.bots.findIndex((item) => item.id === key);
      if (index < 0) throw new UnknownBotError(key);
      const current = this.bots[index] as BotDefinition;
      if (patch.id !== undefined && normalizeId(patch.id) !== current.id) {
        throw new BotError("A bot's id cannot change", 400, "id-immutable");
      }
      const model =
        patch.model === undefined ? current.model : (normalizeModel(patch.model) ?? undefined);
      const next: BotDefinition = {
        id: current.id,
        name: patch.name === undefined ? current.name : normalizeName(patch.name),
        systemPrompt:
          patch.systemPrompt === undefined
            ? current.systemPrompt
            : normalizePrompt(patch.systemPrompt),
        tools: patch.tools === undefined ? [...current.tools] : normalizeTools(patch.tools),
        ...(model === undefined ? {} : { model }),
        createdAt: current.createdAt,
        updatedAt: this.stamp(),
      };
      const copy = this.bots.slice();
      copy[index] = next;
      await this.persist(copy);
      this.bots = copy;
      return clone(next);
    });
  }

  private stamp(): string {
    const date = this.now();
    return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private persist(bots: readonly BotDefinition[]): Promise<void> {
    const text = `${JSON.stringify(
      { version: STORE_VERSION, bots: bots.map((bot) => ({ ...bot, tools: [...bot.tools] })) },
      null,
      2,
    )}\n`;
    return writeJsonAtomic(this.file, text, {
      ...(this.beforeRename === undefined ? {} : { beforeRename: this.beforeRename }),
    });
  }
}
