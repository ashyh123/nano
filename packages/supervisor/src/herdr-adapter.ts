import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import {
  createWorktree as createGitWorktree,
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
    if (!this.isInsideHerdr()) {
      return false;
    }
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
  ): Promise<void> {
    if (workspaceId && (await this.isAvailable())) {
      try {
        await this.exec(
          this.herdrBin,
          ["worktree", "remove", "--workspace", workspaceId, "--force", "--trust-repository"],
          { cwd: repoRoot, env: this.env },
        );
        return;
      } catch {
        // Fall through to git-worktree removal.
      }
    }

    await removeGitWorktree(repoRoot, worktreePath);
  }

  async listPanes(): Promise<string> {
    if (!this.isInsideHerdr()) {
      throw new Error("Herdr pane control requires HERDR_ENV=1");
    }
    const { stdout } = await this.exec(this.herdrBin, ["pane", "list"], {
      env: this.env,
    });
    return stdout;
  }

  async sendPaneText(paneId: string, text: string): Promise<void> {
    if (!this.isInsideHerdr()) {
      throw new Error("Herdr pane control requires HERDR_ENV=1");
    }
    await this.exec(this.herdrBin, ["pane", "send-text", "--pane", paneId, text], {
      env: this.env,
    });
  }

  async listAgents(): Promise<string> {
    if (!this.isInsideHerdr()) {
      throw new Error("Herdr agent control requires HERDR_ENV=1");
    }
    const { stdout } = await this.exec(this.herdrBin, ["agent", "list"], {
      env: this.env,
    });
    return stdout;
  }
}
