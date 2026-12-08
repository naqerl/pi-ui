import {
  createContext,
  Fragment,
  lazy,
  memo,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { BuiltinJob } from "../shared/dashboard";
import type { MemoryPathMatch, MemoryReadRange, MemoryToolDetails } from "../shared/memory";
import { pageIdFromPath, taskDeepLinkFromLocation } from "../shared/pages";
import { acceptMention, mentionAt, parseProjectToken, projectsOf } from "../shared/project";
import { isQueuedNotice, queuedMessageIds, resolveNoticeIconName } from "../shared/queue";
import { isActiveStatus } from "../shared/tasks";
import { formatDateTime, formatTime } from "../shared/time";
import type {
  ActivityItem,
  ChatMessage,
  DelegateRunView,
  MessageMode,
  QueuedMessage,
  QueuedNotice,
  RunError,
  Task,
  TaskActivity,
  TaskLedger,
  TaskStatus,
  TokenSpend,
  ToolActivity,
} from "../shared/types";
import { groupStartMs, groupSummaryParts } from "./activity-format";
import {
  BackgroundJobsCounts,
  type BackgroundJobsKind,
  BackgroundJobsSheet,
} from "./BackgroundJobs";
import { ComposerPalette } from "./ComposerPalette";
import { type ChatReply, composeReplyText, replyExcerpt, splitLeadingQuote } from "./chat-reply";
import { Button } from "./components/ui/button";
import { Textarea } from "./components/ui/textarea";
import {
  type ComposerCommand,
  commandQuery,
  composerCommands,
  matchCommands,
} from "./composer-commands";
import { readPlanTaskDraft, writePlanTaskDraft } from "./composer-preferences";
import { copyText } from "./copy-text";
import { DiagramPart } from "./DiagramPart";
import { EmptyCaption } from "./EmptyCaption";
import { haptic } from "./haptics";
import {
  ArrowDownIcon,
  ChevronDownIcon,
  ChevronIcon,
  ChevronUpIcon,
  CloseIcon,
  NoticeIcon,
  ReplyIcon,
  SearchIcon,
} from "./icons";
import { DeferredMarkdown, loadMarkdown } from "./lazy-markdown";
import { cn } from "./lib/utils";
import { mediaUrl, uploadMedia } from "./media-client";
import { useMediaPicker } from "./media-picker";
import { ChipButton, NoticeLine } from "./NoticeView";
import { PiMenu } from "./PiMenu";
import { ProjectSuggestions, projectSuggestions } from "./ProjectSuggestions";
import { RunErrorHeader } from "./RunErrorHeader";
import { rememberRecentTask } from "./recent-tasks";
import type { ChatStats } from "./StatsView";
import { TaskCycleHud } from "./TaskCycleHud";
import { createTask, removeTask } from "./task-client";
import {
  TaskDockComposerProvider,
  type TaskDockSession,
  type TaskRunErrorSurface,
  type TaskSurfaceStatus,
} from "./task-dock-composer";
import { TaskLinkProvider } from "./task-link";
import {
  groupTimeline,
  lastUserMessageOrder,
  liveActivityGroupKey,
  type TimelineGroup,
} from "./timeline-groups";
import type { SendOutcome, TimelineItem } from "./use-chat";
import { useMessageContextMenu } from "./use-context-menu";
import { type DockPhase, useDockScan } from "./use-dock-scan";
import { usePager } from "./use-pager";
import { type PresenceState, usePresence, useReducedMotion } from "./use-presence";
import { useStickToBottom } from "./use-stick-to-bottom";
import { type TaskCycleHint, useTaskCycle } from "./use-task-cycle";
import { useWide } from "./use-wide";
import { WorkingIndicator } from "./WorkingIndicator";
import { workingWord } from "./working-state";

interface ChatReplyStore {
  replies: Record<string, ChatReply>;
  setReply: (key: string, reply: ChatReply) => void;
  clearReply: (key: string) => void;
}

const ChatReplyContext = createContext<ChatReplyStore | null>(null);

/** One reply per chat surface, above the pager so a page switch leaves it in place. */
export function ChatReplyProvider({ children }: { children: ReactNode }) {
  const [replies, setReplies] = useState<Record<string, ChatReply>>({});
  const setReply = useCallback((key: string, reply: ChatReply) => {
    setReplies((current) => ({ ...current, [key]: reply }));
  }, []);
  const clearReply = useCallback((key: string) => {
    setReplies((current) => {
      if (current[key] === undefined) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);
  const value = useMemo(() => ({ replies, setReply, clearReply }), [replies, setReply, clearReply]);
  return <ChatReplyContext.Provider value={value}>{children}</ChatReplyContext.Provider>;
}

/** The reply held for one surface; a null key has no reply and no way to set one. */
export function useChatReply(key: string | null) {
  const store = useContext(ChatReplyContext);
  const reply = key === null ? null : (store?.replies[key] ?? null);
  const setReply = useCallback(
    (entry: ChatReply) => {
      if (key !== null) store?.setReply(key, entry);
    },
    [key, store],
  );
  const clearReply = useCallback(() => {
    if (key !== null) store?.clearReply(key);
  }, [key, store]);
  return { reply, setReply, clearReply };
}

interface MessageActionsMenuProps {
  point: { x: number; y: number };
  message: ChatMessage;
  surfaceKey: string;
  onClose: () => void;
}

/** A small portal popover; the action list is the extension point for a future Delete item. */
function MessageActionsMenu({ point, message, surfaceKey, onClose }: MessageActionsMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const firstRef = useRef<HTMLButtonElement | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const { setReply } = useChatReply(surfaceKey);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (menu === null) return;
    const box = menu.getBoundingClientRect();
    const viewport = window.visualViewport;
    const edge = 8;
    const offsetLeft = viewport?.offsetLeft ?? 0;
    const offsetTop = viewport?.offsetTop ?? 0;
    const width = viewport?.width ?? window.innerWidth;
    const height = viewport?.height ?? window.innerHeight;
    setPosition({
      left: Math.max(offsetLeft + edge, Math.min(point.x, offsetLeft + width - box.width - edge)),
      top: Math.max(offsetTop + edge, Math.min(point.y, offsetTop + height - box.height - edge)),
    });
  }, [point]);

  useEffect(() => {
    firstRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const menu = menuRef.current;
      if (menu !== null && event.target instanceof Node && menu.contains(event.target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onClose, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onClose, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(onClose, 1200);
    return () => window.clearTimeout(timer);
  }, [copyState, onClose]);

  const actions = [
    {
      id: "reply",
      label: "Reply",
      testId: "message-menu-reply",
      run: () => {
        setReply({
          messageId: message.id,
          text: message.text,
          excerpt: replyExcerpt(message.text),
        });
        onClose();
      },
    },
    {
      id: "copy",
      label: copyState === "idle" ? "Copy" : copyState === "copied" ? "Copied" : "Copy failed",
      testId: "message-menu-copy",
      run: () => {
        void copyText(message.text).then((ok) => setCopyState(ok ? "copied" : "failed"));
      },
    },
  ];

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      data-testid="message-menu"
      aria-label="Message actions"
      onContextMenu={(event) => event.preventDefault()}
      style={{
        left: position?.left ?? point.x,
        top: position?.top ?? point.y,
        visibility: position === null ? "hidden" : undefined,
      }}
      className="fixed z-50 flex w-40 flex-col gap-xs rounded-md border border-border bg-surface p-sm text-foreground shadow-lg backdrop-blur-md"
    >
      {actions.map((action, index) => (
        <button
          key={action.id}
          ref={index === 0 ? firstRef : undefined}
          type="button"
          role="menuitem"
          data-testid={action.testId}
          className="w-full rounded-sm px-lg py-md text-left font-mono text-[11px] leading-4 text-foreground hover:bg-foreground/5 focus-visible:bg-foreground/5 focus-visible:outline-none"
          onClick={action.run}
        >
          {action.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}

/** A user message: leading `>` lines paint as a quote block above the body. */
function UserMessageText({ text }: { text: string }) {
  const quoted = splitLeadingQuote(text);
  if (quoted === null) {
    return <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>;
  }
  return (
    <div className="flex flex-col gap-md">
      <blockquote
        data-testid="message-quote"
        className="whitespace-pre-wrap border-l-2 border-foreground/30 pl-xl text-muted-foreground [overflow-wrap:anywhere]"
      >
        {quoted.quote}
      </blockquote>
      {quoted.body.length > 0 && (
        <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{quoted.body}</div>
      )}
    </div>
  );
}

interface ChatViewProps {
  timeline: TimelineItem[];
  running: boolean;
  /** No frame from the live run within the retry budget; the status stays but stops moving. */
  quiet?: boolean;
  thinking: boolean;
  interrupted: boolean;
  /** The server's last unacknowledged run failure, rendered as a thin header. */
  runError?: RunError | null;
  dismissRunError?: (id: string) => void;
  /** Pushed by the server, so the dock does not poll for it. */
  delegates?: DelegateRunView[];
  /** Background shell jobs, pushed by the server on every change. */
  jobs?: BuiltinJob[];
  ready: boolean;
  tasks: Task[];
  /** Finished tasks retired to the archive, outside `tasks`. */
  archivedCount?: number;
  /** Task ids whose plan agent currently has a live run. */
  planning?: readonly string[];
  /** Measured run activity per task, from the ledger view. */
  taskActivity?: TaskActivity;
  send: (text: string, mode?: MessageMode, attachments?: string[]) => Promise<SendOutcome>;
  stop: () => Promise<void>;
  /** Takes back the newest steer the run has not reached yet; absent or null when none can be. */
  unsendSteer?: () => Promise<QueuedMessage | null>;
  /** Withdraws a follow-up that is waiting for the current turn to end. */
  cancelQueued?: (id: string) => Promise<boolean>;
  /** How many steers are waiting for the run's next turn boundary. */
  pendingSteers?: number;
  applyTasks: (ledger: TaskLedger) => void;
  stats: ChatStats;
  refreshStats?: () => void;
  history?: HistoryControl;
}

// The side pages and the Markdown renderer are their own chunks, so the chat paints first.
const loadStatsView = () => import("./StatsView");
const loadTasksView = () => import("./TasksView");
export const ActivityDialog = lazy(() =>
  import("./ActivityView").then((m) => ({ default: m.ActivityDialog })),
);
const StatsView = lazy(() => loadStatsView().then((m) => ({ default: m.StatsView })));
const TasksView = lazy(() => loadTasksView().then((m) => ({ default: m.TasksView })));
void loadMarkdown();

export interface HistoryControl {
  hasEarlier: boolean;
  loading: boolean;
  loadEarlier: () => void | Promise<void>;
}

const PAGES = [
  { id: "stats", label: "Stats" },
  { id: "chat", label: "Chat" },
  { id: "tasks", label: "Tasks" },
] as const;
const STATS_PAGE = 0;
const CHAT_PAGE = 1;
const TASKS_PAGE = 2;
// The pager slides for 300ms; the composer body's height settles sooner.
const PAGE_SETTLE_MS = 320;
// A fast snapshot should never flash a loading card; a slow one gets an honest placeholder.
const TRANSCRIPT_LOADING_DELAY_MS = 180;
// The task-cycle HUD is a glance, not a notification; the last press owns its timer.
const TASK_CYCLE_HINT_MS = 1400;

function pageFromLocation(): number {
  // A task-plan push opens the tasks page and the detail itself; the hash route
  // is the canonical link and the path form is accepted for bookmarks.
  if (taskDeepLinkFromLocation(window.location.href) !== null) return TASKS_PAGE;
  const name = new URLSearchParams(window.location.search).get("page");
  const fromQuery = PAGES.findIndex((item) => item.id === name);
  if (fromQuery >= 0) return fromQuery;
  // A push or a bookmark may carry the page as a real path (/tasks). The
  // server serves the shell for it; the pager picks the matching page here.
  const fromPath = pageIdFromPath(window.location.pathname);
  const index = fromPath === undefined ? -1 : PAGES.findIndex((item) => item.id === fromPath);
  return index < 0 ? CHAT_PAGE : index;
}

/** A stable client key lets an optimistic task card be replaced by its ledger row. */
function newTaskKey(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

interface CreateTaskRequest {
  /** The parsed title sent to the server; it can be empty when the draft was only @project. */
  title: string;
  attachments: string[];
  project?: string;
  options?: { backlog?: boolean; plan?: boolean; status?: TaskStatus; body?: string };
  /** The composer draft that submitted this create, before @project and whitespace parsing. */
  draft?: { key: string; text: string };
}

interface OptimisticTask {
  key: string;
  task: Task;
  /** Ids already in the ledger when this card was painted, so only a new row can replace it. */
  knownIds: Set<string>;
  /** Everything a retry needs, including the text already painted in the row. */
  request: CreateTaskRequest;
  /** Why the create failed, or null while it is still in flight. */
  error: string | null;
  pending: boolean;
}

/** A ledger row is the server's replacement for this painted card. */
function matchesCreatedTask(item: OptimisticTask, task: Task): boolean {
  return (
    !item.knownIds.has(task.id) &&
    task.title === item.task.title &&
    task.parentId === item.task.parentId &&
    (task.project ?? null) === (item.task.project ?? null)
  );
}

/** The deep link /activity?run=... opens the chat with that run's activity already showing. */
function activityRunFromLocation(): string | null | undefined {
  const path = window.location.pathname.replace(/\/+$/, "");
  if (path !== "/activity") return undefined;
  return new URLSearchParams(window.location.search).get("run");
}

/** True only after `active` has stayed on for `delayMs`, so a quick load never flashes. */
function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = window.setTimeout(() => setShown(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [active, delayMs]);

  return active && shown;
}

/**
 * The transcript's single placeholder while the first snapshot is in flight. It is only
 * mounted when the transcript has no live rows of its own, and the reserved reading area
 * keeps the composer in place when hydration replaces it with the transcript.
 */
function TranscriptLoadingCard() {
  return (
    <div
      data-testid="chat-loading"
      role="status"
      aria-live="polite"
      className="theme-radius w-fit max-w-full self-center border border-border bg-surface/90 px-2xl py-xl shadow-sm backdrop-blur-md"
    >
      <span className="font-mono text-xs text-muted-foreground">Loading…</span>
    </div>
  );
}

function MessageTime({ timestamp }: { timestamp: string }) {
  const time = formatTime(timestamp);
  if (time === "") return null;
  return (
    <div className="-mb-xs mt-sm text-right font-mono text-[10px] leading-none text-muted-foreground tabular-nums">
      <time dateTime={timestamp} title={formatDateTime(timestamp)}>
        {time}
      </time>
    </div>
  );
}

/** True for the pi-ui update note, including entries recorded before it carried a marker. */
function isVersionUpdate(message: ChatMessage): boolean {
  return (
    message.version !== undefined ||
    /^(?:Updated pi-ui from \S+ to \S+|pi-ui \d)/.test(message.text)
  );
}

/**
 * The pi-ui update note: a card that opens the changelog the agent was told about. The note itself
 * stays one line, because the changelog is long and belongs in a sheet the operator asks for.
 */
function VersionUpdateCard({ message }: { message: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const version = message.version;
  const changes = version?.changes ?? "";
  const title = version === undefined || version.to === "" ? "pi-ui update" : `pi-ui ${version.to}`;

  return (
    <>
      <button
        type="button"
        data-message-id={message.id}
        data-role={message.role}
        data-testid="version-update"
        onClick={() => {
          haptic();
          setOpen(true);
        }}
        className="theme-radius mx-auto w-fit min-w-0 max-w-[92%] cursor-pointer bg-accent px-xl py-sm text-center font-mono text-[11px] leading-5 text-background transition-opacity [overflow-wrap:anywhere] hover:opacity-90"
      >
        {message.text}
      </button>
      {open ? (
        // biome-ignore lint/a11y/useKeyWithClickEvents: Esc is handled by the dialog cancel event.
        <dialog
          ref={ref}
          data-testid="version-update-dialog"
          aria-labelledby={titleId}
          onCancel={(event) => {
            event.preventDefault();
            setOpen(false);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
          className="m-auto flex max-h-[85vh] w-[min(46rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-foreground/15 bg-surface p-0 text-foreground shadow-xl backdrop:bg-black/50"
        >
          <div className="flex items-center justify-between gap-lg border-b border-foreground/10 px-xl py-lg">
            <h2
              id={titleId}
              className="font-mono text-[11px] uppercase tracking-wide text-muted-foreground"
            >
              {title}
            </h2>
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
              Close
            </Button>
          </div>
          <div
            data-testid="version-update-changelog"
            className="min-h-0 flex-1 overflow-y-auto px-xl py-lg text-sm leading-relaxed"
          >
            {changes.trim() === "" ? (
              <p className="text-muted-foreground">CHANGELOG.md has no entry for this version.</p>
            ) : (
              <DeferredMarkdown text={changes} />
            )}
          </div>
        </dialog>
      ) : null}
    </>
  );
}

/** An assistant reply: its full Markdown, rendered the same way at any length. */
function AssistantReply({ message }: { message: ChatMessage }) {
  return (
    <div
      data-testid="message-body"
      className="relative min-w-0 max-w-full [overflow-wrap:anywhere]"
    >
      <DeferredMarkdown text={message.text} />
    </div>
  );
}

/** Non-text message parts, such as diagrams drawn by a tool. */
function MessageParts({ parts }: { parts: ChatMessage["parts"] }) {
  if (parts === undefined || parts.length === 0) return null;
  return (
    <div data-testid="message-parts" className="mt-md flex min-w-0 flex-col gap-md">
      {parts.map((part) =>
        part.kind === "diagram" ? (
          <DiagramPart
            key={part.diagram.id}
            id={part.diagram.id}
            revision={part.diagram.revision}
          />
        ) : null,
      )}
    </div>
  );
}

/** A queued machine notice, shown as the translucent version of its future notice chip. */
function QueuedNoticeChip({
  message,
  notice,
  onCancelQueued,
}: {
  message: ChatMessage;
  notice: QueuedNotice;
  onCancelQueued?: (id: string) => unknown;
}) {
  const queueIds = queuedMessageIds(message);
  const count = message.queueCount ?? 1;
  const icon = resolveNoticeIconName(notice.glyph, notice.kind);
  const cancelAll = async () => {
    if (onCancelQueued === undefined) return;
    haptic();
    for (const id of queueIds) await onCancelQueued(id);
  };
  return (
    <div
      data-message-id={message.id}
      data-role={message.role}
      data-pending-queue="true"
      data-testid="queued-notice-chip"
      className="flex justify-center px-lg py-xs"
    >
      <div className="inline-flex min-w-0 max-w-[92%] items-center gap-md rounded-full border border-foreground/10 bg-background/40 px-xl py-xs font-mono text-[11px] leading-5 text-foreground/80 backdrop-blur-md">
        <NoticeIcon name={icon} size={14} />
        <span className="min-w-0 truncate">{notice.label}</span>
        <span className="shrink-0 tabular-nums">{count} queued</span>
        {queueIds.length > 0 && onCancelQueued !== undefined && (
          <button
            type="button"
            title="Remove this queued message"
            aria-label="cancel"
            className="shrink-0 font-mono text-[11px] leading-none text-foreground hover:text-destructive"
            onClick={() => cancelAll()}
          >
            <CloseIcon size={12} />
          </button>
        )}
      </div>
    </div>
  );
}

export function MessageBubble({
  message,
  onSteer,
  onCancelQueued,
  surfaceKey = "main",
}: {
  message: ChatMessage;
  onSteer?: (text: string) => void;
  onCancelQueued?: (id: string) => unknown;
  /** The composer surface a Reply from this bubble belongs to. */
  surfaceKey?: string;
}) {
  if (message.kind === "session-reset") {
    return (
      <div
        data-message-id={message.id}
        data-role={message.role}
        data-kind="session-reset"
        data-testid="session-reset"
        className="theme-radius mx-auto w-fit min-w-0 max-w-[92%] border border-foreground/10 bg-surface/90 px-xl py-sm text-center font-mono text-[11px] leading-5 text-muted-foreground [overflow-wrap:anywhere]"
      >
        {message.text}
      </div>
    );
  }
  if (message.pendingQueue === true && isQueuedNotice(message.notice)) {
    return (
      <QueuedNoticeChip
        message={message}
        notice={message.notice}
        {...(onCancelQueued === undefined ? {} : { onCancelQueued })}
      />
    );
  }
  if (message.notice !== undefined && !isQueuedNotice(message.notice)) {
    return <NoticeLine message={message} notice={message.notice} onSteer={onSteer} />;
  }
  if (message.role === "system") {
    if (message.repair !== undefined) {
      return (
        <div
          data-message-id={message.id}
          data-role={message.role}
          data-testid="durable-repair"
          className="theme-radius mx-auto w-fit min-w-0 max-w-[92%] border border-foreground/10 bg-surface/90 px-xl py-sm text-center font-mono text-[11px] leading-5 text-muted-foreground [overflow-wrap:anywhere]"
        >
          {message.text}
        </div>
      );
    }
    if (isVersionUpdate(message)) {
      return <VersionUpdateCard message={message} />;
    }
    return (
      <div className="flex items-center justify-center gap-md px-lg py-sm text-center font-mono text-[11px] text-muted-foreground">
        <NoticeIcon name="warning" size={14} />
        {message.text}
      </div>
    );
  }

  return (
    <TextMessageBubble
      message={message}
      surfaceKey={surfaceKey}
      {...(onCancelQueued === undefined ? {} : { onCancelQueued })}
    />
  );
}

function TextMessageBubble({
  message,
  onCancelQueued,
  surfaceKey,
}: {
  message: ChatMessage;
  onCancelQueued?: (id: string) => unknown;
  surfaceKey: string;
}) {
  const menu = useMessageContextMenu();
  const mine = message.role === "user";
  const framed = mine || message.isError === true || message.partial === true;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a message row is the context-menu target and its text must stay selectable.
    <div
      {...menu.handlers}
      data-message-id={message.id}
      data-role={message.role}
      data-message-row=""
      data-press-armed={menu.armed ? "true" : undefined}
      data-pending-steer={message.pendingSteer ? "true" : undefined}
      data-pending-queue={message.pendingQueue ? "true" : undefined}
      data-pending-send={message.pendingSend ? "true" : undefined}
      data-steer-error={message.steerError === undefined ? undefined : "true"}
      role="button"
      tabIndex={0}
      aria-label={`Message from the ${message.role}, menu with Shift+F10`}
      style={{ WebkitTouchCallout: "none" }}
      className={cn(
        "theme-radius isolate w-fit min-w-0 max-w-[85%] bg-surface px-xl py-lg text-sm leading-relaxed [overflow-wrap:anywhere]",
        mine ? "ml-auto" : "mr-auto",
        framed && "border",
        mine && "border-foreground/15",
        (message.pendingSteer || message.pendingQueue || message.pendingSend) &&
          "border-dashed opacity-70",
        message.isError && "border-destructive text-destructive",
        message.partial && "border-dashed",
        message.partial && !message.isError && "border-muted-foreground/70",
        menu.armed && "bg-muted",
      )}
    >
      {message.pendingQueue && (
        <div className="mb-sm flex items-center justify-between gap-xl font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
          <span>queued</span>
          {message.queueId !== undefined && onCancelQueued !== undefined && (
            <button
              type="button"
              title="Remove this queued message"
              className="shrink-0 font-mono text-[10px] normal-case tracking-normal text-foreground underline decoration-dotted underline-offset-2 hover:text-destructive"
              onClick={() => {
                haptic();
                onCancelQueued(message.queueId as string);
              }}
            >
              cancel
            </button>
          )}
        </div>
      )}
      {message.steer && (
        <div className="mb-sm font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
          {message.pendingSteer
            ? "steer · pending"
            : message.steerError
              ? "steer · dropped"
              : "steer"}
        </div>
      )}
      {message.steerError && (
        <p className="mb-sm font-mono text-[11px] leading-4 text-destructive">
          {message.steerError}
        </p>
      )}
      {message.partial && (
        <div className="mb-sm font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
          partial
        </div>
      )}
      {message.attachments !== undefined && message.attachments.length > 0 && (
        <div className="mb-md flex flex-wrap justify-end gap-md" data-testid="message-attachments">
          {message.attachments.map((item) => (
            <a
              key={item.id}
              href={mediaUrl(item.id)}
              target="_blank"
              rel="noreferrer"
              className="block overflow-hidden rounded-sm border border-foreground/10"
            >
              <img
                src={mediaUrl(item.id)}
                alt="Attachment"
                loading="lazy"
                className="block max-h-48 max-w-full object-cover"
              />
            </a>
          ))}
        </div>
      )}
      {mine
        ? message.text.length > 0 && <UserMessageText text={message.text} />
        : message.text.length > 0 && <AssistantReply message={message} />}
      <MessageParts parts={message.parts} />
      <MessageTime timestamp={message.timestamp} />
      {menu.menu !== null && (
        <MessageActionsMenu
          point={menu.menu}
          message={message}
          surfaceKey={surfaceKey}
          onClose={menu.close}
        />
      )}
    </div>
  );
}

const MemoMessageBubble = memo(MessageBubble);

interface MemoryChipView {
  label: string;
  paths: MemoryPathMatch[];
  reads: MemoryReadRange[];
}

/** Collapses every memory tool call in one activity group into the data its chip shows. */
export function memoryChipView(items: ActivityItem[]): MemoryChipView | null {
  let hits: number | undefined = 0;
  let reportedTopics: number | undefined = 0;
  let searches = 0;
  const paths = new Map<string, MemoryPathMatch>();
  const reads = new Map<string, MemoryReadRange>();
  for (const item of items) {
    if (item.kind !== "tool" || item.memory === undefined) continue;
    const memory: MemoryToolDetails = item.memory;
    const readOnly =
      memory.operation === "read" ||
      (memory.operation === undefined &&
        memory.reads.length > 0 &&
        memory.paths.length === 0 &&
        (memory.hits ?? 0) === 0);
    if (!readOnly) {
      searches += 1;
      hits = hits === undefined || memory.hits === undefined ? undefined : hits + memory.hits;
      reportedTopics =
        reportedTopics === undefined || memory.topics === undefined
          ? undefined
          : reportedTopics + memory.topics;
    }
    for (const match of memory.paths) {
      if (!paths.has(match.path)) paths.set(match.path, match);
    }
    for (const read of memory.reads) {
      if (!reads.has(read.path)) reads.set(read.path, read);
    }
  }
  const topics = paths.size > 0 ? paths.size : reportedTopics;
  if ((hits ?? 0) === 0 && (topics ?? 0) === 0 && reads.size === 0) return null;
  const parts = ["memory"];
  if (hits !== undefined && (hits > 0 || paths.size > 0)) {
    parts.push(`${hits} ${hits === 1 ? "hit" : "hits"}`);
  }
  if (topics !== undefined && topics > 0) {
    parts.push(`${topics} ${topics === 1 ? "topic" : "topics"}`);
  }
  if (searches > 1) parts.push(`×${searches}`);
  if (reads.size > 0) {
    const ranges = [...reads.values()].map(
      (read) => `${read.path} (lines ${read.from}–${read.to})`,
    );
    parts.push(`read ${ranges.join(", ")}`);
  }
  return { label: parts.join(" · "), paths: [...paths.values()], reads: [...reads.values()] };
}

/** One chip for all the memory searches and reads in a turn. */
function MemoryActivityChip({ items }: { items: ActivityItem[] }) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const view = useMemo(() => memoryChipView(items), [items]);
  if (view === null) return null;
  return (
    <div data-testid="memory-chip" className="flex min-w-0 max-w-full flex-col items-start gap-sm">
      <ChipButton
        testId="memory-search-chip"
        kind="memory-search"
        title={view.label}
        expanded={open}
        controls={detailsId}
        onClick={() => setOpen((current) => !current)}
      >
        <SearchIcon size={14} />
        <span className="min-w-0 truncate" data-testid="memory-search-chip-summary">
          {view.label}
        </span>
        <span aria-hidden="true" className="shrink-0 opacity-60">
          {open ? <ChevronUpIcon size={12} /> : <ChevronDownIcon size={12} />}
        </span>
      </ChipButton>
      {open && (
        <div
          id={detailsId}
          data-testid="memory-search-details"
          className="theme-radius w-fit max-w-full border border-foreground/10 bg-surface/90 px-xl py-lg font-mono text-[11px] leading-5 text-muted-foreground shadow-sm"
        >
          {view.paths.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-sm p-0">
              {view.paths.map((match) => (
                <li
                  key={match.path}
                  data-testid="memory-search-path"
                  className="min-w-0 [overflow-wrap:anywhere]"
                >
                  <span className="text-foreground">{match.path}</span>
                  <span aria-hidden="true" className="mx-sm opacity-50">
                    ·
                  </span>
                  <span>{match.line}</span>
                </li>
              ))}
            </ul>
          )}
          {view.paths.length === 0 && view.reads.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-sm p-0">
              {view.reads.map((read) => (
                <li
                  key={read.path}
                  data-testid="memory-search-read"
                  className="min-w-0 [overflow-wrap:anywhere]"
                >
                  <span className="text-foreground">{read.path}</span>
                  <span className="mx-sm opacity-50">·</span>
                  <span>
                    lines {read.from}–{read.to}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function ActivityGroup({
  groupKey,
  items,
  live,
  usage,
  onOpen,
}: {
  groupKey: string;
  items: ActivityItem[];
  live: boolean;
  usage?: TokenSpend;
  onOpen: (groupKey: string, trigger: HTMLButtonElement) => void;
}) {
  const [now, setNow] = useState(Date.now);
  // A row can be replaced by the result of the same call with a later timestamp. Keep the
  // earliest start this group has shown, so the live duration never steps back when it is.
  const anchoredStart = useRef<number | null>(null);
  const derivedStart = groupStartMs(items);
  if (derivedStart !== undefined) {
    anchoredStart.current =
      anchoredStart.current === null ? derivedStart : Math.min(anchoredStart.current, derivedStart);
  }
  const memory = items.filter(
    (item): item is ToolActivity => item.kind === "tool" && item.memory !== undefined,
  );
  const memoryView = memoryChipView(memory);
  const other = items.filter((item) => !(item.kind === "tool" && item.memory !== undefined));

  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [live]);

  const parts = groupSummaryParts(items, live, now, usage, anchoredStart.current ?? undefined);
  const runInfo =
    other.length === 0 ? null : (
      <button
        type="button"
        onClick={(event) => onOpen(groupKey, event.currentTarget)}
        aria-haspopup="dialog"
        data-testid="run-info"
        aria-label={`Run activity: ${parts.join(", ")}`}
        className={cn(
          "theme-radius inline-flex w-fit min-w-0 max-w-full self-start flex-wrap items-center gap-lg border border-border/70 bg-surface px-xl py-md text-left font-mono text-xs leading-5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground/40",
          "min-h-11 sm:min-h-0",
        )}
      >
        <ChevronIcon size={14} className="shrink-0" />
        {/* Each piece stays whole and the line wraps between pieces on a narrow screen. */}
        <span data-testid="run-info-summary" className="min-w-0">
          {parts.map((part, index) => (
            <Fragment key={part}>
              {index > 0 && " "}
              <span className="whitespace-nowrap">
                {index > 0 && (
                  <span aria-hidden="true" className="mr-md text-muted-foreground/60">
                    ·
                  </span>
                )}
                {part}
              </span>
            </Fragment>
          ))}
        </span>
      </button>
    );
  const memoryVisible = memory.length > 0 && memoryView !== null;
  if (runInfo === null && !memoryVisible) return null;
  return (
    <div
      data-testid="activity-group"
      className="isolate flex min-w-0 max-w-full flex-col items-start gap-sm"
    >
      {runInfo}
      {memoryVisible && <MemoryActivityChip items={memory} />}
    </div>
  );
}

const ACTION_BUTTON_CLASS = "h-9 w-full hover:bg-foreground/10";
/** The square track of the status line's plan switch. */
const PLAN_SWITCH_TRACK_CLASS =
  "relative block h-4 w-[30px] shrink-0 rounded-none border p-0 transition-colors duration-[120ms] ease-out motion-reduce:transition-none";
const BACKLOG_LONG_PRESS_MS = 500;
/** Matches `.bg-jobs-counts`: the one duration every dock swap uses. */
const DOCK_EXIT_MS = 160;

/** The old nodes must disappear in the swap frame, not linger through the enter. */
function dockPhaseExitMs(phase: DockPhase): number {
  return phase === "enter" ? 0 : DOCK_EXIT_MS;
}

function dockOrderClass(order: number): string | undefined {
  return order === 0 ? undefined : `dock-order-${order}`;
}

function dockPhaseAttr(phase: DockPhase): "exit" | "enter" | undefined {
  return phase === "settled" ? undefined : phase;
}

/**
 * A node that took part in a sweep has already been painted by its outer
 * animation. Applying the settled text animation afterwards would fade it a
 * second time, so suppress it until the keyed child's identity changes again
 * outside a sweep. `identity` must describe that child, not just its surface:
 * the status word swaps between a running and an idle element on the same
 * surface, and each of those remounts owns the settled 160 ms fade.
 */
function useDockTextIn(swap: boolean, identity: unknown): boolean {
  const previous = useRef(identity);
  const fresh = useRef(swap);
  if (previous.current !== identity) {
    previous.current = identity;
    fresh.current = swap;
  }
  if (!swap) fresh.current = false;
  return swap && fresh.current;
}

/** The enter leg mounts the incoming view in the swap frame, not in an effect. */
function dockScanPresence(
  presence: PresenceState,
  phase: DockPhase,
  present: boolean,
): PresenceState {
  return phase === "enter" ? { mounted: present, open: present } : presence;
}

function PlanTaskSwitch({
  present,
  phase,
  order,
  swap,
  pressed,
  onToggle,
}: {
  present: boolean;
  phase: DockPhase;
  order: number;
  swap: boolean;
  pressed: boolean;
  onToggle: () => void;
}) {
  const presence = dockScanPresence(usePresence(present, dockPhaseExitMs(phase)), phase, present);
  const textIn = useDockTextIn(swap, presence.mounted);
  // The exit keeps data-open for the sweep, but the leaving control is already
  // gone from the accessibility tree and cannot take focus or a pointer.
  const interactive = presence.open && phase !== "exit";
  if (!presence.mounted) return null;
  return (
    <button
      type="button"
      data-testid="plan-task-toggle"
      data-open={presence.open ? "true" : "false"}
      data-dock-phase={dockPhaseAttr(phase)}
      aria-pressed={pressed}
      aria-hidden={interactive ? undefined : true}
      inert={interactive ? undefined : true}
      tabIndex={interactive ? 0 : -1}
      title="Plan task"
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center gap-lg self-center rounded-none border-0 bg-transparent p-0 font-mono text-[11px] leading-4 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground/40",
        "dock-swap motion-reduce:transition-none",
        dockOrderClass(order),
        textIn && "dock-text-in",
        !interactive && "pointer-events-none",
      )}
      onPointerDown={(event) => {
        // Keep the composer focused so a phone's keyboard stays open.
        event.preventDefault();
      }}
      onClick={onToggle}
    >
      <span
        aria-hidden="true"
        data-testid="plan-task-switch-track"
        className={cn(
          PLAN_SWITCH_TRACK_CLASS,
          pressed ? "border-foreground bg-foreground" : "border-border bg-surface",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "absolute top-1/2 block h-3 w-3 -translate-y-1/2 rounded-none transition-[left,background-color] duration-[120ms] ease-out motion-reduce:transition-none",
            pressed ? "left-[15px] bg-background" : "left-px bg-muted-foreground",
          )}
        />
      </span>
      <span>Plan task</span>
    </button>
  );
}

/**
 * The one aria-live region for the dock's status word. The keyed child fades in
 * when the surface changes, and the whole word holds its last text for the exit
 * instead of disappearing between pages.
 */
function DockStatusWord({
  word,
  running,
  quiet = false,
  surface,
  phase,
  order,
  swap,
}: {
  word: string | null;
  running: boolean;
  /** The plan run has sent no frame within the retry budget: keep the word, stop the clock. */
  quiet?: boolean;
  surface: string;
  phase: DockPhase;
  order: number;
  swap: boolean;
}) {
  const present = word !== null;
  const presence = dockScanPresence(usePresence(present, dockPhaseExitMs(phase)), phase, present);
  const last = useRef<{ word: string; running: boolean; surface: string } | null>(
    word === null ? null : { word, running, surface },
  );
  if (word !== null) last.current = { word, running, surface };
  const shown = word === null ? last.current : { word, running, surface };
  // The keyed child changes branch (and remounts) when the run starts or stops,
  // even though the surface key stays the same.
  const textIdentity =
    shown === null
      ? null
      : `${shown.surface}:${shown.running ? "running" : "word"}:${presence.mounted}`;
  const textIn = useDockTextIn(swap, textIdentity);
  // A phased exit is leaving even though the frozen view still reports open.
  const leaving = !presence.open || phase === "exit";
  const textClass = textIn && "dock-text-in";

  return (
    <div
      aria-live="polite"
      data-open={presence.open ? "true" : "false"}
      data-dock-phase={dockPhaseAttr(phase)}
      aria-hidden={leaving ? true : undefined}
      inert={leaving ? true : undefined}
      tabIndex={leaving ? -1 : undefined}
      className={cn(
        "dock-swap min-w-0 truncate motion-reduce:transition-none",
        dockOrderClass(order),
        leaving && "pointer-events-none",
      )}
    >
      {presence.mounted &&
        shown !== null &&
        (shown.running ? (
          <div
            key={shown.surface}
            data-open={presence.open ? "true" : "false"}
            aria-hidden={leaving ? true : undefined}
            inert={leaving ? true : undefined}
            tabIndex={leaving ? -1 : undefined}
            className={cn("flex min-w-0", textClass)}
          >
            <WorkingIndicator running={shown.running} quiet={quiet} word={shown.word} />
          </div>
        ) : (
          <span
            key={shown.surface}
            data-open={presence.open ? "true" : "false"}
            aria-hidden={leaving ? true : undefined}
            inert={leaving ? true : undefined}
            tabIndex={leaving ? -1 : undefined}
            className={cn("block min-w-0 truncate", textClass)}
          >
            {shown.word}
          </span>
        ))}
    </div>
  );
}

/** One grid cell, two children: the arriving and the leaving action share a box. */
function DockAction({
  present,
  phase,
  order,
  swap,
  children,
}: {
  present: boolean;
  phase: DockPhase;
  order: number;
  swap: boolean;
  children: ReactNode;
}) {
  const presence = dockScanPresence(usePresence(present, dockPhaseExitMs(phase)), phase, present);
  const textIn = useDockTextIn(swap, presence.mounted);
  const interactive = presence.open && phase !== "exit";
  if (!presence.mounted) return null;
  return (
    <div
      data-open={presence.open ? "true" : "false"}
      data-dock-phase={dockPhaseAttr(phase)}
      aria-hidden={interactive ? undefined : true}
      inert={interactive ? undefined : true}
      tabIndex={interactive ? undefined : -1}
      className={cn(
        "dock-swap h-9 w-full motion-reduce:transition-none",
        dockOrderClass(order),
        textIn && "dock-text-in",
        !interactive && "pointer-events-none",
      )}
    >
      {children}
    </div>
  );
}
/** Space above the first message and below the last, on every viewport. */
const TRANSCRIPT_END_GAP = 16;

function SendIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="size-5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M22 2 11 13" />
      <path d="m22 2-7 20-4-9-9-4Z" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="size-5 text-destructive">
      <circle cx="12" cy="12" r="10" fill="currentColor" />
      <rect x="8" y="8" width="8" height="8" rx="1" fill="#fff" />
    </svg>
  );
}

function computedLineHeight(element: HTMLElement): number {
  const style = getComputedStyle(element);
  const lineHeight = Number.parseFloat(style.lineHeight);
  if (Number.isFinite(lineHeight) && lineHeight > 0) return lineHeight;
  const fontSize = Number.parseFloat(style.fontSize);
  return (Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16) * 1.25;
}

function useViewportHeight() {
  useEffect(() => {
    const root = document.documentElement;
    const viewport = window.visualViewport;
    let frame: number | null = null;
    let lastHeight = -1;
    let lastOffset = -1;

    const apply = () => {
      frame = null;
      const height = viewport?.height ?? window.innerHeight;
      const offset = viewport?.offsetTop ?? 0;
      if (!Number.isFinite(height) || height <= 0) return;
      if (Math.abs(height - lastHeight) < 0.5 && Math.abs(offset - lastOffset) < 0.5) return;
      lastHeight = height;
      lastOffset = offset;
      root.style.setProperty("--app-height", `${height}px`);
      root.style.setProperty("--app-shift", `${offset}px`);
    };
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(apply);
    };

    apply();
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", schedule);
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    return () => {
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", schedule);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      if (frame !== null) cancelAnimationFrame(frame);
      root.style.removeProperty("--app-height");
      root.style.removeProperty("--app-shift");
    };
  }, []);
}

interface Attachment {
  key: string;
  preview: string;
  name: string;
  status: "uploading" | "ready" | "error";
  id?: string;
  error?: string;
}

let attachmentKey = 0;

/** Images picked or pasted into the composer, uploaded as soon as they are added. */
function useAttachments() {
  const [items, setItems] = useState<Attachment[]>([]);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(
    () => () => {
      for (const item of itemsRef.current) URL.revokeObjectURL(item.preview);
    },
    [],
  );

  const add = useCallback((files: Iterable<File>) => {
    for (const file of files) {
      const key = `a${++attachmentKey}`;
      const preview = URL.createObjectURL(file);
      setItems((current) => [...current, { key, preview, name: file.name, status: "uploading" }]);
      uploadMedia(file).then(
        (ref) =>
          setItems((current) =>
            current.map((item) =>
              item.key === key ? { ...item, status: "ready", id: ref.id } : item,
            ),
          ),
        (error: unknown) =>
          setItems((current) =>
            current.map((item) =>
              item.key === key
                ? {
                    ...item,
                    status: "error",
                    error: error instanceof Error ? error.message : "Upload failed",
                  }
                : item,
            ),
          ),
      );
    }
  }, []);

  const remove = useCallback((key: string) => {
    setItems((current) => {
      const item = current.find((entry) => entry.key === key);
      if (item !== undefined) URL.revokeObjectURL(item.preview);
      return current.filter((entry) => entry.key !== key);
    });
  }, []);

  const clear = useCallback((sent: readonly string[]) => {
    setItems((current) => {
      for (const item of current) if (sent.includes(item.key)) URL.revokeObjectURL(item.preview);
      return current.filter((item) => !sent.includes(item.key));
    });
  }, []);

  /** Puts already uploaded media back, such as the images of a steer taken back. */
  const restore = useCallback((ids: readonly string[]) => {
    setItems((current) => [
      ...current,
      ...ids.map((id) => ({
        key: `a${++attachmentKey}`,
        preview: mediaUrl(id),
        name: id,
        status: "ready" as const,
        id,
      })),
    ]);
  }, []);

  return { items, add, remove, clear, restore };
}

function PlusIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="size-5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function AttachmentStrip({
  items,
  onRemove,
}: {
  items: Attachment[];
  onRemove: (key: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <ul
      aria-label="Attachments"
      data-testid="composer-attachments"
      className="flex gap-lg overflow-x-auto px-xl pt-xl pb-xs"
    >
      {items.map((item, index) => (
        <li
          key={item.key}
          data-status={item.status}
          className="relative shrink-0"
          title={item.error ?? item.name}
        >
          <img
            src={item.preview}
            alt={`Attachment ${index + 1}`}
            className={cn(
              "block size-16 rounded-sm border object-cover",
              item.status === "error" ? "border-destructive opacity-60" : "border-foreground/15",
              item.status === "uploading" && "animate-pulse opacity-60",
            )}
          />
          {item.status === "error" && (
            <span className="absolute inset-x-0 bottom-0 truncate bg-destructive px-sm font-mono text-[9px] leading-4 text-white">
              {item.error}
            </span>
          )}
          <button
            type="button"
            aria-label={`Remove attachment ${index + 1}`}
            className="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full bg-foreground font-mono text-[11px] leading-none text-background"
            onClick={() => onRemove(item.key)}
          >
            <CloseIcon size={12} />
          </button>
        </li>
      ))}
    </ul>
  );
}

export function Composer({
  tasksPage,
  projectMentions,
  running,
  send,
  stop,
  unsendSteer,
  addTask,
  projects,
  error,
  onDismissError,
  textareaRef,
  inputTestId,
  sendTestId,
  attachTestId,
  inputLabel,
  placeholder,
  draftKey,
  clearDraft,
  planDraft = false,
  dockSwap = true,
  dockPhase = "settled",
  commands,
  fullscreen = false,
  onExitFullscreen,
  runControls = true,
  replyKey = null,
}: {
  tasksPage: boolean;
  /** When set, @project suggestions work even if this is not the create-task composer. */
  projectMentions?: boolean;
  running: boolean;
  send: (text: string, mode?: MessageMode, attachments?: string[]) => Promise<boolean>;
  stop: () => Promise<void>;
  unsendSteer?: () => Promise<QueuedMessage | null>;
  /** Without a project a subtask takes its parent's, and a top-level task gets none. */
  addTask: (
    text: string,
    attachments: string[],
    project?: string,
    options?: { backlog?: boolean; plan?: boolean; status?: TaskStatus; body?: string },
    draft?: { key: string; text: string },
  ) => Promise<boolean>;
  /** Known project names, A–Z, for the `@` autocomplete. */
  projects: string[];
  error: string | null;
  onDismissError: () => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  inputTestId?: string;
  sendTestId?: string;
  attachTestId?: string;
  inputLabel?: string;
  placeholder?: string;
  /** Stable instance: text drafts are stored per target instead of remounting. */
  draftKey?: string;
  /** The status line's plan-draft toggle was left on for this session. */
  planDraft?: boolean;
  /** The settled text animation still applies to a lane changing outside a sweep. */
  dockSwap?: boolean;
  /** The top-line sweep phase; the action lanes share the cell's third slot. */
  dockPhase?: DockPhase;
  /** Slash commands drawn as ghost text in the composer's own space. */
  commands?: ComposerCommand[];
  /** The tasks page is showing the open task's body at full width. */
  fullscreen?: boolean;
  /** Escape in the dock leaves full screen instead of touching the draft. */
  onExitFullscreen?: () => void;
  /** Stop/steer need a transport that can interrupt; bots hide them rather than no-op. */
  runControls?: boolean;
  /** The surface whose reply bar sits above this composer's textarea. */
  replyKey?: string | null;
  /** A successful Retry consumes the exact draft that was restored for its failed row. */
  clearDraft?: {
    key: string;
    text: string;
    attachmentIds: string[];
    request: number;
  } | null;
}) {
  const reply = useChatReply(replyKey);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const key = draftKey ?? "default";
  const value = drafts[key] ?? "";
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const setValue = (text: string) => {
    setDrafts((all) => ({ ...all, [key]: text }));
  };
  const [caret, setCaret] = useState<number | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [commandIndex, setCommandIndex] = useState(0);
  const [commandIndexQuery, setCommandIndexQuery] = useState<string | null>(null);
  const [commandDismissed, setCommandDismissed] = useState<string | null>(null);
  const [commandError, setCommandError] = useState<string | null>(null);
  const paletteRef = useRef<HTMLDivElement>(null);
  const commandPaletteOpen = useRef(false);
  const [backlog, setBacklog] = useState(false);
  const backlogPress = useRef<{ timer: number; x: number; y: number } | null>(null);
  const suppressAddClick = useRef(false);
  // Bumped by every user edit, so a failed send can tell an untouched composer from a new draft.
  const draftRevision = useRef(0);
  const mentions = projectMentions ?? tasksPage;
  const mention = mentions && caret !== null ? mentionAt(value, caret) : null;
  const suggestions = mention === null ? [] : projectSuggestions(projects, mention.query);
  const suggesting = mention !== null && dismissedAt !== mention.start && suggestions.length > 0;
  const active = suggesting ? Math.min(activeIndex, suggestions.length - 1) : -1;
  const query = commands === undefined ? null : commandQuery(value);
  const commandMatches = useMemo(
    () => (commands === undefined || query === null ? null : matchCommands(commands, query)),
    [commands, query],
  );
  const commandOpen =
    query !== null &&
    commandMatches !== null &&
    commandMatches.matches.length > 0 &&
    commandDismissed !== query;
  const commandActive =
    commandOpen && commandMatches !== null
      ? commandIndexQuery === query
        ? Math.min(Math.max(commandIndex, 0), commandMatches.matches.length - 1)
        : commandMatches.index
      : -1;
  const shownError = error ?? commandError;
  const attachments = useAttachments();
  const attachmentsRef = useRef(attachments.items);
  attachmentsRef.current = attachments.items;
  const lastClearedDraft = useRef<number | null>(null);
  const uploading = attachments.items.some((item) => item.status === "uploading");
  const failed = attachments.items.some((item) => item.status === "error");
  const readyIds = attachments.items.flatMap((item) =>
    item.status === "ready" && item.id !== undefined ? [item.id] : [],
  );
  const formRef = useRef<HTMLFormElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const rowWidthRef = useRef<number | null>(null);

  const hasText = value.trim().length > 0;
  const steering = running && runControls;
  // A task still needs a title; a chat message can be images alone.
  const canSend =
    !uploading &&
    !failed &&
    (!running || runControls) &&
    (hasText || (!tasksPage && readyIds.length > 0));

  // Retrying from the failed row clears only the draft it restored; text typed since wins.
  // Match the draft key and the raw submitted text, not a parsed title or another target.
  useEffect(() => {
    if (clearDraft === null || clearDraft === undefined) return;
    if (lastClearedDraft.current === clearDraft.request) return;
    lastClearedDraft.current = clearDraft.request;
    if (draftsRef.current[clearDraft.key] !== clearDraft.text) return;
    setDrafts((all) =>
      all[clearDraft.key] === clearDraft.text ? { ...all, [clearDraft.key]: "" } : all,
    );
    const restored = new Set(clearDraft.attachmentIds);
    const keys = attachmentsRef.current
      .filter((item) => item.id !== undefined && restored.has(item.id))
      .map((item) => item.key);
    if (keys.length > 0) attachments.clear(keys);
  }, [attachments.clear, clearDraft]);

  const addAttachments = (files: Iterable<File>) => {
    draftRevision.current += 1;
    attachments.add(files);
  };
  const removeAttachment = (key: string) => {
    draftRevision.current += 1;
    attachments.remove(key);
  };
  const picker = useMediaPicker(addAttachments, { testId: attachTestId ?? "attach-input" });

  const clearBacklogPress = useCallback(() => {
    const press = backlogPress.current;
    if (press !== null) window.clearTimeout(press.timer);
    backlogPress.current = null;
  }, []);

  useEffect(() => {
    if (!tasksPage) {
      clearBacklogPress();
      setBacklog(false);
      return;
    }
    const onMove = (event: PointerEvent) => {
      const press = backlogPress.current;
      if (press === null) return;
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 10) return;
      clearBacklogPress();
    };
    const onUp = () => clearBacklogPress();
    const onCancel = () => clearBacklogPress();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      clearBacklogPress();
      setBacklog(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
      clearBacklogPress();
    };
  }, [clearBacklogPress, tasksPage]);

  const startBacklogPress = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!tasksPage || !event.isPrimary) return;
    clearBacklogPress();
    suppressAddClick.current = false;
    const x = event.clientX;
    const y = event.clientY;
    backlogPress.current = {
      x,
      y,
      timer: window.setTimeout(() => {
        backlogPress.current = null;
        suppressAddClick.current = true;
        setBacklog((current) => !current);
        haptic();
      }, BACKLOG_LONG_PRESS_MS),
    };
  };

  const resizeTextarea = useCallback(() => {
    const element = textareaRef.current;
    if (!element) return;
    const style = getComputedStyle(element);
    const lineHeight = computedLineHeight(element);
    const paddingY =
      (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
    const borderY =
      (Number.parseFloat(style.borderTopWidth) || 0) +
      (Number.parseFloat(style.borderBottomWidth) || 0);
    const minHeight = Number.parseFloat(style.minHeight) || 0;
    const maxHeight = lineHeight * 8 + paddingY + borderY;

    element.style.height = "0px";
    const scrollHeight = element.scrollHeight;
    const oneLineHeight = Math.max(minHeight, lineHeight + paddingY);
    const contentHeight = scrollHeight + borderY;
    const singleLine = element.value.length === 0 || scrollHeight <= lineHeight + paddingY + 0.5;
    const nextHeight = Math.min(
      Math.max(singleLine ? oneLineHeight : contentHeight, minHeight),
      maxHeight,
    );

    element.style.height = `${nextHeight}px`;
    element.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
    if (singleLine) element.scrollTop = 0;
  }, [textareaRef]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: value drives the autosize and caret reset
  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    resizeTextarea();
    if (element.value.length === 0) element.setSelectionRange(0, 0);
  }, [value, resizeTextarea]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: value and matches drive the autosize and palette growth
  useLayoutEffect(() => {
    const element = textareaRef.current;
    const wasOpen = commandPaletteOpen.current;
    commandPaletteOpen.current = commandOpen;
    resizeTextarea();
    if (!commandOpen || commandActive < 0) {
      // The overlay can make the composer taller than its text; restore the text height.
      if (wasOpen && element !== null) {
        element.style.height = "";
        resizeTextarea();
      }
      return;
    }
    const overlay = paletteRef.current;
    if (element === null || overlay === null) return;
    const style = getComputedStyle(element);
    const borderY =
      (Number.parseFloat(style.borderTopWidth) || 0) +
      (Number.parseFloat(style.borderBottomWidth) || 0);
    const needed = overlay.scrollHeight + borderY;
    const current = Number.parseFloat(element.style.height) || 0;
    if (needed > current) element.style.height = `${needed}px`;
    element.style.overflowY = "hidden";
  }, [commandActive, commandMatches, commandOpen, resizeTextarea, value]);

  useEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    rowWidthRef.current = row.getBoundingClientRect().width;

    const observer = new ResizeObserver(() => {
      const width = row.getBoundingClientRect().width;
      if (rowWidthRef.current !== null && Math.abs(width - rowWidthRef.current) < 0.5) return;
      rowWidthRef.current = width;
      resizeTextarea();
    });
    observer.observe(row);

    let frame: number | null = null;
    const handleOrientation = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        rowWidthRef.current = null;
        resizeTextarea();
      });
    };
    window.addEventListener("orientationchange", handleOrientation);
    return () => {
      observer.disconnect();
      window.removeEventListener("orientationchange", handleOrientation);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [resizeTextarea]);

  const submit = async (mode: MessageMode) => {
    if (!canSend) return;
    const element = textareaRef.current;
    const text = value;
    const held = reply.reply;
    const outgoing = held === null ? text : composeReplyText(held.excerpt, text);
    const ids = readyIds;
    const sentKeys = attachments.items.map((item) => item.key);
    const parsed = tasksPage ? parseProjectToken(text, projects) : null;
    const sentRevision = draftRevision.current;

    // Clear the draft when the send starts: the optimistic bubble is the only feedback
    // while the request is in flight. Snapshot the text and attachments for a rejection.
    setValue("");
    attachments.clear(sentKeys);
    if (element !== null) {
      element.value = "";
      resizeTextarea();
      element.focus({ preventScroll: true });
      element.setSelectionRange(0, 0);
    }

    let sent: boolean;
    if (parsed !== null) {
      sent = await addTask(
        parsed.title,
        ids,
        parsed.project ?? undefined,
        planDraft ? { plan: true } : backlog ? { backlog: true } : undefined,
        { key, text },
      );
    } else {
      sent = await send(outgoing, mode, ids);
    }
    if (!sent) {
      // A draft typed while the request was pending wins over the rejected text.
      if (draftRevision.current !== sentRevision) return;
      setValue(text);
      attachments.restore(ids);
      if (element !== null) {
        element.value = text;
        resizeTextarea();
        element.focus({ preventScroll: true });
        element.setSelectionRange(text.length, text.length);
      }
      return;
    }
    haptic();
    reply.clearReply();
    if (backlog) setBacklog(false);
  };

  const runCommand = async (command: ComposerCommand) => {
    if (command.unavailable !== null) return;
    const outcome = await command.run();
    if (outcome !== null) {
      setCommandError(outcome);
      return;
    }
    setCommandError(null);
    draftRevision.current += 1;
    setValue("");
    const element = textareaRef.current;
    if (element === null) return;
    element.value = "";
    resizeTextarea();
    element.focus({ preventScroll: true });
    element.setSelectionRange(0, 0);
  };

  const accept = (name: string) => {
    if (mention === null) return;
    const next = acceptMention(value, mention, name);
    setValue(next.text);
    setCaret(next.caret);
    setActiveIndex(0);
    if (error !== null) onDismissError();
    requestAnimationFrame(() => {
      const element = textareaRef.current;
      if (element === null) return;
      element.focus({ preventScroll: true });
      element.setSelectionRange(next.caret, next.caret);
    });
  };

  return (
    <form
      ref={formRef}
      data-testid="composer-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(steering ? "steer" : "queue");
      }}
      onDragOver={(event) => {
        if (![...event.dataTransfer.types].includes("Files")) return;
        event.preventDefault();
      }}
      onDrop={(event) => {
        const files = [...event.dataTransfer.files].filter((file) =>
          file.type.startsWith("image/"),
        );
        if (files.length === 0) return;
        event.preventDefault();
        addAttachments(files);
      }}
    >
      {suggesting && (
        <ProjectSuggestions
          anchor={formRef}
          items={suggestions}
          active={active}
          onHover={setActiveIndex}
          onAccept={(item) => accept(item.name)}
        />
      )}
      {reply.reply !== null && (
        <div
          data-testid="composer-reply"
          className="flex items-center gap-lg border-b border-border/70 px-xl py-sm"
        >
          <ReplyIcon size={14} className="shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4 text-muted-foreground">
            {reply.reply.excerpt}
          </span>
          <button
            type="button"
            aria-label="Cancel reply"
            data-testid="composer-reply-cancel"
            className="grid size-5 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
            onClick={() => {
              reply.clearReply();
            }}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      )}
      {shownError !== null && (
        <p
          id="composer-error"
          role="alert"
          data-testid="composer-error"
          className="px-xl pt-md font-mono text-[11px] leading-4 text-destructive"
        >
          {shownError}
        </p>
      )}
      <AttachmentStrip items={attachments.items} onRemove={removeAttachment} />
      <div ref={rowRef} className="flex w-full items-end gap-sm p-md">
        {picker.input}
        <div className="flex h-9 w-9 shrink-0 items-stretch">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={tasksPage ? "Attach image to task" : "Attach image"}
            data-testid="composer-plus"
            className={ACTION_BUTTON_CLASS}
            onClick={picker.open}
          >
            <PlusIcon />
          </Button>
        </div>
        <div className="relative min-w-0 flex-1">
          <Textarea
            ref={textareaRef}
            data-testid={inputTestId}
            aria-invalid={shownError !== null ? true : undefined}
            aria-errormessage={shownError !== null ? "composer-error" : undefined}
            aria-label={inputLabel ?? (tasksPage ? "New task" : "Message")}
            rows={1}
            className={cn("bg-transparent", backlog && "placeholder:text-muted-foreground/60")}
            value={value}
            aria-autocomplete={mentions ? "list" : undefined}
            aria-controls={suggesting ? "project-suggestions" : undefined}
            aria-activedescendant={suggesting ? `project-suggestion-${active}` : undefined}
            onSelect={(event) => {
              if (mentions) setCaret(event.currentTarget.selectionStart);
            }}
            onBlur={() => setCaret(null)}
            placeholder={
              placeholder ??
              (tasksPage ? (backlog ? "New backlog task" : "New task") : "Message pi")
            }
            onChange={(event) => {
              draftRevision.current += 1;
              setValue(event.target.value);
              setCommandDismissed(null);
              setCommandIndexQuery(null);
              if (commandError !== null) setCommandError(null);
              if (mentions) {
                setCaret(event.target.selectionStart);
                setActiveIndex(0);
                setDismissedAt(null);
              }
              if (error !== null) onDismissError();
            }}
            onPaste={(event) => {
              const files = [...event.clipboardData.files].filter((file) =>
                file.type.startsWith("image/"),
              );
              if (files.length === 0) return;
              event.preventDefault();
              addAttachments(files);
            }}
            onKeyDown={(event) => {
              if (commandOpen && commandMatches !== null && !event.nativeEvent.isComposing) {
                const count = commandMatches.matches.length;
                if (event.key === "Tab" || event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const step =
                    event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey) ? -1 : 1;
                  const next = (commandActive + step + count) % count;
                  setCommandIndex(next);
                  setCommandIndexQuery(query);
                  return;
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  const selected: ComposerCommand | undefined =
                    commandMatches.matches[commandActive]?.command;
                  if (selected !== undefined && selected.unavailable === null) {
                    void runCommand(selected);
                  }
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setCommandDismissed(query);
                  return;
                }
              }
              if (suggesting && !event.nativeEvent.isComposing) {
                const count = suggestions.length;
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setActiveIndex((active + (event.key === "ArrowDown" ? 1 : count - 1)) % count);
                  return;
                }
                if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
                  event.preventDefault();
                  const item = suggestions[active];
                  if (item !== undefined) accept(item.name);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setDismissedAt(mention?.start ?? null);
                  return;
                }
              }
              // The palette and the mentions above own Escape first; only then does it leave
              // full screen, so one press never dismisses two surfaces.
              if (event.key === "Escape" && fullscreen) {
                event.preventDefault();
                onExitFullscreen?.();
                return;
              }
              // ArrowUp in an empty composer takes back the newest steer the run has not reached.
              if (
                event.key === "ArrowUp" &&
                unsendSteer !== undefined &&
                value.length === 0 &&
                attachments.items.length === 0 &&
                !event.shiftKey &&
                !event.altKey &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void unsendSteer().then((steer) => {
                  if (steer === null) return;
                  draftRevision.current += 1;
                  setValue(steer.text);
                  if (steer.attachments !== undefined) attachments.restore(steer.attachments);
                  const element = textareaRef.current;
                  if (element === null) return;
                  requestAnimationFrame(() =>
                    element.setSelectionRange(steer.text.length, steer.text.length),
                  );
                });
                return;
              }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit(steering ? "steer" : "queue");
              }
            }}
          />
          {commandOpen && query !== null && commandMatches !== null && (
            <ComposerPalette
              ref={paletteRef}
              value={value}
              matches={commandMatches.matches}
              active={commandActive}
            />
          )}
        </div>
        <div className="dock-stack h-9 w-9 shrink-0 items-stretch">
          <DockAction present={tasksPage} phase={dockPhase} order={3} swap={dockSwap}>
            <Button
              type="submit"
              variant="ghost"
              size="icon"
              aria-label="Add task"
              aria-pressed={backlog}
              data-testid="add-task"
              data-backlog={backlog ? "true" : undefined}
              title={backlog ? "Add to backlog" : "Add task"}
              className={cn(ACTION_BUTTON_CLASS, backlog && "text-muted-foreground")}
              disabled={!canSend}
              onPointerDown={startBacklogPress}
              onClick={(event) => {
                if (!suppressAddClick.current) return;
                suppressAddClick.current = false;
                event.preventDefault();
              }}
            >
              <span className="flex flex-col items-center justify-center gap-xs">
                <SendIcon />
                {backlog && (
                  <span
                    data-testid="backlog-chip"
                    className="font-mono text-[7px] leading-none tracking-tight"
                  >
                    Backlog
                  </span>
                )}
              </span>
            </Button>
          </DockAction>
          <DockAction
            present={!tasksPage && steering && !hasText && attachments.items.length === 0}
            phase={dockPhase}
            order={3}
            swap={dockSwap}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Stop"
              data-testid={sendTestId === "task-agent-send" ? "task-agent-stop" : undefined}
              className={ACTION_BUTTON_CLASS}
              onClick={() => {
                haptic([12, 40, 12]);
                void stop();
              }}
            >
              <StopIcon />
            </Button>
          </DockAction>
          <DockAction
            present={!tasksPage && steering && (hasText || attachments.items.length > 0)}
            phase={dockPhase}
            order={3}
            swap={dockSwap}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Steer"
              data-testid={sendTestId === "task-agent-send" ? "task-agent-steer" : sendTestId}
              className={ACTION_BUTTON_CLASS}
              disabled={!canSend}
              onClick={() => void submit("steer")}
            >
              <SendIcon />
            </Button>
          </DockAction>
          <DockAction present={!tasksPage && !steering} phase={dockPhase} order={3} swap={dockSwap}>
            <Button
              type="submit"
              variant="ghost"
              size="icon"
              aria-label="Send"
              data-testid={sendTestId}
              className={ACTION_BUTTON_CLASS}
              disabled={!canSend}
            >
              <SendIcon />
            </Button>
          </DockAction>
        </div>
      </div>
    </form>
  );
}

