import { type Static, Type } from "@mariozechner/pi-ai";
import type { ExtensionAPI, ExtensionFactory, ToolDefinition } from "@mariozechner/pi-coding-agent";
import { type SednaHandoffPayload, SednaRunner } from "./sedna-runner.js";

export interface SednaToolsOptions {
  defaultSessionId?: string;
  onHandOff?: (handOff: SednaHandoffPayload, sessionId: string) => Promise<unknown>;
  drainSteeringNotes?: () => string[];
  onRunSummary?: (summary: string) => void;
  onToolAction?: (label: string) => void;
}

const SednaContextParams = Type.Object({
  profile: Type.Optional(Type.String({ description: "Sedna profile name" })),
  domain: Type.Optional(Type.String({ description: "Filter cookie/vault domains" })),
  limit: Type.Optional(Type.Number({ description: "Maximum items to return" })),
});

const SednaRunParams = Type.Object({
  sessionId: Type.String({ description: "Persistent Sedna QuickJS session ID" }),
  script: Type.String({ description: "JavaScript source to execute in Sedna" }),
  timeoutMs: Type.Optional(Type.Number({ description: "Timeout in milliseconds" })),
  reset: Type.Optional(Type.Boolean({ description: "Reset the session before running" })),
});

const SednaCollectParams = Type.Object({
  urls: Type.Array(Type.String(), { minItems: 1, description: "URLs to collect" }),
  mode: Type.Optional(
    Type.Union([
      Type.Literal("auto"),
      Type.Literal("page"),
      Type.Literal("apis"),
      Type.Literal("fetch"),
    ]),
  ),
  profile: Type.Optional(Type.String({ description: "Sedna profile name" })),
  auth: Type.Optional(Type.Union([Type.Literal("detect"), Type.Literal("handoff")])),
});

const SednaSkillListParams = Type.Object({});

const SednaSkillRunParams = Type.Object({
  name: Type.String({ description: "Saved Sedna skill name" }),
  params: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description: "JSON arguments object for the skill",
    }),
  ),
  sessionId: Type.Optional(Type.String({ description: "Optional Sedna session ID" })),
  timeoutMs: Type.Optional(Type.Number({ description: "Timeout in milliseconds" })),
});

function toToolResult<T>(data: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    details: data,
  };
}

export function createSednaTools(
  runner: SednaRunner = new SednaRunner(),
  options: SednaToolsOptions = {},
): ToolDefinition[] {
  const sednaContextTool: ToolDefinition<typeof SednaContextParams> = {
    name: "sedna_context",
    label: "Sedna Context",
    description: "Inspect available Sedna Spaces, profiles, cookie domains, and vault credentials.",
    parameters: SednaContextParams,
    async execute(_toolCallId, params: Static<typeof SednaContextParams>) {
      const res = await runner.context(params);
      return toToolResult(res);
    },
  };

  const sednaRunTool: ToolDefinition<typeof SednaRunParams> = {
    name: "sedna_run",
    label: "Sedna Run",
    description: "Run an inline JavaScript workflow in Sedna's persistent QuickJS-NG session.",
    parameters: SednaRunParams,
    async execute(_toolCallId, params: Static<typeof SednaRunParams>, signal) {
      const sessionId = params.sessionId || options.defaultSessionId || "pa-default";
      options.onToolAction?.(`调用工具: sedna_run (${sessionId})`);
      const res = await runner.run(sessionId, params.script, {
        timeoutMs: params.timeoutMs,
        reset: params.reset,
        signal,
      });
      const snippet =
        res.value !== undefined
          ? typeof res.value === "string"
            ? res.value
            : JSON.stringify(res.value)
          : res.stdout.trim() || res.stderr.trim();
      options.onRunSummary?.(
        `sedna_run(${sessionId}): ok=${res.ok} exit=${res.exitCode}${snippet ? ` ${snippet.slice(0, 160)}` : ""}`,
      );
      if (res.handOff && options.onHandOff) {
        const followUp = await options.onHandOff(res.handOff, sessionId);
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

  const sednaCollectTool: ToolDefinition<typeof SednaCollectParams> = {
    name: "sedna_collect",
    label: "Sedna Collect",
    description: "Collect authenticated page or API data from one or more URLs via Sedna.",
    parameters: SednaCollectParams,
    async execute(_toolCallId, params: Static<typeof SednaCollectParams>) {
      const res = await runner.collect(params.urls, {
        mode: params.mode,
        profile: params.profile,
        auth: params.auth,
      });
      return toToolResult(res);
    },
  };

  const sednaSkillListTool: ToolDefinition<typeof SednaSkillListParams> = {
    name: "sedna_skill_list",
    label: "Sedna Skill List",
    description: "List saved local Sedna QuickJS skills.",
    parameters: SednaSkillListParams,
    async execute() {
      const res = await runner.skillList();
      return toToolResult(res);
    },
  };

  const sednaSkillRunTool: ToolDefinition<typeof SednaSkillRunParams> = {
    name: "sedna_skill_run",
    label: "Sedna Skill Run",
    description: "Run a saved local Sedna QuickJS skill.",
    parameters: SednaSkillRunParams,
    async execute(_toolCallId, params: Static<typeof SednaSkillRunParams>) {
      const res = await runner.skillRun(params.name, params.params, {
        sessionId: params.sessionId,
        timeoutMs: params.timeoutMs,
      });
      return toToolResult(res);
    },
  };

  return [
    sednaContextTool as unknown as ToolDefinition,
    sednaRunTool as unknown as ToolDefinition,
    sednaCollectTool as unknown as ToolDefinition,
    sednaSkillListTool as unknown as ToolDefinition,
    sednaSkillRunTool as unknown as ToolDefinition,
  ];
}

export function sednaExtension(runner: SednaRunner = new SednaRunner()): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    for (const tool of createSednaTools(runner)) {
      pi.registerTool(tool);
    }
  };
}
