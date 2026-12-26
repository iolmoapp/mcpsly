import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginLaunchWrap, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { ParsedMcpServer } from "./config";
import { ensureRuntimeBinaries, mcpslyDataDir } from "./runtime-bin";
import {
  buildAntigravitlyEntry,
  buildOpenCodeEntry,
  buildPiEntry,
  PI_VALID_MCP_NAME,
} from "./sync";
import { stripAllCodexMcpSections } from "./toml";

export interface SessionIsolationPatch {
  env?: Record<string, string>;
  wrap?: PluginLaunchWrap;
  /**
   * Server names delivered via the harness's native per-session config file so
   * Paseo's request.mcpServers bridge does not re-inject or downgrade them
   * (for example OpenCode's bridge forcing codemode: false or Pi stripping exposure/OAuth).
   */
  nativeDeliveredServers?: ReadonlySet<string>;
}

export interface SessionIsolationInput {
  request: PluginSessionOpenRequest;
  enabledPlatforms: ReadonlySet<string>;
  allServers: readonly ParsedMcpServer[];
  enabledServers: readonly ParsedMcpServer[];
  configPath: string;
}

function safeSessionKey(agentId: string): string {
  return agentId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
}

function sessionRoot(agentId: string, provider: string): string {
  return path.join(mcpslyDataDir(), "sessions", safeSessionKey(agentId), provider);
}

function writeFileIfChanged(filePath: string, content: string, mode = 0o600): void {
  if (existsSync(filePath)) {
    try {
      const st = lstatSync(filePath);
      if (!st.isSymbolicLink() && readFileSync(filePath, "utf8") === content) {
        return;
      }
      if (st.isSymbolicLink()) unlinkSync(filePath);
    } catch {
      // Overwrite below.
    }
  }
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { encoding: "utf8", mode });
  renameSync(tmp, filePath);
}

/**
 * Mirrors every entry of sourceDir into shadowDir via symlinks except excludedNames.
 * Existing non-symlink files inside shadowDir (such as per-session mcp.json) are preserved.
 */
