import { isAbsolute, relative, resolve } from "node:path";
import {
  defineExtension,
  type Extension,
  hook,
  type ToolHookCall,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable";
import { botAllowedTools } from "./bot-defaults.js";
import { BotPathNotAllowedError, BotToolNotAllowedError } from "./bot-error.js";
import type { BotDefinition } from "./bots.js";

/** The local tools whose `path` argument must stay inside the bot's workspace. */
const WORKSPACE_PATH_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit"]);

export interface BotToolGuardOptions {
  /** The path check is skipped when no workspace is supplied, as in a store-only caller. */
  readonly workspace?: string;
  /** The installed MCP registrations; the browser server's names join the allowance. */
  readonly mcpTools?: readonly { readonly name: string }[];
}

/**
 * The per-bot allowance, installed as a tool hook. The bot lane offers the whole
 * catalog so a model can attempt a tool outside its list; this hook refuses that
 * call by name instead of leaving the model with a tool that silently vanished.
 * The allowance is the stored names plus the browser server's installed tools,
 * and the file tools are confined to the bot's own workspace.
 */
export class BotToolAllowance {
  private readonly allowed: ReadonlySet<string>;
  private readonly allowance: readonly string[];
  private readonly workspace: string | undefined;

  constructor(
    private readonly bot: Pick<BotDefinition, "id" | "tools">,
    options: BotToolGuardOptions = {},
  ) {
    this.allowance = botAllowedTools(bot, options.mcpTools ?? []);
    this.allowed = new Set(this.allowance);
    this.workspace = options.workspace;
  }

  /** The named refusal for a tool outside the allowance, or undefined for an allowed one. */
  check(toolName: string): BotToolNotAllowedError | undefined {
    if (this.allowed.has(toolName)) return undefined;
    return new BotToolNotAllowedError(this.bot.id, toolName, this.allowance);
  }

  assert(toolName: string): void {
    const refusal = this.check(toolName);
    if (refusal !== undefined) throw refusal;
  }

  /**
   * The named refusal for a file tool aimed outside the workspace. An absolute
   * path is refused even when it happens to resolve inside: the bot never needs
   * one, and a browser-enabled bot that can read arbitrary paths can lift
   * `mcp.json` credentials.
   */
  checkPath(toolName: string, path: unknown): BotPathNotAllowedError | undefined {
    const workspace = this.workspace;
    if (workspace === undefined || !WORKSPACE_PATH_TOOLS.has(toolName)) return undefined;
    if (typeof path !== "string" || path.trim().length === 0) return undefined;
    if (isAbsolute(path)) return new BotPathNotAllowedError(this.bot.id, toolName, path, workspace);
    const target = resolve(workspace, path);
    const inside = relative(workspace, target);
    if (inside.length === 0 || (!inside.startsWith("..") && !isAbsolute(inside))) return undefined;
    return new BotPathNotAllowedError(this.bot.id, toolName, path, workspace);
  }

  /** Block the call before it runs and hand the model the refusal text. */
  beforeTool(call: Pick<ToolHookCall, "name" | "arguments">): { block: string } | undefined {
    const refusal = this.check(call.name);
    if (refusal !== undefined) return { block: refusal.message };
    const args = call.arguments as { readonly path?: unknown } | undefined;
    const pathRefusal = this.checkPath(call.name, args?.path);
    return pathRefusal === undefined ? undefined : { block: pathRefusal.message };
  }

  extension(): Extension<ToolRegistration> {
    return defineExtension({
      name: "bot-tool-allowance",
      hooks: [
        hook(ToolTask, {
          beforeTool: (call) => this.beforeTool(call),
        }),
      ],
    });
  }
}

export function createBotToolGuard(
  bot: Pick<BotDefinition, "id" | "tools">,
  options: BotToolGuardOptions = {},
): Extension<ToolRegistration> {
  return new BotToolAllowance(bot, options).extension();
}
