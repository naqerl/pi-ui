import { existsSync } from "node:fs";
import {
  defineTool,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";

export function createE2eHoldTool(): ToolRegistration {
  return defineTool({
    name: "e2e_hold",
    description: "Wait for a release file. Only registered for the browser suite.",
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path of the release file." }),
    }),
    async execute(args, _api, context): Promise<ToolExecutionResult> {
      const signal = context.abortSignal;
      if (existsSync(args.path)) {
        return { output: [{ type: "text", text: `released ${args.path}` }] };
      }
      return await new Promise((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        const done = (text: string, isError = false): void => {
          if (timer !== undefined) clearInterval(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve({
            output: [{ type: "text", text }],
            ...(isError ? { isError: true } : {}),
          });
        };
        const onAbort = (): void => done("The hold was cancelled.", true);
        timer = setInterval(() => {
          if (existsSync(args.path)) done(`released ${args.path}`);
        }, 50);
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted === true) onAbort();
      });
    },
  });
}
