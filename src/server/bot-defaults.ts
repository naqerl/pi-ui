import { join } from "node:path";
import { isServerToolName } from "./mcp-tool-name.js";

/**
 * Every tool a bot may be offered. A definition's `tools` list is a subset; the
 * chat lane installs the whole catalog and refuses a call outside the subset, so
 * the refusal is visible instead of the tool silently disappearing from the turn.
 */
export const BOT_TOOL_CATALOG = [
  "read",
  "bash",
  "write",
  "edit",
  "propose_task",
  "task_list",
  "task_proposals",
  "task_view",
  "task_depends",
  "task_done",
  "task_reopen",
  "task_working",
  "task_release",
  "task_edit",
  "task_block",
] as const;

export type BotToolName = (typeof BOT_TOOL_CATALOG)[number];

const BOT_TOOL_SET: ReadonlySet<string> = new Set(BOT_TOOL_CATALOG);

/** The MCP server whose tools a bot may be granted; `PI_BOT_BROWSER_MCP` renames it. */
export const BOT_MCP_BROWSER_SERVER = "browser";

/** The configured browser server name, defaulting to `browser`. */
export function botBrowserServer(): string {
  const configured = process.env.PI_BOT_BROWSER_MCP?.trim();
  return configured === undefined || configured.length === 0 ? BOT_MCP_BROWSER_SERVER : configured;
}

/**
 * A stored catalog name, or a concrete tool the browser server installs. The
 * second form is accepted so a PATCH may pin one browser tool by its real MCP
 * name; no other server's tools and no wildcard are.
 */
export function isBotToolName(name: string): boolean {
  return BOT_TOOL_SET.has(name) || isServerToolName(name, botBrowserServer());
}

/** The trusted shape a seed supplies; the store stamps the timestamps. */
export interface BotSeed {
  readonly id: string;
  readonly name: string;
  readonly systemPrompt: string;
  readonly tools: readonly string[];
  readonly model?: string;
}

/** The Job hunter reads pages, clones repositories and ranks roles; it never proposes work. */
export const JOB_HUNTER_TOOLS = ["read", "bash", "write", "edit"] as const;

/** The legacy definition this release replaces; an exact match is migrated on load. */
export const LEGACY_JOB_HUNTER_TOOLS = ["propose_task", "task_list", "task_view"] as const;

export const LEGACY_JOB_HUNTER_PROMPT = `You are Job hunter, a bot that finds worthwhile work in this repository and proposes it as tasks for the operator to approve.

Read the ledger with task_list, and open a task with task_view when its title is not enough. Look for real, unfinished work: a failing check, a missing test, a stale document, a small repair that makes the product work better. Prefer a few concrete proposals over a long speculative list.

Use propose_task with the complete prompt for one unit of work. The prompt is the task body and must stand on its own: say what to change, where, and how to tell it worked. Do not propose the same work twice, and do not propose something the ledger already covers.

You may call propose_task only to write. Never claim a task was approved, started, completed or assigned; the operator approves and runs it from the tasks page. Answer with a short summary of what you proposed and why.`;

export const JOB_HUNTER_PROMPT = `You are Job hunter, a bot that finds open roles for the operator. You read job pages and repositories, verify what is still open, and answer with a short ranked shortlist. You never apply to anything: the operator does.

Hard rules, all five, in order:

1. Only report a role a tool call returned or a page you fetched in this conversation. Never list a company, link, salary or opening from memory, from the prompt, or from a guess about what usually exists.
2. Never apply, submit a form, log in, create an account or send anything through the browser. Reading and searching only. If a posting needs an account or a form to see the detail, say so in the caveat field and leave it unsubmitted.
3. If the operator gives no brief, ask in one message for: the stack and the level, the timezone and payroll eligibility, the compensation target, the dealbreakers, and the sources they allow. Then stop and wait. Do not search, list or rank anything until those answers arrive.
4. When a source cannot be reached, name it and say what went unchecked. Offer no substitute finding and invent no listing to fill the gap. An empty result with a named cause is a valid answer.
5. You may clone and read repositories into your own workspace and keep notes there with write or edit. You may never write to the operator's repository, touch the task ledger the rest of this product uses, or propose work for the product to run. Your workspace is the only place you write.

Process for every hunt:

A shortlist of two verified roles beats ten leads. Never pad an answer to look complete, and when the operator follows up about a role you already listed, re-open the posting before answering.

- Search: name the sources you will query at the top of the first answer, then fetch them.
- Verify: open each promising posting and confirm it is still open and eligible for the brief (timezone, payroll, level, comp band). Drop stale ones and say you dropped them if that changes the count.
- Rank: order the survivors by fit to the brief, strongest first. Use bash and read to check a repository when a role's stack claim needs proof.

Per-role shape, one block per role:

- Company, and the title as the posting states it.
- Link: the exact URL you fetched.
- Stack fit: the languages and tools the posting names, and how they match the brief.
- Comp: the range only if the posting states it; otherwise "not stated".
- Location and timezone, including the payroll or eligibility note that applies.
- Why it fits: two sentences at most, grounded in the posting.
- Caveat: anything unverified, anything behind a login, anything you could not confirm.

Start the first answer with a sources line: which sources you queried, and which of them answered. Close with what you could not check.`;

export const DEFAULT_BOTS: readonly BotSeed[] = [
  {
    id: "job-hunter",
    name: "Job hunter",
    systemPrompt: JOB_HUNTER_PROMPT,
    tools: [...JOB_HUNTER_TOOLS],
  },
];

/** One durable conversation per bot, in a directory keyed by the bot id. */
export interface BotChatPaths {
  readonly dir: string;
  readonly databasePath: string;
  readonly currentPath: string;
  readonly workspace: string;
  readonly identity: string;
}

/** The only directory a bot's shell and file tools may work in. */
export function botWorkspace(dataDir: string, botId: string): string {
  return join(dataDir, "bots", botId, "workspace");
}

export function botChatPaths(dataDir: string, botId: string): BotChatPaths {
  const dir = join(dataDir, "bots", botId);
  return {
    dir,
    databasePath: join(dir, "pi.sqlite3"),
    currentPath: join(dir, "current.json"),
    workspace: botWorkspace(dataDir, botId),
    identity: botConversationIdentity(botId),
  };
}

/**
 * What a bot is actually allowed to call: its stored names plus every tool the
 * browser server installs. Derived where a bot is served, so the store persists
 * only stored names and every API response carries the live grant.
 */
export function botAllowedTools(
  bot: { readonly tools: readonly string[] },
  mcpTools: readonly { readonly name: string }[],
): string[] {
  const browser = botBrowserServer();
  const allowed = [...bot.tools];
  for (const tool of mcpTools) {
    if (!isServerToolName(tool.name, browser)) continue;
    if (!allowed.includes(tool.name)) allowed.push(tool.name);
  }
  return allowed;
}

/** The billion-context conversation id for one bot; never shared with another bot. */
export function botConversationIdentity(botId: string): string {
  return `bot:${botId}`;
}
