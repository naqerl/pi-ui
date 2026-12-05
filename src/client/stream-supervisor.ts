export const RETRY_MIN_MS = 1_000;
export const RETRY_MAX_MS = 30_000;
export const STREAM_SILENCE_MS = 65_000;
const WATCHDOG_TICK_MS = 1_000;

type Listener = EventListenerOrEventListenerObject;

export function superviseStream(
  open: () => EventSource,
  onHealth: (healthy: boolean) => void,
): EventSource {
  let physical: EventSource | null = null;
  let disposed = false;
  let delay = RETRY_MIN_MS;
  let reopenTimer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let lastFrameAt = Date.now();
  let healthy = true;
  const listeners = new Map<string, Map<Listener, (event: Event) => void>>();

  const setReady = (state: number) => {
    (facade as { readyState: number }).readyState = state;
  };

  const report = (next: boolean) => {
    healthy = next;
    onHealth(next);
  };

  const markHealthy = () => {
    delay = RETRY_MIN_MS;
    lastFrameAt = Date.now();
    report(true);
  };

  const markUnhealthy = () => {
    report(false);
  };

  const schedule = (immediate: boolean) => {
    if (disposed) return;
    if (reopenTimer !== undefined) {
      clearTimeout(reopenTimer);
      reopenTimer = undefined;
    }
    const wait = immediate ? 0 : delay;
    if (!immediate) delay = Math.min(RETRY_MAX_MS, delay * 2);
    reopenTimer = setTimeout(() => {
      reopenTimer = undefined;
      if (!disposed) connect();
    }, wait);
  };

  const closePhysical = () => {
    if (physical === null) return;
    physical.close();
    physical = null;
  };

  const reopenNow = () => {
    if (disposed) return;
    closePhysical();
    setReady(0);
    schedule(true);
  };

  const connect = () => {
    if (disposed) return;
    const next = open();
    physical = next;
    lastFrameAt = Date.now();
    next.onopen = () => {
      if (disposed || physical !== next) return;
      setReady(1);
      markHealthy();
      facade.onopen?.call(facade, new Event("open"));
    };
    next.onerror = () => {
      if (disposed || physical !== next) return;
      markUnhealthy();
      if (next.readyState === 2) {
        setReady(2);
        schedule(false);
      } else {
        setReady(0);
      }
      facade.onerror?.call(facade, new Event("error"));
    };
    for (const [type, registered] of listeners) {
      for (const wrapped of registered.values()) next.addEventListener(type, wrapped);
    }
  };

  const facade = {
    CONNECTING: 0,
    OPEN: 1,
    CLOSED: 2,
    readyState: 0,
    url: "",
    withCredentials: false,
    onopen: null as ((this: EventSource, event: Event) => unknown) | null,
    onerror: null as ((this: EventSource, event: Event) => unknown) | null,
    onmessage: null,
    addEventListener(type: string, listener: Listener | null) {
      if (listener === null) return;
      const registered = listeners.get(type) ?? new Map<Listener, (event: Event) => void>();
      const wrapped = (event: Event) => {
        if (disposed) return;
        markHealthy();
        if (typeof listener === "function") listener.call(facade, event);
        else listener.handleEvent(event);
      };
      registered.set(listener, wrapped);
      listeners.set(type, registered);
      physical?.addEventListener(type, wrapped);
    },
    removeEventListener(type: string, listener: Listener | null) {
      if (listener === null) return;
      const registered = listeners.get(type);
      const wrapped = registered?.get(listener);
      if (wrapped !== undefined) physical?.removeEventListener(type, wrapped);
      registered?.delete(listener);
    },
    dispatchEvent: () => true,
    close() {
      if (disposed) return;
      disposed = true;
      if (reopenTimer !== undefined) {
        clearTimeout(reopenTimer);
        reopenTimer = undefined;
      }
      if (watchdog !== undefined) {
        clearInterval(watchdog);
        watchdog = undefined;
      }
      closePhysical();
      setReady(2);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    },
  } as unknown as EventSource;

  const onOnline = () => {
    if (!healthy || physical === null || physical.readyState !== 1) reopenNow();
  };

  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    if (!healthy || physical === null || physical.readyState !== 1) reopenNow();
  };

  watchdog = setInterval(() => {
    if (disposed || physical === null) return;
    if (Date.now() - lastFrameAt < STREAM_SILENCE_MS) return;
    markUnhealthy();
    closePhysical();
    setReady(0);
    schedule(true);
  }, WATCHDOG_TICK_MS);

  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onOnline);
  connect();
  return facade;
}
