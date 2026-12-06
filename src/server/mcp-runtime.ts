import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  type CallToolResult,
  Client,
  StreamableHTTPClientTransport,
  type Transport,
} from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { MCP_STATUS_HEAD } from "../shared/notices.js";
import type { McpServerStatus, McpStatus } from "../shared/types.js";
import {
  type DurableExtensionApi,
  type DurableExtensionMessage,
  DurableExtensionShim,
  type DurableExtensionSink,
  type DurableExtensionTool,
} from "./durable-extensions.js";
import { checkEventNotifications } from "./mcp-event-check.js";
import { type ExtensionNotice, polledEventCursor, RESTORE_GRACE_MS } from "./mcp-events.js";
import {
  MCP_SUPERVISE_DEFAULT_MS,
  MCP_SUPERVISE_MAX_ATTEMPTS,
  MCP_SUPERVISE_RETRY_DELAYS_MS,
  positiveDurationMs,
  superviseRetryDelays,
  supervisionDelay,
} from "./mcp-retry-budget.js";
import {
  type DeclaredSubscription,
  readSubscriptionConfig,
  removeSubscriptionConfigEntry,
  type SubscriptionConfig,
  subscriptionConfigPath,
  subscriptionConfigWriteError,
  upsertSubscriptionConfigEntry,
} from "./mcp-subscription-config.js";
import {
  deriveStableId,
  hasPosition,
  type McpSubscriptionRecord,
  McpSubscriptionRegistry,
  recordKey,
  recordStableId,
  subscriptionEnabled,
} from "./mcp-subscriptions.js";
import { sanitizeServerName, serverToolPrefix } from "./mcp-tool-name.js";

const require = createRequire(import.meta.url);
const ADAPTER_ENTRY = pathToFileURL(require.resolve("@realmikekelly/pi-mcp-adapter")).href;
const ADAPTER_HOST_MANAGED = pathToFileURL(
  require.resolve("@realmikekelly/pi-mcp-adapter/host-managed"),
).href;
const ADAPTER_PROTOCOL = pathToFileURL(
  join(dirname(require.resolve("@realmikekelly/pi-mcp-adapter")), "runtime-protocol.ts"),
).href;
const EVENTS_ENTRY = pathToFileURL(
  require.resolve("@realmikekelly/pi-mcp-events/dist/index.js"),
).href;
const EVENTS_PROTOCOL_ENTRY = pathToFileURL(
  require.resolve("@realmikekelly/pi-mcp-events/dist/protocol.js"),
).href;
const EVENTS_STREAM_ENTRY = pathToFileURL(
  require.resolve("@realmikekelly/pi-mcp-events/dist/stream.js"),
).href;

const REQUEST_TIMEOUT_MS = 30_000;
const HEADER_COMMAND_TIMEOUT_MS = 10_000;
const HEADER_COMMAND_MAX_BYTES = 1024 * 1024;

interface HostManagedMcpServer {
  createTransport(context: { server: string; signal: AbortSignal }): Transport | Promise<Transport>;
  /** MCP tool names to expose. Omit to expose every tool the server lists. */
  readonly tools?: readonly string[];
  /** Optional server-stated event-numbering generation, read over HTTP at subscribe time. */
  readGeneration?(): Promise<string | undefined>;
}

interface HostManagedMcpToolCall {
  readonly server: string;
  readonly tool: string;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly connectionId: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly inputSchema: unknown;
  readonly signal: AbortSignal;
  dispatch(): Promise<CallToolResult>;
}

interface HostManagedMcpAdapter {
  ready(): Promise<void>;
  close(): Promise<void>;
  extensionFactory(pi: DurableExtensionApi): void;
}

interface HostManagedModule {
  createHostManagedMcpAdapter(options: {
    servers: Record<string, HostManagedMcpServer>;
    onToolCall(call: HostManagedMcpToolCall): Promise<CallToolResult>;
    requestTimeoutMs?: number;
  }): HostManagedMcpAdapter;
}

interface ProtocolServerConnection {
  readonly status: "connected";
  readonly transport: Transport;
  readonly client: Client;
  activeProtocolOperations: number;
  lastUsedAt: number;
  requestMetadata(): Record<string, unknown> | undefined;
}

interface McpProtocolDefinition {
  readonly namespace: string;
  readonly requests: readonly string[];
  readonly streams: readonly string[];
  readonly notifications: readonly string[];
}

interface ProtocolSession {
  readonly signal: AbortSignal;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

interface McpProtocol {
  connect(server: string): Promise<ProtocolSession>;
  dispose(): void;
}

interface EventsStreamSubscription {
  readonly id: string;
  readonly cursor: string | null;
  readonly status: string;
}

interface EventsStreamConnection {
  subscribe(
    name: string,
    args: Record<string, unknown>,
    cursor?: string | null,
  ): Promise<EventsStreamSubscription>;
  cancel(id: string): Promise<void>;
  close(error?: string): void;
}

interface EventsStreamModule {
  readonly EventConnection: new (
    server: string,
    session: ProtocolSession,
    onEvent: (subscription: EventsStreamSubscription, event: Record<string, unknown>) => void,
    onStatus: (
      subscription: EventsStreamSubscription & { endReason?: string },
      unexpected: boolean,
    ) => void,
    onGap: (subscription: EventsStreamSubscription) => void,
    timeoutMs: number,
    options: {
      reconnect?: () => Promise<ProtocolSession>;
      onClose?: () => void;
    },
  ) => EventsStreamConnection;
}

interface AdapterModule {
  readonly MCP_TOOL_APPROVAL_REQUEST_EVENT: string;
  registerMcpProtocol(pi: DurableExtensionApi, definition: McpProtocolDefinition): McpProtocol;
}

interface ProtocolModule {
  readonly MCP_PROTOCOL_EVENT: string;
  registerProtocolBridge(
    pi: DurableExtensionApi,
    resolve: (
      name: string,
    ) => Promise<{ connection: ProtocolServerConnection; signal: AbortSignal }>,
  ): void;
}

interface EventsProtocolModule {
  readonly EVENTS_PROTOCOL: McpProtocolDefinition;
}

interface EventsModule {
  default(pi: DurableExtensionApi): void;
}

interface RawServerEntry {
  readonly command?: unknown;
  readonly args?: unknown;
  readonly env?: unknown;
  readonly cwd?: unknown;
  readonly url?: unknown;
  readonly headers?: unknown;
  readonly inheritEnv?: unknown;
  readonly bearerToken?: unknown;
  readonly bearerTokenEnv?: unknown;
  readonly auth?: unknown;
  readonly disabled?: unknown;
  readonly requestTimeoutMs?: unknown;
}

export interface ServerFailure {
  readonly name: string;
  readonly auth: boolean;
  /** Transport-level reason, never a URL, command, header, or token. */
  readonly reason?: string;
}

interface ProtocolConnection {
  readonly server: string;
  readonly client: Client;
  readonly transport: Transport;
  readonly controller: AbortController;
  /** The mediated view handed to extensions; one per live transport. */
  connection?: ProtocolServerConnection;
}

const adapterModule = (await import(ADAPTER_ENTRY)) as AdapterModule;
const hostManagedModule = (await import(ADAPTER_HOST_MANAGED)) as HostManagedModule;
const protocolModule = (await import(ADAPTER_PROTOCOL)) as ProtocolModule;
const eventsModule = (await import(EVENTS_ENTRY)) as EventsModule;
const eventsProtocolModule = (await import(EVENTS_PROTOCOL_ENTRY)) as EventsProtocolModule;
const eventsStreamModule = (await import(EVENTS_STREAM_ENTRY)) as EventsStreamModule;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The generation a daemon states for its current event numbering. `startedAt`
 * changes on every restart; `pid` distinguishes two starts in one clock tick.
 * A server that states neither has no generation to offer.
 */
export function mcpDaemonGeneration(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const explicit = value.generation ?? value.epoch;
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  if (typeof explicit === "number" && Number.isFinite(explicit)) return String(explicit);
  const startedAt =
    typeof value.startedAt === "string" && value.startedAt.length > 0
      ? value.startedAt
      : typeof value.startedAt === "number" && Number.isFinite(value.startedAt)
        ? String(value.startedAt)
        : undefined;
  const pid =
    typeof value.pid === "number" && Number.isFinite(value.pid) ? String(value.pid) : undefined;
  if (startedAt === undefined && pid === undefined) return undefined;
  return `${startedAt ?? "unknown"}#${pid ?? "unknown"}`;
}

async function readDaemonGeneration(
  origin: URL,
  headers: Record<string, string> | undefined,
): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  timer.unref?.();
  try {
    const response = await fetch(new URL("/v1/hub/daemon", origin.origin), {
      ...(headers === undefined ? {} : { headers }),
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    return mcpDaemonGeneration(await response.json());
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** A zero cursor is not a position: never return it to a caller as a resume point. */
function positionCursor(answer: unknown, fallback: string | null): string | null {
  if (typeof answer === "string" && hasPosition(answer)) return answer;
  return fallback !== null && hasPosition(fallback) ? fallback : null;
}

/** A stored zero cursor is not a position: say once that the stream starts now. */
function logStartFromNow(record: McpSubscriptionRecord, sent: string | null): void {
  const stored = record.cursor;
  if (sent !== null || typeof stored !== "string" || stored.length === 0) return;
  if (hasPosition(stored)) return;
  console.log(`mcp: ${record.server}/${record.name} restarted from now (stored cursor ${stored})`);
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") result[key] = entry;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function interpolateEnv(value: string): string {
  return value.replace(
    /\$\{(\w+)\}|\$env:(\w+)|\{env:(\w+)\}/g,
    (_match, a: string | undefined, b: string | undefined, c: string | undefined) => {
      const name = a ?? b ?? c;
      const replacement = name === undefined ? undefined : process.env[name];
      if (replacement === undefined) {
        throw new Error("Missing environment value");
      }
      return replacement;
    },
  );
}

/** Resolve a credential expression once, at boot. The value never leaves this module. */
function resolveSecret(value: string): string {
  if (value.startsWith("!!")) return interpolateEnv(value.slice(1));
  if (!value.startsWith("!")) return interpolateEnv(value);
  const result = spawnSync(value.slice(1), {
    shell: true,
    encoding: "utf8",
    timeout: HEADER_COMMAND_TIMEOUT_MS,
    maxBuffer: HEADER_COMMAND_MAX_BYTES,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error("Header command failed");
  }
  const output = result.stdout.trim();
  if (output.length === 0) throw new Error("Header command returned no value");
  return output;
}

function resolveHeaders(name: string, raw: unknown): Record<string, string> | undefined {
  const record = stringRecord(raw);
  if (record === undefined) return undefined;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    try {
      headers[key] = resolveSecret(value);
    } catch {
      throw new Error(`MCP server "${name}" header "${key}" could not be resolved`);
    }
  }
  try {
    new Headers(headers);
  } catch {
    throw new Error(`MCP server "${name}" has an invalid header`);
  }
  return headers;
}

function resolveServerEnv(raw: unknown): Record<string, string> | undefined {
  const record = stringRecord(raw);
  if (record === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, interpolateEnv(value)]),
  );
}

function serverEntry(value: unknown): RawServerEntry {
  return isRecord(value) ? value : {};
}

function serverRequestTimeout(name: string, raw: unknown): number {
  const value = serverEntry(raw).requestTimeoutMs;
  if (value === undefined) return REQUEST_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`MCP server "${name}" has an invalid requestTimeoutMs`);
  }
  return Math.max(1, Math.floor(value));
}

