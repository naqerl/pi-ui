export type BotErrorCode =
  | "duplicate-id"
  | "unknown-bot"
  | "invalid-id"
  | "invalid-body"
  | "invalid-bot"
  | "unknown-tool"
  | "id-immutable"
  | "busy"
  | "tool-not-allowed"
  | "path-not-allowed";

export class BotError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: BotErrorCode,
  ) {
    super(message);
    this.name = "BotError";
  }
}

/** A create or PATCH tried to reuse a stored id. */
export class DuplicateBotIdError extends BotError {
  constructor(readonly botId: string) {
    super(`A bot with id "${botId}" already exists`, 409, "duplicate-id");
    this.name = "DuplicateBotIdError";
  }
}

export class UnknownBotError extends BotError {
  constructor(readonly botId: string) {
    super(`Unknown bot "${botId}"`, 404, "unknown-bot");
    this.name = "UnknownBotError";
  }
}

/** The named refusal for a tool the bot was not granted. */
export class BotToolNotAllowedError extends BotError {
  readonly allowed: readonly string[];

  constructor(
    readonly botId: string,
    readonly toolName: string,
    allowed: readonly string[],
  ) {
    const list = allowed.length === 0 ? "none" : allowed.join(", ");
    super(
      `Bot "${botId}" is not allowed to call ${toolName}; its tools are: ${list}.`,
      403,
      "tool-not-allowed",
    );
    this.name = "BotToolNotAllowedError";
    this.allowed = [...allowed];
  }
}

/** A file tool tried a path outside the bot's workspace. */
export class BotPathNotAllowedError extends BotError {
  constructor(
    readonly botId: string,
    readonly toolName: string,
    readonly path: string,
    readonly workspace: string,
  ) {
    super(
      `Bot "${botId}" may only use paths inside its workspace ${workspace}; ${toolName} was refused for "${path}".`,
      403,
      "path-not-allowed",
    );
    this.name = "BotPathNotAllowedError";
  }
}

/** Refuse a tool outside the bot's allowance with the named error the chat lane reports. */
export function assertBotToolAllowed(
  bot: { readonly id: string; readonly tools: readonly string[] },
  toolName: string,
): void {
  if (!bot.tools.includes(toolName)) {
    throw new BotToolNotAllowedError(bot.id, toolName, bot.tools);
  }
}
