import {
  createRegistry,
  defineExtension,
  type Registry,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createBiliTools } from "./bili-tools.js";
import type { BillionContextInline } from "./billion-context.js";
import type { DashboardManager } from "./dashboard.js";
import { createDashboardTools } from "./dashboard-tools.js";
import { createAcpDelegateTools } from "./delegate-tools.js";
import type { DelegateManager } from "./delegates.js";
import { createDiagramTools, type DiagramBridge } from "./diagram-tools.js";
import { createJobTools } from "./job-tools.js";
import type { JobManager } from "./jobs.js";
import { createMcpQueueMergeExtension } from "./mcp-queue-merge.js";
import { type McpRuntime, startMcpRuntime } from "./mcp-runtime.js";
import type { SnapshotCache } from "./memory/snapshot.js";
import type { MemoryStore } from "./memory/store.js";
import { createMemoryTools, type MemoryWriteRecord } from "./memory/tools.js";
import type { ModelCatalogReload } from "./models.js";
import { createOperatorTools, type OperatorBridge } from "./operator-tools.js";
import { createReloadTool } from "./reload-tools.js";
import { attributeTools } from "./task-attribution.js";
import { createTaskTools, type TaskBridge } from "./task-tools.js";

export interface AppRegistryBoot {
  readonly registry: Registry<ToolRegistration>;
  readonly mcp: McpRuntime;
  readonly biliTools: readonly string[];
  readonly taskTools: readonly string[];
  readonly jobTools: readonly string[];
  readonly delegateTools: readonly string[];
  readonly dashboardTools: readonly string[];
  readonly memoryTools: readonly string[];
  readonly diagramTools: readonly string[];
  readonly operatorTools: readonly string[];
  readonly reloadTools: readonly string[];
}

export interface AppRegistryOptions {
  readonly dataDir?: string;
  readonly bili?: BillionContextInline;
  readonly tasks: TaskBridge;
  /** Background shell jobs. Without it, the job tools are not offered. */
  readonly jobs?: JobManager;
  /** Sub-agent runs. Without it, the delegate tools are not offered. */
  readonly delegates?: DelegateManager;
  /** The agent-editable dashboard page. Without it, the dashboard tools are not offered. */
  readonly dashboard?: DashboardManager;
  /** The layered memory tree, its injected-snapshot cache and the write notice hook. */
  readonly memory?: {
    readonly store: MemoryStore;
    readonly snapshot?: SnapshotCache;
    readonly onWrite?: (record: MemoryWriteRecord) => void | Promise<void>;
  };
  /** Diagrams the agent draws into the chat. Without it, the diagram tools are not offered. */
  readonly diagrams?: DiagramBridge;
  /** Web push plus the chat chip for an explicit operator request. */
  readonly operator?: OperatorBridge;
  /** Rebuild the chat session's own prompt or model catalog when `reload` is called. */
  readonly reload?: {
    readonly prompt?: () => Promise<{ readonly instructions: string; readonly changed: boolean }>;
    readonly models?: () => Promise<ModelCatalogReload>;
  };
  readonly extraChatTools?: readonly ToolRegistration[];
}

export const CHAT_EXCLUDED_TOOLS = new Set(["read", "write", "edit", "bash", "job_start"]);

export interface ChatToolGroup {
  readonly name: string;
  readonly tools: ToolRegistration[];
}

export interface ChatToolGroupsOptions {
  readonly taskTools?: readonly ToolRegistration[];
  readonly jobTools?: readonly ToolRegistration[];
  readonly delegateTools?: readonly ToolRegistration[];
  readonly dashboardTools?: readonly ToolRegistration[];
  readonly memoryTools?: readonly ToolRegistration[];
  readonly diagramTools?: readonly ToolRegistration[];
  readonly operatorTools?: readonly ToolRegistration[];
  readonly reloadTools?: readonly ToolRegistration[];
  readonly biliTools?: readonly ToolRegistration[];
  readonly extraTools?: readonly ToolRegistration[];
}

export function chatToolGroups(options: ChatToolGroupsOptions): ChatToolGroup[] {
  const groups: ChatToolGroup[] = [
    { name: "pi-ui-task-tools", tools: [...(options.taskTools ?? [])] },
    { name: "pi-ui-job-tools", tools: [...(options.jobTools ?? [])] },
    { name: "pi-ui-delegate-tools", tools: [...(options.delegateTools ?? [])] },
    { name: "pi-ui-dashboard-tools", tools: [...(options.dashboardTools ?? [])] },
    { name: "pi-ui-memory-tools", tools: [...(options.memoryTools ?? [])] },
    { name: "pi-ui-diagram-tools", tools: [...(options.diagramTools ?? [])] },
    { name: "pi-ui-operator-tools", tools: [...(options.operatorTools ?? [])] },
    { name: "pi-ui-reload-tools", tools: [...(options.reloadTools ?? [])] },
    { name: "pi-ui-billion-context-tools", tools: [...(options.biliTools ?? [])] },
    { name: "pi-ui-e2e-tools", tools: [...(options.extraTools ?? [])] },
  ];
  return groups
    .map((group) => ({
      name: group.name,
      tools: group.tools.filter((tool) => !CHAT_EXCLUDED_TOOLS.has(tool.name)),
    }))
    .filter((group) => group.tools.length > 0);
}