/**
 * The row above the oldest loaded message. Coming within a screen of it loads the page before;
 * the stick hook keeps the message on screen in place while the older ones land above it.
 */
function EarlierMessages({
  history,
  scroller,
  attached,
}: {
  history: HistoryControl;
  scroller: { current: HTMLElement | null };
  attached: boolean;
}) {
  const row = useRef<HTMLDivElement | null>(null);
  const { loadEarlier, loading } = history;

  useEffect(() => {
    const element = row.current;
    const root = scroller.current;
    if (element === null || root === null || loading) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        // Before the first scroll to the end the row is in view; only load once the reader
        // has moved off the end, or when the loaded part does not fill the screen.
        if (attached && root.scrollHeight > root.clientHeight + 1) return;
        void loadEarlier();
      },
      { root, rootMargin: "800px 0px 0px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [attached, loadEarlier, loading, scroller]);

  return (
    <div
      ref={row}
      data-testid="earlier-messages"
      data-stick-skip=""
      className="py-sm text-center font-mono text-[11px] text-muted-foreground"
    >
      {loading ? "Loading earlier messages…" : "Earlier messages"}
    </div>
  );
}

/**
 * The one transcript row renderer. The main chat and the plan chat both pass their
 * grouped timeline here; neither owns a second copy of message/activity rendering.
 */
export function TranscriptRows({
  groups,
  timeline,
  running = false,
  onSteer,
  onCancelQueued,
  onOpen,
  surfaceKey = "main",
}: {
  groups: TimelineGroup[];
  timeline: TimelineItem[];
  running?: boolean;
  onSteer?: (text: string) => void;
  onCancelQueued?: (id: string) => unknown;
  onOpen?: (run: string, trigger: HTMLButtonElement) => void;
  surfaceKey?: string;
}) {
  const liveKey = useMemo(
    () => liveActivityGroupKey(timeline, groups, running),
    [timeline, groups, running],
  );
  return (
    <>
      {groups.map((group, index) => {
        if (group.kind === "message") {
          return (
            <MemoMessageBubble
              key={group.key}
              message={group.message}
              surfaceKey={surfaceKey}
              {...(onSteer === undefined ? {} : { onSteer })}
              {...(onCancelQueued === undefined ? {} : { onCancelQueued })}
            />
          );
        }
        const next = groups[index + 1];
        const usage =
          next?.kind === "message" && next.message.role === "assistant"
            ? next.message.usage
            : undefined;
        return (
          <ActivityGroup
            key={group.key}
            groupKey={group.key}
            items={group.items}
            live={group.key === liveKey}
            usage={usage}
            onOpen={onOpen ?? (() => undefined)}
          />
        );
      })}
    </>
  );
}

export function ChatView({
  timeline,
  running,
  quiet = false,
  thinking,
  interrupted,
  runError,
  dismissRunError,
  delegates,
  jobs = [],
  ready,
  tasks,
  planning = [],
  taskActivity,
  archivedCount = 0,
  send,
  stop,
  unsendSteer,
  cancelQueued,
  pendingSteers = 0,
  applyTasks,
  stats,
  refreshStats,
  history,
}: ChatViewProps) {
  useViewportHeight();
  const pager = usePager(PAGES.length, pageFromLocation());
  const wide = useWide();
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [jobsSheet, setJobsSheet] = useState<BackgroundJobsKind | null>(null);
  const closeJobsSheet = useCallback(() => {
    setJobsSheet(null);
    // A sheet is a detour; closing it returns the operator to the composer.
    window.requestAnimationFrame(() => {
      if (pager.page === CHAT_PAGE) composerRef.current?.focus({ preventScroll: true });
    });
  }, [pager.page]);
  const lastVibratedPage = useRef(pager.page);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [optimisticTasks, setOptimisticTasks] = useState<OptimisticTask[]>([]);
  const [draftClear, setDraftClear] = useState<{
    key: string;
    text: string;
    attachmentIds: string[];
    request: number;
  } | null>(null);
  const draftClearSequence = useRef(0);
  const [activityRun, setActivityRun] = useState<string | null | undefined>(
    activityRunFromLocation,
  );
  const [activityJobId, setActivityJobId] = useState<string | null>(null);
  const activityTriggerRef = useRef<HTMLButtonElement | null>(null);
  const tasksPage = pager.page === TASKS_PAGE;
  const chatPage = pager.page === CHAT_PAGE;
  // An error belongs to the page it was raised on.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on page change only
  useEffect(() => setComposerError(null), [pager.page]);
  const statsPage = pager.page === STATS_PAGE;
  // A working task is still live work, so its project stays part of the vocabulary.
  const projects = useMemo(
    () => projectsOf(tasks.filter((task) => isActiveStatus(task.status))),
    [tasks],
  );
  const [pageAnimating, setPageAnimating] = useState(false);
  const [taskSelection, setTaskSelection] = useState<{ id: string; request: number } | null>(null);
  const [composerMode, setComposerMode] = useState<
    "create" | "task-chat" | "task-plan" | "collapsed"
  >("create");
  const [planDraft, setPlanDraft] = useState(readPlanTaskDraft);
  const [taskDock, setTaskDock] = useState<TaskDockSession | null>(null);
  const [taskSurfaceStatus, setTaskSurfaceStatus] = useState<TaskSurfaceStatus | null>(null);
  const [taskRunError, setTaskRunError] = useState<TaskRunErrorSurface | null>(null);
  const dockOverlay = tasksPage && composerMode === "task-plan";
  const wantTaskDock = tasksPage && (composerMode === "task-chat" || composerMode === "task-plan");
  const dockToTask = wantTaskDock && taskDock !== null;
  const hideTasksComposer =
    statsPage || (tasksPage && (composerMode === "collapsed" || composerMode === "task-plan"));
  const showPlanToggle = tasksPage && !wantTaskDock && !hideTasksComposer;
  const dockSurface = tasksPage ? (wantTaskDock ? "dock" : "create") : "chat";
  // Each surface speaks for itself: the open task's plan run on the tasks page,
  // the main conversation's run everywhere else. No task open means an empty slot.
  const chatStatusWord = running ? workingWord(thinking) : ready ? "idle" : "connecting";
  const statusWord = tasksPage ? (taskSurfaceStatus?.word ?? null) : chatStatusWord;
  const statusRunning = tasksPage ? statusWord === "planning" : running;
  const statusQuiet = tasksPage ? taskSurfaceStatus?.quiet === true : quiet;
  // The top line sweeps as one unit: freeze the old identities, swap while every
  // node is transparent, then enter from the final x. The composer stays live.
  const reducedMotion = useReducedMotion();
  const dockScan = useDockScan(
    {
      surface: dockSurface,
      plan: showPlanToggle,
      word: statusWord,
      running: statusRunning,
      quiet: statusQuiet,
      jobs: chatPage,
      hidden: hideTasksComposer,
    },
    !reducedMotion,
  );
  const dockSwap = dockScan.phase === "settled" && !reducedMotion;
  // One header, fed by the active surface: the open task's plan run on the tasks
  // page when it has one, the main conversation everywhere else (and as the
  // fallback, so a chat failure stays visible while a task is open).
  const taskError = tasksPage ? (taskRunError?.error ?? null) : null;
  const shownRunError = taskError ?? runError;
  const dismissShownRunError =
    taskError !== null && taskRunError !== null ? taskRunError.dismiss : dismissRunError;
  const lastPagerState = useRef({ page: pager.page, dragging: pager.dragging });
  // Paint the server's row instead of the card it replaces in the same render: a push and
  // the create response can both land before the cleanup effect below runs.
  const shownTasks = useMemo(() => {
    if (optimisticTasks.length === 0) return tasks;
    const painted = optimisticTasks.filter(
      (item) => !tasks.some((task) => matchesCreatedTask(item, task)),
    );
    return painted.length === 0 ? tasks : [...tasks, ...painted.map((item) => item.task)];
  }, [tasks, optimisticTasks]);

  // The detail TasksView reports as open. It clears on close, so the next press starts
  // from the most recent ring entry instead of advancing from a detail that is gone.
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const ledgerTasksRef = useRef(tasks);
  ledgerTasksRef.current = tasks;
  const [cycleHint, setCycleHint] = useState<TaskCycleHint | null>(null);
  const cycleHintTimer = useRef<number | null>(null);
  const rememberOpenedTask = useCallback((id: string) => {
    rememberRecentTask(id, ledgerTasksRef.current);
    setOpenTaskId(id);
  }, []);
  const openCycledTask = useCallback(
    (id: string) => {
      // The detail learns the open through TasksView as well; doing it here keeps the
      // ring and the cycle position current even if the ledger is not ready to paint yet.
      rememberOpenedTask(id);
      pager.setPage(TASKS_PAGE);
      setTaskSelection((current) => ({ id, request: (current?.request ?? 0) + 1 }));
    },
    [pager.setPage, rememberOpenedTask],
  );
  const showCycleHint = useCallback((hint: TaskCycleHint) => {
    haptic();
    setCycleHint(hint);
    if (cycleHintTimer.current !== null) window.clearTimeout(cycleHintTimer.current);
    cycleHintTimer.current = window.setTimeout(() => {
      cycleHintTimer.current = null;
      setCycleHint(null);
    }, TASK_CYCLE_HINT_MS);
  }, []);
  const resetTaskCycle = useTaskCycle({
    tasks,
    currentId: openTaskId,
    onOpen: openCycledTask,
    onHint: showCycleHint,
  });
  const handleTaskDetailChange = useCallback(
    (id: string | null) => {
      setOpenTaskId(id);
      // A closed detail is not a position in the ring; the next press starts from the front.
      if (id === null) resetTaskCycle();
    },
    [resetTaskCycle],
  );
  const commandTaskId = tasksPage
    ? wantTaskDock
      ? (taskDock?.taskId ?? openTaskId)
      : openTaskId
    : null;
  const commandTask = useMemo(() => {
    const task =
      commandTaskId === null ? undefined : shownTasks.find((item) => item.id === commandTaskId);
    return task === undefined ? null : { id: task.id, title: task.title };
  }, [commandTaskId, shownTasks]);
  const removeOpenTask = useCallback(
    async (id: string) => {
      const outcome = await removeTask(id);
      if (!outcome.ok) return outcome.error;
      applyTasks(outcome.ledger);
      setOpenTaskId(null);
      resetTaskCycle();
      return null;
    },
    [applyTasks, resetTaskCycle],
  );
  const commands = useMemo(
    () =>
      composerCommands({
        task: commandTask,
        desktop: wide,
        fullscreen,
        remove: removeOpenTask,
        toggleFullscreen: () => setFullscreen((current) => !current),
      }),
    [commandTask, fullscreen, removeOpenTask, wide],
  );

  // Full screen only exists over an open detail on the wide tasks page. A task change
  // alone keeps it, so Ctrl+Tab shows the next body at the same width.
  useEffect(() => {
    if (openTaskId === null || pager.page !== TASKS_PAGE || !wide) setFullscreen(false);
  }, [openTaskId, pager.page, wide]);

  useEffect(() => {
    return () => {
      if (cycleHintTimer.current !== null) window.clearTimeout(cycleHintTimer.current);
    };
  }, []);

  // A task event can land before the create response. Retire the painted card as soon as
  // a row that was not already in the ledger at paint time carries the same title.
  useEffect(() => {
    if (optimisticTasks.length === 0) return;
    setOptimisticTasks((current) => {
      const next = current.filter((item) => !tasks.some((task) => matchesCreatedTask(item, task)));
      return next.length === current.length ? current : next;
    });
  }, [tasks, optimisticTasks]);

  useEffect(() => {
    if (statsPage) refreshStats?.();
  }, [statsPage, refreshStats]);

  // A page change is the only thing worth a tap of haptics; a snap back to the
  // same page, the first render, and layout-only renders all stay silent.
  useEffect(() => {
    if (lastVibratedPage.current === pager.page) return;
    lastVibratedPage.current = pager.page;
    haptic(10);
  }, [pager.page]);

  // Keep the dock's blur off for the whole pager movement, including a drag that
  // snaps back to the page it started on.
  useLayoutEffect(() => {
    const previous = lastPagerState.current;
    lastPagerState.current = { page: pager.page, dragging: pager.dragging };
    if (previous.page === pager.page && previous.dragging === pager.dragging) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setPageAnimating(false);
      return;
    }
    setPageAnimating(true);
    const timer = window.setTimeout(() => setPageAnimating(false), PAGE_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [pager.page, pager.dragging]);

  // Ctrl+J focuses the composer on whichever page renders it. Only page to
  // chat when the composer is not available there (the stats page keeps the
  // dock mounted but inert while it is collapsed).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      if (event.code !== "KeyJ" && event.key.toLowerCase() !== "j") return;
      event.preventDefault();
      // A dialog owns the focus while it is open, including its own text fields.
      const active = document.activeElement;
      if (active instanceof Element && active.closest('[role="dialog"]') !== null) return;
      const focusField = (element: HTMLTextAreaElement) => {
        element.focus({ preventScroll: true });
        const end = element.value.length;
        element.setSelectionRange(end, end);
      };
      const taskChat = document.querySelector<HTMLTextAreaElement>(
        '[data-testid="task-agent-input"]',
      );
      if (taskChat !== null && taskChat.offsetParent !== null) {
        focusField(taskChat);
        return;
      }
      const element = composerRef.current;
      if (element !== null && element.closest("[inert]") === null) {
        focusField(element);
        return;
      }
      pager.setPage(CHAT_PAGE);
      requestAnimationFrame(() => {
        if (composerRef.current !== null) focusField(composerRef.current);
      });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [pager.setPage]);

  useEffect(() => {
    const id = PAGES[pager.page]?.id;
    if (id === undefined) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("page") === id) return;
    url.searchParams.set("page", id);
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, [pager.page]);

  useEffect(() => {
    const onPop = () => pager.setPage(pageFromLocation());
    window.addEventListener("popstate", onPop);
    window.addEventListener("hashchange", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("hashchange", onPop);
    };
  }, [pager.setPage]);
  useEffect(() => {
    // Fetch the side pages once the chat is up, so a swipe does not wait on the network.
    const timer = window.setTimeout(() => {
      void loadStatsView();
      void loadTasksView();
    }, 300);
    return () => window.clearTimeout(timer);
  }, []);
  const groups = useMemo<TimelineGroup[]>(
    () =>
      groupTimeline(timeline).flatMap((group): TimelineGroup[] => {
        if (group.kind !== "activity") return [group];
        const items = group.items.filter((item) => item.kind !== "job");
        return items.length === 0 ? [] : [{ ...group, items }];
      }),
    [timeline],
  );
  // Hydration owns an empty, idle transcript; a live turn (with or without rows) takes priority.
  const hydrating = !ready && !running && groups.length === 0;
  const showTranscriptLoading = useDelayedFlag(hydrating, TRANSCRIPT_LOADING_DELAY_MS);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const composerBodyRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);

  // The plan overlay folds the composer body to zero height, so the dock is just
  // the top line. The plan pane reads that box through a custom property on the
  // shell both surfaces share; a state write per ResizeObserver frame would
  // re-render the mounted stats page, task list and transcript on every toggle.
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (shell === null) return;
    if (!dockOverlay) {
      shell.style.setProperty("--dock-clearance", "0px");
      return;
    }
    const footer = footerRef.current;
    if (footer === null) return;
    const measure = () => {
      shell.style.setProperty("--dock-clearance", `${footer.getBoundingClientRect().height}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(footer, { box: "border-box" });
    return () => observer.disconnect();
  }, [dockOverlay]);

  useEffect(() => {
    if (!statsPage && !hideTasksComposer) return;
    const footer = footerRef.current;
    const active = document.activeElement;
    if (footer !== null && active instanceof HTMLElement && footer.contains(active)) active.blur();
  }, [hideTasksComposer, statsPage]);

  // Re-run the stick sync when the transcript changes. The scroller's own
  // ResizeObserver keeps the end pinned while the dock animates below it.
  const stick = useStickToBottom(timeline.length);

  // A page switch is a navigation, not a content change. Hold the reader's position on
  // the way out and put it back before paint, so an off-screen dock resize cannot shift
  // the transcript. The first mount and a drag that snaps back stay untouched.
  const wasChatPage = useRef(chatPage);
  useLayoutEffect(() => {
    if (wasChatPage.current === chatPage) return;
    wasChatPage.current = chatPage;
    if (chatPage) stick.restorePosition();
    else stick.holdPosition();
  }, [chatPage, stick.holdPosition, stick.restorePosition]);

  // When a reply finishes, show it from its start (with the run info row above it) instead of
  // leaving the reader at its last line. Only when the reader is still following the end:
  // someone who scrolled away during the run stays where they are.
  const wasRunningRef = useRef(running);
  const [revealAfter, setRevealAfter] = useState<number | null>(null);
  useEffect(() => {
    const was = wasRunningRef.current;
    wasRunningRef.current = running;
    if (running && !was) setRevealAfter(null);
    else if (!running && was && stick.attached) setRevealAfter(lastUserMessageOrder(timeline));
  }, [running, stick.attached, timeline]);
  const revealTop = stick.revealTop;
  useEffect(() => {
    if (revealAfter === null) return;
    let reply: ChatMessage | undefined;
    for (const item of timeline) {
      if (item.kind === "message" && item.message.role === "assistant") {
        if (item.message.order > revealAfter) reply = item.message;
      }
    }
    if (reply === undefined) {
      // The final message can land just after the run state flips; give it a moment.
      const timer = window.setTimeout(() => setRevealAfter(null), 3000);
      return () => window.clearTimeout(timer);
    }
    const id = reply.id;
    setRevealAfter(null);
    requestAnimationFrame(() => {
      const bubble = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
      if (bubble === null) return;
      const previous = bubble.previousElementSibling;
      const target =
        previous instanceof HTMLElement &&
        (previous.dataset.testid === "run-info" ||
          previous.dataset.testid === "activity-group" ||
          previous.querySelector('[data-testid="run-info"]') !== null)
          ? previous
          : bubble;
      revealTop(target, TRANSCRIPT_END_GAP);
    });
  }, [revealAfter, timeline, revealTop]);

  const handleSend = async (text: string, mode: MessageMode = "queue", attachments?: string[]) => {
    // `send` paints the optimistic bubble before its first await; scroll it into view now.
    const pending = send(text, mode, attachments);
    requestAnimationFrame(() => stick.scrollToBottom());
    const outcome = await pending;
    if (!outcome.ok) {
      if (outcome.error !== null) setComposerError(outcome.error);
      return false;
    }
    haptic();
    setComposerError(null);
    requestAnimationFrame(() => stick.scrollToBottom());
    return true;
  };

  const sendNoticeRef = useRef(handleSend);
  sendNoticeRef.current = handleSend;
  const steerNotice = useCallback((text: string) => {
    void sendNoticeRef.current(text, "steer");
  }, []);

  const openTaskFromChat = useCallback(
    (id: string) => {
      // A hand-picked task re-bases the switcher; the next Ctrl+Tab starts from it.
      resetTaskCycle();
      // Remember it now so a press before the task page paints still starts from this task.
      rememberOpenedTask(id);
      pager.setPage(TASKS_PAGE);
      setTaskSelection((current) => ({ id, request: (current?.request ?? 0) + 1 }));
    },
    [pager.setPage, rememberOpenedTask, resetTaskCycle],
  );

  const clearComposerDraft = useCallback(
    (draft: { key: string; text: string }, attachmentIds: string[]) => {
      draftClearSequence.current += 1;
      setDraftClear({
        ...draft,
        attachmentIds,
        request: draftClearSequence.current,
      });
    },
    [],
  );

  /** Send one create, keeping its painted row until the ledger has the server's copy. */
  const attemptCreate = useCallback(
    async (created: OptimisticTask, retried = false): Promise<boolean> => {
      const { title } = created.request;
      const requestOptions =
        created.request.options?.plan === true
          ? {
              ...created.request.options,
              body: created.request.draft?.text.trim() ?? title,
            }
          : created.request.options;
      const outcome = await createTask(
        title,
        null,
        created.request.attachments,
        created.request.project,
        requestOptions,
      );
      if (!outcome.ok) {
        // The row keeps the text and the server's reason so Retry has something to send.
        if (created.task.title.length > 0) {
          setOptimisticTasks((current) =>
            current.map((item) =>
              item.key === created.key ? { ...item, error: outcome.error, pending: false } : item,
            ),
          );
        } else {
          setOptimisticTasks((current) => current.filter((item) => item.key !== created.key));
        }
        setComposerError(outcome.error);
        return false;
      }
      setComposerError(null);
      // A retry consumed exactly the raw draft restored for the failed row.
      if (retried && created.request.draft !== undefined) {
        clearComposerDraft(created.request.draft, created.request.attachments);
      }
      // Do not drop the painted card here: applyTasks may ignore a stale ledger, and the
      // card must stay until a matching server row is actually in `tasks`.
      applyTasks(outcome.ledger);
      setOptimisticTasks((current) =>
        current.map((item) =>
          item.key === created.key ? { ...item, error: null, pending: false } : item,
        ),
      );
      if (created.request.options?.backlog !== true) {
        const opened = outcome.ledger.tasks
          .filter((task) => !created.knownIds.has(task.id))
          .sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1))[0];
        if (opened !== undefined) {
          openTaskFromChat(opened.id);
          // A plan create starts its run with the create response; a plain create starts
          // the plan chat here, from the text that just named the task.
          if (created.request.options?.plan !== true) {
            void fetch(`/api/tasks/${encodeURIComponent(opened.id)}/chat`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text: title }),
            }).catch((error: unknown) => {
              console.error("[pi] could not start the task agent", error);
            });
          }
          requestAnimationFrame(() => {
            window.dispatchEvent(new Event("pi-focus-task-chat"));
          });
        }
      }
      return true;
    },
    [applyTasks, clearComposerDraft, openTaskFromChat],
  );

  const retryCreate = useCallback(
    (created: OptimisticTask) => {
      setOptimisticTasks((current) =>
        current.map((item) =>
          item.key === created.key ? { ...item, error: null, pending: true } : item,
        ),
      );
      void attemptCreate({ ...created, error: null, pending: true }, true);
    },
    [attemptCreate],
  );

  const addTask = async (
    text: string,
    attachments: string[],
    project?: string,
    options?: { backlog?: boolean; plan?: boolean; status?: TaskStatus; body?: string },
    draft?: { key: string; text: string },
  ) => {
    const title = text.trim();
    // A draft that is only @project still paints the raw text so its 400 has a row to land on.
    const paintedTitle = title.length > 0 ? title : (draft?.text.trim() ?? "");
    const key = newTaskKey();
    const created: OptimisticTask = {
      key,
      knownIds: new Set(tasks.map((task) => task.id)),
      request: { title, attachments: [...attachments], project, options, draft },
      error: null,
      pending: true,
      task: {
        id: `pending-${key}`,
        title: paintedTitle,
        status:
          options?.plan === true ? "planning" : options?.backlog === true ? "backlog" : "open",
        parentId: null,
        blockedBy: [],
        createdAt: new Date().toISOString(),
        completedAt: null,
        completion: null,
        ...(project === undefined ? {} : { project }),
        createdBy: "operator",
      },
    };
    // Paint the card in this frame; the create request only confirms it.
    if (paintedTitle.length > 0) setOptimisticTasks((current) => [...current, created]);
    return attemptCreate(created);
  };

  const createFailures = useMemo(() => {
    const failures: Record<string, { error: string; retrying: boolean; onRetry: () => void }> = {};
    for (const item of optimisticTasks) {
      if (item.error === null) continue;
      failures[item.task.id] = {
        error: item.error,
        retrying: item.pending,
        onRetry: () => retryCreate(item),
      };
    }
    return failures;
  }, [optimisticTasks, retryCreate]);

  const openActivity = (run: string, trigger: HTMLButtonElement) => {
    activityTriggerRef.current = trigger;
    setActivityJobId(null);
    setActivityRun(run);
  };

  const openBackgroundItem = (kind: BackgroundJobsKind, id: string) => {
    if (kind !== "jobs") return;
    activityTriggerRef.current = null;
    setJobsSheet(null);
    setActivityJobId(id);
    setActivityRun(null);
  };

  const closeActivity = useCallback(() => {
    const trigger = activityTriggerRef.current;
    activityTriggerRef.current = null;
    setActivityRun(undefined);
    setActivityJobId(null);
    const path = window.location.pathname.replace(/\/+$/, "");
    if (path === "/activity") {
      // A direct deep link closes back to the chat rather than reloading the modal.
      const url = new URL(window.location.href);
      url.pathname = "/";
      url.searchParams.delete("run");
      window.history.replaceState(
        window.history.state,
        "",
        `${url.pathname}${url.search}${url.hash}`,
      );
    }
    requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      else if (pager.page === CHAT_PAGE) composerRef.current?.focus({ preventScroll: true });
    });
  }, [pager.page]);

  const selectPage = (index: number) => {
    pager.setPage(index);
  };

  const togglePlanDraft = () => {
    const next = !planDraft;
    setPlanDraft(next);
    writePlanTaskDraft(next);
    haptic();
    // The toggle changes what Send does, not where the operator is typing. Put the
    // keyboard back on the draft immediately and again after the state change, for
    // a tap and a click alike.
    const focusComposer = () => composerRef.current?.focus({ preventScroll: true });
    focusComposer();
    window.requestAnimationFrame(focusComposer);
  };

  const taskPlaceholder = wantTaskDock
    ? (taskDock?.placeholder ?? "Ask the planning agent to help formulate this task.")
    : undefined;

  const content = (
    <div
      ref={shellRef}
      className="chat-shell min-h-0"
      data-testid="chat-shell"
      data-dock-overlay={dockOverlay ? "true" : undefined}
    >
      {interrupted && (
        <div
          role="status"
          className="flex shrink-0 items-center justify-center gap-md border-b border-border bg-muted py-md text-center font-mono text-[11px] text-foreground"
        >
          <NoticeIcon name="warning" size={14} />
          run interrupted — the last response may be partial
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        {shownRunError !== undefined &&
          shownRunError !== null &&
          dismissShownRunError !== undefined && (
            <RunErrorHeader error={shownRunError} onDismiss={dismissShownRunError} />
          )}
        <div
          {...pager.pagerProps}
          data-testid="pager"
          data-page={PAGES[pager.page].id}
          className="absolute inset-0 overflow-hidden overscroll-x-none"
        >
          <div
            className={cn(
              "flex h-full w-full",
              pager.dragging
                ? "transition-none"
                : "transition-transform duration-300 ease-out motion-reduce:transition-none",
            )}
            style={{
              transform: `translate3d(calc(${-pager.page * 100}% + ${pager.dragX}px), 0, 0)`,
            }}
          >
            <section
              className="h-full min-w-0 shrink-0 grow-0 basis-full"
              aria-label="Stats"
              aria-hidden={pager.page !== STATS_PAGE && !pager.dragging}
              inert={pager.page !== STATS_PAGE && !pager.dragging ? true : undefined}
            >
              <Suspense fallback={null}>
                <StatsView stats={stats} ready={ready} active={statsPage} footerClearance={0} />
              </Suspense>
            </section>
            <section
              className="flex h-full min-h-0 min-w-0 shrink-0 grow-0 basis-full flex-col"
              aria-hidden={pager.page !== CHAT_PAGE && !pager.dragging}
              inert={pager.page !== CHAT_PAGE && !pager.dragging ? true : undefined}
            >
              <main ref={stick.containerRef} data-testid="chat-scroller" className="chat-scroller">
                <div
                  ref={stick.contentRef}
                  data-testid="chat-content"
                  data-hydrating={hydrating ? "true" : undefined}
                  className={cn(
                    "mx-auto flex w-full max-w-[72ch] flex-col gap-2xl px-2xl",
                    hydrating && "min-h-full justify-center",
                  )}
                  style={{
                    paddingTop: TRANSCRIPT_END_GAP,
                    paddingBottom: TRANSCRIPT_END_GAP,
                  }}
                >
                  {showTranscriptLoading && <TranscriptLoadingCard />}
                  {history?.hasEarlier === true && (
                    <EarlierMessages
                      history={history}
                      scroller={stick.containerRef}
                      attached={stick.attached}
                    />
                  )}
                  <TranscriptRows
                    groups={groups}
                    timeline={timeline}
                    running={running && !quiet}
                    onSteer={steerNotice}
                    onCancelQueued={cancelQueued}
                    onOpen={openActivity}
                    surfaceKey="main"
                  />
                </div>
              </main>
            </section>
            <section
              className="h-full min-w-0 shrink-0 grow-0 basis-full"
              aria-label="Tasks"
              aria-hidden={pager.page !== TASKS_PAGE && !pager.dragging}
              inert={pager.page !== TASKS_PAGE && !pager.dragging ? true : undefined}
            >
              <Suspense fallback={null}>
                <TasksView
                  tasks={shownTasks}
                  archivedCount={archivedCount}
                  planning={planning}
                  activity={taskActivity}
                  ready={ready}
                  onLedger={applyTasks}
                  selection={taskSelection}
                  onOpenTask={rememberOpenedTask}
                  onTaskDetailChange={handleTaskDetailChange}
                  onComposerMode={setComposerMode}
                  createFailures={createFailures}
                  fullscreen={fullscreen}
                  onFullscreenChange={setFullscreen}
                />
              </Suspense>
            </section>
          </div>
        </div>
        {cycleHint !== null && (
          <div className="pointer-events-none absolute inset-x-0 top-lg z-30 flex justify-center px-2xl">
            <TaskCycleHud hint={cycleHint} />
          </div>
        )}
        {ready && groups.length === 0 && pager.page === CHAT_PAGE && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-2xl">
            <EmptyCaption mono>Send a message to start.</EmptyCaption>
          </div>
        )}
        {!stick.attached && pager.page === CHAT_PAGE && (
          <div
            className="pointer-events-none absolute inset-x-0 z-20 flex justify-center"
            style={{ bottom: 8 }}
          >
            <button
              type="button"
              data-testid="latest-button"
              className="pointer-events-auto inline-flex items-center gap-md bg-foreground px-lg py-sm font-mono text-[11px] text-background"
              onClick={stick.scrollToBottom}
            >
              <ArrowDownIcon size={14} />
              latest
            </button>
          </div>
        )}
      </div>
      <div
        data-testid="composer-dock-shell"
        data-overlay={dockOverlay ? "true" : undefined}
        className="dock-shell"
      >
        <div className="dock-slide">
          <div
            ref={footerRef}
            data-testid="composer-dock"
            data-transitioning={pager.dragging || pageAnimating ? "true" : undefined}
            className="float-footer relative z-20 theme-radius"
          >
            <div data-testid="composer-slide">
              <div className="ink-line flex items-center gap-xl border-b py-md pr-md pl-2xl">
                <div
                  data-testid="working-status"
                  data-open={statusRunning ? "true" : "false"}
                  className="flex min-w-0 flex-1 items-baseline gap-lg font-mono text-[11px] leading-4 text-muted-foreground"
                >
                  <PlanTaskSwitch
                    present={dockScan.view.plan}
                    phase={dockScan.phase}
                    order={0}
                    swap={dockSwap}
                    pressed={planDraft}
                    onToggle={togglePlanDraft}
                  />
                  <DockStatusWord
                    word={dockScan.view.word}
                    running={dockScan.view.running}
                    quiet={dockScan.view.quiet}
                    surface={dockScan.view.surface}
                    phase={dockScan.phase}
                    order={1}
                    swap={dockSwap}
                  />
                  <BackgroundJobsCounts
                    jobs={jobs}
                    delegates={delegates ?? []}
                    onOpen={setJobsSheet}
                    visible={dockScan.view.jobs}
                    phase={dockScan.phase}
                    order={2}
                  />
                </div>
                <div
                  role="tablist"
                  aria-label="Pages"
                  data-testid="page-dots"
                  className="flex shrink-0 items-center justify-center"
                >
                  {PAGES.map((item, index) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={pager.page === index}
                      aria-label={item.label}
                      data-testid={`page-dot-${item.id}`}
                      className="grid h-6 w-6 place-items-center"
                      onClick={() => selectPage(index)}
                    >
                      <span
                        className={cn(
                          "block rounded-full transition-[width,height,border-radius] duration-200 ease-out motion-reduce:transition-none",
                          pager.page === index
                            ? "size-3 rounded-[4px] bg-foreground"
                            : "size-1.5 bg-foreground/40",
                        )}
                      />
                    </button>
                  ))}
                </div>
                <PiMenu />
              </div>
              <div
                ref={composerBodyRef}
                data-testid="composer-body"
                data-hidden={hideTasksComposer ? "true" : "false"}
                data-collapsed={hideTasksComposer ? "true" : "false"}
                aria-hidden={hideTasksComposer ? true : undefined}
                inert={hideTasksComposer ? true : undefined}
                className="composer-body"
              >
                <Composer
                  dockSwap={dockSwap}
                  dockPhase={dockScan.phase}
                  draftKey={
                    wantTaskDock
                      ? taskDock !== null
                        ? `task:${taskDock.taskId}`
                        : "task:pending"
                      : "main"
                  }
                  tasksPage={tasksPage && !wantTaskDock}
                  projectMentions={wantTaskDock ? true : undefined}
                  running={dockToTask ? taskDock.running : running}
                  send={
                    dockToTask
                      ? async (text, mode, attachments) =>
                          await Promise.resolve(taskDock.send(text, mode, attachments ?? []))
                      : wantTaskDock
                        ? async () => false
                        : handleSend
                  }
                  stop={dockToTask ? () => Promise.resolve(taskDock.stop()) : stop}
                  unsendSteer={!tasksPage && pendingSteers > 0 ? unsendSteer : undefined}
                  addTask={addTask}
                  projects={projects}
                  error={dockToTask ? taskDock.error : composerError}
                  onDismissError={dockToTask ? taskDock.dismissError : () => setComposerError(null)}
                  planDraft={showPlanToggle ? planDraft : false}
                  clearDraft={draftClear}
                  textareaRef={composerRef}
                  inputTestId={wantTaskDock ? "task-agent-input" : undefined}
                  sendTestId={wantTaskDock ? "task-agent-send" : undefined}
                  attachTestId={wantTaskDock ? "task-agent-attach" : undefined}
                  inputLabel={wantTaskDock ? "Task message" : undefined}
                  placeholder={taskPlaceholder}
                  commands={commands}
                  fullscreen={fullscreen}
                  onExitFullscreen={() => setFullscreen(false)}
                  replyKey={
                    wantTaskDock
                      ? taskDock !== null
                        ? `task:${taskDock.taskId}`
                        : null
                      : tasksPage
                        ? null
                        : "main"
                  }
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      {jobsSheet !== null && (
        <BackgroundJobsSheet
          kind={jobsSheet}
          jobs={jobs}
          delegates={delegates ?? []}
          onOpenItem={openBackgroundItem}
          onClose={closeJobsSheet}
        />
      )}
      {activityRun !== undefined && (
        <Suspense fallback={null}>
          <ActivityDialog
            timeline={timeline}
            ready={ready}
            run={activityRun}
            jobs={jobs}
            focusJobId={activityJobId}
            onClose={closeActivity}
          />
        </Suspense>
      )}
    </div>
  );

  return (
    <ChatReplyProvider>
      <TaskLinkProvider tasks={shownTasks} openTask={openTaskFromChat}>
        <TaskDockComposerProvider
          onSession={setTaskDock}
          onStatus={setTaskSurfaceStatus}
          onRunError={setTaskRunError}
        >
          {content}
        </TaskDockComposerProvider>
      </TaskLinkProvider>
    </ChatReplyProvider>
  );
}
