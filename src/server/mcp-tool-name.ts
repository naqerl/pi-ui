/**
 * The one place MCP tool names are made. A server's tools are exposed as
 * `<sanitized server>__<tool>`, so the runtime that qualifies them and the bot
 * lane that filters them by server cannot drift apart.
 */
export function sanitizeServerName(server: string): string {
  return Array.from(server, (char) =>
    /^[A-Za-z0-9_-]$/.test(char) ? char : `_${char.codePointAt(0)?.toString(16) ?? "0"}_`,
  ).join("");
}

/** The prefix a server's qualified tool names share, before the tool's own name. */
export function serverToolPrefix(server: string): string {
  return `${sanitizeServerName(server)}__`;
}

/** Whether `name` is a tool installed by `server`. */
export function isServerToolName(name: string, server: string): boolean {
  const prefix = serverToolPrefix(server);
  return name.startsWith(prefix) && name.length > prefix.length;
}
