import { type Static, Type } from "@mariozechner/pi-ai";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import { type EgoBrowserHandoffPayload, EgoBrowserRunner } from "./ego-browser-runner.js";

export interface EgoBrowserToolsOptions {
  defaultSpaceName?: string;
  onHandOff?: (handOff: EgoBrowserHandoffPayload, spaceName: string) => Promise<unknown>;
  drainSteeringNotes?: () => string[];
  onRunSummary?: (summary: string) => void;
  onToolAction?: (label: string) => void;
}

const EgoBrowserRunParams = Type.Object({
  script: Type.String({
    description:
      "Async JavaScript code to run via `ego-browser nodejs` (supports await createTaskSpace/useTaskSpace/listTaskSpaces/claimTaskSpace/takeOverTaskSpace, page.goto, page.snapshot, page.click, page.fill, page.evaluate, task.handOff, task.finish).",
  }),
  timeoutMs: Type.Optional(Type.Number({ description: "Timeout in milliseconds" })),
});

const EgoBrowserSpacesParams = Type.Object({});

function toToolResult<T>(data: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    details: data,
  };
}

export function createEgoBrowserTools(
  runner: EgoBrowserRunner = new EgoBrowserRunner(),
  options: EgoBrowserToolsOptions = {},
): ToolDefinition[] {
  const spaceName = options.defaultSpaceName ?? "pa-default";

  const egoRunTool: ToolDefinition<typeof EgoBrowserRunParams> = {
    name: "ego_browser_run",
    label: "EgoLite Browser Run",
    description:
      "Run a JavaScript round in EgoLite via `ego-browser nodejs` to open pages, inspect snapshots, act on elements, hand off manual steps, or finish task spaces.",
    parameters: EgoBrowserRunParams,
    async execute(_toolCallId, params: Static<typeof EgoBrowserRunParams>, signal) {
      options.onToolAction?.(`调用工具: ego_browser_run (${spaceName})`);
      const res = await runner.run(params.script, {
        timeoutMs: params.timeoutMs,
        signal,
      });
      const snippet =
        res.value !== undefined
          ? typeof res.value === "string"
            ? res.value
            : JSON.stringify(res.value)
          : res.stdout.trim() || res.stderr.trim();
      options.onRunSummary?.(
        `ego_browser_run(${spaceName}): ok=${res.ok} exit=${res.exitCode}${snippet ? ` ${snippet.slice(0, 160)}` : ""}`,
      );
      if (res.handOff && options.onHandOff) {
        const followUp = await options.onHandOff(res.handOff, spaceName);
        const steeringNotes = options.drainSteeringNotes?.() ?? [];
        return toToolResult({
          ...res,
          resumedAfterHandoff: true,
          followUp,
          ...(steeringNotes.length > 0 ? { steeringNotes } : {}),
        });
      }
      const steeringNotes = options.drainSteeringNotes?.() ?? [];
      if (steeringNotes.length > 0) {
        return toToolResult({
          ...res,
          steeringNotes,
        });
      }
      return toToolResult(res);
    },
  };

  const egoSpacesTool: ToolDefinition<typeof EgoBrowserSpacesParams> = {
    name: "ego_browser_spaces",
    label: "EgoLite Browser Spaces",
    description: "List active and user-owned EgoLite task spaces.",
    parameters: EgoBrowserSpacesParams,
    async execute(_toolCallId, _params: Static<typeof EgoBrowserSpacesParams>, signal) {
      options.onToolAction?.("调用工具: ego_browser_spaces");
      const res = await runner.listSpaces({ signal });
      return toToolResult(res);
    },
  };

  return [egoRunTool, egoSpacesTool];
}
