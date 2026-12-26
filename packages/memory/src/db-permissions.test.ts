import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensurePrivateDir, openSqliteDb } from "./db.js";

const mode = (target: string): number => statSync(target).mode & 0o777;

describe("database file permissions", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pa-db-perm-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates private databases and tightens existing ones", () => {
    const existing = join(tmpDir, "existing.db");
    writeFileSync(existing, "");
    chmodSync(existing, 0o644);

    for (const dbPath of [existing, join(tmpDir, "nested", "new.db")]) {
      const db = openSqliteDb(dbPath, "CREATE TABLE t (id INTEGER)");
      expect(mode(dbPath)).toBe(0o600);
      expect(mode(`${dbPath}-wal`)).toBe(0o600);
      db.close();
    }
    expect(mode(join(tmpDir, "nested"))).toBe(0o700);
  });

  it("restricts an existing data directory", () => {
    chmodSync(tmpDir, 0o755);
    ensurePrivateDir(tmpDir);
    expect(mode(tmpDir)).toBe(0o700);
  });
});
