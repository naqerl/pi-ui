import { useCallback, useEffect, useRef } from "react";
import type { Task } from "../shared/types";
import { recentTaskOrder } from "./recent-tasks";

/** Where the ring landed, for the HUD. `position` is one-based. */
export interface TaskCycleHint {
  position: number;
  total: number;
  task: Task;
}

interface TaskCycleOptions {
  tasks: Task[];
  /** The task the operator is looking at, or null when none is open. */
  currentId: string | null;
  onOpen: (id: string) => void;
  onHint: (hint: TaskCycleHint) => void;
}

interface CycleCursor {
  order: string[];
  index: number;
}

/**
 * Ctrl+Tab / Ctrl+Shift+Tab move through the recent ring, with Ctrl+O / Ctrl+I aliases.
 * The ring is newest-first, so +1 is the task opened before this one and -1 moves newer.
 */
function cycleStep(event: KeyboardEvent): 1 | -1 | null {
  if (event.key === "Tab") return event.shiftKey ? -1 : 1;
  // Ctrl+Shift+I and Ctrl+Shift+O belong to the browser, not the ring.
  if (event.shiftKey) return null;
  const key = event.key.toLowerCase();
  if (event.code === "KeyO" || key === "o") return 1;
  if (event.code === "KeyI" || key === "i") return -1;
  return null;
}

/**
 * The editor-style recent-task switcher. Every press commits at once; the cursor keeps
 * opening the next ring entry from reordering the ring under the operator's fingers.
 * The cursor lasts for the session, and only a hand-picked task, a closed detail or a
 * stale entry re-bases it.
 * Returns a reset for an open the operator made by hand.
 */
export function useTaskCycle({ tasks, currentId, onOpen, onHint }: TaskCycleOptions): () => void {
  const cursor = useRef<CycleCursor | null>(null);
  // A keypress can land before React has re-registered the listener with the new open task.
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;

  const reset = useCallback(() => {
    cursor.current = null;
  }, []);

  useEffect(() => {
    const onManualOpen = (event: Event) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("[data-task-card], [data-task-chip], [data-task-open]") !== null
      ) {
        cursor.current = null;
      }
    };

    const onKey = (event: KeyboardEvent) => {
      // IME candidate keys are text, not shortcuts.
      if (event.isComposing) return;
      if (!event.ctrlKey || event.altKey || event.metaKey) return;
      const step = cycleStep(event);
      if (step === null) return;
      // A dialog owns the keyboard while it is open, including its own text fields.
      const active = document.activeElement;
      if (active instanceof Element && active.closest('[role="dialog"]') !== null) return;

      const previous = cursor.current;
      const openId = currentIdRef.current;
      const cursorId = previous === null ? null : (previous.order[previous.index] ?? null);
      const cursorIsStale =
        previous === null ||
        cursorId !== openId ||
        (cursorId !== null && !tasks.some((item) => item.id === cursorId));
      let order: string[];
      let index: number;
      let opened: string | null;
      // Reading the ring again after an open would bounce between two tasks, so a cursor
      // keeps its own order and index until a hand-picked task clears it. The task already
      // open is the one the cursor last landed on, not a prop that may still describe the
      // render before this keypress.
      if (cursorIsStale) {
        order = recentTaskOrder(tasks);
        index = openId === null ? -1 : order.indexOf(openId);
        opened = openId;
      } else {
        order = previous.order;
        index = previous.index;
        opened = order[previous.index] ?? openId;
      }
      if (order.length < 2) {
        cursor.current = null;
        return;
      }
      index = (index + step + order.length) % order.length;
      const target = order[index];
      const task = target === undefined ? undefined : tasks.find((item) => item.id === target);
      if (target === undefined || task === undefined) {
        cursor.current = null;
        return;
      }
      // A ring of one and the wrap back to the open task stay the browser's keys.
      if (target === opened) return;

      // Claim the key only now; every earlier return leaves the browser's Ctrl+Tab alone.
      event.preventDefault();
      cursor.current = { order, index };
      currentIdRef.current = target;
      onOpen(target);
      onHint({ position: index + 1, total: order.length, task });
    };

    window.addEventListener("pointerdown", onManualOpen, true);
    window.addEventListener("click", onManualOpen, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onManualOpen, true);
      window.removeEventListener("click", onManualOpen, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [onHint, onOpen, tasks]);

  return reset;
}
