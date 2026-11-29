export const MCP_OUTAGE_NOTIFY_MS = positiveEnv("PI_UI_MCP_OUTAGE_NOTIFY_MS") ?? 60000;
const LIVE_STATUS = new Set(["active", "opening"]);
function positiveEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
export interface StatusView {
  readonly stableId: string;
  readonly status: string;
  readonly text?: string;
}
export interface OutageObservation {
  readonly chips: string[];
  readonly escalations: string[];
}
interface Outage {
  since: number;
  text: string;
  escalated: boolean;
}
export class OutageQuiet {
  private readonly outages = new Map<string, Outage>();
  private readonly now: () => number;
  private readonly windowMs: number;
  constructor(now: () => number = Date.now, windowMs = MCP_OUTAGE_NOTIFY_MS) {
    this.now = now;
    this.windowMs = windowMs;
  }
  observe(views: readonly StatusView[], now: number = this.now()): OutageObservation {
    const chips: string[] = [];
    const escalations: string[] = [];
    for (const view of views) {
      const text = view.text ?? `${view.stableId} is ${view.status}`;
      if (LIVE_STATUS.has(view.status)) {
        const previous = this.outages.get(view.stableId);
        this.outages.delete(view.stableId);
        if (previous !== undefined && !previous.escalated) chips.push(text);
        continue;
      }
      const current = this.outages.get(view.stableId);
      if (current === undefined) {
        this.outages.set(view.stableId, { since: now, text, escalated: false });
        chips.push(text);
        continue;
      }
      current.text = text;
      chips.push(text);
      if (!current.escalated && now - current.since >= this.windowMs) {
        current.escalated = true;
        escalations.push(text);
      }
    }
    return { chips, escalations };
  }
  escalated(stableId: string): boolean {
    return this.outages.get(stableId)?.escalated === true;
  }
  downSince(stableId: string): number | undefined {
    return this.outages.get(stableId)?.since;
  }
  escalate(stableId: string, now: number = this.now()): string | null {
    const outage = this.outages.get(stableId);
    if (outage === undefined || outage.escalated) return null;
    if (now - outage.since < this.windowMs) return null;
    outage.escalated = true;
    return outage.text;
  }
  recovered(stableId: string): void {
    this.outages.delete(stableId);
  }
}
