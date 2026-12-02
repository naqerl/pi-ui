import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { botBrowserServer, isBotToolName } from "./bot-defaults.js";
import { isServerToolName } from "./mcp-tool-name.js";
import type { MemoryToolHooks } from "./memory/tools.js";
import { createMemoryTools } from "./memory/tools.js";
import { selectTaskAgentMemoryTools, type TaskAgentMemory } from "./task-agent.js";
import { createTaskTools, type TaskBridge } from "./task-tools.js";

/** The longest one bot `bash` call may run; `PI_BOT_BASH_TIMEOUT` (seconds) overrides. */
export const BOT_BASH_TIMEOUT_MS = 120_000;

/** The configured ceiling for one bot `bash` call. */
export function botBashTimeoutMs(): number {
  const raw = process.env.PI_BOT_BASH_TIMEOUT;
  if (raw === undefined || raw.trim().length === 0) return BOT_BASH_TIMEOUT_MS;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : BOT_BASH_TIMEOUT_MS;
}

/** The memory tree a bot may read and write, with the hook its chat uses to refresh. */
export interface BotMemory extends TaskAgentMemory {
  readonly onWrite?: MemoryToolHooks["onWrite"];
}

export interface BotToolsOptions {
  readonly tasks: TaskBridge;
  /** The bot's own directory; the shell starts here and is not expected to leave it. */
  readonly workspace: string;
  /** The installed MCP registrations, snapshotted when the bot's session opens. */
  readonly mcpTools: readonly ToolRegistration[];
  readonly bashTimeoutMs?: number;
  /** Absent when a caller has no memory bridge; the bot then has no memory tools. */
  readonly memory?: BotMemory;
}

/** Move a command into the bot's workspace before it runs. */
export function prepareBotBash(execution: { cwd: string }, workspace: string): void {
  execution.cwd = workspace;
}

/**
 * A bounded foreground `bash`: pi-durable's tool, pinned to the workspace, with
 * the model's timeout clamped. It is deliberately not a JobManager handoff: a
 * bot-owned job's completion notice would reach the main chat, and the bot has
 * no job_output to read it with.
 */
export function botBashTool(workspace: string, timeoutMs = botBashTimeoutMs()): ToolRegistration {
  const tool = createBashTool({
    prepare: (execution) => prepareBotBash(execution, workspace),
  });
  const limit = Math.max(1, timeoutMs / 1000);
  return {
    ...tool,
    async execute(args, api, context) {
      const input = args as { readonly command: string; readonly timeout?: number };
      const requested = typeof input.timeout === "number" ? input.timeout : limit;
      return tool.execute({ ...input, timeout: Math.min(requested, limit) }, api, context);
    },
  };
}

/**
 * The local catalog in declaration order plus every tool the browser server
 * installs. `createTaskTools` already returns `propose_task`, so nothing is
 * appended twice; the catalog filter is what keeps the grant explicit.
 */
export function botTools(options: BotToolsOptions): ToolRegistration[] {
  const browser = botBrowserServer();
  const memoryTools =
    options.memory === undefined
      ? []
      : selectTaskAgentMemoryTools(
          createMemoryTools(
            options.memory.store,
            options.memory.snapshot,
            options.memory.onWrite === undefined ? {} : { onWrite: options.memory.onWrite },
          ),
        ).filter((tool) => isBotToolName(tool.name));
  const local = [
    createReadTool(),
    botBashTool(options.workspace, options.bashTimeoutMs),
    createWriteTool(),
    createEditTool(),
    ...memoryTools,
    ...createTaskTools(options.tasks),
  ].filter((tool) => isBotToolName(tool.name));
  const browserTools = options.mcpTools.filter((tool) => isServerToolName(tool.name, browser));
  return [...local, ...browserTools];
}
