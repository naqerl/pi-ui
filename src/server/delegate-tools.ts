import {
  defineTool,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { TIMED_BASH_DESCRIPTION } from "./bash-tool.js";
import { DelegateError, type DelegateManager, MAX_CONCURRENT_DELEGATES } from "./delegates.js";

function text(value: string, isError = false): ToolExecutionResult {
  return { output: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

function failure(error: unknown): ToolExecutionResult {
  return text(
    error instanceof DelegateError ? error.message : `Delegate tool failed: ${String(error)}`,
    true,
  );
}

function inheritedLine(run: Awaited<ReturnType<DelegateManager["start"]>>): string {
  if (run.context === "brief") {
    return "Context: brief (blind start, no inherited entries, no engine tools).";
  }
  const engine = run.engine ?? "cold";
  const reason = run.engineReason === undefined ? "" : ` (${run.engineReason})`;
  return `Context: inherit (${run.inheritedEntries ?? 0} entries, ${run.inheritedCharacters ?? 0} characters; engine ${engine}${reason}).`;
}

function started(run: Awaited<ReturnType<DelegateManager["start"]>>): string {
  return [
    `Sub-agent \`${run.id}\` is ${run.status}.`,
    `${run.deliverable === undefined ? `Prompt: ${run.taskFirstLine}` : `Deliverable: ${run.deliverable}`}`,
    inheritedLine(run),
    `Result: ${run.resultPath}`,
    `Activity: ${run.activityPath}`,
    "It keeps running after this call. End your turn. A chip arrives when it finishes. Do not poll or wait.",
  ].join("\n");
}

/**
 * The model-facing sub-agent surface. A call returns as soon as the prompt is accepted.
 * The chat is told the result later, as one chip, and can continue the same session.
 */
export function createAcpDelegateTools(manager: DelegateManager): ToolRegistration[] {
  return [
    defineTool({
      name: "acp_delegate",
      description: `Hand work that is not a zeroshot job to a sub-agent and return immediately. Route edits, builds, tests, host commands and anything longer than a short exchange here instead of doing it in this chat.

With context "inherit" (the default) the sub-agent starts from this chat's own conversation up to the operator's last request, so it already knows the goal and the paths that were read. With context "brief" it starts blind, and the prompt must be a self-contained brief: goal, deliverable, where, done when, report.

The sub-agent has read, bash, edit, write, job_list, job_output, and job_cancel. ${TIMED_BASH_DESCRIPTION}

The call returns a run id and reports how much context was inherited and whether the engine conversation was forked. The work continues after it. End your turn. A chip arrives when the turn finishes. Do not poll and do not wait. Extra prompts queue when ${MAX_CONCURRENT_DELEGATES} sub-agents are already running.

To give the same sub-agent a follow-up, call acp_delegate_continue with the run id. Do not start a second sub-agent to continue the first.`,
      parameters: Type.Object({
        prompt: Type.String({
          description:
            "The request. With inherit it can be one line because the sub-agent sees this chat. With brief it is the whole self-contained brief. Must be non-empty.",
        }),
        context: Type.Optional(
          Type.String({
            enum: ["inherit", "brief"],
            description:
              "inherit (default) starts from this chat's conversation up to the operator's last request; brief starts blind.",
          }),
        ),
        deliverable: Type.Optional(
          Type.String({
            description:
              "One line describing what finished looks like. Shown in the chip and the subagent sheet.",
          }),
        ),
        cwd: Type.Optional(
          Type.String({
            description: "Working directory for the sub-agent. Default: the project directory.",
          }),
        ),
      }),
      async execute(args) {
        try {
          const run = await manager.start({
            prompt: args.prompt,
            ...(args.context === "brief" || args.context === "inherit"
              ? { context: args.context }
              : {}),
            ...(args.deliverable === undefined ? {} : { deliverable: args.deliverable }),
            ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          });
          return text(started(run));
        } catch (error) {
          return failure(error);
        }
      },
    }),
    defineTool({
      name: "acp_delegate_continue",
      description:
        "Send a follow-up prompt to an existing sub-agent and return immediately. Use the run id from acp_delegate or from its chip. Refuses a run that is still queued or running: wait for the chip, then call again. Refuses a closed run: start a new one with acp_delegate. Do not poll or wait.",
      parameters: Type.Object({
        runId: Type.String({ description: "The run id returned by acp_delegate." }),
        prompt: Type.String({
          description: "The follow-up. The sub-agent still has its earlier turns.",
        }),
      }),
      async execute(args) {
        try {
          const run = await manager.continue(args.runId, args.prompt);
          return text(started(run));
        } catch (error) {
          return failure(error);
        }
      },
    }),
    defineTool({
      name: "acp_delegate_cancel",
      description:
        "Stop the current turn of a queued or running sub-agent. The session stays, so acp_delegate_continue can still use the run id. A cancelled turn also sends one chip.",
      parameters: Type.Object({
        runId: Type.String({ description: "The run id returned by acp_delegate." }),
      }),
      async execute(args) {
        try {
          const run = manager.cancel(args.runId);
          return text(
            [
              `Sub-agent \`${run.id}\` is ${run.status}.`,
              `Result: ${run.resultPath}`,
              `Activity: ${run.activityPath}`,
              run.status === "idle"
                ? "The session is still there. acp_delegate_continue can give it a follow-up."
                : "The turn is stopping. A chip arrives when it has stopped.",
            ].join("\n"),
          );
        } catch (error) {
          return failure(error);
        }
      },
    }),
  ];
}