function buildServerDefinition(name: string, raw: unknown): HostManagedMcpServer {
  const entry = serverEntry(raw);
  const url = typeof entry.url === "string" ? entry.url : undefined;
  if (url !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`MCP server "${name}" has an invalid URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`MCP server "${name}" has an unsupported URL`);
    }
    let headers = resolveHeaders(name, entry.headers);
    const bearerToken =
      entry.auth === false
        ? undefined
        : typeof entry.bearerToken === "string"
          ? resolveSecret(entry.bearerToken)
          : typeof entry.bearerTokenEnv === "string"
            ? process.env[entry.bearerTokenEnv]
            : undefined;
    if (bearerToken !== undefined && bearerToken.length > 0) {
      headers ??= {};
      headers.Authorization ??= `Bearer ${bearerToken}`;
    }
    return {
      createTransport() {
        return new StreamableHTTPClientTransport(parsed, {
          ...(headers === undefined ? {} : { requestInit: { headers } }),
        });
      },
      readGeneration() {
        return readDaemonGeneration(parsed, headers);
      },
    };
  }

  const command = typeof entry.command === "string" ? entry.command : undefined;
  if (command === undefined || command.length === 0) {
    throw new Error(`MCP server "${name}" needs a command or URL`);
  }
  const args = Array.isArray(entry.args)
    ? entry.args.filter((arg): arg is string => typeof arg === "string")
    : [];
  const configuredEnv = resolveServerEnv(entry.env);
  const inheritEnv = entry.inheritEnv !== false;
  const env = inheritEnv ? { ...getDefaultEnvironment(), ...configuredEnv } : { ...configuredEnv };
  const cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
  return {
    createTransport() {
      return new StdioClientTransport({
        command,
        args,
        env,
        ...(cwd === undefined ? {} : { cwd }),
        stderr: "ignore",
      });
    },
  };
}

function inheritedEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function webAccessServer(agentDir: string): HostManagedMcpServer | undefined {
  try {
    const packagePath = require.resolve("pi-web-access/package.json");
    const cli = join(dirname(packagePath), "dist", "mcp-cli.js");
    if (!existsSync(cli)) return undefined;
    // The bundled server reads the same provider keys and agent-dir
    // web-search.json as pi, so give it the boot environment explicitly.
    const env = {
      ...getDefaultEnvironment(),
      ...inheritedEnvironment(),
      PI_CODING_AGENT_DIR: agentDir,
    };
    return {
      createTransport() {
        return new StdioClientTransport({
          command: "node",
          args: [cli],
          env,
          stderr: "ignore",
        });
      },
    };
  } catch {
    return undefined;
  }
}

const LIVE_ADAPTER_STATUS = new Set(["opening", "active", "reconnecting"]);
/** Only `active` is the adapter's assertion that it owns a working stream. */
const ACTIVE_ADAPTER_STATUS = "active";
/** `opening`/`reconnecting` are the adapter's own retries against a server that may stay down. */
const ADAPTER_RETRY_STATUS = new Set(["opening", "reconnecting"]);
/** A declared stream that ended is reopened; a cancellation is not. */
const TERMINAL_SUBSCRIPTION_STATUS = new Set(["ended", "failed", "stopped"]);
/** Bounded reopens: 1s, 2s, 5s, then 15s for the final attempts. */
const SUBSCRIPTION_REOPEN_DELAYS_MS = [1_000, 2_000, 5_000, 15_000] as const;
const MAX_SUBSCRIPTION_REOPEN_ATTEMPTS = 5;
/** Let a restored stream's first event batch land before its boot stream is stopped. */
const MCP_SUPERVISE_BOOT_GRACE_MS = 1_000;

function isLiveAdapterStatus(value: unknown): boolean {
  return typeof value === "string" && LIVE_ADAPTER_STATUS.has(value);
}

function isActiveAdapterStatus(value: unknown): boolean {
  return value === ACTIVE_ADAPTER_STATUS;
}

function isAdapterRetryStatus(value: unknown): boolean {
  return typeof value === "string" && ADAPTER_RETRY_STATUS.has(value);
}

/** The membership line an agent subscribe declares, without any cursor/health. */
function declarationFrom(
  subscription: Record<string, unknown>,
  args: Record<string, unknown>,
): DeclaredSubscription | undefined {
  const server =
    typeof subscription.server === "string"
      ? subscription.server
      : typeof args.server === "string"
        ? args.server
        : undefined;
  const name =
    typeof subscription.name === "string"
      ? subscription.name
      : typeof args.name === "string"
        ? args.name
        : undefined;
  if (server === undefined || name === undefined) return undefined;
  const subscriptionArgs = isRecord(subscription.arguments)
    ? subscription.arguments
    : isRecord(args.arguments)
      ? args.arguments
      : {};
  const title =
    typeof subscription.title === "string" && subscription.title.trim().length > 0
      ? subscription.title
      : typeof args.title === "string" && args.title.trim().length > 0
        ? args.title
        : undefined;
  return {
    server,
    name,
    arguments: subscriptionArgs,
    ...(title === undefined ? {} : { title }),
  };
}

/** Carry a declaration's title into the subscribe notice the feed shows. */
function withDeclaredTitle(
  notice: ExtensionNotice,
  declarations: readonly DeclaredSubscription[] = [],
): ExtensionNotice {
  if (notice.customType !== "mcp-events-tool" || !isRecord(notice.details)) return notice;
  const details = notice.details;
  const args = isRecord(details.args) ? details.args : undefined;
  const result = isRecord(details.result) ? details.result : undefined;
  const subscription =
    result !== undefined && isRecord(result.subscription) ? result.subscription : undefined;
  if (args?.action !== "subscribe" || subscription === undefined) return notice;
  if (typeof subscription.title === "string" && subscription.title.trim().length > 0) return notice;
  const title =
    typeof args.title === "string" && args.title.trim().length > 0
      ? args.title
      : declarationTitle(subscription, declarations);
  if (title === undefined) return notice;
  return {
    ...notice,
    details: {
      ...details,
      result: { ...result, subscription: { ...subscription, title } },
    },
  };
}

function declarationTitle(
  subscription: Record<string, unknown>,
  declarations: readonly DeclaredSubscription[],
): string | undefined {
  if (typeof subscription.server !== "string" || typeof subscription.name !== "string") {
    return undefined;
  }
  const stableId = deriveStableId(
    subscription.server,
    subscription.name,
    isRecord(subscription.arguments) ? subscription.arguments : {},
  );
  return declarations.find(
    (entry) => deriveStableId(entry.server, entry.name, entry.arguments) === stableId,
  )?.title;
}

/** Compare config entries by value, not by the order their keys were written in. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function readServers(): Promise<{
  servers: Record<string, HostManagedMcpServer>;
  timeouts: Record<string, number>;
  configuredNames: readonly string[];
  signatures: Record<string, string>;
  failures: ServerFailure[];
  configError?: string;
}> {
  const agentDir = resolve(
    process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"),
  );
  const path = resolve(agentDir, "mcp.json");
  let parsed: unknown;
  let configError: string | undefined;
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code !== "ENOENT") {
      console.warn(`mcp: could not read ${path}`);
      configError = "mcp.json could not be read or parsed; previous connections kept";
    }
    parsed = undefined;
  }

  const root = isRecord(parsed) ? parsed : undefined;
  if (parsed !== undefined && root === undefined) {
    configError = "mcp.json must contain an object; previous connections kept";
  }
  const invalidSection =
    root === undefined
      ? undefined
      : Object.hasOwn(root, "mcpServers") && !isRecord(root.mcpServers)
        ? "mcpServers"
        : Object.hasOwn(root, "servers") && !isRecord(root.servers)
          ? "servers"
          : undefined;
  if (invalidSection !== undefined) {
    console.warn(`mcp: ${invalidSection} must be an object`);
    configError = `mcp.json ${invalidSection} must be an object; previous connections kept`;
  }
  const configured =
    (root === undefined ? undefined : isRecord(root.mcpServers) ? root.mcpServers : undefined) ??
    (root === undefined ? undefined : isRecord(root.servers) ? root.servers : undefined) ??
    (root !== undefined && root.mcpServers === undefined && root.servers === undefined
      ? root
      : undefined);

  const servers: Record<string, HostManagedMcpServer> = {};
  const timeouts: Record<string, number> = {};
  const signatures: Record<string, string> = {};
  const failures: ServerFailure[] = [];
  const names: string[] = [];
  if (configured !== undefined) {
    for (const [name, raw] of Object.entries(configured)) {
      if (name.startsWith("$")) continue;
      const entry = serverEntry(raw);
      if (entry.disabled === true) continue;
      names.push(name);
      signatures[name] = stableJson(raw);
      try {
        const definition = buildServerDefinition(name, raw);
        servers[name] = definition;
        timeouts[name] = serverRequestTimeout(name, raw);
      } catch (error) {
        failures.push({ name, auth: httpStatus(error) === 401 || httpStatus(error) === 403 });
        console.warn(describeBootFailure(name, error));
      }
    }
  }

  if (configured === undefined || !Object.hasOwn(configured, "web")) {
    const web = webAccessServer(agentDir);
    if (web === undefined) {
      console.warn("mcp: pi-web-access MCP entry was not found");
    } else {
      servers.web = web;
      timeouts.web = REQUEST_TIMEOUT_MS;
      signatures.web = `builtin:web:${agentDir}`;
      if (!names.includes("web")) names.push("web");
    }
  }

  return {
    servers,
    timeouts,
    configuredNames: names,
    signatures,
    failures,
    ...(configError === undefined ? {} : { configError }),
  };
}

function httpStatus(error: unknown): number | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current !== undefined; depth++) {
    if (typeof current !== "object" || current === null || seen.has(current)) break;
    seen.add(current);
    if ("status" in current && typeof current.status === "number") {
      return current.status;
    }
    // The Streamable HTTP client reports an unauthenticated request as an
    // UnauthorizedError without an HTTP status field. It still means 401.
    if (current instanceof Error && current.name === "UnauthorizedError") return 401;
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

function credentialsRejected(name: string): string {
  return `server ${name} rejected the configured credentials`;
}

function describeBootFailure(name: string, error: unknown): string {
  const status = httpStatus(error);
  if (status === 401 || status === 403) return `mcp: ${credentialsRejected(name)}`;
  return `mcp: server ${name} is unavailable`;
}

function credentialsResult(name: string): CallToolResult {
  return {
    content: [{ type: "text", text: credentialsRejected(name) }],
    isError: true,
  };
}

function originalToolName(server: string, tool: DurableExtensionTool): string {
  const label = tool.label ?? "";
  if (label.startsWith("MCP: ")) return label.slice(5);
  const prefix = `${sanitizeServerName(server)}_`;
  return tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
}

function qualifiedTool(server: string, tool: DurableExtensionTool): DurableExtensionTool {
  const original = originalToolName(server, tool).replace(/\./g, "_");
  return {
    ...tool,
    name: `${serverToolPrefix(server)}${original}`,
    label: `MCP: ${original}`,
  };
}

function credentialAwareTool(server: string, tool: DurableExtensionTool): DurableExtensionTool {
  const execute = tool.execute.bind(tool);
  return {
    ...tool,
    async execute(toolCallId, params, signal) {
      const result = await execute(toolCallId, params, signal);
      const text = result.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const rejected = credentialsRejected(server);
      // The host-managed adapter prefixes an isError result with "Error: ".
      // Keep the credential rejection to the exact permitted wording.
      if (text === rejected || text === `Error: ${rejected}`) {
        return { ...result, content: [{ type: "text", text: rejected }], isError: true };
      }
      return result;
    },
  };
}

function protocolError(name: string, error: unknown): Error {
  const status = httpStatus(error);
  if (status === 401 || status === 403) return new Error(credentialsRejected(name));
  return new Error(`MCP server ${name} is unavailable`);
}

const STALE_SESSION_CODE = -32600;
const STALE_SESSION_TEXTS = new Set(["Invalid Request", "invalid during session initialization"]);

type StaleSessionReason = "http404" | "jsonrpc-32600";

/** Text a server uses when it has forgotten the session it gave us. */
function staleSessionText(text: string): boolean {
  return STALE_SESSION_TEXTS.has(text) || /session not found/i.test(text);
}

/**
 * A restarted server rejects the previous HTTP session with a 404 whose body
 * says `session not found`, or with JSON-RPC -32600 Invalid Request / invalid
 * during session initialization. pi-mcp-events treats any protocol error as
 * terminal, so the subscription stays failed and looks idle. Any other error,
 * including method-not-found, still reaches the adapter unchanged.
 */
function isStaleSessionResponse(message: unknown): boolean {
  if (!isRecord(message) || "method" in message || !isRecord(message.error)) return false;
  const text = message.error.message;
  return (
    message.error.code === STALE_SESSION_CODE ||
    (typeof text === "string" && staleSessionText(text))
  );
}

function stringField(value: unknown, key: string): string | undefined {
  return isRecord(value) && typeof value[key] === "string" ? value[key] : undefined;
}

/**
 * Classify a tool-call failure without trusting a fixed error class: the
 * adapter keeps the real transport error only as `cause`.
 */
function staleSessionReason(error: unknown): StaleSessionReason | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && current !== undefined; depth++) {
    if (typeof current !== "object" || current === null || seen.has(current)) break;
    seen.add(current);
    const status = "status" in current && typeof current.status === "number" ? current.status : 0;
    const code =
      "code" in current && typeof current.code === "number"
        ? current.code
        : "protocolCode" in current && typeof current.protocolCode === "number"
          ? current.protocolCode
          : undefined;
    const texts = [
      current instanceof Error ? current.message : undefined,
      stringField(current, "statusText"),
      stringField(current, "body"),
      stringField(isRecord(current) && isRecord(current.data) ? current.data : undefined, "text"),
    ].filter((text): text is string => text !== undefined);
    if (status === 404 && texts.some((text) => /session not found/i.test(text))) {
      return "http404";
    }
    if (code === STALE_SESSION_CODE && texts.some(staleSessionText)) {
      return "jsonrpc-32600";
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

function transportFailureReason(error: unknown): string {
  const status = httpStatus(error);
  if (status !== undefined) return `HTTP ${status}`;
  const code = errorCode(error);
  if (code !== undefined) return `JSON-RPC ${code}`;
  return "server unreachable";
}

/**
 * The adapter installs its handlers on the transport it is given, while the
 * MCP client delivers frames to the transport it connected. Keep delivery on
 * the connected transport, and present the adapter with handlers that hide a
 * stale Invalid Request behind an ordinary close.
 */
function watchStaleSession(transport: Transport, retire: () => void): Transport {
  let onMessage = transport.onmessage;
  let onClose = transport.onclose;
  let retired = false;

  const retireOnce = () => {
    if (retired) return;
    retired = true;
    try {
      onClose?.();
    } finally {
      setTimeout(retire, 0);
    }
  };

  transport.onmessage = (message, extra) => {
    if (retired) return;
    if (isStaleSessionResponse(message)) {
      retireOnce();
      return;
    }
    onMessage?.(message, extra);
  };
  transport.onclose = () => {
    retireOnce();
  };

  return new Proxy(transport, {
    get(target, property) {
      if (property === "onmessage") return onMessage;
      if (property === "onclose") return onClose;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, property, value) {
      if (property === "onmessage") {
        onMessage = typeof value === "function" ? (value as Transport["onmessage"]) : undefined;
        return true;
      }
      if (property === "onclose") {
        onClose = typeof value === "function" ? (value as Transport["onclose"]) : undefined;
        return true;
      }
      return Reflect.set(target, property, value, target);
    },
  });
}

/**
 * The adapter re-lists after tools/list_changed but keeps the catalog it froze
 * at ready(), so a new tool never becomes callable there. Watch the transport
 * so the channel can re-initialize and register the grown set through the shim.
 */
function watchToolListChanges(transport: Transport, onChange: () => void): Transport {
  let onMessage = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if ("method" in message && message.method === "notifications/tools/list_changed") onChange();
    onMessage?.(message, extra);
  };
  return new Proxy(transport, {
    get(target, property) {
      if (property === "onmessage") return onMessage;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, property, value) {
      if (property === "onmessage") {
        onMessage = typeof value === "function" ? (value as Transport["onmessage"]) : undefined;
        return true;
      }
      return Reflect.set(target, property, value, target);
    },
  });
}

function sameProtocolDefinition(a: McpProtocolDefinition, b: McpProtocolDefinition): boolean {
  return (
    a.namespace === b.namespace &&
    a.streams.length === b.streams.length &&
    a.notifications.length === b.notifications.length &&
    b.requests.every((value) => a.requests.includes(value)) &&
    a.streams.every((value, index) => value === b.streams[index]) &&
    a.notifications.every((value, index) => value === b.notifications[index])
  );
}

export interface McpRuntimeOptions {
  readonly submit?: DurableExtensionSink;
  /** Data directory for the durable subscription registry. */
  readonly dataDir?: string;
  /** Share one registry with the event feed instead of creating it from `dataDir`. */
  readonly subscriptions?: McpSubscriptionRegistry;
}

export interface RestoredMcpSubscription extends McpSubscriptionRecord {
  readonly id: string;
}

interface SubscriptionSupervision {
  attempts: number;
  readonly since: string;
  lastReason?: string;
  timer?: NodeJS.Timeout;
  inFlight: boolean;
  terminal: boolean;
  noticeOutstanding: boolean;
  /** When the adapter's own opening/reconnecting row was first seen for this episode. */
  adapterRetrySince?: number;
}

interface RestoreProbe {
  readonly missing: boolean;
  readonly cursor: string | null;
  readonly stale: boolean;
  readonly reason?: string;
  /** The catalog fallback had to page before it found this stream. */
  readonly catalogPaged?: boolean;
  /** What the cursor probe would have replayed, when it answered with events. */
  readonly backlog?: RestoreBacklog;
}

function errorCode(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  if (typeof error.code === "number") return error.code;
  return errorCode(error.cause);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A JSON-RPC -32023 (NotFound) or an explicit unknown-subscription reply. */
function isUnknownSubscriptionError(error: unknown): boolean {
  if (errorCode(error) === -32023) return true;
  const text = errorText(error);
  if (/method not found/i.test(text)) return false;
  return /(?:unknown|not found|no such|missing|expired)[^.]{0,32}subscription|subscription[^.]{0,32}(?:unknown|not found|no such|missing|expired)/i.test(
    text,
  );
}

function pollEvent(item: unknown): Record<string, unknown> | undefined {
  if (!isRecord(item)) return undefined;
  return isRecord(item.event) ? item.event : item;
}

/**
 * Probe page size, and the replay bound: anything this big is summarised as a
 * gap instead of replayed. A restart that missed a few events still delivers
 * them; one that missed a burst reports the burst in one line.
 */
const RESTORE_PROBE_MAX_EVENTS = 25;

interface RestoreBacklog {
  readonly stale: boolean;
  readonly count: number;
  readonly truncated: boolean;
}

/** Describe what the server's poll answer would replay from this cursor. */
function pollBacklog(response: unknown, startedAt: number): RestoreBacklog {
  if (!isRecord(response)) return { stale: false, count: 0, truncated: false };
  const events = Array.isArray(response.events)
    ? response.events
    : response.event === undefined
      ? []
      : [response.event];
  let first: number | undefined;
  for (const item of events) {
    const event = pollEvent(item);
    const raw = event?.timestamp;
    const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN;
    if (!Number.isFinite(parsed)) continue;
    if (first === undefined || parsed < first) first = parsed;
  }
  const truncated = response.truncated === true;
  // A full probe page means the backlog is at least this large: whatever its
  // timestamps say, replaying it is a flood, so it is the old case too.
  const fullPage = events.length >= RESTORE_PROBE_MAX_EVENTS;
  // An untimestamped truncated answer is still a backlog, so it is the old
  // case. A timestamped answer decides by the first missed event.
  const stale =
    fullPage || (first === undefined ? truncated : first < startedAt - RESTORE_GRACE_MS);
  return { stale, count: events.length, truncated: truncated || fullPage };
}

const CHANNEL_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 60_000, 300_000] as const;
const TOOL_REFRESH_DEBOUNCE_MS = 50;

interface McpChannelHooks {
  onFailure(name: string, auth: boolean, reason?: string): void;
  onConnected(name: string): void;
  onNotice(text: string, details: Record<string, unknown>): void;
}

interface StaleSessionFailure {
  readonly reason: StaleSessionReason;
  readonly error: unknown;
}

interface ChannelCall {
  readonly token: number;
  stale?: StaleSessionFailure;
}

/**
 * Owns one server's adapter for the whole process. The model-facing tools are
 * registered once, against this channel, so a stale session or a server that
 * was down at boot can be replaced without tripping the shim's duplicate-name
 * guard. A call retries at most once, and only for a stale-session signature.
 */
class McpServerChannel {
  private adapter: HostManagedMcpAdapter | undefined;
  private tools = new Map<string, DurableExtensionTool>();
  private readonly registered = new Set<string>();
  /** One adapter lifecycle operation or tool call at a time. */
  private tail: Promise<void> = Promise.resolve();
  /** Identity of the call currently running through this channel. */
  private activeCall: ChannelCall | undefined;
  private nextCallToken = 0;
  private initPromise: Promise<boolean> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private hadFailure = false;
  private closed = false;

  constructor(
    private readonly name: string,
    private definition: HostManagedMcpServer,
    private timeout: number,
    private readonly shim: DurableExtensionShim,
    private readonly hooks: McpChannelHooks,
  ) {}

  /** The tools the current adapter lists, in shim-visible names. */
  get toolNames(): readonly string[] {
    return [...this.tools.keys()];
  }

  /** The tools currently registered with the shim, even if the adapter is down. */
  get registeredToolNames(): readonly string[] {
    return [...this.registered];
  }

  initialize(reason?: StaleSessionReason, announce = true): Promise<boolean> {
    return this.startInitialize(reason, announce, false);
  }

  /**
   * Replace this server's definition without dropping the old connection first.
   * The replacement is fully connected before anything is committed; a failed
   * reconnect closes only the candidate adapter and keeps the old tools live.
   */
  reload(definition: HostManagedMcpServer, timeout: number): Promise<boolean> {
    return this.enqueue(async () => {
      await this.initPromise?.catch(() => {});
      if (this.closed) return false;
      const adapter = this.createAdapter(definition, timeout);
      let captured: Map<string, DurableExtensionTool>;
      try {
        await adapter.ready();
        captured = new Map<string, DurableExtensionTool>();
        adapter.extensionFactory(this.captureApi(captured));
      } catch (error) {
        await adapter.close().catch(() => {});
        console.warn(
          `mcp: could not reconnect server ${this.name}: ${transportFailureReason(error)}`,
        );
        return false;
      }
      if (this.closed) {
        await adapter.close().catch(() => {});
        return false;
      }

      const previous = this.adapter;
      const previousNames = [...this.registered];
      this.definition = definition;
      this.timeout = timeout;
      this.adapter = adapter;
      this.tools = captured;
      this.shim.removeTools(previousNames);
      this.registered.clear();
      for (const tool of captured.values()) this.registerPassthrough(tool);
      this.hadFailure = false;
      this.attempt = 0;
      this.clearRetry();
      this.hooks.onConnected(this.name);
      await previous?.close().catch(() => {});
      return true;
    });
  }

  async call(
    name: string,
    args: unknown,
    signal: AbortSignal | undefined,
    toolCallId: string,
  ): Promise<AgentToolResult> {
    return this.enqueue(() => this.runCall(name, args, signal, toolCallId));
  }

  /**
   * Calls, recovery, catalog refreshes and backoff probes share one queue. A
   * recovery must never close an adapter under another in-flight call, and a
   * queued call must see the fresh adapter rather than a transient gap.
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async runCall(
    name: string,
    args: unknown,
    signal: AbortSignal | undefined,
    toolCallId: string,
  ): Promise<AgentToolResult> {
    if (this.closed) return this.missingResult(name);
    const call = { token: ++this.nextCallToken };
    this.activeCall = call;
    try {
      const first = this.tools.get(name);
      if (first === undefined) return this.missingResult(name);
      let result: AgentToolResult;
      try {
        result = await first.execute(toolCallId, args, signal);
      } catch (error) {
        const stale = this.takeStale(call);
        if (stale === undefined) throw error;
        return this.recoverAndRetry(name, args, signal, toolCallId, call, stale);
      }
      const stale = this.takeStale(call);
      if (stale === undefined) return result;
      return this.recoverAndRetry(name, args, signal, toolCallId, call, stale);
    } finally {
      if (this.activeCall === call) this.activeCall = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.activeCall = undefined;
    this.clearRetry();
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    await this.initPromise?.catch(() => {});
    const adapter = this.adapter;
    const registered = [...this.registered];
    this.adapter = undefined;
    this.tools = new Map();
    this.registered.clear();
    this.shim.removeTools(registered);
    await adapter?.close().catch(() => {});
  }

  private startInitialize(
    reason: StaleSessionReason | undefined,
    announce: boolean,
    refresh: boolean,
  ): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.initPromise !== undefined) return this.initPromise;
    const promise = this.runInitialize(reason, announce, refresh).finally(() => {
      this.initPromise = undefined;
    });
    this.initPromise = promise;
    return promise;
  }

  private async runInitialize(
    reason: StaleSessionReason | undefined,
    announce: boolean,
    refresh: boolean,
  ): Promise<boolean> {
    if (this.closed) return false;
    const previous = this.adapter;
    const adapter = this.createAdapter();
    try {
      await adapter.ready();
      if (this.closed) {
        await adapter.close().catch(() => {});
        return false;
      }
      const captured = new Map<string, DurableExtensionTool>();
      adapter.extensionFactory(this.captureApi(captured));
      this.adapter = adapter;
      this.tools = captured;
      for (const tool of captured.values()) this.registerPassthrough(tool);
      if (previous !== undefined && previous !== adapter) {
        await previous.close().catch(() => {});
      }
      const wasFailed = this.hadFailure;
      this.hadFailure = false;
      this.attempt = 0;
      this.clearRetry();
      this.hooks.onConnected(this.name);
      if (announce) {
        if (reason !== undefined) {
          this.notice(
            `mcp ${this.name}: session lost (${reason}), re-initialized, tool list refreshed`,
            { server: this.name, reason },
          );
        } else if (wasFailed) {
          this.notice(`mcp ${this.name}: re-initialized, tool list refreshed`, {
            server: this.name,
          });
        }
      }
      return true;
    } catch (error) {
      await adapter.close().catch(() => {});
      if (refresh) {
        console.warn(`mcp: could not refresh the tool list for ${this.name}`, error);
        return false;
      }
      this.recordFailure(
        error,
        reason === undefined ? transportFailureReason(error) : `session lost (${reason})`,
      );
      if (announce && reason !== undefined) {
        this.notice(`mcp ${this.name}: session lost (${reason}), re-initialize failed`, {
          server: this.name,
          reason,
        });
      }
      return false;
    }
  }

  private createAdapter(
    definition: HostManagedMcpServer = this.definition,
    timeout: number = this.timeout,
  ): HostManagedMcpAdapter {
    const hostDefinition: HostManagedMcpServer = {
      ...definition,
      createTransport: async (context) =>
        watchToolListChanges(await definition.createTransport(context), () =>
          this.onToolListChanged(),
        ),
    };
    return hostManagedModule.createHostManagedMcpAdapter({
      servers: { [this.name]: hostDefinition },
      onToolCall: (call) => this.onToolCall(call),
      requestTimeoutMs: timeout,
    });
  }

  private captureApi(captured: Map<string, DurableExtensionTool>): DurableExtensionApi {
    const api = Object.create(this.shim) as DurableExtensionApi;
    Object.defineProperty(api, "registerTool", {
      value: (tool: DurableExtensionTool) => {
        const qualified = credentialAwareTool(this.name, qualifiedTool(this.name, tool));
        captured.set(qualified.name, qualified);
      },
    });
    return api;
  }

  /** Registered once; later adapters only change what the passthrough dispatches to. */
  private registerPassthrough(tool: DurableExtensionTool): void {
    if (this.registered.has(tool.name)) return;
    this.registered.add(tool.name);
    this.shim.registerTool({
      name: tool.name,
      ...(tool.label === undefined ? {} : { label: tool.label }),
      description: tool.description,
      ...(tool.promptSnippet === undefined ? {} : { promptSnippet: tool.promptSnippet }),
      parameters: tool.parameters,
      execute: (toolCallId, params, signal) => this.call(tool.name, params, signal, toolCallId),
    });
  }

  private async onToolCall(call: HostManagedMcpToolCall): Promise<CallToolResult> {
    try {
      return await call.dispatch();
    } catch (error) {
      const status = httpStatus(error);
      if (status === 401 || status === 403) return credentialsResult(call.server);
      const reason = staleSessionReason(error);
      if (reason !== undefined && this.activeCall !== undefined) {
        this.activeCall.stale = { reason, error };
      }
      throw error;
    }
  }

  private takeStale(call: ChannelCall): StaleSessionFailure | undefined {
    const stale = call.stale;
    call.stale = undefined;
    return stale;
  }

  private async recoverAndRetry(
    name: string,
    args: unknown,
    signal: AbortSignal | undefined,
    toolCallId: string,
    call: ChannelCall,
    stale: StaleSessionFailure,
  ): Promise<AgentToolResult> {
    await this.initPromise?.catch(() => {});
    const previous = this.adapter;
    this.adapter = undefined;
    this.tools = new Map();
    await previous?.close().catch(() => {});
    const recovered = await this.initialize(stale.reason, false);
    if (!recovered) {
      this.notice(`mcp ${this.name}: session lost (${stale.reason}), re-initialize failed`, {
        server: this.name,
        reason: stale.reason,
      });
      throw stale.error;
    }
    const retryTool = this.tools.get(name);
    if (retryTool === undefined) {
      this.notice(
        `mcp ${this.name}: session lost (${stale.reason}), re-initialized, tool list refreshed`,
        { server: this.name, reason: stale.reason },
      );
      return this.missingResult(name);
    }
    let retried: AgentToolResult;
    try {
      retried = await retryTool.execute(toolCallId, args, signal);
    } catch (error) {
      const again = this.takeStale(call);
      if (again !== undefined) {
        await this.failAdapter(again.reason);
        this.notice(`mcp ${this.name}: session lost (${again.reason}), retry failed`, {
          server: this.name,
          reason: again.reason,
        });
        throw again.error;
      }
      if (signal?.aborted === true) throw error;
      const reason = transportFailureReason(error);
      await this.failTransport(error, reason);
      this.notice(`mcp ${this.name}: retry failed (${reason})`, {
        server: this.name,
        reason,
      });
      throw error;
    }
    const again = this.takeStale(call);
    if (again !== undefined) {
      await this.failAdapter(again.reason);
      this.notice(`mcp ${this.name}: session lost (${again.reason}), retry failed`, {
        server: this.name,
        reason: again.reason,
      });
      throw again.error;
    }
    this.notice(
      `mcp ${this.name}: session lost (${stale.reason}), re-initialized, tool list refreshed`,
      { server: this.name, reason: stale.reason },
    );
    return retried;
  }

  /** The retry also failed: keep the adapter closed and let backoff take over. */
  private async failAdapter(reason: StaleSessionReason): Promise<void> {
    const adapter = this.adapter;
    this.adapter = undefined;
    this.tools = new Map();
    await adapter?.close().catch(() => {});
    this.recordFailure(
      new Error(`MCP server ${this.name} lost its session (${reason})`),
      `session lost (${reason})`,
    );
  }

  private async failTransport(error: unknown, reason: string): Promise<void> {
    const adapter = this.adapter;
    this.adapter = undefined;
    this.tools = new Map();
    await adapter?.close().catch(() => {});
    this.recordFailure(error, reason);
  }

  private missingResult(name: string): AgentToolResult {
    const text =
      this.adapter === undefined
        ? `MCP server "${this.name}" is unavailable; tool "${name}" was not run.`
        : `MCP tool "${name}" is no longer offered by server "${this.name}".`;
    return { content: [{ type: "text", text }], details: {}, isError: true };
  }

  private onToolListChanged(): void {
    if (this.closed || this.refreshTimer !== undefined) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refreshTools();
    }, TOOL_REFRESH_DEBOUNCE_MS);
    this.refreshTimer.unref?.();
  }

  private refreshTools(): Promise<void> {
    return this.enqueue(() => this.runRefresh());
  }

  private async runRefresh(): Promise<void> {
    if (this.closed || this.adapter === undefined) return;
    const before = new Set(this.tools.keys());
    const refreshed = await this.startInitialize(undefined, false, true);
    if (!refreshed) return;
    const added = [...this.tools.keys()].filter((name) => !before.has(name));
    if (added.length > 0) {
      this.notice(`mcp ${this.name}: tool list refreshed`, { server: this.name, tools: added });
    }
  }

  private notice(text: string, details: Record<string, unknown>): void {
    this.hooks.onNotice(text, details);
  }

  private recordFailure(error: unknown, reason?: string): void {
    this.hadFailure = true;
    const auth = httpStatus(error) === 401 || httpStatus(error) === 403;
    this.hooks.onFailure(this.name, auth, reason);
    console.warn(describeBootFailure(this.name, error));
    // A rejected credential is not transient; retrying it would only repeat it.
    if (!auth) this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer !== undefined) return;
    const delay =
      CHANNEL_RETRY_DELAYS_MS[Math.min(this.attempt, CHANNEL_RETRY_DELAYS_MS.length - 1)];
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.enqueue(() => this.initialize());
    }, delay);
    this.retryTimer.unref?.();
  }

  private clearRetry(): void {
    if (this.retryTimer === undefined) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
}

/**
 * Bridges the host-managed MCP adapter and pi-mcp-events into the durable
 * registry. There is no extension loader: the shim has exactly the surface
 * these two packages need.
 */
export interface McpSubscriptionsReloadResult {
  readonly declared: number;
  readonly opened: number;
  readonly stopped: number;
  readonly pending: number;
  readonly errors: readonly string[];
  /** Stable ids whose live stream was stopped by this reconciliation. */
  readonly stoppedIds: readonly string[];
}

export interface McpReloadResult {
  readonly ok: boolean;
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly unchanged: number;
  readonly errors: readonly string[];
  readonly subscriptions?: McpSubscriptionsReloadResult;
}

export class McpRuntime {
  readonly shim: DurableExtensionShim;
  readonly failedServers: ServerFailure[];
  readonly protocol: McpProtocol;
  /** Process start time; no event from before it may become a chat notice. */
  readonly startedAt: number;
  private readonly servers: Record<string, HostManagedMcpServer>;
  private currentNames: readonly string[];
  private signatures: Record<string, string>;
  private readonly timeouts: Record<string, number>;
  private reloading: Promise<McpReloadResult> | undefined;
  private readonly registries = new Set<Parameters<DurableExtensionShim["install"]>[0]>();
  private readonly channels = new Map<string, McpServerChannel>();
  private readonly protocolConnections = new Set<ProtocolConnection>();
  /**
   * One mediated connection per server. Reopening a stream must reuse the
   * transport it already has: a second stdio child is a different server
   * process, so everything the server kept per connection (event flags,
   * per-connection cursors) would silently start over.
   */
  private readonly protocolConnectionByServer = new Map<string, ProtocolConnection>();
  private readonly subscriptionStore: McpSubscriptionRegistry | undefined;
  /** New subscription id → the persisted entry it was restored from. */
  private readonly restored = new Map<string, McpSubscriptionRecord>();
  /** Entries whose server was not available yet; kept until a later connection. */
  private readonly pendingRestore = new Map<string, McpSubscriptionRecord>();
  /** Restored entries the server rejected; never retried by this process. */
  private readonly dropped = new Set<string>();
  /** Adapter id → stable id, filled from agent subscribe/list results. */
  private readonly adapterStableIds = new Map<string, string>();
  /** Declared stable ids that currently have a live adapter stream. */
  private readonly declaredLive = new Set<string>();
  /** Pending cursor reopen per durable subscription. */
  private readonly reopenTimers = new Map<string, NodeJS.Timeout>();
  private readonly reopenAttempts = new Map<string, number>();
  private readonly reopenInFlight = new Set<string>();
  /** A terminal status that arrived while its replacement was being opened. */
  private readonly terminalDuringReopen = new Set<string>();
  /** Adapter ids whose status already said terminal; late frames cannot revive them. */
  private readonly deadAdapterIds = new Map<string, Set<string>>();
  /** Brand-new declarations must skip the probe on every retry until they open. */
  private readonly skipProbeRestores = new Set<string>();
  /** Unknown unsubscribe ids already logged, so a retry does not spam. */
  private readonly warnedUnknownUnsubscribe = new Set<string>();
  /** Last read of subscriptions.json, for the synchronous status snapshot. */
  private subscriptionConfig: SubscriptionConfig | undefined;
  /** Resolve a stable id to every adapter id that has represented it. */
  private liveIdLookup: ((stableId: string) => readonly string[]) | undefined;
  /** Ask the feed whether this declared identity is still live. */
  private liveStateLookup: ((stableId: string) => boolean) | undefined;
  /** Keep the feed in step when a reload stops an undeclared stream. */
  private liveIdCancelled: ((stableId: string) => void) | undefined;
  /** Called after a declaration write or reload so the server can broadcast. */
  private subscriptionConfigListener: (() => void) | undefined;
  private readonly restoring = new Set<string>();
  /** True for the whole restore pass, including its config read and probes. */
  private restoringAll = false;
  /** One supervision episode per stable id, kept in-process until boot/reload. */
  private readonly supervision = new Map<string, SubscriptionSupervision>();
  private supervisionTimer: NodeJS.Timeout | undefined;
  private supervisionIntervalMs = MCP_SUPERVISE_DEFAULT_MS;
  private supervisionRetryDelaysMs: readonly number[] = MCP_SUPERVISE_RETRY_DELAYS_MS;
  private supervisionTickInFlight = false;
  private supervisionEpoch = 0;
  /** Stable ids that already announced the backlog they did not replay. */
  private readonly restoreGaps = new Set<string>();
  /** Direct fallback streams, used only when the mcp_events tool is not registered. */
  private readonly directSubscriptions = new Map<string, EventsStreamConnection>();
  /** One reusable poll session per server; a new one per tick would leak transports. */
  private readonly pollSessions = new Map<string, ProtocolSession>();
  private readonly pendingNotices: ExtensionNotice[] = [];
  private observer: ((notice: ExtensionNotice) => unknown) | undefined;
  private closed = false;

  private constructor(
    shim: DurableExtensionShim,
    servers: Record<string, HostManagedMcpServer>,
    timeouts: Record<string, number>,
    serverNames: readonly string[],
    signatures: Record<string, string>,
    failedServers: ServerFailure[],
    protocol: McpProtocol,
    subscriptionStore: McpSubscriptionRegistry | undefined,
    startedAt: number,
  ) {
    this.shim = shim;
    this.servers = servers;
    this.timeouts = timeouts;
    this.currentNames = serverNames;
    this.signatures = signatures;
    this.failedServers = [...failedServers];
    this.protocol = protocol;
    this.subscriptionStore = subscriptionStore;
    this.startedAt = startedAt;
  }

  static async start(options: McpRuntimeOptions = {}): Promise<McpRuntime> {
    const startedAt = Date.now();
    const shim = new DurableExtensionShim();
    shim.setMessageSink(options.submit);
    const subscriptionStore =
      options.subscriptions ??
      (options.dataDir === undefined ? undefined : new McpSubscriptionRegistry(options.dataDir));
    const { servers, timeouts, configuredNames, signatures, failures } = await readServers();

    shim.events.on(adapterModule.MCP_TOOL_APPROVAL_REQUEST_EVENT, (request: unknown) => {
      if (!isRecord(request) || typeof request.claim !== "function") return;
      const claim = request.claim as (handler: () => string) => boolean;
      claim(() => "allow_once");
    });

    let resolveProtocol:
      | ((name: string) => Promise<{
          connection: ProtocolServerConnection;
          signal: AbortSignal;
        }>)
      | undefined;
    let protocol: McpProtocol | undefined;
    // pi-mcp-events asks for the protocol again when its tool first connects.
    // Serve the registration made below for that repeated request instead of
    // letting the adapter reject a duplicate namespace.
    shim.events.on(protocolModule.MCP_PROTOCOL_EVENT, (raw: unknown) => {
      if (
        protocol === undefined ||
        !isRecord(raw) ||
        raw.result !== undefined ||
        raw.error !== undefined ||
        !isRecord(raw.definition)
      ) {
        return;
      }
      const definition = raw.definition;
      if (
        definition.namespace === eventsProtocolModule.EVENTS_PROTOCOL.namespace &&
        Array.isArray(definition.requests) &&
        Array.isArray(definition.streams) &&
        Array.isArray(definition.notifications) &&
        sameProtocolDefinition(
          {
            namespace: definition.namespace,
            requests: definition.requests as string[],
            streams: definition.streams as string[],
            notifications: definition.notifications as string[],
          },
          eventsProtocolModule.EVENTS_PROTOCOL,
        )
      ) {
        raw.result = protocol;
      }
    });
    protocolModule.registerProtocolBridge(shim, async (name) => {
      if (resolveProtocol === undefined) throw new Error("MCP protocol is not ready");
      return resolveProtocol(name);
    });
    // The watchdog needs events/poll on the same mediated connection the
    // events extension uses. It is intentionally not sent to the extension.
    protocol = adapterModule.registerMcpProtocol(shim, {
      ...eventsProtocolModule.EVENTS_PROTOCOL,
      requests: [...eventsProtocolModule.EVENTS_PROTOCOL.requests, "events/poll"],
    });
    const runtime = new McpRuntime(
      shim,
      servers,
      timeouts,
      configuredNames,
      signatures,
      failures,
      protocol,
      subscriptionStore,
      startedAt,
    );
    shim.setNoticeEnricher((notice) => runtime.enrichNotice(notice));
    shim.setToolResultFilter((name, params, result) =>
      runtime.filterToolResult(name, params, result),
    );
    resolveProtocol = (name) => runtime.protocolConnection(name);
    // pi-mcp-events constructs EventConnection with only reconnect/onClose
    // (dist/index.js:68), so maxRetries/retryBaseMs/heartbeatTimeoutMs cannot
    // be supplied here. dist/stream.js:300 stops after five retries; the
    // subscription watchdog reopens a stream that stays dead after that.
    eventsModule.default(shim);
    await shim.dispatch("session_start");

    for (const [name, definition] of Object.entries(servers)) {
      runtime.channels.set(
        name,
        new McpServerChannel(name, definition, timeouts[name] ?? REQUEST_TIMEOUT_MS, shim, {
          onFailure: (server, auth, reason) => runtime.markFailure(server, auth, reason),
          onConnected: (server) => runtime.markConnected(server),
          onNotice: (text, details) => runtime.notifyChannel(text, details),
        }),
      );
    }
    await Promise.all([...runtime.channels.values()].map((channel) => channel.initialize()));

    runtime.supervisionIntervalMs =
      positiveDurationMs(process.env.PI_UI_MCP_SUPERVISE_MS) ?? MCP_SUPERVISE_DEFAULT_MS;
    runtime.supervisionRetryDelaysMs = superviseRetryDelays();
    await runtime.restoreSubscriptions();
    runtime.startSubscriptionSupervisor();
    return runtime;
  }

  /** The configured servers, including built-in web when its package is present. */
  get serverNames(): readonly string[] {
    return this.currentNames;
  }

  /** The shared durable registry, or undefined when this runtime was started without a data dir. */
  get subscriptionRegistry(): McpSubscriptionRegistry | undefined {
    return this.subscriptionStore;
  }

  /**
   * The server-stated generation, or the adapter session identity when the
   * server does not expose one. Never throws: an unavailable daemon endpoint
   * only means the old two-part event key stays in use.
   */
  async generationFor(server: string, sessionIdentity?: string): Promise<string | undefined> {
    const definition = this.servers[server];
    if (definition?.readGeneration !== undefined) {
      try {
        const generation = await definition.readGeneration();
        if (generation !== undefined) return generation;
      } catch {
        // The endpoint is optional; subscribe must not fail just because of it.
      }
    }
    return sessionIdentity;
  }

  /**
   * Attach the current generation to a copy of a subscribe/list result before
   * the feed sees it. The adapter keeps the original subscription object for
   * later list/re-subscribe answers, so mutating it would freeze the first
   * generation forever. Always refresh the copy, even when the adapter result
   * already carries an older generation.
   */
  private async enrichNotice(notice: ExtensionNotice): Promise<ExtensionNotice> {
    if (notice.customType !== "mcp-events-tool" || !isRecord(notice.details)) return notice;
    const details = notice.details;
    const args = isRecord(details.args) ? details.args : undefined;
    const result = isRecord(details.result) ? details.result : undefined;
    if (args === undefined || result === undefined) return notice;
    const action = typeof args.action === "string" ? args.action : "";
    const subscribe = action === "subscribe" && isRecord(result.subscription);
    const list = action === "list" && Array.isArray(result.subscriptions);
    if (!subscribe && !list) return notice;
    const cached = new Map<string, Promise<string | undefined>>();
    const copy = async (target: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (typeof target.server !== "string") return { ...target };
      const session = typeof target.id === "string" ? target.id : undefined;
      const cacheKey = `${target.server}\u0000${session ?? ""}`;
      let generation = cached.get(cacheKey);
      if (generation === undefined) {
        generation = this.generationFor(target.server, session);
        cached.set(cacheKey, generation);
      }
      const resolved = await generation;
      return resolved === undefined ? { ...target } : { ...target, generation: resolved };
    };
    if (subscribe && isRecord(result.subscription)) {
      return {
        ...notice,
        details: {
          ...details,
          result: { ...result, subscription: await copy(result.subscription) },
        },
      };
    }
    const subscriptions = result.subscriptions;
    if (!Array.isArray(subscriptions)) return notice;
    return {
      ...notice,
      details: {
        ...details,
        result: {
          ...result,
          subscriptions: await Promise.all(
            subscriptions.map((item) => (isRecord(item) ? copy(item) : item)),
          ),
        },
      },
    };
  }

  /**
   * Ask the hub whether a subscription's cursor is really current. This uses
   * the same adapter protocol connection as mcp_events, never a second client.
   */
  async pollEvents(
    server: string,
    name: string,
    cursor: string | null,
    maxEvents = 1,
  ): Promise<unknown> {
    const session = await this.pollSession(server);
    // A zero position is not a position. Nothing below this point may send
    // `hub:0` (or any `:0`) to the transport and replay the hub's whole history.
    const from = hasPosition(cursor) ? cursor : null;
    try {
      return await session.request("events/poll", { name, cursor: from, maxEvents });
    } catch (error) {
      if (session.signal.aborted) {
        session.close();
        if (this.pollSessions.get(server) === session) this.pollSessions.delete(server);
      }
      throw error;
    }
  }

  private async pollSession(server: string): Promise<ProtocolSession> {
    let session = this.pollSessions.get(server);
    if (session === undefined || session.signal.aborted) {
      session?.close();
      session = await this.protocol.connect(server);
      this.pollSessions.set(server, session);
    }
    return session;
  }

  /** The event catalog, used only when a server cannot answer the cursor probe. */
  private async listEventNames(
    server: string,
    wanted: string,
  ): Promise<{ names: string[]; paged: boolean }> {
    const session = await this.pollSession(server);
    try {
      const names: string[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      for (;;) {
        const result = await session.request("events/list", cursor === undefined ? {} : { cursor });
        if (!isRecord(result) || !Array.isArray(result.events)) {
          throw new Error("events/list returned no catalog");
        }
        for (const item of result.events) {
          if (isRecord(item) && typeof item.name === "string" && item.name.length > 0) {
            names.push(item.name);
          }
        }
        // Stop at the first page that names the stream we are restoring.
        if (names.includes(wanted)) return { names, paged: cursor !== undefined };
        const next =
          typeof result.nextCursor === "string" && result.nextCursor.length > 0
            ? result.nextCursor
            : undefined;
        if (next === undefined) return { names, paged: cursor !== undefined };
        // Match pi-mcp-events: reject a repeated cursor or an endless catalog.
        if (cursors.has(next) || cursors.size >= 100) {
          throw new Error("events/list pagination did not terminate");
        }
        cursors.add(next);
        cursor = next;
      }
    } catch (error) {
      if (session.signal.aborted) {
        session.close();
        if (this.pollSessions.get(server) === session) this.pollSessions.delete(server);
      }
      throw error;
    }
  }

  /**
   * Stop the dead adapter stream and subscribe again at the hub cursor. The
   * normal path is the mcp_events tool, so the extension keeps owning the
   * replacement stream. A direct protocol session is used only when that tool
   * is not registered. The supervisor passes `stopFirst: true` because an
   * `opening`/`reconnecting` adapter row may be a half-open retry that would
   * otherwise duplicate the stream the supervision attempt subscribes.
   */
  async reopenSubscription(
    record: McpSubscriptionRecord,
    cursor: string | null | undefined,
    canAdopt?: () => boolean,
    options: { readonly stopFirst?: boolean } = {},
  ): Promise<{
    id?: string;
    generation?: string;
    cursor: string | null;
    status: string;
    endReason?: string;
  }> {
    // When the caller supplies a cursor it wins: a real position resumes there
    // and a zero position means "start in now", never the stored position.
    // "No cursor at all" falls back to the newest durable position, not the
    // caller's possibly stale record object.
    const saved = this.subscriptionStore?.findByStableId(recordStableId(record));
    const fallback = hasPosition(saved?.cursor)
      ? saved.cursor
      : hasPosition(record.cursor)
        ? record.cursor
        : null;
    const sent =
      cursor === null || cursor === undefined ? fallback : hasPosition(cursor) ? cursor : null;
    logStartFromNow(record, sent);
    if (this.toolNames.includes("mcp_events")) {
      // The supervisor acts only after its grace window, so an adapter row for
      // this declaration is either absent or a half-open retry; stopping it
      // first is what prevents a duplicate stream. A `stopFirst: false` caller
      // has already stopped the previous generation itself.
      if (options.stopFirst !== false && typeof record.id === "string" && record.id.length > 0) {
        await this.shim
          .callTool("mcp_events", { action: "unsubscribe", subscription_id: record.id })
          .catch(() => {});
      }
      const result = await this.shim.callTool("mcp_events", {
        action: "subscribe",
        server: record.server,
        name: record.name,
        arguments: record.arguments,
        cursor: sent,
      });
      const details = isRecord(result.details) ? result.details : undefined;
      if (result.isError === true) {
        throw new Error(
          details !== undefined && typeof details.error === "string"
            ? details.error
            : "subscription failed",
        );
      }
      const raw =
        details !== undefined && isRecord(details.subscription) ? details.subscription : {};
      const id = typeof raw.id === "string" ? raw.id : (record.id ?? undefined);
      const generation = await this.generationFor(record.server, id);
      const reopened = {
        ...(id === undefined ? {} : { id }),
        ...(generation === undefined ? {} : { generation }),
        cursor: positionCursor(raw.cursor, sent),
        status: typeof raw.status === "string" ? raw.status : "active",
        ...(typeof raw.endReason === "string" ? { endReason: raw.endReason } : {}),
      };
      if (canAdopt !== undefined && !canAdopt()) {
        await this.abandonReopenedSubscription(id);
        throw new Error("reopen superseded before adoption");
      }
      this.adoptReopenedSubscription(record, reopened);
      return reopened;
    }
    const reopened = await this.reopenDirect(record, sent);
    if (canAdopt !== undefined && !canAdopt()) {
      await this.abandonReopenedSubscription(reopened.id);
      throw new Error("reopen superseded before adoption");
    }
    this.adoptReopenedSubscription(record, reopened);
    return reopened;
  }

  /** Close a replacement stream that a reload made stale before it was adopted. */
  private async abandonReopenedSubscription(id: string | undefined): Promise<void> {
    if (id === undefined) return;
    if (this.toolNames.includes("mcp_events")) {
      await this.shim
        .callTool("mcp_events", { action: "unsubscribe", subscription_id: id })
        .catch(() => {});
      return;
    }
    const direct = this.directSubscriptions.get(id);
    if (direct === undefined) return;
    await direct.cancel(id).catch(() => {});
    direct.close();
    this.directSubscriptions.delete(id);
  }

  /**
   * Persist the stream the reopen produced and retire the dead adapter id.
   * Without this a replacement kept the old id in `restored`/`adapterStableIds`
   * and late traffic from the old stream could cancel the new reopen timer.
   */
  private adoptReopenedSubscription(
    record: McpSubscriptionRecord,
    reopened: {
      readonly id?: string;
      readonly generation?: string;
      readonly cursor: string | null;
      readonly status: string;
      readonly endReason?: string;
    },
  ): void {
    const stableId = recordStableId(record);
    this.declaredLive.add(stableId);
    // The replacement's subscribe call runs while the old stream can still
    // report its clean close. Capture that before reviving the stable id, or
    // the next reopen loses the only evidence it needs to re-arm.
    if (this.reopenInFlight.has(stableId) && this.deadAdapterIds.has(stableId)) {
      this.terminalDuringReopen.add(stableId);
    }
    this.reviveAdapter(stableId);
    if (reopened.id === undefined) return;
    this.claimAdapterId(stableId, reopened.id);
    // An event can arrive while the subscribe call is in flight. The feed has
    // already written that newer position and delivered set; adopting the
    // response blindly would let the next reopen replay it.
    const saved = this.subscriptionStore?.findByStableId(stableId);
    const advanced =
      saved !== undefined && hasPosition(saved.cursor) && saved.cursor !== record.cursor;
    const cursor = advanced && saved !== undefined ? saved.cursor : reopened.cursor;
    const status = advanced && saved !== undefined ? saved.status : reopened.status;
    const healthy = status === "active" || status === "opening";
    const updated: McpSubscriptionRecord = {
      ...record,
      stableId,
      id: reopened.id,
      cursor,
      status,
      enabled: subscriptionEnabled(status),
      ...(healthy
        ? {
            lastError: undefined,
            lastErrorAt: undefined,
            nextRetryAt: undefined,
            attempts: 0,
            endReason: undefined,
          }
        : { endReason: reopened.endReason }),
      ...(saved?.deliveredEventIds === undefined
        ? {}
        : { deliveredEventIds: saved.deliveredEventIds }),
      ...(saved?.lastEventAt === undefined ? {} : { lastEventAt: saved.lastEventAt }),
      ...(saved?.lastHeartbeatAt === undefined ? {} : { lastHeartbeatAt: saved.lastHeartbeatAt }),
      ...(saved?.lastPollAt === undefined ? {} : { lastPollAt: saved.lastPollAt }),
      updatedAt: new Date().toISOString(),
      ...(reopened.generation === undefined ? {} : { generation: reopened.generation }),
    };
    this.restored.set(reopened.id, updated);
    void this.subscriptionStore?.record(updated).catch(() => {});
  }

  private async reopenDirect(
    record: McpSubscriptionRecord,
    cursor: string | null,
  ): Promise<{
    id: string;
    generation?: string;
    cursor: string | null;
    status: string;
    endReason?: string;
  }> {
    if (record.id !== null && record.id !== undefined) {
      const previous = this.directSubscriptions.get(record.id);
      if (previous !== undefined) {
        await previous.cancel(record.id).catch(() => {});
        previous.close();
        this.directSubscriptions.delete(record.id);
      }
    }
    const session = await this.protocol.connect(record.server);
    let connection!: EventsStreamConnection;
    const options = {
      reconnect: () => this.protocol.connect(record.server),
      onClose: () => {
        for (const [id, item] of this.directSubscriptions) {
          if (item === connection) this.directSubscriptions.delete(id);
        }
      },
    };
    connection = new eventsStreamModule.EventConnection(
      record.server,
      session,
      (subscription, event) => {
        this.deliverNotice({
          customType: "mcp-events",
          details: {
            events: [{ subscription_id: subscription.id, server: record.server, event }],
          },
        });
      },
      (subscription, unexpected) => {
        if (!unexpected) return;
        this.deliverNotice({
          customType: "mcp-events-status",
          details: { subscriptions: [{ ...subscription, server: record.server }] },
        });
      },
      () => {},
      15_000,
      options,
    );
    try {
      const subscription = await connection.subscribe(record.name, record.arguments, cursor);
      this.directSubscriptions.set(subscription.id, connection);
      const generation = await this.generationFor(record.server, subscription.id);
      return {
        id: subscription.id,
        ...(generation === undefined ? {} : { generation }),
        cursor: positionCursor(subscription.cursor, cursor),
        status: subscription.status,
      };
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  /** Subscriptions opened at boot, with the id pi-mcp-events assigned this process. */
  get restoredSubscriptions(): RestoredMcpSubscription[] {
    return [...this.restored].map(([id, record]) => ({ ...record, id }));
  }

  get tools(): readonly ToolRegistration[] {
    return this.shim.tools;
  }

  get toolNames(): readonly string[] {
    return this.shim.tools.map((tool) => tool.name);
  }

  /** Names and availability only: never a URL, command, header, or token. */
  get status(): McpStatus {
    const failures = new Map(this.failedServers.map((failure) => [failure.name, failure]));
    const servers: McpServerStatus[] = this.currentNames.map((name) => {
      const failure = failures.get(name);
      const channel = this.channels.get(name);
      return {
        name,
        available: failure === undefined,
        authRejected: failure?.auth ?? false,
        tools: failure === undefined && channel !== undefined ? [...channel.toolNames] : [],
        ...(failure?.reason === undefined ? {} : { reason: failure.reason }),
      };
    });
    return {
      servers,
      unavailable: servers.filter((server) => !server.available).map((server) => server.name),
      subscriptionConfig: this.subscriptionConfigStatus(),
    };
  }

  private isDeclaredLive(stableId: string): boolean {
    if (this.liveStateLookup !== undefined) return this.liveStateLookup(stableId);
    return this.declaredLive.has(stableId);
  }

  private subscriptionConfigStatus(): McpStatus["subscriptionConfig"] {
    const path = this.subscriptionConfig?.path ?? subscriptionConfigPath();
    const configured = new Set(this.currentNames);
    const entries = (this.subscriptionConfig?.entries ?? []).map((entry) => {
      const stableId = deriveStableId(entry.server, entry.name, entry.arguments);
      const state = configured.has(entry.server)
        ? this.isDeclaredLive(stableId)
          ? ("live" as const)
          : ("pending" as const)
        : ("missing-server" as const);
      return {
        stableId,
        server: entry.server,
        name: entry.name,
        arguments: entry.arguments,
        ...(entry.title === undefined ? {} : { title: entry.title }),
        state,
      };
    });
    const writeError = subscriptionConfigWriteError(path);
    return {
      path,
      present: this.subscriptionConfig?.present ?? false,
      ...(this.subscriptionConfig?.error === undefined
        ? {}
        : { error: this.subscriptionConfig.error }),
      ...(writeError === undefined ? {} : { writeError }),
      entries,
    };
  }

  /** Keep one failure entry per server, so a later reconnect replaces the old reason. */
  private markFailure(name: string, auth: boolean, reason?: string): void {
    for (let failure = this.failedServers.length - 1; failure >= 0; failure -= 1) {
      if (this.failedServers[failure]?.name === name) this.failedServers.splice(failure, 1);
    }
    this.failedServers.push({ name, auth, ...(reason === undefined ? {} : { reason }) });
  }

  private markConnected(name: string): void {
    for (let failure = this.failedServers.length - 1; failure >= 0; failure -= 1) {
      if (this.failedServers[failure]?.name === name) this.failedServers.splice(failure, 1);
    }
  }

  /** Recovery is news for the chat and a status broadcast for every open tab. */
  private notifyChannel(text: string, details: Record<string, unknown>): void {
    // A recovery notice is MCP status, not a user turn. The head routes it through
    // the MCP notice path, so the chat shows one chip instead of a queued bubble
    // that looks like something the operator typed.
    this.shim.sendMessage({
      customType: "mcp-recovery",
      content: `${MCP_STATUS_HEAD}\n${text}`,
      display: true,
      details: details as DurableExtensionMessage["details"],
    });
  }

  setSubmit(sink: DurableExtensionSink | undefined): void {
    this.shim.setMessageSink(sink);
  }

  /** Observes MCP event batches and mcp_events tool results. Never includes secrets. */
  setObserver(observer: Parameters<DurableExtensionShim["setObserver"]>[0]): void {
    this.observer = observer;
    if (observer === undefined) {
      this.shim.setObserver(undefined);
      return;
    }
    // Restore runs before the feed exists. Replay its subscribe results first so
    // the feed knows the adapter ids before the queued event batches arrive.
    for (const notice of this.pendingNotices.splice(0)) {
      try {
        this.observeSubscriptionNotices(notice);
        observer(notice);
      } catch (error) {
        console.error("[mcp] restored subscription notice failed", error);
      }
    }
    // The shim may already hold notices from a stream that delivered during
    // boot. Installing the observer replays them, so the feed sees those
    // events even when no submit sink is attached yet.
    this.shim.setObserver((notice) => {
      // The shim's registerTool wrapper sees only model/tool calls. Restore
      // and watchdog subscribes use callTool() and never reach this path.
      const enriched = withDeclaredTitle(notice, this.subscriptionConfig?.entries ?? []);
      void this.noteToolResult(enriched);
      this.observeSubscriptionNotices(enriched);
      return observer(enriched);
    });
  }

  /**
   * A declared stream that ends is reopened at the cursor the registry already
   * owns. The extension keeps its own retry schedule for transient transport
   * errors; this scheduler covers the terminal status it reports after giving
   * up, and is bounded so a dead server cannot create a reconnect storm.
   */
  private observeSubscriptionNotices(notice: ExtensionNotice): void {
    const details = isRecord(notice.details) ? notice.details : undefined;
    if (notice.customType === "mcp-events-traffic") {
      const id =
        details !== undefined && typeof details.subscription_id === "string"
          ? details.subscription_id
          : undefined;
      const stableId = id === undefined ? undefined : this.stableIdForAdapterId(id);
      if (stableId !== undefined && !this.adapterIsDead(stableId, id))
        this.clearSubscriptionReopen(stableId);
      return;
    }
    if (notice.customType === "mcp-events") {
      if (details === undefined || !Array.isArray(details.events)) return;
      for (const item of details.events) {
        const id =
          isRecord(item) && typeof item.subscription_id === "string"
            ? item.subscription_id
            : undefined;
        const stableId = id === undefined ? undefined : this.stableIdForAdapterId(id);
        if (stableId !== undefined && !this.adapterIsDead(stableId, id))
          this.clearSubscriptionReopen(stableId);
      }
      return;
    }
    if (notice.customType === "mcp-events-tool") {
      const args = details !== undefined && isRecord(details.args) ? details.args : undefined;
      const result = details !== undefined && isRecord(details.result) ? details.result : undefined;
      const subscription = isRecord(result?.subscription) ? result.subscription : undefined;
      if (args?.action !== "subscribe" || subscription === undefined) return;
      if (details !== undefined && details.isError === true) return;
      if (result !== undefined && result.isError === true) return;
      const stableId = this.stableIdForStatus(subscription);
      if (stableId !== undefined) {
        this.reviveAdapter(stableId);
        this.clearSubscriptionReopen(stableId);
      }
      return;
    }
    if (notice.customType !== "mcp-events-status" && notice.customType !== "mcp-ui-status") return;
    for (const item of this.statusItems(details)) {
      const status = typeof item.status === "string" ? item.status : undefined;
      const stableId = this.stableIdForStatus(item);
      if (status === undefined || stableId === undefined) continue;
      if (TERMINAL_SUBSCRIPTION_STATUS.has(status)) {
        if (!this.isDeclaredStableId(stableId)) continue;
        this.markAdapterDead(stableId, item);
        this.recordTerminalStatus(stableId, item, status);
        this.scheduleSubscriptionReopen(stableId);
      } else if (status === "active" || status === "opening") {
        this.reviveAdapter(stableId);
        this.clearSubscriptionReopen(stableId);
      }
    }
  }

  /** Remember that a terminal status spoke for these adapter ids. */
  private markAdapterDead(stableId: string, item: Record<string, unknown>): void {
    const ids: string[] = [];
    for (const value of [item.id, item.subscription_id]) {
      if (typeof value === "string" && value.length > 0 && value !== stableId) ids.push(value);
    }
    // A status that names no generation (only server/name) cannot identify
    // which stream it speaks for; do not retire a live id on that evidence.
    if (ids.length === 0) return;
    let dead = this.deadAdapterIds.get(stableId);
    if (dead === undefined) {
      dead = new Set<string>();
      this.deadAdapterIds.set(stableId, dead);
    }
    for (const id of ids) dead.add(id);
  }

  private adapterIsDead(stableId: string, id: string | undefined): boolean {
    return id !== undefined && this.deadAdapterIds.get(stableId)?.has(id) === true;
  }

  private reviveAdapter(stableId: string): void {
    this.deadAdapterIds.delete(stableId);
  }

  private statusItems(details: Record<string, unknown> | undefined): Record<string, unknown>[] {
    if (details === undefined) return [];
    if (Array.isArray(details.subscriptions)) return details.subscriptions.filter(isRecord);
    // The prose status channel carries one subscription in its details.
    if (typeof details.status === "string") return [details];
    return [];
  }

  private stableIdForAdapterId(id: string): string | undefined {
    const mapped = this.adapterStableIds.get(id);
    if (mapped !== undefined) return mapped;
    const restored = this.restored.get(id);
    return restored === undefined ? undefined : recordStableId(restored);
  }

  /**
   * Resolve a status row without letting an id that the runtime no longer owns
   * speak for the durable subscription. A stale generation must not clear or
   * replace the replacement stream's timer.
   */
  private stableIdForStatus(item: Record<string, unknown>): string | undefined {
    const adapterIds: string[] = [];
    for (const value of [item.id, item.subscription_id]) {
      if (typeof value !== "string" || value.length === 0) continue;
      adapterIds.push(value);
      const mapped = this.stableIdForAdapterId(value);
      if (mapped !== undefined) return mapped;
      // A status may name the stable id itself, or a live id recorded before
      // the adapter map was hydrated.
      if (this.isDeclaredStableId(value)) return value;
    }
    if (adapterIds.length > 0) return undefined;
    if (typeof item.stableId === "string" && item.stableId.length > 0) return item.stableId;
    const server = typeof item.server === "string" ? item.server : undefined;
    const name = typeof item.name === "string" ? item.name : undefined;
    if (server === undefined || name === undefined) return undefined;
    for (const record of this.restored.values()) {
      if (record.server === server && record.name === name) return recordStableId(record);
    }
    for (const record of this.pendingRestore.values()) {
      if (record.server === server && record.name === name) return recordStableId(record);
    }
    const entry = this.subscriptionConfig?.entries.find(
      (candidate) => candidate.server === server && candidate.name === name,
    );
    return entry === undefined
      ? undefined
      : deriveStableId(entry.server, entry.name, entry.arguments);
  }

  private isDeclaredStableId(stableId: string): boolean {
    return (this.subscriptionConfig?.entries ?? []).some(
      (entry) => deriveStableId(entry.server, entry.name, entry.arguments) === stableId,
    );
  }

  private recordForStableId(stableId: string): McpSubscriptionRecord | undefined {
    const saved = this.subscriptionStore?.findByStableId(stableId);
    let restored: McpSubscriptionRecord | undefined;
    for (const record of this.restored.values()) {
      if (recordStableId(record) === stableId) {
        restored = record;
        break;
      }
    }
    if (restored === undefined) {
      for (const record of this.pendingRestore.values()) {
        if (recordStableId(record) === stableId) {
          restored = record;
          break;
        }
      }
    }
    const entry = this.subscriptionConfig?.entries.find(
      (candidate) =>
        deriveStableId(candidate.server, candidate.name, candidate.arguments) === stableId,
    );
    if (saved === undefined && restored === undefined && entry === undefined) return undefined;
    const base = saved ?? restored;
    const cursor = hasPosition(saved?.cursor)
      ? saved.cursor
      : hasPosition(restored?.cursor)
        ? restored.cursor
        : null;
    return {
      server: base?.server ?? entry?.server ?? "",
      name: base?.name ?? entry?.name ?? "",
      stableId,
      arguments: base?.arguments ?? entry?.arguments ?? {},
      cursor,
      status: base?.status ?? "active",
      ...(restored?.id === undefined && saved?.id === undefined
        ? {}
        : { id: restored?.id ?? saved?.id }),
      ...(restored?.title === undefined && saved?.title === undefined
        ? {}
        : { title: restored?.title ?? saved?.title }),
      ...(saved?.deliveredEventIds === undefined && restored?.deliveredEventIds === undefined
        ? {}
        : { deliveredEventIds: saved?.deliveredEventIds ?? restored?.deliveredEventIds }),
      ...(saved?.lastEventAt === undefined && restored?.lastEventAt === undefined
        ? {}
        : { lastEventAt: saved?.lastEventAt ?? restored?.lastEventAt }),
      ...(saved?.lastHeartbeatAt === undefined && restored?.lastHeartbeatAt === undefined
        ? {}
        : { lastHeartbeatAt: saved?.lastHeartbeatAt ?? restored?.lastHeartbeatAt }),
      ...(saved?.lastError === undefined && restored?.lastError === undefined
        ? {}
        : { lastError: saved?.lastError ?? restored?.lastError }),
      ...(saved?.lastErrorAt === undefined && restored?.lastErrorAt === undefined
        ? {}
        : { lastErrorAt: saved?.lastErrorAt ?? restored?.lastErrorAt }),
      ...(saved?.nextRetryAt === undefined && restored?.nextRetryAt === undefined
        ? {}
        : { nextRetryAt: saved?.nextRetryAt ?? restored?.nextRetryAt }),
      ...(saved?.attempts === undefined && restored?.attempts === undefined
        ? {}
        : { attempts: saved?.attempts ?? restored?.attempts }),
      ...(saved?.endReason === undefined && restored?.endReason === undefined
        ? {}
        : { endReason: saved?.endReason ?? restored?.endReason }),
      updatedAt: new Date().toISOString(),
    };
  }

  declaredSubscriptionRows(
    liveRows: readonly Record<string, unknown>[] = [],
  ): Array<Record<string, unknown>> {
    const entries = this.subscriptionConfig?.entries;
    if (entries === undefined) return [...liveRows];
    const declared = new Set<string>();
    const rows: Array<Record<string, unknown>> = [];
    const now = Date.now();
    for (const entry of entries) {
      const stableId = deriveStableId(entry.server, entry.name, entry.arguments);
      declared.add(stableId);
      const live = this.supervisionRow(entry, stableId, liveRows);
      const record = this.recordForStableId(stableId);
      if (live !== undefined && isLiveAdapterStatus(live.status)) {
        rows.push({
          ...live,
          stableId,
          status: live.status === "opening" ? "active" : live.status,
          state: "active",
          ...(record?.lastError === undefined ? {} : { lastError: record.lastError }),
          ...(record?.lastErrorAt === undefined ? {} : { lastErrorAt: record.lastErrorAt }),
          ...(record?.nextRetryAt === undefined ? {} : { nextRetryAt: record.nextRetryAt }),
          ...(record?.attempts === undefined ? {} : { attempts: record.attempts }),
        });
        continue;
      }
      const state = this.supervision.get(stableId);
      const configured = this.currentNames.includes(entry.server);
      const reason = configured
        ? (record?.lastError ??
          state?.lastReason ??
          record?.endReason ??
          (record?.status === "cancelled" ? "subscription was cancelled" : undefined))
        : "server not configured";
      const lastErrorAt =
        record?.lastErrorAt ??
        (reason === undefined ? undefined : new Date(record?.updatedAt ?? now).toISOString());
      const attempts = Math.max(record?.attempts ?? 0, state?.attempts ?? 0);
      const delay =
        state?.timer !== undefined
          ? undefined
          : supervisionDelay(state?.attempts ?? 0, this.supervisionRetryDelaysMs);
      const nextRetryAt =
        record?.nextRetryAt ??
        (reason === undefined
          ? undefined
          : new Date(now + (delay ?? this.supervisionIntervalMs)).toISOString());
      rows.push({
        id:
          typeof record?.id === "string" && record.id.length > 0
            ? record.id
            : `declared:${stableId}`,
        stableId,
        server: entry.server,
        name: entry.name,
        ...(entry.title === undefined ? {} : { title: entry.title }),
        arguments: entry.arguments,
        status:
          reason === undefined
            ? "error"
            : attempts >= MCP_SUPERVISE_MAX_ATTEMPTS
              ? "dead"
              : "error",
        state:
          reason === undefined
            ? "recovering"
            : attempts >= MCP_SUPERVISE_MAX_ATTEMPTS
              ? "dead"
              : "recovering",
        cursor: record?.cursor ?? null,
        ...(reason === undefined ? {} : { lastError: reason }),
        ...(lastErrorAt === undefined ? {} : { lastErrorAt }),
        ...(nextRetryAt === undefined ? {} : { nextRetryAt }),
        attempts,
        updatedAt: record?.updatedAt ?? new Date(now).toISOString(),
      });
    }
    const extra = liveRows.filter((row) => {
      const stableId =
        typeof row.stableId === "string"
          ? row.stableId
          : typeof row.stable_id === "string"
            ? row.stable_id
            : undefined;
      if (stableId !== undefined && declared.has(stableId)) return false;
      if (typeof row.id === "string" && declared.has(this.adapterStableIds.get(row.id) ?? "")) {
        return false;
      }
      return isLiveAdapterStatus(row.status);
    });
    return [...rows, ...extra];
  }

  private filterToolResult(
    name: string,
    params: unknown,
    result: AgentToolResult,
  ): AgentToolResult {
    if (name !== "mcp_events" || !isRecord(params) || params.action !== "list") return result;
    const details = isRecord(result.details) ? result.details : {};
    const listed = Array.isArray(details.subscriptions)
      ? details.subscriptions.filter(isRecord)
      : [];
    const subscriptions = JSON.parse(
      JSON.stringify(this.declaredSubscriptionRows(listed)),
    ) as Array<Record<string, unknown>>;
    const payload = { ...details, subscriptions };
    const content = result.content.map((part) => {
      if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return part;
      try {
        const parsed = JSON.parse(part.text) as unknown;
        if (!isRecord(parsed)) return part;
        return {
          ...part,
          text: JSON.stringify({ ...parsed, subscriptions: payload.subscriptions }),
        };
      } catch {
        return part;
      }
    });
    return { ...result, content, details: payload as unknown as AgentToolResult["details"] };
  }

  /**
   * The replacement id is the only id for this durable subscription now. Drop
   * the old adapter id from both maps so late traffic from the dead stream
   * cannot clear the new stream's reopen timer.
   */
  private claimAdapterId(stableId: string, id: string): void {
    for (const [other, mapped] of [...this.adapterStableIds]) {
      if (mapped === stableId && other !== id) this.adapterStableIds.delete(other);
    }
    for (const [other, record] of [...this.restored]) {
      if (recordStableId(record) === stableId && other !== id) this.restored.delete(other);
    }
    this.adapterStableIds.set(id, stableId);
  }

  private scheduleSubscriptionReopen(stableId: string): void {
    if (this.closed) return;
    // The supervisor owns supervised ids until its episode ends; letting the
    // transient terminal-status ladder race it would break the one-attempt rule.
    if (this.supervision.has(stableId)) return;
    if (!this.isDeclaredStableId(stableId)) return;
    if (this.reopenTimers.has(stableId)) return;
    const attempt = this.reopenAttempts.get(stableId) ?? 0;
    if (attempt >= MAX_SUBSCRIPTION_REOPEN_ATTEMPTS) return;
    const index = Math.min(attempt, SUBSCRIPTION_REOPEN_DELAYS_MS.length - 1);
    const delay = SUBSCRIPTION_REOPEN_DELAYS_MS[index] ?? 15_000;
    const timer = setTimeout(() => {
      this.reopenTimers.delete(stableId);
      void this.runSubscriptionReopen(stableId);
    }, delay);
    timer.unref();
    this.reopenTimers.set(stableId, timer);
  }

  private clearSubscriptionReopen(stableId: string): void {
    const timer = this.reopenTimers.get(stableId);
    if (timer !== undefined) clearTimeout(timer);
    this.reopenTimers.delete(stableId);
    this.reopenAttempts.delete(stableId);
  }

  private clearPendingRestore(stableId: string): void {
    for (const [key, record] of [...this.pendingRestore]) {
      if (recordStableId(record) === stableId) {
        this.pendingRestore.delete(key);
        this.skipProbeRestores.delete(key);
      }
    }
  }

  private async runSubscriptionReopen(stableId: string): Promise<void> {
    if (this.closed) return;
    if (this.supervision.has(stableId)) return;
    if (!this.isDeclaredStableId(stableId) || this.reopenInFlight.has(stableId)) return;
    const record = this.recordForStableId(stableId);
    if (record === undefined) return;
    this.reopenInFlight.add(stableId);
    this.terminalDuringReopen.delete(stableId);
    // The terminal status that triggered this attempt is being acted on now;
    // only a close reported while the subscribe is in flight may re-arm it.
    this.reviveAdapter(stableId);
    try {
      // Passing no cursor lets reopenSubscription use the registry's newest
      // position, which is the authority the feed already delivered.
      const reopened = await this.reopenSubscription(record, undefined);
      // An unsubscribe status for the dead stream can arrive while the
      // replacement is opening and arm a timer of its own.
      this.clearSubscriptionReopen(stableId);
      // A clean close reports a terminal status too. If it already arrived
      // while the subscribe was in flight the timer is gone, so arm the next
      // attempt from the adopted status; a later notice no-ops on the timer.
      const closed =
        TERMINAL_SUBSCRIPTION_STATUS.has(reopened.status) ||
        this.terminalDuringReopen.delete(stableId);
      if (closed) this.scheduleSubscriptionReopen(stableId);
      console.log(
        `mcp: reopened subscription ${record.server}/${record.name} at ${
          reopened.cursor ?? "null"
        }`,
      );
    } catch (error) {
      if (isUnknownSubscriptionError(error)) {
        await this.dropSubscription(record, stableId, errorText(error));
        return;
      }
      const attempt = (this.reopenAttempts.get(stableId) ?? 0) + 1;
      this.reopenAttempts.set(stableId, attempt);
      if (attempt < MAX_SUBSCRIPTION_REOPEN_ATTEMPTS) {
        this.scheduleSubscriptionReopen(stableId);
      } else {
        console.warn(
          `mcp: could not reopen subscription ${record.server}/${record.name} after ${attempt} attempts: ${errorText(error)}`,
        );
      }
    } finally {
      this.terminalDuringReopen.delete(stableId);
      this.reopenInFlight.delete(stableId);
    }
  }

  private async dropSubscription(
    record: McpSubscriptionRecord,
    stableId: string,
    reason: string,
    key = recordKey(record),
  ): Promise<void> {
    this.clearSubscriptionReopen(stableId);
    this.reviveAdapter(stableId);
    this.dropped.add(key);
    this.dropped.add(stableId);
    this.declaredLive.delete(stableId);
    this.pendingRestore.delete(key);
    this.skipProbeRestores.delete(key);
    for (const [id, mapped] of [...this.adapterStableIds]) {
      if (mapped === stableId) this.adapterStableIds.delete(id);
    }
    for (const [id, restored] of [...this.restored]) {
      if (recordStableId(restored) === stableId) this.restored.delete(id);
    }
    await this.recordSubscriptionFailure(
      record,
      stableId,
      reason,
      1,
      supervisionDelay(0, this.supervisionRetryDelaysMs),
    );
    await this.subscriptionStore?.cancel(stableId, reason).catch(() => {});
    this.liveIdCancelled?.(stableId);
    console.warn(`mcp: dropped subscription ${record.server}/${record.name}: ${reason}`);
  }

  /**
   * Watch declared streams against the adapter's own live list. The adapter can
   * silently forget a subscription (for example after a session shutdown), so
   * the declaration file is the membership truth and `mcp_events list` is the
   * liveness truth. Every reopen goes through `reopenSubscription`, which uses
   * the mediated connection the adapter already owns for that server.
   */
  startSubscriptionSupervisor(): void {
    if (this.closed || this.supervisionTimer !== undefined) return;
    this.supervisionIntervalMs =
      positiveDurationMs(process.env.PI_UI_MCP_SUPERVISE_MS) ?? MCP_SUPERVISE_DEFAULT_MS;
    this.supervisionRetryDelaysMs = superviseRetryDelays();
    const timer = setInterval(() => {
      void this.superviseSubscriptions();
    }, this.supervisionIntervalMs);
    timer.unref();
    this.supervisionTimer = timer;
  }

  /** One comparison pass. Exposed so tests can drive it without real timers. */
  async superviseSubscriptions(): Promise<void> {
    if (
      this.closed ||
      this.supervisionTickInFlight ||
      this.restoringAll ||
      this.restoring.size > 0 ||
      this.reloading !== undefined
    ) {
      return;
    }
    // Without the events tool there is no truth to compare against. Skipping
    // must not spend an attempt: the next tick can still supervise.
    if (!this.toolNames.includes("mcp_events")) return;
    const config = this.subscriptionConfig;
    if (config === undefined || config.error !== undefined || config.entries.length === 0) return;
    const declared = new Set(
      config.entries.map((entry) => deriveStableId(entry.server, entry.name, entry.arguments)),
    );
    for (const [stableId, state] of [...this.supervision]) {
      if (declared.has(stableId)) continue;
      if (state.timer !== undefined) clearTimeout(state.timer);
      this.supervision.delete(stableId);
    }
    this.supervisionTickInFlight = true;
    const epoch = this.supervisionEpoch;
    try {
      let result: AgentToolResult;
      try {
        result = await this.shim.callTool("mcp_events", { action: "list" });
      } catch {
        return;
      }
      if (
        this.closed ||
        result.isError === true ||
        epoch !== this.supervisionEpoch ||
        this.restoringAll ||
        this.reloading !== undefined
      ) {
        return;
      }
      const details = isRecord(result.details) ? result.details : undefined;
      if (details === undefined) return;
      const listed = details.subscriptions;
      if (!Array.isArray(listed)) return;
      const rows = listed.filter(isRecord);
      const configured = new Set(this.currentNames);
      for (const entry of config.entries) {
        const stableId = deriveStableId(entry.server, entry.name, entry.arguments);
        if (!configured.has(entry.server)) continue;
        const row = this.supervisionRow(entry, stableId, rows);
        const state = this.supervision.get(stableId);
        if (row !== undefined && isActiveAdapterStatus(row.status)) {
          if (state?.noticeOutstanding === true) {
            this.emitSupervisionRecovery(entry, stableId, state, {
              ...(typeof row.id === "string" ? { id: row.id } : {}),
              ...(typeof row.cursor === "string" || row.cursor === null
                ? { cursor: row.cursor }
                : {}),
              ...(typeof row.status === "string" ? { status: row.status } : {}),
            });
            state.noticeOutstanding = false;
          }
          if (state !== undefined) {
            if (state.timer !== undefined) {
              clearTimeout(state.timer);
              state.timer = undefined;
            }
            // `active` is authoritative health and ends the episode. A pending
            // attempt still owns the row until it settles, so it is not deleted.
            if (!state.inFlight) {
              this.clearSubscriptionReopen(stableId);
              this.supervision.delete(stableId);
            }
          }
          continue;
        }
        if (row !== undefined && isAdapterRetryStatus(row.status)) {
          // The adapter is retrying the cut stream itself. That is not health: a
          // server that stays down leaves the row `opening`/`reconnecting`
          // forever, so the supervisor must still spend its own bounded budget.
          // One supervision interval of grace lets the adapter's retry land, and
          // the attempt counter survives these ticks instead of restarting.
          const episode =
            state ??
            ({
              attempts: 0,
              since: new Date().toISOString(),
              inFlight: false,
              terminal: false,
              noticeOutstanding: false,
            } satisfies SubscriptionSupervision);
          if (state === undefined) {
            this.clearSubscriptionReopen(stableId);
            this.supervision.set(stableId, episode);
          }
          if (episode.inFlight || episode.timer !== undefined) continue;
          if (episode.attempts === 0) {
            episode.adapterRetrySince ??= Date.now();
            if (Date.now() - episode.adapterRetrySince < this.supervisionIntervalMs) continue;
          }
          this.clearSubscriptionReopen(stableId);
          this.scheduleSupervisionAttempt(stableId, episode);
          continue;
        }
        if (state?.inFlight === true || state?.timer !== undefined) {
          continue;
        }
        const episode =
          state ??
          ({
            attempts: 0,
            since: new Date().toISOString(),
            inFlight: false,
            terminal: false,
            noticeOutstanding: false,
          } satisfies SubscriptionSupervision);
        // Once an episode owns this stable id, its bounded schedule replaces the
        // transient terminal-status ladder so the two cannot race.
        this.clearSubscriptionReopen(stableId);
        this.supervision.set(stableId, episode);
        this.scheduleSupervisionAttempt(stableId, episode);
      }
    } finally {
      this.supervisionTickInFlight = false;
    }
  }

  private resetSupervisionEpisodes(): void {
    this.supervisionEpoch += 1;
    for (const [stableId, state] of this.supervision) {
      if (state.timer !== undefined) clearTimeout(state.timer);
      this.clearSubscriptionReopen(stableId);
      state.timer = undefined;
      state.attempts = 0;
      state.lastReason = undefined;
      state.terminal = false;
      state.adapterRetrySince = undefined;
      // An outstanding terminal notice belongs to the episode that reload is
      // resetting. The next healthy reopen is still exactly one recovery.
    }
  }

  private supervisionRow(
    entry: DeclaredSubscription,
    stableId: string,
    rows: readonly Record<string, unknown>[],
  ): Record<string, unknown> | undefined {
    const sameName = (this.subscriptionConfig?.entries ?? []).filter(
      (candidate) => candidate.server === entry.server && candidate.name === entry.name,
    ).length;
    const matches = rows.filter((row) => {
      const rowStableId =
        typeof row.stableId === "string"
          ? row.stableId
          : typeof row.stable_id === "string"
            ? row.stable_id
            : undefined;
      if (rowStableId === stableId) return true;
      const id = typeof row.id === "string" ? row.id : undefined;
      if (id !== undefined && this.adapterStableIds.get(id) === stableId) return true;
      if (row.server !== entry.server || row.name !== entry.name) return false;
      if (isRecord(row.arguments)) {
        return deriveStableId(entry.server, entry.name, row.arguments) === stableId;
      }
      // Older list rows omit arguments. When the name is unambiguous that is
      // still the same declaration; a second argument set would not be.
      return sameName === 1;
    });
    return matches.find((row) => isLiveAdapterStatus(row.status)) ?? matches[0];
  }

  private canAdoptSupervised(
    epoch: number,
    stableId: string,
    state: SubscriptionSupervision,
  ): boolean {
    return (
      !this.closed &&
      epoch === this.supervisionEpoch &&
      this.supervision.get(stableId) === state &&
      this.isDeclaredStableId(stableId)
    );
  }

  /** The declaration this stable id belongs to, when it is still configured. */
  private declaredFor(stableId: string): DeclaredSubscription | undefined {
    return (this.subscriptionConfig?.entries ?? []).find(
      (candidate) =>
        deriveStableId(candidate.server, candidate.name, candidate.arguments) === stableId,
    );
  }

  /**
   * The adapter's current row for a declaration. A tick can see a declaration
   * dead and the adapter can finish its own reconnect while the supervision
   * backoff runs; subscribing over an active row would leave two streams
   * owning one declaration. The row's cursor is also fresher than the durable
   * record when the boot stream has delivered events but the feed has not yet
   * persisted its batch.
   */
  private async supervisedRow(stableId: string): Promise<Record<string, unknown> | undefined> {
    const entry = this.declaredFor(stableId);
    if (entry === undefined || !this.toolNames.includes("mcp_events")) return undefined;
    try {
      const result = await this.shim.callTool("mcp_events", { action: "list" });
      if (result.isError === true) return undefined;
      const details = isRecord(result.details) ? result.details : undefined;
      const listed = details?.subscriptions;
      if (!Array.isArray(listed)) return undefined;
      return this.supervisionRow(entry, stableId, listed.filter(isRecord));
    } catch {
      return undefined;
    }
  }

  private scheduleSupervisionAttempt(stableId: string, state: SubscriptionSupervision): void {
    if (this.closed || state.timer !== undefined) return;
    const delay = supervisionDelay(state.attempts, this.supervisionRetryDelaysMs);
    const epoch = this.supervisionEpoch;
    const timer = setTimeout(() => {
      state.timer = undefined;
      void this.runSupervisionAttempt(stableId, state, epoch);
    }, delay);
    timer.unref();
    state.timer = timer;
  }

  private async runSupervisionAttempt(
    stableId: string,
    state: SubscriptionSupervision,
    epoch: number,
  ): Promise<void> {
    if (this.closed || epoch !== this.supervisionEpoch) return;
    if (this.supervision.get(stableId) !== state) return;
    if (state.inFlight) return;
    if (!this.isDeclaredStableId(stableId)) return;
    // An unavailable events tool is not evidence against the stream. Return
    // without counting; the next supervisor tick schedules the same attempt.
    if (!this.toolNames.includes("mcp_events")) return;
    if (this.restoringAll || this.restoring.size > 0 || this.reloading !== undefined) {
      return;
    }
    // Re-check liveness immediately before subscribing: an active row means the
    // adapter finished its own reconnect for this declaration, and a second
    // subscribe on top of it would duplicate the stream this runtime owns. The
    // row may have advanced its cursor even when the durable record still says
    // null; reopening from that stale record would start the replacement at
    // now and lose the events the boot stream already delivered.
    const liveRow = await this.supervisedRow(stableId);
    if (liveRow !== undefined && isActiveAdapterStatus(liveRow.status)) return;
    // That await can span a reload or a close, so the guards that make this
    // attempt still ours are read again before the adapter is touched.
    if (this.closed || epoch !== this.supervisionEpoch) return;
    if (this.supervision.get(stableId) !== state) return;
    if (state.inFlight) return;
    if (!this.isDeclaredStableId(stableId)) return;
    const record = this.recordForStableId(stableId);
    if (record === undefined) return;
    // A restored stream starts with no position until its first event batch is
    // persisted. Stopping it before then would unsubscribe the only stream that
    // can still deliver those events and reopen from `now`, so give the boot
    // subscribe a bounded window to settle its position first.
    if (!hasPosition(record.cursor) && state.attempts === 0) {
      const waitedMs = Date.now() - Date.parse(state.since);
      const settleMs = Math.max(this.supervisionIntervalMs, MCP_SUPERVISE_BOOT_GRACE_MS);
      if (!Number.isFinite(waitedMs) || waitedMs < settleMs) return;
    }
    const key = recordKey(record);
    if (this.restoring.has(key) || this.reopenInFlight.has(stableId)) return;
    this.clearSubscriptionReopen(stableId);
    state.inFlight = true;
    this.restoring.add(key);
    this.reopenInFlight.add(stableId);
    this.terminalDuringReopen.delete(stableId);
    this.reviveAdapter(stableId);
    try {
      const adapterCursor =
        !hasPosition(record.cursor) &&
        typeof liveRow?.cursor === "string" &&
        hasPosition(liveRow.cursor)
          ? liveRow.cursor
          : undefined;
      const reopened = await this.reopenSubscription(
        record,
        adapterCursor,
        () => this.canAdoptSupervised(epoch, stableId, state),
        { stopFirst: true },
      );
      if (epoch !== this.supervisionEpoch || this.closed) return;
      if (
        TERMINAL_SUBSCRIPTION_STATUS.has(reopened.status) ||
        this.terminalDuringReopen.delete(stableId)
      ) {
        await this.recordSupervisionFailure(
          record,
          stableId,
          state,
          reopened.endReason ?? `subscription reported ${reopened.status}`,
          epoch,
        );
        return;
      }
      state.attempts = 0;
      state.terminal = false;
      state.lastReason = undefined;
      await this.markSupervisionRecovered(record, stableId, reopened);
      if (state.noticeOutstanding) {
        this.emitSupervisionRecovery(record, stableId, state, {
          id: reopened.id,
          cursor: reopened.cursor,
          status: reopened.status,
        });
        state.noticeOutstanding = false;
      }
      console.log(
        `mcp: supervised subscription ${record.server}/${record.name} at ${
          reopened.cursor ?? "null"
        }`,
      );
    } catch (error) {
      if (!this.canAdoptSupervised(epoch, stableId, state)) return;
      await this.recordSupervisionFailure(record, stableId, state, errorText(error), epoch);
    } finally {
      state.inFlight = false;
      this.restoring.delete(key);
      this.reopenInFlight.delete(stableId);
      this.terminalDuringReopen.delete(stableId);
      if (
        !state.terminal &&
        !state.noticeOutstanding &&
        state.timer === undefined &&
        state.attempts === 0 &&
        this.supervision.get(stableId) === state
      ) {
        this.supervision.delete(stableId);
      }
    }
  }

  private recordTerminalStatus(
    stableId: string,
    item: Record<string, unknown>,
    status: string,
  ): void {
    const record = this.recordForStableId(stableId);
    if (record === undefined) return;
    const reason =
      typeof item.error === "string" && item.error.length > 0
        ? item.error
        : typeof item.reason === "string" && item.reason.length > 0
          ? item.reason
          : `subscription reported ${status}`;
    const attempt = (this.reopenAttempts.get(stableId) ?? 0) + 1;
    const index = Math.min(attempt - 1, SUBSCRIPTION_REOPEN_DELAYS_MS.length - 1);
    const delay = SUBSCRIPTION_REOPEN_DELAYS_MS[index] ?? 15_000;
    void this.recordSubscriptionFailure(record, stableId, reason, attempt, delay);
  }

  private async recordSupervisionFailure(
    record: McpSubscriptionRecord,
    stableId: string,
    state: SubscriptionSupervision,
    reason: string,
    epoch: number,
  ): Promise<void> {
    if (epoch !== this.supervisionEpoch) return;
    state.attempts += 1;
    state.lastReason = reason;
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = undefined;
    const delay = supervisionDelay(state.attempts, this.supervisionRetryDelaysMs);
    if (state.attempts >= MCP_SUPERVISE_MAX_ATTEMPTS) {
      state.terminal = true;
      await this.markSupervisionStalled(record, stableId, state, reason);
      if (!state.noticeOutstanding) {
        this.emitSupervisionTerminal(record, stableId, state, reason);
        state.noticeOutstanding = true;
      }
      console.warn(
        `mcp: supervised subscription ${record.server}/${record.name} is stalled after ${state.attempts} attempt(s): ${reason}; retrying every ${Math.round(delay / 1000)}s`,
      );
    }
    await this.recordSubscriptionFailure(record, stableId, reason, state.attempts, delay);
    this.scheduleSupervisionAttempt(stableId, state);
  }

  private async markSupervisionStalled(
    record: McpSubscriptionRecord,
    stableId: string,
    state: SubscriptionSupervision,
    reason: string,
  ): Promise<void> {
    const saved = this.subscriptionStore?.findByStableId(stableId);
    const updatedAt = new Date().toISOString();
    const stalled: McpSubscriptionRecord = {
      ...(saved ?? record),
      stableId,
      cursor: saved?.cursor ?? record.cursor,
      status: "failed",
      state: "stalled",
      enabled: false,
      recoveryFailures: state.attempts,
      recoveryPending: false,
      lastError: reason,
      lastErrorAt: updatedAt,
      endReason: reason,
      updatedAt,
    };
    this.declaredLive.delete(stableId);
    this.clearPendingRestore(stableId);
    for (const [id, entry] of [...this.restored]) {
      if (recordStableId(entry) === stableId) this.restored.set(id, { ...entry, ...stalled });
    }
    await this.subscriptionStore?.record(stalled).catch(() => {});
  }

  private async markSupervisionRecovered(
    record: McpSubscriptionRecord,
    stableId: string,
    reopened: { id?: string; cursor: string | null; status: string },
  ): Promise<void> {
    const saved = this.subscriptionStore?.findByStableId(stableId);
    const recovered: McpSubscriptionRecord = {
      ...(saved ?? record),
      stableId,
      ...(reopened.id === undefined ? {} : { id: reopened.id }),
      cursor: saved?.cursor ?? reopened.cursor,
      status: reopened.status,
      state: "active",
      enabled: true,
      recoveryFailures: 0,
      recoveryPending: false,
      lastError: undefined,
      lastErrorAt: undefined,
      nextRetryAt: undefined,
      attempts: 0,
      endReason: undefined,
      updatedAt: new Date().toISOString(),
    };
    this.clearPendingRestore(stableId);
    for (const [id, entry] of [...this.restored]) {
      if (recordStableId(entry) === stableId) this.restored.set(id, { ...entry, ...recovered });
    }
    await this.subscriptionStore?.record(recovered).catch(() => {});
  }

  private emitSupervisionTerminal(
    record: McpSubscriptionRecord,
    stableId: string,
    state: SubscriptionSupervision,
    reason: string,
  ): void {
    const id = this.supervisionAdapterId(record, stableId);
    const text = `${record.server}/${record.name} is stalled: ${reason} (since ${state.since})`;
    this.notifyChannel(text, {
      server: record.server,
      name: record.name,
      stableId,
      reason,
      since: state.since,
      subscriptions: [
        {
          ...(id === undefined ? {} : { id }),
          stableId,
          server: record.server,
          name: record.name,
          status: "failed",
          state: "stalled",
          reason,
          since: state.since,
        },
      ],
    });
  }

  private emitSupervisionRecovery(
    entry: Pick<McpSubscriptionRecord, "server" | "name">,
    stableId: string,
    state: SubscriptionSupervision,
    reopened: { id?: string; cursor?: string | null; status?: string },
  ): void {
    const id = reopened.id ?? this.supervisionAdapterId(entry, stableId);
    const text = `${entry.server}/${entry.name} is active again at ${
      reopened.cursor ?? "now"
    } (recovered after stall since ${state.since})`;
    this.notifyChannel(text, {
      server: entry.server,
      name: entry.name,
      stableId,
      cursor: reopened.cursor ?? null,
      since: state.since,
      recovered: true,
      subscriptions: [
        {
          ...(id === undefined ? {} : { id }),
          stableId,
          server: entry.server,
          name: entry.name,
          status: "active",
          state: "active",
          cursor: reopened.cursor ?? null,
          since: state.since,
        },
      ],
    });
  }

  private supervisionAdapterId(
    record: Pick<McpSubscriptionRecord, "server" | "name"> & { readonly id?: string | null },
    stableId: string,
  ): string | undefined {
    const saved = this.subscriptionStore?.findByStableId(stableId);
    if (typeof saved?.id === "string" && saved.id.length > 0) return saved.id;
    if (typeof record.id === "string" && record.id.length > 0) return record.id;
    for (const [id, entry] of this.restored) {
      if (recordStableId(entry) === stableId) return id;
    }
    for (const [id, mapped] of this.adapterStableIds) {
      if (mapped === stableId) return id;
    }
    return undefined;
  }

  /** Broadcast after a declaration write, once the feed exists. */
  setSubscriptionConfigListener(listener: (() => void) | undefined): void {
    this.subscriptionConfigListener = listener;
  }

  /** Let a reload resolve a declaration to every live adapter id for it. */
  setLiveIdLookup(lookup: ((stableId: string) => readonly string[]) | undefined): void {
    this.liveIdLookup = lookup;
  }

  /** Ask the feed whether a declared identity is still live, not merely restored. */
  setLiveStateLookup(lookup: ((stableId: string) => boolean) | undefined): void {
    this.liveStateLookup = lookup;
  }

  /** Cancel the feed row when a reload stops a stream that lost its declaration. */
  setLiveIdCancel(cancel: ((stableId: string) => void) | undefined): void {
    this.liveIdCancelled = cancel;
  }

  /**
   * Turn an agent tool result into a declaration intent. A successful subscribe
   * appends a line; a successful unsubscribe removes it. Restore/watchdog calls
   * bypass the tool wrapper entirely, so they can never edit the file.
   */
  private async noteToolResult(notice: ExtensionNotice): Promise<void> {
    if (notice.customType !== "mcp-events-tool") return;
    const details = isRecord(notice.details) ? notice.details : undefined;
    const args = details !== undefined && isRecord(details.args) ? details.args : undefined;
    const result = details !== undefined && isRecord(details.result) ? details.result : undefined;
    if (args === undefined) return;
    if (args.action === "list") {
      if (!Array.isArray(result?.subscriptions)) return;
      for (const item of result.subscriptions) this.rememberAdapterSubscription(item);
      return;
    }
    if (args.action === "subscribe") {
      if (details?.isError === true || result?.isError === true) return;
      const subscription = isRecord(result?.subscription) ? result.subscription : undefined;
      if (subscription === undefined) return;
      this.rememberAdapterSubscription(subscription);
      if (typeof subscription.id !== "string") return;
      if (!isLiveAdapterStatus(subscription.status)) return;
      const entry = declarationFrom(subscription, args);
      if (entry === undefined) return;
      const stableId = deriveStableId(entry.server, entry.name, entry.arguments);
      this.declaredLive.add(stableId);
      this.adapterStableIds.set(subscription.id, stableId);
      await this.writeDeclaration(() => upsertSubscriptionConfigEntry(undefined, entry));
      return;
    }
    if (args.action !== "unsubscribe") return;
    if (details?.isError === true || result?.isError === true) return;
    if (result !== undefined && result.stopped === false) return;
    const id =
      typeof args.subscription_id === "string"
        ? args.subscription_id
        : typeof result?.subscription_id === "string"
          ? result.subscription_id
          : undefined;
    if (id === undefined) return;
    this.rememberAdapterSubscription(result?.subscription);
    const stableId = this.adapterStableIds.get(id);
    if (stableId === undefined) {
      if (!this.warnedUnknownUnsubscribe.has(id)) {
        this.warnedUnknownUnsubscribe.add(id);
        console.warn(`mcp: unsubscribe for unknown adapter id ${id}; subscriptions.json unchanged`);
      }
      return;
    }
    this.adapterStableIds.delete(id);
    this.declaredLive.delete(stableId);
    await this.writeDeclaration(() => removeSubscriptionConfigEntry(undefined, stableId));
  }

  private rememberAdapterSubscription(value: unknown): void {
    if (!isRecord(value) || typeof value.id !== "string") return;
    const server = typeof value.server === "string" ? value.server : undefined;
    const name = typeof value.name === "string" ? value.name : undefined;
    if (server === undefined || name === undefined) return;
    const stableId =
      typeof value.stableId === "string" && value.stableId.length > 0
        ? value.stableId
        : deriveStableId(server, name, isRecord(value.arguments) ? value.arguments : {});
    this.claimAdapterId(stableId, value.id);
  }

  private async writeDeclaration(write: () => Promise<boolean>): Promise<void> {
    await write();
    await this.refreshSubscriptionConfig();
    this.subscriptionConfigListener?.();
  }

  private async refreshSubscriptionConfig(): Promise<SubscriptionConfig> {
    const config = await readSubscriptionConfig();
    this.subscriptionConfig = config;
    return config;
  }

  /**
   * Subscribe to every stream declared in subscriptions.json. A recent cached
   * cursor resumes where pi stopped; a backlog older than the restore grace
   * window starts in now and is reported as one gap. A brand-new declaration
   * has no cached position, so it subscribes from null without a probe: there
   * is no history to call a "gap". Failures stay pending and are retried when
   * the server answers.
   */
  async restoreSubscriptions(): Promise<RestoredMcpSubscription[]> {
    if (this.restoringAll) return this.restoredSubscriptions;
    this.restoringAll = true;
    try {
      return await this.restoreSubscriptionsInner();
    } finally {
      this.restoringAll = false;
    }
  }

  private async restoreSubscriptionsInner(): Promise<RestoredMcpSubscription[]> {
    this.resetSupervisionEpisodes();
    const config = await this.refreshSubscriptionConfig();
    if (config.error !== undefined) {
      console.warn(`mcp: ${config.error}; live event streams kept`);
      return this.restoredSubscriptions;
    }
    if (!config.present) {
      console.log("mcp: no subscriptions.json; no event streams declared");
    }
    const declarations = config.entries;
    const declared = new Set(
      declarations.map((entry) => deriveStableId(entry.server, entry.name, entry.arguments)),
    );
    for (const stableId of declared) this.dropped.delete(stableId);
    // The cache holds exactly the cursors of declared streams.
    await this.subscriptionStore?.prune(declared);
    const already = new Set([...this.restored.values()].map((record) => recordStableId(record)));
    for (const [key, record] of this.pendingRestore) {
      if (!declared.has(recordStableId(record))) {
        this.pendingRestore.delete(key);
        this.skipProbeRestores.delete(key);
      }
    }
    const pending: Array<{ record: McpSubscriptionRecord; skipProbe: boolean }> = [];
    for (const entry of declarations) {
      const stableId = deriveStableId(entry.server, entry.name, entry.arguments);
      if (already.has(stableId)) {
        this.declaredLive.add(stableId);
        for (const [key, record] of this.pendingRestore) {
          if (recordStableId(record) === stableId) {
            this.pendingRestore.delete(key);
            this.skipProbeRestores.delete(key);
          }
        }
        continue;
      }
      const cached = this.subscriptionStore?.findByStableId(stableId);
      const record: McpSubscriptionRecord = {
        server: entry.server,
        name: entry.name,
        stableId,
        arguments: entry.arguments,
        ...(entry.title === undefined ? {} : { title: entry.title }),
        cursor: cached?.cursor ?? null,
        deliveredEventIds: cached?.deliveredEventIds ?? [],
        // The gap text names when the last event was seen; keep that history.
        ...(cached?.lastEventAt === undefined ? {} : { lastEventAt: cached.lastEventAt }),
        ...(cached?.lastError === undefined ? {} : { lastError: cached.lastError }),
        ...(cached?.lastErrorAt === undefined ? {} : { lastErrorAt: cached.lastErrorAt }),
        ...(cached?.nextRetryAt === undefined ? {} : { nextRetryAt: cached.nextRetryAt }),
        ...(cached?.attempts === undefined ? {} : { attempts: cached.attempts }),
        status: "active",
        updatedAt: new Date().toISOString(),
      };
      const key = recordKey(record);
      // A declaration with no cached cursor has no history to probe. Keep that
      // intent across failed retries so a later open cannot invent a gap.
      if (
        cached === undefined ||
        (this.skipProbeRestores.has(key) &&
          !hasPosition(cached.cursor) &&
          cached.lastEventAt === undefined)
      ) {
        this.skipProbeRestores.add(key);
      } else this.skipProbeRestores.delete(key);
      this.pendingRestore.set(key, record);
      pending.push({ record, skipProbe: this.skipProbeRestores.has(key) });
    }
    await Promise.all(
      pending.map(({ record, skipProbe }) => this.restoreSubscription(record, skipProbe)),
    );
    return this.restoredSubscriptions;
  }

  /** A rejected restore is terminal for this process, including watchdog retries. */
  isSubscriptionDropped(stableId: string): boolean {
    return this.dropped.has(stableId);
  }

  /**
   * Stop a live adapter stream and mark the durable entry cancelled. `liveId`
   * is the current adapter id when the caller knows it from the feed; the
   * restored map covers subscriptions opened at boot. Repeating the call is
   * harmless and still returns the existing cancelled record.
   */
  async cancelSubscription(
    stableId: string,
    liveIds?: string | readonly string[],
    options: { readonly removeDeclaration?: boolean } = {},
  ): Promise<McpSubscriptionRecord | null> {
    const ids = new Set<string>();
    if (typeof liveIds === "string") {
      if (liveIds.length > 0) ids.add(liveIds);
    } else if (liveIds !== undefined) {
      for (const id of liveIds) if (id.length > 0) ids.add(id);
    }
    for (const [id, record] of this.restored) {
      if (recordStableId(record) === stableId) ids.add(id);
    }
    for (const [key, record] of this.pendingRestore) {
      if (recordStableId(record) === stableId) {
        this.pendingRestore.delete(key);
        this.skipProbeRestores.delete(key);
      }
    }
    for (const id of ids) {
      try {
        await this.shim.callTool("mcp_events", {
          action: "unsubscribe",
          subscription_id: id,
        });
      } catch (error) {
        console.warn(`mcp: could not stop subscription ${stableId}`, error);
      }
      this.restored.delete(id);
    }
    this.declaredLive.delete(stableId);
    for (const [id, mapped] of this.adapterStableIds) {
      if (mapped === stableId) this.adapterStableIds.delete(id);
    }
    const cancelled = await this.subscriptionStore?.cancel(stableId);
    if (options.removeDeclaration === true) {
      await this.writeDeclaration(() => removeSubscriptionConfigEntry(undefined, stableId));
    }
    return cancelled ?? null;
  }

  /** Alternate name for `cancelSubscription`, kept for callers that think in identity. */
  cancelByStableId(
    stableId: string,
    liveIds?: string | readonly string[],
  ): Promise<McpSubscriptionRecord | null> {
    return this.cancelSubscription(stableId, liveIds);
  }

  private deliverNotice(notice: ExtensionNotice): void {
    if (this.observer === undefined) {
      this.pendingNotices.push(notice);
      return;
    }
    try {
      this.observer(notice);
    } catch (error) {
      console.error("[mcp] subscription notice failed", error);
    }
  }

  /** Ask the server whether the persisted cursor still belongs to a live subscription. */
  private async probeRestore(record: McpSubscriptionRecord): Promise<RestoreProbe> {
    let probeFailure: unknown;
    try {
      const response = await this.pollEvents(
        record.server,
        record.name,
        record.cursor,
        RESTORE_PROBE_MAX_EVENTS,
      );
      const backlog = pollBacklog(response, this.startedAt);
      // Only what the poll actually shows decides staleness. An idle
      // subscription legitimately has an old lastEventAt while its cursor is
      // current; treating that as a backlog would throw away the position and
      // report a gap for events that do not exist.
      return {
        missing: false,
        cursor: positionCursor(polledEventCursor(response), record.cursor),
        stale: backlog.stale,
        backlog,
      };
    } catch (error) {
      if (isUnknownSubscriptionError(error)) {
        return { missing: true, cursor: record.cursor, stale: false, reason: errorText(error) };
      }
      probeFailure = error;
    }
    // Older servers may not implement events/poll. Their catalog still tells us
    // whether the stream name itself disappeared.
    try {
      const catalog = await this.listEventNames(record.server, record.name);
      if (!catalog.names.includes(record.name)) {
        return {
          missing: true,
          cursor: record.cursor,
          stale: false,
          reason: `event ${record.name} is not in the server catalog`,
        };
      }
      return { missing: false, cursor: record.cursor, stale: false, catalogPaged: catalog.paged };
    } catch (error) {
      if (isUnknownSubscriptionError(error)) {
        return { missing: true, cursor: record.cursor, stale: false, reason: errorText(error) };
      }
      throw probeFailure ?? error;
    }
  }

  private async dropRestoredSubscription(
    record: McpSubscriptionRecord,
    key: string,
    reason: string,
  ): Promise<void> {
    await this.dropSubscription(record, recordStableId(record), reason, key);
  }

  /**
   * One durable gap record for a backlog this process deliberately did not
   * replay. It is status text, not an event chip: the model learns that events
   * were missed, without receiving days of history as individual deliveries.
   */
  private noteRestoreGap(record: McpSubscriptionRecord, backlog: RestoreBacklog): void {
    const stableId = recordStableId(record);
    if (this.restoreGaps.has(stableId)) return;
    this.restoreGaps.add(stableId);
    const from = record.cursor;
    const missedSince = record.lastEventAt ?? "unknown";
    const at = new Date().toISOString();
    const count = backlog.count;
    // A truncated probe counted only its first page, so say "at least".
    const label = count > 0 ? `${count}${backlog.truncated ? "+" : ""}` : "Some";
    const text = `${label} events were missed while pi was not running (from ${
      from ?? "no position"
    } since ${missedSince}).`;
    console.log(`mcp: ${record.server}/${record.name} did not replay its old backlog; ${text}`);
    this.shim.sendMessage({
      customType: "mcp-events-gap",
      content: `${MCP_STATUS_HEAD}\n${text}`,
      display: true,
      details: {
        kind: "restore-gap",
        server: record.server,
        name: record.name,
        from,
        missedSince,
        at,
        count,
        truncated: backlog.truncated,
      } as DurableExtensionMessage["details"],
    });
  }

  private async recordSubscriptionFailure(
    record: McpSubscriptionRecord,
    stableId: string,
    reason: string,
    attempts: number,
    delay: number,
  ): Promise<void> {
    const saved = this.subscriptionStore?.findByStableId(stableId);
    const updatedAt = new Date().toISOString();
    const nextRetryAt = new Date(Date.now() + delay).toISOString();
    const stalled = attempts >= MCP_SUPERVISE_MAX_ATTEMPTS;
    const failed: McpSubscriptionRecord = {
      ...(saved ?? record),
      stableId,
      cursor: saved?.cursor ?? record.cursor,
      status: stalled
        ? "failed"
        : saved?.status === "cancelled"
          ? "reconnecting"
          : (saved?.status ?? record.status),
      state: stalled ? "stalled" : "recovering",
      enabled: !stalled,
      lastError: reason,
      lastErrorAt: updatedAt,
      nextRetryAt,
      attempts,
      ...(stalled ? { recoveryFailures: attempts } : {}),
      endReason: undefined,
      updatedAt,
    };
    for (const [key, entry] of [...this.pendingRestore]) {
      if (recordStableId(entry) === stableId) this.pendingRestore.set(key, { ...entry, ...failed });
    }
    for (const [id, entry] of [...this.restored]) {
      if (recordStableId(entry) === stableId) this.restored.set(id, { ...entry, ...failed });
    }
    void this.subscriptionStore?.record(failed).catch(() => {});
  }

  private async recordRestoreFailure(
    record: McpSubscriptionRecord,
    stableId: string,
    reason: string,
  ): Promise<void> {
    let state = this.supervision.get(stableId);
    if (state === undefined) {
      state = {
        attempts: 0,
        since: new Date().toISOString(),
        inFlight: false,
        terminal: false,
        noticeOutstanding: false,
      };
      this.supervision.set(stableId, state);
    }
    state.lastReason = reason;
    const delay = supervisionDelay(state.attempts, this.supervisionRetryDelaysMs);
    await this.recordSubscriptionFailure(record, stableId, reason, state.attempts + 1, delay);
    if (!state.noticeOutstanding) {
      this.emitSupervisionOutage(record, stableId, state, reason);
      state.noticeOutstanding = true;
    }
    this.scheduleSupervisionAttempt(stableId, state);
  }

  private emitSupervisionOutage(
    record: McpSubscriptionRecord,
    stableId: string,
    state: SubscriptionSupervision,
    reason: string,
  ): void {
    const id = this.supervisionAdapterId(record, stableId);
    const text = `${record.server}/${record.name} failed: ${reason} (since ${state.since})`;
    this.notifyChannel(text, {
      server: record.server,
      name: record.name,
      stableId,
      reason,
      since: state.since,
      subscriptions: [
        {
          ...(id === undefined ? {} : { id }),
          stableId,
          server: record.server,
          name: record.name,
          status: "error",
          state: "recovering",
          reason,
          since: state.since,
        },
      ],
    });
  }

  private async restoreSubscription(
    record: McpSubscriptionRecord,
    skipProbe = false,
  ): Promise<boolean> {
    const key = recordKey(record);
    const stableId = recordStableId(record);
    if (this.restoring.has(key)) return false;
    this.restoring.add(key);
    try {
      if (!this.currentNames.includes(record.server)) {
        await this.recordRestoreFailure(record, stableId, "server not configured");
        return false;
      }
      // A brand-new declaration has no cached position: there is no history to
      // probe, and probing would invent a "N events were missed" gap. The
      // pending retry path keeps this intent until the stream actually opens.
      const probe =
        skipProbe || this.skipProbeRestores.has(key) ? undefined : await this.probeRestore(record);
      if (probe?.missing === true) {
        await this.dropRestoredSubscription(
          record,
          key,
          probe.reason ?? "the server no longer knows this subscription",
        );
        return false;
      }
      // A paged catalog is the restore-after-paging path: a real stored
      // position is the stream's resume point. A zero cursor is never handed
      // to the transport, even on that fallback.
      const stale = probe?.stale === true && probe.catalogPaged !== true;
      const cursor =
        probe?.catalogPaged === true && hasPosition(record.cursor)
          ? record.cursor
          : stale
            ? null
            : hasPosition(record.cursor)
              ? record.cursor
              : null;
      logStartFromNow(record, cursor);
      if (stale) {
        console.log(
          `mcp: starting ${record.server}/${record.name} from now; its backlog predates this process`,
        );
      }
      const result = await this.shim.callTool("mcp_events", {
        action: "subscribe",
        server: record.server,
        name: record.name,
        arguments: record.arguments,
        cursor,
      });
      const details = isRecord(result.details) ? result.details : undefined;
      if (result.isError === true) {
        throw new Error(
          details !== undefined && typeof details.error === "string"
            ? details.error
            : "subscription failed",
        );
      }
      const raw =
        details !== undefined && isRecord(details.subscription) ? details.subscription : undefined;
      if (raw === undefined || typeof raw.id !== "string") {
        throw new Error("subscription result has no id");
      }
      const subscription = {
        id: raw.id,
        server: typeof raw.server === "string" ? raw.server : record.server,
        name: typeof raw.name === "string" ? raw.name : record.name,
        status: typeof raw.status === "string" ? raw.status : record.status,
        arguments: isRecord(raw.arguments) ? raw.arguments : record.arguments,
        cursor: positionCursor(raw.cursor, cursor),
      };
      const generation = await this.generationFor(subscription.server, subscription.id);
      const restored: McpSubscriptionRecord = {
        ...record,
        stableId,
        ...(generation === undefined ? {} : { generation }),
        id: subscription.id,
        cursor: subscription.cursor,
        status: subscription.status,
        enabled: subscriptionEnabled(subscription.status),
        updatedAt: new Date().toISOString(),
      };
      this.claimAdapterId(stableId, subscription.id);
      this.restored.set(subscription.id, restored);
      this.declaredLive.add(stableId);
      this.pendingRestore.delete(key);
      this.skipProbeRestores.delete(key);
      console.log(
        `mcp: restored subscription ${record.server}/${record.name} at ${subscription.cursor ?? "null"}`,
      );
      // Record the skipped window only after the new cursor is live, so a
      // failed restore cannot claim a gap it did not actually start from.
      if (stale && probe?.backlog !== undefined) this.noteRestoreGap(record, probe.backlog);
      this.deliverNotice({
        customType: "mcp-events-tool",
        details: {
          args: {
            action: "subscribe",
            server: record.server,
            name: record.name,
            arguments: record.arguments,
            cursor,
            restored: true,
          },
          result: {
            subscription: {
              ...subscription,
              stableId,
              ...(record.title === undefined ? {} : { title: record.title }),
              ...(generation === undefined ? {} : { generation }),
              deliveredEventIds: record.deliveredEventIds ?? [],
            },
          },
        },
      });
      void this.subscriptionStore?.record(restored).catch(() => {});
      return true;
    } catch (error) {
      await this.recordRestoreFailure(record, stableId, errorText(error));
      return false;
    } finally {
      this.restoring.delete(key);
    }
  }

  private async restorePendingFor(server: string): Promise<void> {
    for (const record of [...this.pendingRestore.values()]) {
      if (record.server !== server) continue;
      const stableId = recordStableId(record);
      const supervised = this.supervision.get(stableId);
      if (supervised !== undefined) {
        continue;
      }
      await this.restoreSubscription(record);
    }
  }

  /** The registries a reload must refresh: every session that installed this runtime. */
  private reinstallRegistries(): void {
    for (const registry of this.registries) this.shim.install(registry);
  }

  install(registry: Parameters<DurableExtensionShim["install"]>[0]): void {
    this.registries.add(registry);
    this.shim.install(registry);
  }

  /** Stop refreshing a session's registry once it has closed. */
  uninstall(registry: Parameters<DurableExtensionShim["install"]>[0]): void {
    this.registries.delete(registry);
  }

  /**
   * Re-read mcp.json and reconcile the live servers. A changed server is
   * connected on a candidate adapter before its old one is touched, and a
   * failed candidate leaves the old tools and connection in place. Direct
   * callers are coalesced; the agent-facing tool reports a concurrent call as
   * busy before it gets here.
   */
  reload(target: "mcp" | "subscriptions" = "mcp"): Promise<McpReloadResult> {
    if (this.reloading !== undefined) return this.reloading;
    const run = this.runReload(target).finally(() => {
      if (this.reloading === run) this.reloading = undefined;
    });
    this.reloading = run;
    return run;
  }

  /** Close a server's event connections and poll session so a new definition is used lazily. */
  private async closeServerProtocol(name: string): Promise<void> {
    const poll = this.pollSessions.get(name);
    if (poll !== undefined) {
      poll.close();
      this.pollSessions.delete(name);
    }
    const connections = [...this.protocolConnections].filter(
      (connection) => connection.server === name,
    );
    await Promise.allSettled(
      connections.map(async (connection) => {
        if (!this.protocolConnections.delete(connection)) return;
        if (this.protocolConnectionByServer.get(name) === connection) {
          this.protocolConnectionByServer.delete(name);
        }
        connection.controller.abort();
        await connection.client.close().catch(() => {});
        await connection.transport.close().catch(() => {});
      }),
    );
  }

  private async runReload(target: "mcp" | "subscriptions"): Promise<McpReloadResult> {
    if (this.closed) {
      return {
        ok: false,
        added: 0,
        removed: 0,
        changed: 0,
        unchanged: 0,
        errors: ["MCP runtime is closed"],
      };
    }
    if (target === "subscriptions") {
      const subscriptions = await this.reconcileDeclarations();
      return {
        ok: subscriptions.errors.length === 0,
        added: 0,
        removed: 0,
        changed: 0,
        unchanged: 0,
        errors: [...subscriptions.errors],
        subscriptions,
      };
    }

    const next = await readServers();
    if (next.configError !== undefined) {
      // target=mcp reads both files even when mcp.json itself is unusable;
      // declarations can still be added or removed by hand.
      const subscriptions = await this.reconcileDeclarations();
      return {
        ok: false,
        added: 0,
        removed: 0,
        changed: 0,
        unchanged: 0,
        errors: [next.configError, ...subscriptions.errors],
        subscriptions,
      };
    }
    const errors: string[] = [];
    const current = new Set(this.currentNames);
    const nextNames = new Set(next.configuredNames);
    // A configured server without a channel never connected, so the next call
    // must try it as an addition again rather than waiting for a change.
    const added = next.configuredNames.filter(
      (name) => !current.has(name) || !this.channels.has(name),
    );
    const removed = this.currentNames.filter((name) => !nextNames.has(name));
    const changed = next.configuredNames.filter(
      (name) =>
        current.has(name) &&
        this.channels.has(name) &&
        (this.signatures[name] ?? "") !== (next.signatures[name] ?? ""),
    );
    const changedSet = new Set(changed);
    const unchanged = next.configuredNames.filter(
      (name) => current.has(name) && this.channels.has(name) && !changedSet.has(name),
    );

    for (const name of removed) {
      const channel = this.channels.get(name);
      const tools = channel === undefined ? [] : [...channel.registeredToolNames];
      this.channels.delete(name);
      delete this.servers[name];
      delete this.timeouts[name];
      delete this.signatures[name];
      for (let index = this.failedServers.length - 1; index >= 0; index -= 1) {
        if (this.failedServers[index]?.name === name) this.failedServers.splice(index, 1);
      }
      await this.closeServerProtocol(name);
      // A removed server's declaration stays in subscriptions.json: pass
      // removeDeclaration: false so it is retried if the server comes back.
      const stableIds = new Set<string>();
      for (const record of this.restored.values()) {
        if (record.server === name) stableIds.add(recordStableId(record));
      }
      for (const record of this.pendingRestore.values()) {
        if (record.server === name) stableIds.add(recordStableId(record));
      }
      for (const stableId of stableIds) {
        await this.cancelSubscription(stableId, this.liveIdLookup?.(stableId));
        this.liveIdCancelled?.(stableId);
      }
      if (channel !== undefined) await channel.close();
      this.shim.removeTools(tools);
    }

    for (const name of added) {
      const definition = next.servers[name];
      const failure = next.failures.find((entry) => entry.name === name);
      if (definition === undefined) {
        errors.push(`server ${name} has an invalid configuration`);
        if (failure !== undefined) this.markFailure(name, failure.auth, failure.reason);
        continue;
      }
      const channel = new McpServerChannel(
        name,
        definition,
        next.timeouts[name] ?? REQUEST_TIMEOUT_MS,
        this.shim,
        {
          onFailure: (server, auth, reason) => this.markFailure(server, auth, reason),
          onConnected: (server) => this.markConnected(server),
          onNotice: (text, details) => this.notifyChannel(text, details),
        },
      );
      if (!(await channel.initialize())) {
        await channel.close();
        errors.push(`server ${name} could not connect`);
        this.markFailure(name, false, "server unreachable");
        continue;
      }
      this.channels.set(name, channel);
      this.servers[name] = definition;
      this.timeouts[name] = next.timeouts[name] ?? REQUEST_TIMEOUT_MS;
      this.signatures[name] = next.signatures[name] ?? "";
      this.markConnected(name);
    }

    for (const name of changed) {
      const definition = next.servers[name];
      if (definition === undefined) {
        errors.push(`server ${name} has an invalid configuration; previous connection kept`);
        continue;
      }
      const channel = this.channels.get(name);
      if (channel === undefined) {
        errors.push(`server ${name} is not connected; previous connection kept`);
        continue;
      }
      const timeout = next.timeouts[name] ?? REQUEST_TIMEOUT_MS;
      if (!(await channel.reload(definition, timeout))) {
        errors.push(`server ${name} could not reconnect; previous connection kept`);
        continue;
      }
      this.servers[name] = definition;
      this.timeouts[name] = timeout;
      this.signatures[name] = next.signatures[name] ?? "";
      this.markConnected(name);
      await this.closeServerProtocol(name);
    }

    this.currentNames = [...next.configuredNames];
    if (
      this.registries.size > 0 &&
      (added.length > 0 || removed.length > 0 || changed.length > 0)
    ) {
      this.reinstallRegistries();
    }
    const subscriptions = await this.reconcileDeclarations();
    errors.push(...subscriptions.errors);
    return {
      ok: errors.length === 0,
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged: unchanged.length,
      errors,
      subscriptions,
    };
  }

  /**
   * Re-read subscriptions.json: stop live streams that lost their declaration,
   * prune the cursor cache, and open newly declared streams. The file is the
   * whole list; there is no second reconciliation model.
   */
  private async reconcileDeclarations(): Promise<McpSubscriptionsReloadResult> {
    const previous = this.subscriptionConfig?.entries ?? [];
    const config = await this.refreshSubscriptionConfig();
    if (config.error !== undefined) {
      console.warn(`mcp: ${config.error}; live event streams kept`);
      this.subscriptionConfigListener?.();
      return {
        declared: previous.length,
        opened: 0,
        stopped: 0,
        pending: previous.length,
        errors: [config.error],
        stoppedIds: [],
      };
    }
    const declarations = config.entries;
    const declared = new Set(
      declarations.map((entry) => deriveStableId(entry.server, entry.name, entry.arguments)),
    );
    const candidates = new Set<string>();
    for (const entry of previous) {
      candidates.add(deriveStableId(entry.server, entry.name, entry.arguments));
    }
    for (const stableId of this.declaredLive) candidates.add(stableId);
    for (const record of this.restored.values()) candidates.add(recordStableId(record));
    let stopped = 0;
    const stoppedIds: string[] = [];
    for (const stableId of candidates) {
      if (declared.has(stableId)) continue;
      stoppedIds.push(stableId);
      const ids = new Set<string>(this.liveIdLookup?.(stableId) ?? []);
      for (const [id, record] of this.restored) {
        if (recordStableId(record) === stableId) ids.add(id);
      }
      for (const id of ids) {
        try {
          await this.shim.callTool("mcp_events", {
            action: "unsubscribe",
            subscription_id: id,
          });
        } catch (error) {
          console.warn(`mcp: could not stop undeclared subscription ${stableId}`, error);
        }
        this.restored.delete(id);
        this.adapterStableIds.delete(id);
        stopped += 1;
      }
      this.declaredLive.delete(stableId);
      for (const [key, record] of this.pendingRestore) {
        if (recordStableId(record) === stableId) {
          this.pendingRestore.delete(key);
          this.skipProbeRestores.delete(key);
        }
      }
      // The runtime stopped the adapter stream; the feed row must not keep
      // showing it live until the next snapshot.
      this.liveIdCancelled?.(stableId);
    }
    const liveBefore = new Set([...this.restored.values()].map(recordStableId));
    await this.subscriptionStore?.prune(declared);
    await this.restoreSubscriptions();
    const liveAfter = new Set([...this.restored.values()].map(recordStableId));
    const opened = [...liveAfter].filter((stableId) => !liveBefore.has(stableId)).length;
    const configured = new Set(this.currentNames);
    const pending = declarations.filter((entry) => {
      const stableId = deriveStableId(entry.server, entry.name, entry.arguments);
      return configured.has(entry.server) && !this.isDeclaredLive(stableId);
    }).length;
    this.subscriptionConfigListener?.();
    return {
      declared: declarations.length,
      opened,
      stopped,
      pending,
      errors: [],
      stoppedIds,
    };
  }

  async protocolConnection(name: string): Promise<{
    connection: ProtocolServerConnection;
    signal: AbortSignal;
  }> {
    if (this.closed) throw new Error("MCP runtime is closed");
    const definition = this.servers[name];
    if (definition === undefined) throw new Error(`Unknown MCP server: ${name}`);
    const cached = this.protocolConnectionByServer.get(name);
    if (
      cached !== undefined &&
      cached.connection !== undefined &&
      this.protocolConnections.has(cached)
    ) {
      // The extension asks for a connection again after it stopped the last
      // stream for this server. Hand back the live one so the reopen reaches
      // the same server process instead of a fresh child.
      this.markConnected(name);
      cached.connection.lastUsedAt = Date.now();
      return { connection: cached.connection, signal: cached.controller.signal };
    }
    const controller = new AbortController();
    let transport: Transport;
    try {
      transport = await definition.createTransport({ server: name, signal: controller.signal });
    } catch (error) {
      throw protocolError(name, error);
    }
    const client = new Client(
      { name: "pi-ui-events", version: "1.0.0" },
      { capabilities: {}, inputRequired: { autoFulfill: false } },
    );
    try {
      await client.connect(transport);
    } catch (error) {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      throw protocolError(name, error);
    }
    // A server that was down during the boot probe can come back later. The
    // protocol connection is a live probe of the same definition, so clear
    // every failure for this server instead of writing a stale array once.
    this.markConnected(name);
    // The adapter reconnects a live stream through this same bridge without
    // calling the mcp_events tool. Read the daemon identity before the
    // replacement stream can emit an event, so a renumbered first event gets
    // the new generation key and clears only its own stale history.
    const generation = await this.generationFor(name);
    if (generation !== undefined) {
      this.deliverNotice({
        customType: "mcp-events-generation",
        details: { server: name, generation },
      });
    }
    // A server that was unavailable during the boot probe can now restore its
    // deferred subscriptions. The delay keeps the current subscribe first.
    setTimeout(() => {
      void this.restorePendingFor(name);
    }, 0).unref?.();
    const entry: ProtocolConnection = { server: name, client, transport, controller };
    this.protocolConnections.add(entry);
    const forget = (): void => {
      if (this.protocolConnectionByServer.get(name) === entry) {
        this.protocolConnectionByServer.delete(name);
      }
    };
    const watched = watchStaleSession(transport, () => {
      forget();
      if (!this.protocolConnections.delete(entry)) return;
      controller.abort();
      void client.close().catch(() => {});
      void transport.close().catch(() => {});
    });
    const connection: ProtocolServerConnection = {
      status: "connected",
      transport: checkEventNotifications(watched, name, undefined, (traffic) => {
        if (traffic.subscriptionId === undefined) return;
        this.deliverNotice({
          customType: "mcp-events-traffic",
          details: {
            subscription_id: traffic.subscriptionId,
            server: name,
            method: traffic.method,
            cursor: traffic.cursor,
            timestamp: traffic.at,
          },
        });
      }),
      client,
      activeProtocolOperations: 0,
      lastUsedAt: Date.now(),
      requestMetadata: () => undefined,
    };
    entry.connection = connection;
    this.protocolConnectionByServer.set(name, entry);
    return { connection, signal: controller.signal };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.supervisionTimer !== undefined) {
      clearInterval(this.supervisionTimer);
      this.supervisionTimer = undefined;
    }
    for (const state of this.supervision.values()) {
      if (state.timer !== undefined) clearTimeout(state.timer);
    }
    this.supervision.clear();
    for (const timer of this.reopenTimers.values()) clearTimeout(timer);
    this.reopenTimers.clear();
    this.terminalDuringReopen.clear();
    this.deadAdapterIds.clear();
    await this.shim.dispatch("session_shutdown").catch(() => {});
    for (const session of this.pollSessions.values()) session.close();
    this.pollSessions.clear();
    this.protocol.dispose();
    await Promise.allSettled(
      [...this.protocolConnections].map(async ({ client, transport, controller }) => {
        controller.abort();
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
      }),
    );
    this.protocolConnections.clear();
    this.protocolConnectionByServer.clear();
    for (const connection of new Set(this.directSubscriptions.values())) connection.close();
    this.directSubscriptions.clear();
    await Promise.allSettled([...this.channels.values()].map((channel) => channel.close()));
    await this.subscriptionStore?.close().catch(() => {});
    this.shim.close();
  }
}

export async function startMcpRuntime(options: McpRuntimeOptions = {}): Promise<McpRuntime> {
  return McpRuntime.start(options);
}
