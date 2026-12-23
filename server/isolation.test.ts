// Run with: npx tsx --test server/isolation.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanupSessionIsolationDir, prepareSessionIsolation } from "./isolation";

test("Codex isolates configuration without splitting SQLite files", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "mcpsly-test-"));
  const oldHome = process.env.PASEO_HOME;
  const oldSqlite = process.env.CODEX_SQLITE_HOME;
  t.after(() => {
    if (oldHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = oldHome;
    if (oldSqlite === undefined) delete process.env.CODEX_SQLITE_HOME;
    else process.env.CODEX_SQLITE_HOME = oldSqlite;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.PASEO_HOME = root;
  delete process.env.CODEX_SQLITE_HOME;
  const source = path.join(root, "source");
  mkdirSync(path.join(source, "sessions"), { recursive: true });
  writeFileSync(path.join(source, "config.toml"), 'model = "test"\n[mcp_servers.demo]\ncommand = "demo"\n');
  writeFileSync(path.join(source, "state_5.sqlite"), "database");
  const legacy = path.join(root, "plugin-data", "mcpsly", "sessions", "a", "codex");
  mkdirSync(legacy, { recursive: true });
  const wal = path.join(legacy, "state_5.sqlite-wal");
  writeFileSync(wal, "pending");
  function open(agentId: string, env: Record<string, string> = {}) {
    const patch = prepareSessionIsolation({
      request: {
        provider: "codex", agentId, env: { CODEX_HOME: source, ...env },
        workspaceId: null, cwd: root, reason: "create", purpose: "interactive",
        title: null, background: false, labels: {}, metadata: {}, tools: [], mcpServers: {},
      },
      enabledPlatforms: new Set(["codex"]), allServers: [], enabledServers: [], configPath: "",
    });
    assert.ok(patch.env);
    return patch.env;
  }
  const a = open("a");
  for (const name of ["state_5.sqlite-wal", "state_5.sqlite-shm", "logs_2.sqlite-journal",
    ".sqlite-maintenance.lock", "thread_history_1.sqlite"]) writeFileSync(path.join(source, name), "");
  const b = open("b");
  assert.notEqual(a.CODEX_HOME, b.CODEX_HOME);
  for (const env of [a, b, open("a")]) {
    assert.equal(env.CODEX_SQLITE_HOME, source);
    assert.deepEqual(readdirSync(env.CODEX_HOME).sort(), ["config.toml", "sessions"]);
    assert.doesNotMatch(readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8"), /demo/);
  }
  process.env.CODEX_SQLITE_HOME = path.join(root, "global");
  assert.equal(open("b").CODEX_SQLITE_HOME, process.env.CODEX_SQLITE_HOME);
  const custom = path.join(root, "custom");
  assert.equal(open("b", { CODEX_SQLITE_HOME: custom }).CODEX_SQLITE_HOME, custom);
  cleanupSessionIsolationDir("a");
  cleanupSessionIsolationDir("b");
  assert.equal(readFileSync(wal, "utf8"), "pending");
  assert.equal(existsSync(b.CODEX_HOME), false);
  assert.equal(readFileSync(path.join(source, "state_5.sqlite"), "utf8"), "database");
});