/**
 * The registry the server boots with. MCP tools stay deferred; `tool_search`
 * is installed alongside them so loading a tool can expose it later. A legacy `piuiTaskId`
 * argument is still stripped before a tool runs, but no tool advertises it.
 */
export async function createAppRegistry(options: AppRegistryOptions): Promise<AppRegistryBoot> {
  const registry = attributeTools(createRegistry());
  const taskTools = createTaskTools(options.tasks);
  const jobTools = options.jobs === undefined ? [] : createJobTools(options.jobs);
  const delegateTools =
    options.delegates === undefined ? [] : createAcpDelegateTools(options.delegates);
  const dashboardTools =
    options.dashboard === undefined ? [] : createDashboardTools(options.dashboard);
  const memoryTools =
    options.memory === undefined
      ? []
      : createMemoryTools(options.memory.store, options.memory.snapshot, {
          ...(options.memory.onWrite === undefined ? {} : { onWrite: options.memory.onWrite }),
        });
  const diagramTools = options.diagrams === undefined ? [] : createDiagramTools(options.diagrams);
  const operatorTools = options.operator === undefined ? [] : createOperatorTools(options.operator);

  const mcp = await startMcpRuntime(
    options.dataDir === undefined ? {} : { dataDir: options.dataDir },
  );

  const reloadTool = createReloadTool({
    mcp: async () => {
      const result = await mcp.reload("mcp");
      return {
        ok: result.ok,
        details: {
          added: result.added,
          removed: result.removed,
          changed: result.changed,
          unchanged: result.unchanged,
          ...(result.subscriptions === undefined ? {} : { subscriptions: result.subscriptions }),
        },
        errors: [...result.errors],
      };
    },
    subscriptions: async () => {
      const result = await mcp.reload("subscriptions");
      return {
        ok: result.ok,
        details: { ...(result.subscriptions ?? {}) },
        errors: [...result.errors],
      };
    },
    ...(options.reload?.prompt === undefined
      ? {}
      : {
          prompt: async () => {
            const result = await options.reload?.prompt?.();
            if (result === undefined) {
              return { ok: false, details: {}, errors: ["reload prompt is not available"] };
            }
            return {
              ok: true,
              details: { changed: result.changed, chars: result.instructions.length },
            };
          },
        }),
    ...(options.reload?.models === undefined
      ? {}
      : {
          models: async () => {
            const result = await options.reload?.models?.();
            if (result === undefined) {
              return { ok: false, details: {}, errors: ["reload models is not available"] };
            }
            return {
              ok: result.errors.length === 0,
              details: {
                total: result.models.length,
                added: result.added,
                removed: result.removed,
                models: result.models,
              },
              errors: [...result.errors],
            };
          },
        }),
  });

  const biliTools = await createBiliTools(options.bili);

  const groups = chatToolGroups({
    taskTools,
    jobTools,
    delegateTools,
    dashboardTools,
    memoryTools,
    diagramTools,
    operatorTools,
    reloadTools: [reloadTool],
    biliTools,
    ...(options.extraChatTools === undefined ? {} : { extraTools: options.extraChatTools }),
  });
  const names = (group: string): string[] =>
    (groups.find((entry) => entry.name === group)?.tools ?? []).map((tool) => tool.name);

  for (const group of groups) registry.install(defineExtension(group));
  registry.install(createMcpQueueMergeExtension());
  mcp.install(registry);
  registry.install(createToolSearchExtension());

  if (options.delegates === undefined) {
    console.warn(
      "[pi] no sub-agents are configured; this chat cannot change files or run commands",
    );
  }

  return {
    registry,
    mcp,
    biliTools: names("pi-ui-billion-context-tools"),
    taskTools: names("pi-ui-task-tools"),
    jobTools: names("pi-ui-job-tools"),
    delegateTools: names("pi-ui-delegate-tools"),
    dashboardTools: names("pi-ui-dashboard-tools"),
    memoryTools: names("pi-ui-memory-tools"),
    diagramTools: names("pi-ui-diagram-tools"),
    operatorTools: names("pi-ui-operator-tools"),
    reloadTools: names("pi-ui-reload-tools"),
  };
}
