/**
 * The supervisor's bounded retry ladder. One module owns it so the quiet
 * window in `mcp-outage-quiet.ts` cannot drift from the delays the runtime
 * actually spends before it declares a stream stalled.
 *
 * Supervisor reopens back off; after the ladder is spent it keeps trying at a
 * steady interval. A stall is a report, never a reason to stop.
 */
export const MCP_SUPERVISE_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 60_000] as const;
export const MCP_SUPERVISE_MAX_ATTEMPTS = MCP_SUPERVISE_RETRY_DELAYS_MS.length;
export const MCP_SUPERVISE_STEADY_MS = 60_000;
/** The supervisor compares declarations with the adapter's own list this often. */
export const MCP_SUPERVISE_DEFAULT_MS = 30_000;
/** The whole ladder: 5 + 10 + 20 + 40 + 60 = 135 s of retry delays. */
export const MCP_RETRY_BUDGET_MS = MCP_SUPERVISE_RETRY_DELAYS_MS.reduce(
  (total, delay) => total + delay,
  0,
);

/** A positive duration override, or undefined so the caller keeps its default. */
export function positiveDurationMs(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

/** `PI_UI_MCP_SUPERVISE_RETRY_MS` replaces the default ladder with a comma list. */
export function superviseRetryDelays(): readonly number[] {
  const raw = process.env.PI_UI_MCP_SUPERVISE_RETRY_MS;
  if (raw === undefined) return MCP_SUPERVISE_RETRY_DELAYS_MS;
  const parsed = raw
    .split(",")
    .map((part) => positiveDurationMs(part))
    .filter((part): part is number => part !== undefined);
  return parsed.length > 0 ? parsed : MCP_SUPERVISE_RETRY_DELAYS_MS;
}

export function supervisionDelay(
  attempt: number,
  delays: readonly number[] = MCP_SUPERVISE_RETRY_DELAYS_MS,
): number {
  const index = Math.max(0, Math.floor(attempt));
  return delays[index] ?? MCP_SUPERVISE_STEADY_MS;
}