function syncShadowLinks(
  sourceDir: string,
  shadowDir: string,
  excludedNames: ReadonlySet<string>,
  excludeEntry?: (name: string) => boolean,
): void {
  mkdirSync(shadowDir, { recursive: true, mode: 0o700 });

  const desiredTargets = new Map<string, string>();
  if (existsSync(sourceDir)) {
    try {
      for (const entry of readdirSync(sourceDir)) {
        if (excludedNames.has(entry) || excludeEntry?.(entry)) continue;
        desiredTargets.set(entry, path.join(sourceDir, entry));
      }
    } catch {
      // Unreadable sourceDir; keep shadowDir minimal.
    }
  }

  // Clean up stale symlinks that no longer exist in sourceDir or are now excluded.
  try {
    for (const existing of readdirSync(shadowDir)) {
      const fullPath = path.join(shadowDir, existing);
      let st;
      try {
        st = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (!st.isSymbolicLink()) continue;
      const expected = desiredTargets.get(existing);
      if (!expected) {
        try {
          unlinkSync(fullPath);
        } catch {
          // Ignore cleanup races.
        }
        continue;
      }
      try {
        if (readlinkSync(fullPath) !== expected) {
          unlinkSync(fullPath);
        }
      } catch {
        try {
          unlinkSync(fullPath);
        } catch {
          // Ignore.
        }
      }
    }
  } catch {
    // Ignore readdir failure.
  }

  for (const [name, target] of desiredTargets) {
    const linkPath = path.join(shadowDir, name);
    try {
      lstatSync(linkPath);
      continue;
    } catch {
      // Missing link; create below.
    }
    try {
      const linkType =
        process.platform === "win32" && lstatSync(target).isDirectory() ? "junction" : undefined;
      symlinkSync(target, linkPath, linkType);
    } catch {
      // Best-effort symlink (e.g. concurrent open race).
    }
  }
}

function isSameOrInside(candidate: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Pi natively reads $PI_CODING_AGENT_DIR/mcp.json with full support for exposure
 * (codemode default, deferred, direct, hidden), toolExposure, description, oauth refresh,
 * auth.provider, and !cmd headers. Delivering per-session servers via mcp.json avoids
 * Paseo's toPiMcpConfig stripping those fields or freezing short-lived OAuth tokens.
 */
function preparePiSession(input: SessionIsolationInput): SessionIsolationPatch {
  const { request, enabledPlatforms, allServers, enabledServers } = input;
  const sessionDir = sessionRoot(request.agentId, "pi");
  const defaultDir = path.join(homedir(), ".pi", "agent");
  const candidateSource =
    request.env?.PI_CODING_AGENT_DIR?.trim() ||
    process.env.PI_CODING_AGENT_DIR?.trim() ||
    defaultDir;
  const sourceDir = isSameOrInside(candidateSource, sessionDir) ? defaultDir : candidateSource;

  syncShadowLinks(sourceDir, sessionDir, new Set(["mcp.json"]));

  let baseDoc: Record<string, unknown> = {};
  const srcMcp = path.join(sourceDir, "mcp.json");
  if (existsSync(srcMcp)) {
    try {
      const parsed = JSON.parse(readFileSync(srcMcp, "utf8")) as unknown;
      if (isPlainObject(parsed)) {
        baseDoc = { ...parsed };
      }
    } catch {
      // Keep minimal mcp.json.
    }
  }

  const managedNames = new Set(allServers.map((s) => s.name));
  const nextServers: Record<string, unknown> = {};
  if (!enabledPlatforms.has("pi") && isPlainObject(baseDoc.mcpServers)) {
    for (const [name, cfg] of Object.entries(baseDoc.mcpServers)) {
      if (!managedNames.has(name)) {
        nextServers[name] = cfg;
      }
    }
  }

  const delivered = new Set<string>();
  for (const entry of enabledServers) {
    if (!PI_VALID_MCP_NAME.test(entry.name) || entry.transport === "sse") continue;
    nextServers[entry.name] = buildPiEntry(entry);
    delivered.add(entry.name);
  }

  const nextDoc = { ...baseDoc, mcpServers: nextServers };
  writeFileIfChanged(path.join(sessionDir, "mcp.json"), `${JSON.stringify(nextDoc, null, 2)}\n`, 0o600);

  return {
    env: { PI_CODING_AGENT_DIR: sessionDir },
    nativeDeliveredServers: delivered,
  };
}

function isCodexSqliteFile(name: string): boolean {
  return /\.sqlite3?(?:$|-)/i.test(name);
}

function prepareCodexShadow(request: PluginSessionOpenRequest): SessionIsolationPatch {
  // Leave old shadows untouched: they may contain live or uncheckpointed WALs.
  const sessionDir = sessionRoot(request.agentId, "codex-v2");
  const legacyDir = sessionRoot(request.agentId, "codex");
  const defaultDir = path.join(homedir(), ".codex");
  const candidateSource =
    request.env?.CODEX_HOME?.trim() ||
    process.env.CODEX_HOME?.trim() ||
    defaultDir;
  const sourceDir = isSameOrInside(candidateSource, sessionDir) || isSameOrInside(candidateSource, legacyDir)
    ? defaultDir
    : candidateSource;

  // SQLite opens sidecars relative to the database path. Linking them individually
  // can split one database across multiple WALs when a sidecar appears or disappears.
  const sqliteHome = request.env?.CODEX_SQLITE_HOME?.trim() ||
    process.env.CODEX_SQLITE_HOME?.trim() || path.resolve(sourceDir);
  syncShadowLinks(sourceDir, sessionDir, new Set(["config.toml"]), isCodexSqliteFile);
  const srcTomlPath = path.join(sourceDir, "config.toml");
  const stripped = existsSync(srcTomlPath)
    ? stripAllCodexMcpSections(readFileSync(srcTomlPath, "utf8"))
    : "";
  writeFileIfChanged(path.join(sessionDir, "config.toml"), stripped, 0o600);
  return {
    env: { CODEX_HOME: sessionDir, CODEX_SQLITE_HOME: sqliteHome },
  };
}

/**
 * OpenCode v2 exposes native mcp.servers in opencode.json through Code Mode by default
 * (codemode: true), keeping hundreds of MCP tool schemas out of every prompt. Routing
 * MCPsly servers through Paseo's request.mcpServers instead registers them via
 * paseo-managed-bridge with options: { codemode: false }, dumping all raw schemas eagerly
 * into every turn (~200K+ tokens). Writing per-session opencode.json preserves both
 * per-session isolation and native Code Mode.
 */
function prepareOpenCodeSession(input: SessionIsolationInput): SessionIsolationPatch {
  const { request, enabledPlatforms, allServers, enabledServers, configPath } = input;
  const sessionDir = sessionRoot(request.agentId, "opencode");
  const xdgConfig =
    request.env?.XDG_CONFIG_HOME?.trim() ||
    process.env.XDG_CONFIG_HOME?.trim() ||
    path.join(homedir(), ".config");
  const defaultDir = path.join(xdgConfig, "opencode");
  const candidateSource =
    request.env?.OPENCODE_CONFIG_DIR?.trim() ||
    process.env.OPENCODE_CONFIG_DIR?.trim() ||
    defaultDir;
  const sourceDir = isSameOrInside(candidateSource, sessionDir) ? defaultDir : candidateSource;

  syncShadowLinks(sourceDir, sessionDir, new Set(["opencode.json", "opencode.jsonc"]));

  let shadowDoc: Record<string, unknown> = {};
  const srcConfig = path.join(sourceDir, "opencode.json");
  if (existsSync(srcConfig)) {
    try {
      const parsed = JSON.parse(readFileSync(srcConfig, "utf8")) as unknown;
      if (isPlainObject(parsed)) {
        shadowDoc = { ...parsed };
      }
    } catch {
      // Keep clean doc.
    }
  }

  const managedNames = new Set(allServers.map((s) => s.name));
  const existingMcp = isPlainObject(shadowDoc.mcp) ? shadowDoc.mcp : {};
  const nextServers: Record<string, unknown> = {};

  if (!enabledPlatforms.has("opencode") && isPlainObject(existingMcp.servers)) {
    for (const [name, cfg] of Object.entries(existingMcp.servers)) {
      if (!managedNames.has(name)) {
        nextServers[name] = cfg;
      }
    }
  }

  const bins = ensureRuntimeBinaries();
  const delivered = new Set<string>();
  for (const entry of enabledServers) {
    const rendered = buildOpenCodeEntry(entry, configPath, bins);
    if (!rendered) continue;
    nextServers[entry.name] = rendered;
    delivered.add(entry.name);
  }

  const nextMcp: Record<string, unknown> = { servers: nextServers };
  if (existingMcp.timeout !== undefined) {
    nextMcp.timeout = existingMcp.timeout;
  }
  shadowDoc.mcp = nextMcp;

  writeFileIfChanged(
    path.join(sessionDir, "opencode.json"),
    `${JSON.stringify(shadowDoc, null, 2)}\n`,
    0o600,
  );

  // OpenCode v2 only launches a dedicated server honoring OPENCODE_CONFIG_DIR when a wrap is present.
  const wrap = !request.wrap && bins
    ? ([bins.nodeBin, bins.wrapScript, "--passthrough"] as PluginLaunchWrap)
    : undefined;
  return {
    env: { OPENCODE_CONFIG_DIR: sessionDir },
    ...(wrap ? { wrap } : {}),
    nativeDeliveredServers: delivered,
  };
}

function prepareClaudeShadow(request: PluginSessionOpenRequest): SessionIsolationPatch {
  const sessionDir = sessionRoot(request.agentId, "claude");
  const customDir =
    request.env?.CLAUDE_CONFIG_DIR?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim();
  const defaultDir = path.join(homedir(), ".claude");
  const candidateSource = customDir || defaultDir;
  const sourceDir = isSameOrInside(candidateSource, sessionDir) ? defaultDir : candidateSource;

  syncShadowLinks(sourceDir, sessionDir, new Set([".claude.json"]));

  const srcJson =
    customDir && !isSameOrInside(customDir, sessionDir)
      ? path.join(customDir, ".claude.json")
      : path.join(homedir(), ".claude.json");
  let shadowDoc: Record<string, unknown> = { mcpServers: {} };
  if (existsSync(srcJson)) {
    try {
      const parsed = JSON.parse(readFileSync(srcJson, "utf8")) as unknown;
      if (isPlainObject(parsed)) {
        shadowDoc = { ...parsed, mcpServers: {} };
      }
    } catch {
      // Keep clean empty mcpServers object.
    }
  }
  writeFileIfChanged(
    path.join(sessionDir, ".claude.json"),
    `${JSON.stringify(shadowDoc, null, 2)}\n`,
    0o600,
  );
  return {
    env: { CLAUDE_CONFIG_DIR: sessionDir },
  };
}

function prepareAntigravityShadow(request: PluginSessionOpenRequest): SessionIsolationPatch {
  // Never conflict with another plugin's launch wrap.
  if (request.wrap) return {};
  const bins = ensureRuntimeBinaries();
  if (!bins) return {};

  const sourceGemini = path.join(homedir(), ".gemini");
  // Keep shared shadow/gemini path for cooperative detection by sibling plugins (e.g. SKILLsly).
  const shadowGemini = path.join(mcpslyDataDir(), "shadow", "gemini");
  const shadowConfig = path.join(shadowGemini, "config");

  // Ensure shadow/gemini/config is a real directory, never a symlink to ~/.gemini/config.
  if (existsSync(shadowConfig)) {
    try {
      if (lstatSync(shadowConfig).isSymbolicLink()) {
        unlinkSync(shadowConfig);
      }
    } catch {
      // Ignore.
    }
  }

  syncShadowLinks(sourceGemini, shadowGemini, new Set(["config"]));
  syncShadowLinks(path.join(sourceGemini, "config"), shadowConfig, new Set(["mcp_config.json"]));
  writeFileIfChanged(path.join(shadowConfig, "mcp_config.json"), '{"mcpServers":{}}\n', 0o600);

  return {
    wrap: [bins.nodeBin, bins.wrapScript, "--gemini-dir", shadowGemini] as PluginLaunchWrap,
  };
}

function prepareAntigravitlySession(input: SessionIsolationInput): SessionIsolationPatch {
  const { request, enabledPlatforms, allServers, enabledServers, configPath } = input;
  const sessionDir = sessionRoot(request.agentId, "antigravitly");
  const sessionMcpPath = path.join(sessionDir, "mcp.json");
  const bins = ensureRuntimeBinaries();

  const managedNames = new Set(allServers.map((s) => s.name));
  const nextServers: Record<string, unknown> = {};

  if (!enabledPlatforms.has("antigravitly")) {
    const globalPath = path.join(
      process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo"),
      "plugin-data",
      "antigravitly",
      "mcp.json",
    );
    if (existsSync(globalPath)) {
      try {
        const parsed = JSON.parse(readFileSync(globalPath, "utf8")) as unknown;
        if (isPlainObject(parsed) && isPlainObject(parsed.mcpServers)) {
          for (const [name, cfg] of Object.entries(parsed.mcpServers)) {
            if (!managedNames.has(name)) {
              nextServers[name] = cfg;
            }
          }
        }
      } catch {
        // Keep clean per-session file.
      }
    }
  }

  const delivered = new Set<string>();
  for (const entry of enabledServers) {
    const rendered = buildAntigravitlyEntry(entry, configPath, bins);
    if (!rendered) continue;
    nextServers[entry.name] = rendered;
    delivered.add(entry.name);
  }

  writeFileIfChanged(
    sessionMcpPath,
    `${JSON.stringify({ mcpServers: nextServers }, null, 2)}\n`,
    0o600,
  );

  return {
    env: { MCPSLY_GEMINI_MCP_CONFIG: sessionMcpPath },
    nativeDeliveredServers: delivered,
  };
}

/**
 * Isolates a Paseo agent session from global CLI MCP config files and delivers native
 * per-session MCP config for harnesses whose native loader preserves Code Mode / exposure
 * metadata (OpenCode, Pi, Gemini/Antigravitly), while keeping standalone terminal CLI configs untouched.
 */
export function prepareSessionIsolation(input: SessionIsolationInput): SessionIsolationPatch {
  const { request, enabledPlatforms } = input;
  try {
    switch (request.provider) {
      case "pi":
        return preparePiSession(input);
      case "opencode":
        return prepareOpenCodeSession(input);
      case "antigravitly":
        return prepareAntigravitlySession(input);
      case "codex":
        return enabledPlatforms.has("codex") ? prepareCodexShadow(request) : {};
      case "claude":
        return enabledPlatforms.has("claude") ? prepareClaudeShadow(request) : {};
      case "antigravity":
        return enabledPlatforms.has("antigravity") ? prepareAntigravityShadow(request) : {};
      default:
        return {};
    }
  } catch (error) {
    console.warn(`[mcpsly] Shadow isolation skipped for ${request.provider}:`, error);
    return {};
  }
}

export function cleanupSessionIsolationDir(agentId: string): void {
  const dir = path.join(mcpslyDataDir(), "sessions", safeSessionKey(agentId));
  if (existsSync(dir)) {
    try {
      // Older shadows can contain the only copy of a database or its WAL.
      const legacy = path.join(dir, "codex");
      if (existsSync(legacy) && readdirSync(legacy).some((name) =>
        isCodexSqliteFile(name) && lstatSync(path.join(legacy, name)).isFile()
      )) return;
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function cleanupUnusedShadowDir(provider: string): void {
  const dir = path.join(mcpslyDataDir(), "shadow", provider);
  if (existsSync(dir)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}
