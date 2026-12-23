import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { HerdrAgentKind } from "@pa/protocol";
import {
  createWorktree as createGitWorktree,
  deleteWorktreeBranch,
  type RemoveWorktreeOptions,
  removeWorktree as removeGitWorktree,
  sanitizeWorktreeId,
  type WorktreeInfo,
} from "./git-worktree.js";

const execFileAsync = promisify(execFile);

export type ExecFileFn = (
  file: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface HerdrAdapterOptions {
  herdrBin?: string;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFileFn;
}

export interface HerdrWorktreeResult extends WorktreeInfo {
  backend: "herdr" | "git-worktree";
  workspaceId?: string;
}

export interface HerdrStatus {
  available: boolean;
  insideHerdr: boolean;
  raw?: unknown;
}

export interface InstalledAgentCheck {
  kind: HerdrAgentKind;
  installed: boolean;
  path?: string;
}

export class HerdrAdapter {
  private readonly herdrBin: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly exec: ExecFileFn;

  constructor(options: HerdrAdapterOptions = {}) {
    this.herdrBin = options.herdrBin ?? "herdr";
    this.env = options.env ?? process.env;
    this.exec =
      options.exec ??
      (async (file, args, opts) => {
        const res = await execFileAsync(file, args, { ...opts, encoding: "utf8" });
        return { stdout: res.stdout, stderr: res.stderr };
      });
  }

  isInsideHerdr(): boolean {
    return this.env.HERDR_ENV === "1";
  }

  async status(): Promise<HerdrStatus> {
    const insideHerdr = this.isInsideHerdr();
    try {
      const { stdout } = await this.exec(this.herdrBin, ["status", "--json"], {
        env: this.env,
        timeout: 3000,
      });
      const parsed = JSON.parse(stdout) as Record<string, unknown>;
      const server = parsed.server as Record<string, unknown> | undefined;
      const serverRunning = server && typeof server.running === "boolean" ? server.running : true;
      return {
        available: serverRunning,
        insideHerdr,
        raw: parsed,
      };
    } catch {
      return {
        available: false,
        insideHerdr,
      };
    }
  }

  async isAvailable(): Promise<boolean> {
    const st = await this.status();
    return st.available;
  }

  async createWorktree(
    repoRoot: string,
    taskId: string,
    baseBranch?: string,
  ): Promise<HerdrWorktreeResult> {
    const resolvedRoot = path.resolve(repoRoot);
    const safeId = sanitizeWorktreeId(taskId);
    const worktreePath = path.join(resolvedRoot, ".pa-worktrees", safeId);
    const branch = `pa/${safeId}`;

    if (await this.isAvailable()) {
      try {
        const args = [
          "worktree",
          "create",
          "--cwd",
          resolvedRoot,
          "--branch",
          branch,
          "--path",
          worktreePath,
          "--label",
          safeId,
          "--no-focus",
          "--trust-repository",
        ];
        if (baseBranch && baseBranch.trim().length > 0) {
          args.push("--base", baseBranch.trim());
        }

        const { stdout } = await this.exec(this.herdrBin, args, {
          cwd: resolvedRoot,
          env: this.env,
        });

        let workspaceId: string | undefined;
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>;
          if (typeof parsed.workspaceId === "string") {
            workspaceId = parsed.workspaceId;
          } else if (typeof parsed.id === "string") {
            workspaceId = parsed.id;
          }
        } catch {
          // Non-JSON output from herdr worktree create is acceptable.
        }

        return {
          repoRoot: resolvedRoot,
          worktreePath,
          branch,
          backend: "herdr",
          workspaceId,
        };
      } catch {
        // Fall through cleanly to git-worktree.ts
      }
    }

    const fallback = await createGitWorktree(resolvedRoot, taskId, baseBranch);
    return {
      ...fallback,
      backend: "git-worktree",
    };
  }

  async removeWorktree(
    repoRoot: string,
    worktreePath: string,
    workspaceId?: string,
    options: RemoveWorktreeOptions = {},
  ): Promise<void> {
    if (workspaceId && (await this.isAvailable())) {
      try {
        await this.exec(
          this.herdrBin,
          ["worktree", "remove", "--workspace", workspaceId, "--force", "--trust-repository"],
          { cwd: repoRoot, env: this.env },
        );
        if (options.deleteBranch) {
          await deleteWorktreeBranch(repoRoot, worktreePath, options.branch);
        }
        return;
      } catch {
        // Fall through to git-worktree removal.
      }
    }

    await removeGitWorktree(repoRoot, worktreePath, options);
  }

  async listPanes(): Promise<string> {
    const { stdout } = await this.exec(this.herdrBin, ["pane", "list"], {
      env: this.env,
    });
    return stdout;
  }

  async sendPaneText(paneId: string, text: string): Promise<void> {
    await this.exec(this.herdrBin, ["pane", "send-text", "--pane", paneId, text], {
      env: this.env,
    });
  }

  async listAgents(): Promise<string> {
    const { stdout } = await this.exec(this.herdrBin, ["agent", "list"], {
      env: this.env,
    });
    return stdout;
  }

  async integrationStatus(): Promise<string> {
    const { stdout } = await this.exec(this.herdrBin, ["integration", "status"], {
      env: this.env,
      timeout: 5000,
    });
    return stdout;
  }

  async splitPane(
    options: {
      cwd?: string;
      direction?: "right" | "down";
      label?: string;
      paneEnv?: Record<string, string>;
    } = {},
  ): Promise<string> {
    const envArgs = Object.entries(options.paneEnv ?? {}).flatMap(([key, value]) => [
      "--env",
      `${key}=${value}`,
    ]);
    if (this.isInsideHerdr()) {
      const args = ["pane", "split", "--current", "--no-focus"];
      if (options.direction) {
        args.push("--direction", options.direction);
      }
      if (options.cwd) {
        args.push("--cwd", options.cwd);
      }
      args.push(...envArgs);
      const { stdout } = await this.exec(this.herdrBin, args, { env: this.env });
      try {
        const parsed = JSON.parse(stdout) as {
          result?: { pane?: { pane_id?: string; id?: string } };
        };
        const paneId = parsed.result?.pane?.pane_id ?? parsed.result?.pane?.id;
        if (paneId) return paneId;
      } catch {
        // Fall back to trimmed stdout
      }
      return stdout.trim();
    }

    const args = ["workspace", "create", "--no-focus"];
    if (options.cwd) {
      args.push("--cwd", options.cwd);
    }
    if (options.label) {
      args.push("--label", options.label);
    }
    args.push(...envArgs);
    const { stdout } = await this.exec(this.herdrBin, args, { env: this.env });
    try {
      const parsed = JSON.parse(stdout) as {
        result?: {
          root_pane?: string | { pane_id?: string; id?: string };
          pane?: { pane_id?: string; id?: string };
        };
      };
      const rootPane = parsed.result?.root_pane;
      const paneId =
        typeof rootPane === "string"
          ? rootPane
          : (rootPane?.pane_id ??
            rootPane?.id ??
            parsed.result?.pane?.pane_id ??
            parsed.result?.pane?.id);
      if (paneId) return paneId;
    } catch {
      // Fall back to trimmed stdout
    }
    return stdout.trim();
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    await this.exec(this.herdrBin, ["workspace", "close", workspaceId], {
      env: this.env,
      timeout: 5000,
    });
  }

  async startAgent(
    name: string,
    kind: HerdrAgentKind,
    paneId: string,
    timeoutMs = 30_000,
    agentArgs?: string[],
  ): Promise<string> {
    const args = [
      "agent",
      "start",
      name,
      "--kind",
      kind,
      "--pane",
      paneId,
      "--timeout",
      String(timeoutMs),
    ];
    if (agentArgs && agentArgs.length > 0) {
      args.push("--", ...agentArgs);
    }
    const { stdout } = await this.exec(this.herdrBin, args, {
      env: this.env,
      timeout: timeoutMs + 5000,
    });
    return stdout;
  }

  async promptAgent(target: string, text: string, timeoutMs = 120_000): Promise<string> {
    const { stdout } = await this.exec(
      this.herdrBin,
      ["agent", "prompt", target, text, "--wait", "--timeout", String(timeoutMs)],
      { env: this.env, timeout: timeoutMs + 5000 },
    );
    return stdout;
  }

  /**
   * Submit a prompt without `--wait` and return immediately. The caller is
   * responsible for polling `getAgent` until the agent finishes. This avoids
   * the single-shot `--wait --timeout` cap that reports `timeout` as an error
   * while a long task is still working.
   */
  async submitPrompt(target: string, text: string): Promise<string> {
    const { stdout } = await this.exec(this.herdrBin, ["agent", "prompt", target, text], {
      env: this.env,
      timeout: 10_000,
    });
    return stdout;
  }

  async readAgent(target: string): Promise<string> {
    const { stdout } = await this.exec(this.herdrBin, ["agent", "read", target], {
      env: this.env,
    });
    return stdout;
  }

  async sendKeys(target: string, keys: string[]): Promise<string> {
    const { stdout } = await this.exec(this.herdrBin, ["agent", "send-keys", target, ...keys], {
      env: this.env,
    });
    return stdout;
  }

  async waitAgent(
    target: string,
    states: Array<"idle" | "working" | "blocked" | "done" | "unknown">,
    timeoutMs: number,
  ): Promise<string> {
    const args = ["agent", "wait", target];
    for (const state of states) {
      args.push("--until", state);
    }
    args.push("--timeout", String(timeoutMs));
    const { stdout } = await this.exec(this.herdrBin, args, {
      env: this.env,
      timeout: timeoutMs + 5000,
    });
    return stdout;
  }

  async getAgent(target: string): Promise<{ agentStatus?: string } | null> {
    try {
      const { stdout } = await this.exec(this.herdrBin, ["agent", "get", target], {
        env: this.env,
        timeout: 10_000,
      });
      const parsed = JSON.parse(stdout) as {
        result?: { agent?: { agent_status?: string }; agent_status?: string };
        agent?: { agent_status?: string };
        agent_status?: string;
      };
      const agent = parsed.result?.agent ?? parsed.agent;
      const agentStatus = agent?.agent_status ?? parsed.result?.agent_status ?? parsed.agent_status;
      return agent || agentStatus !== undefined ? { agentStatus } : null;
    } catch {
      return null;
    }
  }

  async checkInstalledAgents(
    kinds: HerdrAgentKind[] = ["gemini", "codex", "devin", "pi", "agy"],
  ): Promise<InstalledAgentCheck[]> {
    const results: InstalledAgentCheck[] = [];
    for (const kind of kinds) {
      try {
        const { stdout } = await this.exec("which", [kind], {
          env: this.env,
          timeout: 2000,
        });
        const binPath = stdout.trim();
        results.push({
          kind,
          installed: binPath.length > 0,
          path: binPath || undefined,
        });
      } catch {
        results.push({ kind, installed: false });
      }
    }
    return results;
  }
}
