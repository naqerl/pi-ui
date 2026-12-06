let remaining = 0;

export function armStreamFault(count: number): number {
  remaining = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  return remaining;
}

export function consumeStreamFault(): boolean {
  if (remaining <= 0) return false;
  remaining -= 1;
  return true;
}
