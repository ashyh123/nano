import { Type } from "@mariozechner/pi-ai";
import type { HerdrAgentKind, WorkerKind, WorkerTaskSpec } from "@pa/protocol";
import type { DispatchWorkerTaskParams } from "./router-types.js";

export const DISPATCH_WORKER_PARAMS_SCHEMA = Type.Object({
  taskId: Type.Optional(Type.String()),
  workerKind: Type.Union([
    Type.Literal("pi"),
    Type.Literal("ego"),
    Type.Literal("sedna"),
    Type.Literal("cua"),
    Type.Literal("headless"),
    Type.Literal("herdr"),
    Type.Literal("dreaming"),
  ]),
  herdrAgent: Type.Optional(
    Type.Union(
      [
        Type.Literal("auto"),
        Type.Literal("gemini"),
        Type.Literal("codex"),
        Type.Literal("devin"),
        Type.Literal("pi"),
        Type.Literal("agy"),
      ],
      {
        description: "Default 'auto' (pool). Pin only if asked.",
      },
    ),
  ),
  goal: Type.String(),
  instructions: Type.String(),
  cwd: Type.Optional(Type.String()),
  repoRoot: Type.Optional(Type.String()),
  branchBase: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  sednaSessionId: Type.Optional(Type.String()),
  sednaSpace: Type.Optional(Type.String()),
  command: Type.Optional(Type.String({ description: "headless execFile" })),
  args: Type.Optional(Type.Array(Type.String())),
  idempotencyKey: Type.Optional(Type.String()),
});

export function circuitKeyForWorker(workerKind: WorkerKind, herdrAgent?: HerdrAgentKind): string {
  return workerKind === "herdr" && herdrAgent ? `herdr:${herdrAgent}` : workerKind;
}

export function buildWorkerTaskSpecFromParams(
  taskId: string,
  params: DispatchWorkerTaskParams,
): WorkerTaskSpec {
  const metadata: Record<string, unknown> = {};
  if (params.command !== undefined) {
    metadata.command = params.command;
  }
  if (params.args !== undefined) {
    metadata.args = params.args;
  }
  if (params.idempotencyKey !== undefined) {
    metadata.idempotencyKey = params.idempotencyKey;
  }
  return {
    taskId,
    workerKind: params.workerKind,
    herdrAgent: params.herdrAgent,
    goal: params.goal,
    instructions: params.instructions,
    cwd: params.cwd,
    repoRoot: params.repoRoot,
    branchBase: params.branchBase,
    timeoutMs: params.timeoutMs,
    sednaSessionId: params.sednaSessionId,
    sednaSpace: params.sednaSpace,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}
