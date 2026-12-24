import {
  existsSync,
  type FSWatcher,
  mkdirSync,
  readFileSync,
  renameSync,
  unwatchFile,
  watch,
  watchFile,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  type PlatformSyncInfo,
  SYNC_PLATFORM_IDS,
  type SyncPlatformId,
  type SyncSummary,
} from "../shared/contracts";
import { inspectServerAuth } from "./auth";
import {
  addServerToMcpConfig,
  type CreateMcpServerInput,
  loadMcpConfig,
  mergeServersIntoMcpConfig,
  type ParsedMcpServer,
  readJsonSafe,
  removeServerFromMcpConfig,
  resolveConfigPath,
  type UpdateMcpServerInput,
  updateServerInMcpConfig,
} from "./config";
import {
  ensureRuntimeBinaries,
  type MaterializedBinaries,
  paseoHomeDir,
  resolveExecutableOnHost,
} from "./runtime-bin";
import type { McpslyStateStore } from "./state";
import {
  type CodexOptionValue,
  type CodexRenderServer,
  CODEX_MODELED_KEYS,
  parseCodexMcpServers,
  removeCodexMcpServer,
  replaceCodexManagedBlock,
} from "./toml";

export interface SyncRuntimeConfig {
  configPath: string;
  syncCliConfigs: boolean;
  disabledSyncPlatforms: string[];
}

interface DiscoveredExternalServer {
  name: string;
  entry: Record<string, unknown>;
}

export const PI_VALID_MCP_NAME = /^[A-Za-z0-9_-]+$/;
const SELF_WRITE_SUPPRESS_MS = 1_500;
const WATCH_DEBOUNCE_MS = 450;

function piAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(homedir(), ".pi", "agent");
}

function codexHomeDir(): string {
  return process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
}

function openCodeConfigDir(): string {
  const fromEnv = process.env.OPENCODE_CONFIG_DIR?.trim();
  if (fromEnv) return fromEnv;
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || path.join(homedir(), ".config");
  return path.join(xdg, "opencode");
}

function claudeConfigFile(): string {
  const customDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (customDir) return path.join(customDir, ".claude.json");
  return path.join(homedir(), ".claude.json");
}

function geminiConfigFile(): string {
  return path.join(homedir(), ".gemini", "config", "mcp_config.json");
}

function antigravitlyMcpConfigFile(): string {
  return path.join(paseoHomeDir(), "plugin-data", "antigravitly", "mcp.json");
}

function gemConfigFile(): string {
  return path.join(homedir(), ".gem", "mcp.json");
}

function paseoAssistantsFile(): string {
  return path.join(paseoHomeDir(), "plugin-data", "personal-assistants", "assistants.json");
}

function shortenHome(filePath: string): string {
  const home = homedir();
  if (filePath === home) return "~";
  if (filePath.startsWith(`${home}${path.sep}`)) {
    return `~/${filePath.slice(home.length + 1).replace(/\\/g, "/")}`;
  }
  return filePath;
}

function isMcpslyBridgeInvocation(command: unknown, args: unknown): boolean {
  if (typeof command !== "string") return false;
  if (!Array.isArray(args)) return false;
  return args.some((item) => {
    if (typeof item !== "string") return false;
    const norm = item.replace(/\\/g, "/");
    return norm.endsWith("/mcpsly/bin/mcp-bridge.mjs") || norm.endsWith("/server/mcp-bridge.mjs");
  });
}

function cleanStringRecord(val: unknown): Record<string, string> | undefined {
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Returns true when an HTTP/SSE server requires dynamic auth resolution at runtime
 * (!cmd headers, ${ENV_VAR} expansion, Pi OAuth tokens, or auth.provider tokens)
 * so non-Pi standalone CLIs should connect through MCPsly's bundled mcp-bridge.mjs.
 */
function requiresBridgeForNonPiCli(server: ParsedMcpServer): boolean {
  if (server.transport === "stdio") return false;
  if (server.oauth || server.auth?.provider) return true;
  if (server.headers) {
    for (const val of Object.values(server.headers)) {
      const trimmed = val.trim();
      if (trimmed.startsWith("!") || /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(trimmed)) {
        return true;
      }
    }
  }
  const auth = inspectServerAuth(server);
  return auth.authKind === "oauth" || auth.authKind === "provider" || auth.authKind === "command";
}

function makeBridgeCommand(
  serverName: string,
  configPath: string,
  bins: MaterializedBinaries,
): { command: string; args: string[] } {
  return {
    command: bins.nodeBin,
    args: [bins.bridgeScript, serverName, configPath],
  };
}

function detectPlatformInstalled(id: SyncPlatformId): boolean {
  const home = homedir();
  switch (id) {
    case "pi":
      return Boolean(resolveExecutableOnHost("pi")) || existsSync(piAgentDir());
    case "antigravity":
      return Boolean(resolveExecutableOnHost("agy")) || existsSync(path.join(home, ".gemini"));
    case "antigravitly":
      return (
        existsSync(path.join(paseoHomeDir(), "plugin-data", "antigravitly")) ||
        existsSync(path.join(paseoHomeDir(), "plugins", "antigravitly"))
      );
    case "gem":
      return Boolean(resolveExecutableOnHost("gem")) || existsSync(path.join(home, ".gem"));
    case "codex":
      return Boolean(resolveExecutableOnHost("codex")) || existsSync(codexHomeDir());
    case "opencode":
      return (
        Boolean(
          resolveExecutableOnHost("opencode", [path.join(home, ".opencode", "bin", "opencode")]),
        ) || existsSync(openCodeConfigDir())
      );
    case "claude":
      return (
        Boolean(resolveExecutableOnHost("claude")) ||
        existsSync(claudeConfigFile()) ||
        existsSync(path.join(home, ".claude"))
      );
    case "paseo-bots":
      return existsSync(paseoAssistantsFile());
  }
}

function platformMeta(id: SyncPlatformId): {
  label: string;
  configPath: string;
  mode: "bidirectional" | "import_and_hook";
} {
  switch (id) {
    case "pi":
      return { label: "Pi CLI", configPath: path.join(piAgentDir(), "mcp.json"), mode: "bidirectional" };
    case "antigravity":
      return { label: "Antigravity CLI", configPath: geminiConfigFile(), mode: "bidirectional" };
    case "antigravitly":
      return {
        label: "Gemini (Antigravitly)",
        configPath: antigravitlyMcpConfigFile(),
        mode: "bidirectional",
      };
    case "gem":
      return {
        label: "Gem CLI",
        configPath: gemConfigFile(),
        mode: "bidirectional",
      };
    case "codex":
      return { label: "Codex CLI", configPath: path.join(codexHomeDir(), "config.toml"), mode: "bidirectional" };
    case "opencode":
      return {
        label: "OpenCode",
        configPath: path.join(openCodeConfigDir(), "opencode.json"),
        mode: "bidirectional",
      };
    case "claude":
      return { label: "Claude Code CLI", configPath: claudeConfigFile(), mode: "bidirectional" };
    case "paseo-bots":
      return {
        label: "Paseo Bots",
        configPath: paseoAssistantsFile(),
        mode: "import_and_hook",
      };
  }
}

function readExternalFromPi(filePath: string): DiscoveredExternalServer[] {
  const doc = readJsonSafe<{ mcpServers?: Record<string, Record<string, unknown>> }>(filePath);
  const map = doc?.mcpServers;
  if (!map || typeof map !== "object") return [];
  const out: DiscoveredExternalServer[] = [];
  for (const [name, raw] of Object.entries(map)) {
    if (!name || name === "paseo" || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    if (raw.enabled === false || raw.disabled === true) continue;
    if (isMcpslyBridgeInvocation(raw.command, raw.args)) continue;
    if (typeof raw.url === "string" || typeof raw.command === "string") {
      out.push({ name, entry: { ...raw } });
    }
  }
  return out;
}

function readExternalFromAntigravity(filePath: string): DiscoveredExternalServer[] {
  const doc = readJsonSafe<{ mcpServers?: Record<string, Record<string, unknown>> }>(filePath);
  const map = doc?.mcpServers;
  if (!map || typeof map !== "object") return [];
  const out: DiscoveredExternalServer[] = [];
  for (const [name, raw] of Object.entries(map)) {
    if (!name || name === "paseo" || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    if (raw.disabled === true || raw.enabled === false) continue;
    if (isMcpslyBridgeInvocation(raw.command, raw.args)) continue;
    const url =
      typeof raw.serverUrl === "string"
        ? raw.serverUrl.trim()
        : typeof raw.url === "string"
          ? raw.url.trim()
          : undefined;
    if (url) {
      const headers = cleanStringRecord(raw.headers);
      out.push({
        name,
        entry: {
          url,
          ...(headers ? { headers } : {}),
        },
      });
    } else if (typeof raw.command === "string" && raw.command.trim()) {
      const args = Array.isArray(raw.args)
        ? raw.args.filter((a): a is string => typeof a === "string")
        : undefined;
      const env = cleanStringRecord(raw.env);
      out.push({
        name,
        entry: {
          command: raw.command.trim(),
          ...(args && args.length > 0 ? { args } : {}),
          ...(env ? { env } : {}),
        },
      });
    }
  }
  return out;
}

function readExternalFromCodex(filePath: string): DiscoveredExternalServer[] {
  if (!existsSync(filePath)) return [];
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const parsed = parseCodexMcpServers(text);
  const out: DiscoveredExternalServer[] = [];
  for (const item of parsed) {
    if (!item.name || item.name === "paseo" || !item.enabled) continue;
    if (isMcpslyBridgeInvocation(item.command, item.args)) continue;
    if (item.url) {
      const headers: Record<string, string> = { ...(item.headers ?? {}) };
      if (item.bearerTokenEnvVar && !headers.Authorization) {
        headers.Authorization = `Bearer \${${item.bearerTokenEnvVar}}`;
      }
      out.push({
        name: item.name,
        entry: {
          url: item.url,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(item.extra && Object.keys(item.extra).length > 0 ? { codex: item.extra } : {}),
        },
      });
    } else if (item.command) {
      out.push({
        name: item.name,
        entry: {
          command: item.command,
          ...(item.args && item.args.length > 0 ? { args: item.args } : {}),
          ...(item.env && Object.keys(item.env).length > 0 ? { env: item.env } : {}),
          ...(item.extra && Object.keys(item.extra).length > 0 ? { codex: item.extra } : {}),
        },
      });
    }
  }
  return out;
}

/** Codex-only options kept under a catalog entry's `codex` key, rendered back into config.toml. */
export function codexExtrasFrom(raw: Record<string, unknown>): Record<string, CodexOptionValue> | undefined {
  const value = raw.codex;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, CodexOptionValue> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (CODEX_MODELED_KEYS.has(key) || !/^[A-Za-z0-9_-]+$/.test(key)) continue;
    if (
      typeof item === "string" ||
      typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item)) ||
      (Array.isArray(item) && item.every((v) => typeof v === "string"))
    ) {
      out[key] = item as CodexOptionValue;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readExternalFromOpenCode(filePath: string): DiscoveredExternalServer[] {
  const doc = readJsonSafe<Record<string, unknown>>(filePath);
  if (!doc || typeof doc !== "object") return [];
  const mcp = doc.mcp;
  if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) return [];
  const mcpObj = mcp as Record<string, unknown>;

  // Support both OpenCode v2 (`mcp.servers.<name>`) and legacy v1 (`mcp.<name>`).
  const candidateMaps: Record<string, unknown>[] = [];
  if (mcpObj.servers && typeof mcpObj.servers === "object" && !Array.isArray(mcpObj.servers)) {
    candidateMaps.push(mcpObj.servers as Record<string, unknown>);
  }
  const flatEntries: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mcpObj)) {
    if (k === "servers" || !v || typeof v !== "object" || Array.isArray(v)) continue;
    const obj = v as Record<string, unknown>;
    if (obj.type === "remote" || obj.type === "local" || typeof obj.url === "string" || Array.isArray(obj.command)) {
      flatEntries[k] = obj;
    }
  }
  if (Object.keys(flatEntries).length > 0) candidateMaps.push(flatEntries);

  const seen = new Set<string>();
  const out: DiscoveredExternalServer[] = [];
  for (const map of candidateMaps) {
    for (const [name, rawVal] of Object.entries(map)) {
      if (!name || name === "paseo" || seen.has(name)) continue;
      if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
      const raw = rawVal as Record<string, unknown>;
      if (raw.enabled === false || raw.disabled === true) continue;

      if (raw.type === "remote" || typeof raw.url === "string") {
        const url = typeof raw.url === "string" ? raw.url.trim() : "";
        if (!url) continue;
        const headers = cleanStringRecord(raw.headers);
        seen.add(name);
        out.push({
          name,
          entry: {
            url,
            ...(headers ? { headers } : {}),
          },
        });
      } else if (Array.isArray(raw.command) && raw.command.length > 0) {
        const cmdParts = raw.command.filter((x): x is string => typeof x === "string");
        if (cmdParts.length === 0) continue;
        const [command, ...args] = cmdParts;
        if (isMcpslyBridgeInvocation(command, args)) continue;
        const env = cleanStringRecord(raw.environment) ?? cleanStringRecord(raw.env);
        seen.add(name);
        out.push({
          name,
          entry: {
            command,
            ...(args.length > 0 ? { args } : {}),
            ...(env ? { env } : {}),
          },
        });
      } else if (typeof raw.command === "string" && raw.command.trim()) {
        const args = Array.isArray(raw.args)
          ? raw.args.filter((x): x is string => typeof x === "string")
          : [];
        if (isMcpslyBridgeInvocation(raw.command, args)) continue;
        const env = cleanStringRecord(raw.environment) ?? cleanStringRecord(raw.env);
        seen.add(name);
        out.push({
          name,
          entry: {
            command: raw.command.trim(),
            ...(args.length > 0 ? { args } : {}),
            ...(env ? { env } : {}),
          },
        });
      }
    }
  }
  return out;
}

function readExternalFromClaude(filePath: string): DiscoveredExternalServer[] {
  const doc = readJsonSafe<{ mcpServers?: Record<string, Record<string, unknown>> }>(filePath);
  const map = doc?.mcpServers;
  if (!map || typeof map !== "object") return [];
  const out: DiscoveredExternalServer[] = [];
  for (const [name, raw] of Object.entries(map)) {
    if (!name || name === "paseo" || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    if (raw.disabled === true || raw.enabled === false) continue;
    if (isMcpslyBridgeInvocation(raw.command, raw.args)) continue;
    if (typeof raw.url === "string" && raw.url.trim()) {
      const headers = cleanStringRecord(raw.headers);
      out.push({
        name,
        entry: {
          ...(raw.type === "sse" ? { type: "sse" } : {}),
          url: raw.url.trim(),
          ...(headers ? { headers } : {}),
        },
      });
    } else if (typeof raw.command === "string" && raw.command.trim()) {
      const args = Array.isArray(raw.args)
        ? raw.args.filter((a): a is string => typeof a === "string")
        : undefined;
      const env = cleanStringRecord(raw.env);
      out.push({
        name,
        entry: {
          command: raw.command.trim(),
          ...(args && args.length > 0 ? { args } : {}),
          ...(env ? { env } : {}),
        },
      });
    }
  }
  return out;
}

interface BotPrivateMcpEntry {
  name?: string;
  enabled?: boolean;
  connection?: {
    type?: string;
    url?: string;
    command?: string;
    args?: string[];
  };
  access?: {
    type?: string;
    headers?: Array<{ name?: string; value?: string }>;
    env?: Array<{ name?: string; value?: string }>;
  };
}

function readExternalFromPaseoBots(filePath: string): DiscoveredExternalServer[] {
  const bots = readJsonSafe<Array<{ privateMcp?: { servers?: BotPrivateMcpEntry[] } }>>(filePath);
  if (!Array.isArray(bots)) return [];
  const seen = new Set<string>();
  const out: DiscoveredExternalServer[] = [];
  for (const bot of bots) {
    const servers = bot?.privateMcp?.servers;
    if (!Array.isArray(servers)) continue;
    for (const srv of servers) {
      if (!srv || srv.enabled === false) continue;
      const name = typeof srv.name === "string" ? srv.name.trim() : "";
      if (!name || name === "paseo" || seen.has(name)) continue;
      const conn = srv.connection;
      if (!conn) continue;

      if ((conn.type === "http" || conn.type === "sse") && typeof conn.url === "string" && conn.url.trim()) {
        const headers: Record<string, string> = {};
        if (Array.isArray(srv.access?.headers)) {
          for (const h of srv.access.headers) {
            if (typeof h?.name === "string" && h.name.trim() && typeof h?.value === "string") {
              headers[h.name.trim()] = h.value;
            }
          }
        }
        seen.add(name);
        out.push({
          name,
          entry: {
            ...(conn.type === "sse" ? { type: "sse" } : {}),
            url: conn.url.trim(),
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          },
        });
      } else if (conn.type === "stdio" && typeof conn.command === "string" && conn.command.trim()) {
        const args = Array.isArray(conn.args)
          ? conn.args.filter((a): a is string => typeof a === "string")
          : [];
        if (isMcpslyBridgeInvocation(conn.command, args)) continue;
        const env: Record<string, string> = {};
        if (Array.isArray(srv.access?.env)) {
          for (const e of srv.access.env) {
            if (typeof e?.name === "string" && e.name.trim() && typeof e?.value === "string") {
              env[e.name.trim()] = e.value;
            }
          }
        }
        seen.add(name);
        out.push({
          name,
          entry: {
            command: conn.command.trim(),
            ...(args.length > 0 ? { args } : {}),
            ...(Object.keys(env).length > 0 ? { env } : {}),
          },
        });
      }
    }
  }
  return out;
}

export function buildPiEntry(server: ParsedMcpServer): Record<string, unknown> {
  // Pi natively supports url, !cmd headers, oauth, auth.provider, exposure, toolExposure, description, and stdio.
  const copy = { ...server.raw };
  delete copy.disabled;
  delete copy.enabled;
  delete copy.codex;
  return copy;
}

function buildAntigravityEntry(
  server: ParsedMcpServer,
  configPath: string,
  bins: MaterializedBinaries | null,
): Record<string, unknown> | null {
  if (server.transport === "stdio") {
    if (!server.command) return null;
    return {
      command: server.command,
      ...(server.args && server.args.length > 0 ? { args: server.args } : {}),
      ...(server.env ? { env: server.env } : {}),
    };
  }
  if (!server.url) return null;
  if (requiresBridgeForNonPiCli(server)) {
    if (!bins) return null;
    return makeBridgeCommand(server.name, configPath, bins);
  }
  return {
    serverUrl: server.url,
    ...(server.headers ? { headers: server.headers } : {}),
  };
}

function buildCodexEntry(
  server: ParsedMcpServer,
  configPath: string,
  bins: MaterializedBinaries | null,
): CodexRenderServer | null {
  const extra = codexExtrasFrom(server.raw);
  const withExtra = (entry: CodexRenderServer): CodexRenderServer =>
    extra ? { ...entry, extra } : entry;
  if (server.transport === "stdio") {
    if (!server.command) return null;
    return withExtra({
      name: server.name,
      command: server.command,
      ...(server.args && server.args.length > 0 ? { args: server.args } : {}),
      ...(server.env ? { env: server.env } : {}),
    });
  }
  if (!server.url) return null;
  if (requiresBridgeForNonPiCli(server)) {
    if (!bins) return null;
    const bridge = makeBridgeCommand(server.name, configPath, bins);
    return withExtra({ name: server.name, command: bridge.command, args: bridge.args });
  }
  return withExtra({
    name: server.name,
    url: server.url,
    ...(server.headers ? { httpHeaders: server.headers } : {}),
  });
}

const OPENCODE_DEFAULT_TIMEOUT_MS = 30_000;

function resolveOpenCodeTimeoutMs(rawTimeout: unknown): number {
  if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
    return OPENCODE_DEFAULT_TIMEOUT_MS;
  }
  // Pi's mcp.json specifies timeout in seconds (e.g. 60), whereas OpenCode expects milliseconds.
  const ms = rawTimeout < 1_000 ? rawTimeout * 1_000 : rawTimeout;
  return Math.max(5_000, Math.round(ms));
}

function hasAuthorizationHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
}

export function buildOpenCodeEntry(
  server: ParsedMcpServer,
  configPath: string,
  bins: MaterializedBinaries | null,
): Record<string, unknown> | null {
  // OpenCode v2 exposes native mcp.servers through Code Mode by default; honor explicit codemode: false overrides only.
  const codemode = server.raw.codemode === false ? false : true;
  const timeout = resolveOpenCodeTimeoutMs(server.raw.timeout);

  if (server.transport === "stdio") {
    if (!server.command) return null;
    return {
      type: "local",
      command: [server.command, ...(server.args ?? [])],
      ...(server.env ? { environment: server.env } : {}),
      codemode,
      timeout,
    };
  }
  if (!server.url) return null;
  if (requiresBridgeForNonPiCli(server)) {
    if (!bins) return null;
    const bridge = makeBridgeCommand(server.name, configPath, bins);
    return {
      type: "local",
      command: [bridge.command, ...bridge.args],
      codemode,
      timeout,
    };
  }
  return {
    type: "remote",
    url: server.url,
    ...(server.headers ? { headers: server.headers } : {}),
    ...(hasAuthorizationHeader(server.headers) ? { oauth: false } : {}),
    codemode,
    timeout,
  };
}

function buildClaudeEntry(
  server: ParsedMcpServer,
  configPath: string,
  bins: MaterializedBinaries | null,
): Record<string, unknown> | null {
  if (server.transport === "stdio") {
    if (!server.command) return null;
    return {
      type: "stdio",
      command: server.command,
      ...(server.args && server.args.length > 0 ? { args: server.args } : {}),
      ...(server.env ? { env: server.env } : {}),
    };
  }
  if (!server.url) return null;
  if (requiresBridgeForNonPiCli(server)) {
    if (!bins) return null;
    const bridge = makeBridgeCommand(server.name, configPath, bins);
    return {
      type: "stdio",
      command: bridge.command,
      args: bridge.args,
    };
  }
  return {
    type: server.transport === "sse" ? "sse" : "http",
    url: server.url,
    ...(server.headers ? { headers: server.headers } : {}),
  };
}

export function buildAntigravitlyEntry(
  server: ParsedMcpServer,
  configPath: string,
  bins: MaterializedBinaries | null,
): Record<string, unknown> | null {
  const base = buildClaudeEntry(server, configPath, bins);
  if (!base) return null;
  return {
    ...base,
    ...(server.description ? { description: server.description } : {}),
  };
}

export class McpslySyncManager {
  private selfWriteUntil = new Map<string, number>();
  private watchers: FSWatcher[] = [];
  private watchedFiles = new Set<string>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private running = false;
  private rerunRequested = false;
  private lastImportedCount = 0;
  private platformErrors = new Map<SyncPlatformId, string>();
  private platformCounts = new Map<SyncPlatformId, number>();

  constructor(
    private readonly store: McpslyStateStore,
    private readonly readConfig: () => Promise<SyncRuntimeConfig>,
    private readonly onCatalogChanged: () => void,
  ) {}

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private writeAtomicIfChanged(filePath: string, content: string, mode = 0o600): boolean {
    const resolved = path.resolve(filePath);
    if (existsSync(resolved)) {
      try {
        if (readFileSync(resolved, "utf8") === content) return false;
      } catch {
        // Rewrite below.
      }
    }
    mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
    this.selfWriteUntil.set(resolved, Date.now() + SELF_WRITE_SUPPRESS_MS);
    const tmp = `${resolved}.mcpsly.${process.pid}.tmp`;
    writeFileSync(tmp, content, { encoding: "utf8", mode });
    renameSync(tmp, resolved);
    return true;
  }

  private isSelfWrite(filePath: string): boolean {
    const until = this.selfWriteUntil.get(path.resolve(filePath));
    return typeof until === "number" && Date.now() < until;
  }

  getEnabledPlatforms(cfg: SyncRuntimeConfig): Set<SyncPlatformId> {
    if (!cfg.syncCliConfigs) return new Set();
    const disabled = new Set(cfg.disabledSyncPlatforms);
    const out = new Set<SyncPlatformId>();
    for (const id of SYNC_PLATFORM_IDS) {
      if (!disabled.has(id)) out.add(id);
    }
    return out;
  }

  async syncNow(): Promise<SyncSummary> {
    if (this.running) {
      this.rerunRequested = true;
      return this.getStatus();
    }
    return this.runSerialized(async () => {
      this.running = true;
      try {
        return await this.syncNowUnlocked();
      } finally {
        this.running = false;
        if (this.rerunRequested) {
          this.rerunRequested = false;
          this.scheduleSync();
        }
      }
    });
  }

  private async syncNowUnlocked(): Promise<SyncSummary> {
    const cfg = await this.readConfig();
    const canonicalPath = resolveConfigPath(cfg.configPath);
    if (!cfg.syncCliConfigs) {
      return this.buildSummary(cfg, 0);
    }

    const enabledPlatforms = this.getEnabledPlatforms(cfg);
    const bins = ensureRuntimeBinaries();
    const ledger = this.store.getSyncLedger();
    const knownSet = new Set(ledger.knownServers);

    // Step 1: Load current canonical catalog.
    let loaded = loadMcpConfig(cfg.configPath);
    const existingNames = new Set(loaded.servers.map((s) => s.name));
    const additions: Record<string, Record<string, unknown>> = {};

    // Step 2: Import newly added servers from every enabled & installed platform.
    for (const id of SYNC_PLATFORM_IDS) {
      if (!enabledPlatforms.has(id)) continue;
      if (!detectPlatformInstalled(id)) continue;
      const meta = platformMeta(id);
      let discovered: DiscoveredExternalServer[] = [];
      try {
        switch (id) {
          case "pi":
            discovered = readExternalFromPi(meta.configPath);
            break;
          case "antigravity":
            discovered = readExternalFromAntigravity(meta.configPath);
            break;
          case "antigravitly":
          case "gem":
            discovered = readExternalFromClaude(meta.configPath);
            break;
          case "codex":
            discovered = readExternalFromCodex(meta.configPath);
            break;
          case "opencode":
            discovered = readExternalFromOpenCode(meta.configPath);
            break;
          case "claude":
            discovered = readExternalFromClaude(meta.configPath);
            break;
          case "paseo-bots":
            discovered = readExternalFromPaseoBots(meta.configPath);
            break;
        }
      } catch (err) {
        this.platformErrors.set(id, err instanceof Error ? err.message : String(err));
        continue;
      }

      for (const item of discovered) {
        // Only import servers that are not in canonical mcp.json AND were not previously known/deleted.
        if (existingNames.has(item.name) || knownSet.has(item.name) || additions[item.name]) {
          continue;
        }
        additions[item.name] = item.entry;
      }
    }

    let importedCount = 0;
    if (Object.keys(additions).length > 0) {
      this.selfWriteUntil.set(path.resolve(canonicalPath), Date.now() + SELF_WRITE_SUPPRESS_MS);
      const merged = mergeServersIntoMcpConfig(cfg.configPath, additions);
      importedCount = merged.added.length;
      if (importedCount > 0) {
        loaded = loadMcpConfig(cfg.configPath);
      }
    }
    this.lastImportedCount = importedCount;

    // Step 3: Determine General Settings enabled servers to fan out to standalone CLIs.
    const defaultEnabledServers = loaded.servers.filter((srv) => this.store.resolveDefault(srv));
    const allCanonicalNames = new Set(loaded.servers.map((s) => s.name));
    const nextExportedByPlatform: Record<string, string[]> = { ...ledger.exportedByPlatform };

    for (const id of SYNC_PLATFORM_IDS) {
      this.platformErrors.delete(id);
      if (!enabledPlatforms.has(id) || !detectPlatformInstalled(id)) {
        continue;
      }
      const meta = platformMeta(id);
      if (id === "paseo-bots") {
        // Paseo Bots inherit enabled MCPs automatically via agent.open.before.
        this.platformCounts.set(id, defaultEnabledServers.length);
        nextExportedByPlatform[id] = defaultEnabledServers.map((s) => s.name);
        continue;
      }

      try {
        const exportedNames = this.exportToPlatform(
          id,
          meta.configPath,
          defaultEnabledServers,
          allCanonicalNames,
          new Set(ledger.exportedByPlatform[id] ?? []),
          canonicalPath,
          bins,
        );
        this.platformCounts.set(id, exportedNames.length);
        nextExportedByPlatform[id] = exportedNames;
      } catch (err) {
        this.platformErrors.set(id, err instanceof Error ? err.message : String(err));
      }
    }

    const nowIso = new Date().toISOString();
    this.store.updateSyncLedger({
      knownServers: [...allCanonicalNames].sort(),
      exportedByPlatform: nextExportedByPlatform,
      lastSyncAt: nowIso,
    });

    if (importedCount > 0) {
      this.onCatalogChanged();
    }

    return this.buildSummary(cfg, importedCount);
  }

  /**
   * Adds a brand-new shared MCP server to canonical mcp.json and syncs it across all enabled platforms.
   */
  async createServer(input: CreateMcpServerInput & { enabledByDefault?: boolean }): Promise<string> {
    return this.runSerialized(async () => {
      const cfg = await this.readConfig();
      const canonicalPath = resolveConfigPath(cfg.configPath);
      const existedBefore = existsSync(canonicalPath);

      this.selfWriteUntil.set(path.resolve(canonicalPath), Date.now() + SELF_WRITE_SUPPRESS_MS);
      const created = addServerToMcpConfig(cfg.configPath, input);

      const loaded = loadMcpConfig(cfg.configPath);
      this.store.applyDefaultUpdates(
        { [created.name]: input.enabledByDefault ?? true },
        loaded.servers,
      );

      if (cfg.syncCliConfigs) {
        await this.syncNowUnlocked();
      }
      if (!existedBefore) {
        await this.startWatchers();
      }
      this.onCatalogChanged();
      return created.name;
    });
  }

  /**
   * Updates an existing MCP server (and optionally renames it) in canonical mcp.json
   * and syncs the updated config across all enabled platforms.
   */
  async updateServer(input: UpdateMcpServerInput & { enabledByDefault?: boolean }): Promise<string> {
    return this.runSerialized(async () => {
      const cfg = await this.readConfig();
      const canonicalPath = resolveConfigPath(cfg.configPath);
      const nowUntil = Date.now() + SELF_WRITE_SUPPRESS_MS;
      this.selfWriteUntil.set(path.resolve(canonicalPath), nowUntil);
      for (const id of SYNC_PLATFORM_IDS) {
        this.selfWriteUntil.set(path.resolve(platformMeta(id).configPath), nowUntil);
      }

      const updated = updateServerInMcpConfig(cfg.configPath, input);

      if (updated.name !== updated.originalName) {
        for (const id of SYNC_PLATFORM_IDS) {
          this.removeServerFromPlatformConfig(id, platformMeta(id).configPath, updated.originalName);
        }
        this.store.renameServer(updated.originalName, updated.name);
      }

      if (typeof input.enabledByDefault === "boolean") {
        const loaded = loadMcpConfig(cfg.configPath);
        this.store.applyDefaultUpdates({ [updated.name]: input.enabledByDefault }, loaded.servers);
      }

      if (cfg.syncCliConfigs) {
        await this.syncNowUnlocked();
      }
      this.onCatalogChanged();
      return updated.name;
    });
  }

  /**
   * Permanently removes an MCP server from canonical mcp.json, every installed CLI config,
   * Paseo Bot private MCP configs, and persisted state so watchers can never re-import it.
   */
  async deleteServerEverywhere(serverName: string): Promise<void> {
    return this.runSerialized(async () => {
      const name = serverName.trim();
      if (!name || name === "paseo") {
        throw new Error("Invalid MCP server name.");
      }

      const cfg = await this.readConfig();
      const canonicalPath = resolveConfigPath(cfg.configPath);
      const nowUntil = Date.now() + SELF_WRITE_SUPPRESS_MS;
      this.selfWriteUntil.set(path.resolve(canonicalPath), nowUntil);
      for (const id of SYNC_PLATFORM_IDS) {
        this.selfWriteUntil.set(path.resolve(platformMeta(id).configPath), nowUntil);
      }

      // Step 1: Purge from every installed platform config (even if currently paused) first.
      for (const id of SYNC_PLATFORM_IDS) {
        this.removeServerFromPlatformConfig(id, platformMeta(id).configPath, name);
      }

      // Step 2: Remove from canonical mcp.json.
      removeServerFromMcpConfig(cfg.configPath, name);

      // Step 3: Clean persisted defaults, session overrides, and sync ledger.
      this.store.purgeServer(name);

      // Step 4: Refresh counts and ledger cleanly across enabled platforms.
      if (cfg.syncCliConfigs) {
        await this.syncNowUnlocked();
      }
      this.onCatalogChanged();
    });
  }

  private removeServerFromPlatformConfig(
    id: SyncPlatformId,
    filePath: string,
    serverName: string,
  ): void {
    if (!existsSync(filePath)) return;
    try {
      if (
        id === "pi" ||
        id === "antigravity" ||
        id === "antigravitly" ||
        id === "gem" ||
        id === "claude"
      ) {
        const doc = readJsonSafe<Record<string, unknown>>(filePath);
        if (!doc || typeof doc !== "object") return;
        const map = doc.mcpServers;
        if (!map || typeof map !== "object" || Array.isArray(map)) return;
        if (!Object.prototype.hasOwnProperty.call(map, serverName)) return;
        const nextMap = { ...(map as Record<string, unknown>) };
        delete nextMap[serverName];
        this.writeAtomicIfChanged(
          filePath,
          `${JSON.stringify({ ...doc, mcpServers: nextMap }, null, 2)}\n`,
          0o600,
        );
        return;
      }

      if (id === "codex") {
        const existingText = readFileSync(filePath, "utf8");
        const nextToml = removeCodexMcpServer(existingText, serverName);
        if (nextToml !== existingText) {
          this.writeAtomicIfChanged(filePath, nextToml, 0o600);
        }
        return;
      }

      if (id === "opencode") {
        const doc = readJsonSafe<Record<string, unknown>>(filePath);
        if (!doc || typeof doc.mcp !== "object" || !doc.mcp || Array.isArray(doc.mcp)) return;
        const nextMcp = { ...(doc.mcp as Record<string, unknown>) };
        let mutated = false;
        if (Object.prototype.hasOwnProperty.call(nextMcp, serverName) && serverName !== "servers") {
          delete nextMcp[serverName];
          mutated = true;
        }
        if (
          nextMcp.servers &&
          typeof nextMcp.servers === "object" &&
          !Array.isArray(nextMcp.servers) &&
          Object.prototype.hasOwnProperty.call(nextMcp.servers, serverName)
        ) {
          const nextServers = { ...(nextMcp.servers as Record<string, unknown>) };
          delete nextServers[serverName];
          nextMcp.servers = nextServers;
          mutated = true;
        }
        if (mutated) {
          this.writeAtomicIfChanged(
            filePath,
            `${JSON.stringify({ ...doc, mcp: nextMcp }, null, 2)}\n`,
            0o600,
          );
        }
        return;
      }

      if (id === "paseo-bots") {
        const bots = readJsonSafe<unknown[]>(filePath);
        if (!Array.isArray(bots)) return;
        let mutated = false;
        const nextBots = bots.map((bot) => {
          if (!bot || typeof bot !== "object" || Array.isArray(bot)) return bot;
          const record = bot as Record<string, unknown>;
          const privateMcp = record.privateMcp;
          if (!privateMcp || typeof privateMcp !== "object" || Array.isArray(privateMcp)) {
            return bot;
          }
          const privateObj = privateMcp as Record<string, unknown>;
          if (!Array.isArray(privateObj.servers)) return bot;
          const filtered = privateObj.servers.filter((srv) => {
            if (!srv || typeof srv !== "object" || Array.isArray(srv)) return true;
            const rawName = (srv as Record<string, unknown>).name;
            return typeof rawName !== "string" || rawName.trim() !== serverName;
          });
          if (filtered.length === privateObj.servers.length) return bot;
          mutated = true;
          return {
            ...record,
            privateMcp: {
              ...privateObj,
              servers: filtered,
            },
          };
        });
        if (mutated) {
          this.writeAtomicIfChanged(filePath, `${JSON.stringify(nextBots, null, 2)}\n`, 0o600);
        }
      }
    } catch {
      // Best-effort per-platform cleanup.
    }
  }

  private exportToPlatform(
    id: Exclude<SyncPlatformId, "paseo-bots">,
    filePath: string,
    enabledServers: readonly ParsedMcpServer[],
    allCanonicalNames: ReadonlySet<string>,
    previouslyExported: ReadonlySet<string>,
    canonicalPath: string,
    bins: MaterializedBinaries | null,
  ): string[] {
    if (id === "pi") {
      const existing = readJsonSafe<Record<string, unknown>>(filePath) ?? {};
      const currentMap =
        existing.mcpServers && typeof existing.mcpServers === "object" && !Array.isArray(existing.mcpServers)
          ? { ...(existing.mcpServers as Record<string, unknown>) }
          : {};
      // Remove servers that MCPsly previously exported or currently manages so disabled/deleted servers disappear.
      for (const key of Object.keys(currentMap)) {
        if (allCanonicalNames.has(key) || previouslyExported.has(key)) {
          delete currentMap[key];
        }
      }
      const exported: string[] = [];
      for (const srv of enabledServers) {
        if (!PI_VALID_MCP_NAME.test(srv.name)) continue;
        currentMap[srv.name] = buildPiEntry(srv);
        exported.push(srv.name);
      }
      const nextDoc = { ...existing, mcpServers: currentMap };
      this.writeAtomicIfChanged(filePath, `${JSON.stringify(nextDoc, null, 2)}\n`, 0o600);
      return exported;
    }

    if (id === "antigravitly" || id === "gem") {
      const existing = readJsonSafe<Record<string, unknown>>(filePath) ?? {};
      const currentMap =
        existing.mcpServers && typeof existing.mcpServers === "object" && !Array.isArray(existing.mcpServers)
          ? { ...(existing.mcpServers as Record<string, unknown>) }
          : {};
      for (const key of Object.keys(currentMap)) {
        const entry = currentMap[key] as Record<string, unknown> | undefined;
        if (
          allCanonicalNames.has(key) ||
          previouslyExported.has(key) ||
          isMcpslyBridgeInvocation(entry?.command, entry?.args)
        ) {
          delete currentMap[key];
        }
      }
      const exported: string[] = [];
      for (const srv of enabledServers) {
        const rendered = buildAntigravitlyEntry(srv, canonicalPath, bins);
        if (!rendered) continue;
        currentMap[srv.name] = rendered;
        exported.push(srv.name);
      }
      const nextDoc = { ...existing, mcpServers: currentMap };
      this.writeAtomicIfChanged(filePath, `${JSON.stringify(nextDoc, null, 2)}\n`, 0o600);
      return exported;
    }

    if (id === "antigravity") {
      const existing = readJsonSafe<Record<string, unknown>>(filePath) ?? {};
      const currentMap =
        existing.mcpServers && typeof existing.mcpServers === "object" && !Array.isArray(existing.mcpServers)
          ? { ...(existing.mcpServers as Record<string, unknown>) }
          : {};
      for (const key of Object.keys(currentMap)) {
        const entry = currentMap[key] as Record<string, unknown> | undefined;
        if (
          allCanonicalNames.has(key) ||
          previouslyExported.has(key) ||
          isMcpslyBridgeInvocation(entry?.command, entry?.args)
        ) {
          delete currentMap[key];
        }
      }
      const exported: string[] = [];
      for (const srv of enabledServers) {
        const rendered = buildAntigravityEntry(srv, canonicalPath, bins);
        if (!rendered) continue;
        currentMap[srv.name] = rendered;
        exported.push(srv.name);
      }
      const nextDoc = { ...existing, mcpServers: currentMap };
      this.writeAtomicIfChanged(filePath, `${JSON.stringify(nextDoc, null, 2)}\n`, 0o600);
      return exported;
    }

    if (id === "codex") {
      const existingText = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
      const rendered: CodexRenderServer[] = [];
      const exported: string[] = [];
      for (const srv of enabledServers) {
        const item = buildCodexEntry(srv, canonicalPath, bins);
        if (!item) continue;
        rendered.push(item);
        exported.push(srv.name);
      }
      const dedupeNames = new Set<string>([...allCanonicalNames, ...previouslyExported]);
      const nextToml = replaceCodexManagedBlock(existingText, rendered, dedupeNames);
      this.writeAtomicIfChanged(filePath, nextToml, 0o600);
      return exported;
    }

    if (id === "opencode") {
      const existing = readJsonSafe<Record<string, unknown>>(filePath) ?? {};
      const existingMcp =
        existing.mcp && typeof existing.mcp === "object" && !Array.isArray(existing.mcp)
          ? { ...(existing.mcp as Record<string, unknown>) }
          : {};
      const currentServers =
        existingMcp.servers &&
        typeof existingMcp.servers === "object" &&
        !Array.isArray(existingMcp.servers)
          ? { ...(existingMcp.servers as Record<string, unknown>) }
          : {};

      // Deduplicate any legacy flat v1 keys that MCPsly now manages under mcp.servers.
      for (const key of Object.keys(existingMcp)) {
        if (key === "servers") continue;
        if (allCanonicalNames.has(key) || previouslyExported.has(key)) {
          delete existingMcp[key];
        }
      }
      for (const key of Object.keys(currentServers)) {
        const entry = currentServers[key] as Record<string, unknown> | undefined;
        const cmdArr = Array.isArray(entry?.command) ? entry.command : [];
        if (
          allCanonicalNames.has(key) ||
          previouslyExported.has(key) ||
          (cmdArr.length > 1 && isMcpslyBridgeInvocation(cmdArr[0], cmdArr.slice(1)))
        ) {
          delete currentServers[key];
        }
      }

      const exported: string[] = [];
      for (const srv of enabledServers) {
        const rendered = buildOpenCodeEntry(srv, canonicalPath, bins);
        if (!rendered) continue;
        currentServers[srv.name] = rendered;
        exported.push(srv.name);
      }
      const nextDoc = {
        ...existing,
        mcp: {
          ...existingMcp,
          servers: currentServers,
        },
      };
      this.writeAtomicIfChanged(filePath, `${JSON.stringify(nextDoc, null, 2)}\n`, 0o600);
      return exported;
    }

    // Claude Code (~/.claude.json): preserve EVERY other top-level key intact!
    const existing = readJsonSafe<Record<string, unknown>>(filePath) ?? {};
    const currentMap =
      existing.mcpServers && typeof existing.mcpServers === "object" && !Array.isArray(existing.mcpServers)
        ? { ...(existing.mcpServers as Record<string, unknown>) }
        : {};
    for (const key of Object.keys(currentMap)) {
      const entry = currentMap[key] as Record<string, unknown> | undefined;
      if (
        allCanonicalNames.has(key) ||
        previouslyExported.has(key) ||
        isMcpslyBridgeInvocation(entry?.command, entry?.args)
      ) {
        delete currentMap[key];
      }
    }
    const exported: string[] = [];
    for (const srv of enabledServers) {
      const rendered = buildClaudeEntry(srv, canonicalPath, bins);
      if (!rendered) continue;
      currentMap[srv.name] = rendered;
      exported.push(srv.name);
    }
    const nextDoc = { ...existing, mcpServers: currentMap };
    this.writeAtomicIfChanged(filePath, `${JSON.stringify(nextDoc, null, 2)}\n`, 0o600);
    return exported;
  }

  private buildSummary(cfg: SyncRuntimeConfig, importedCount: number): SyncSummary {
    const enabledPlatforms = this.getEnabledPlatforms(cfg);
    const ledger = this.store.getSyncLedger();
    const platforms: PlatformSyncInfo[] = SYNC_PLATFORM_IDS.map((id) => {
      const meta = platformMeta(id);
      const installed = detectPlatformInstalled(id);
      const enabled = cfg.syncCliConfigs && enabledPlatforms.has(id);
      const syncedCount =
        this.platformCounts.get(id) ?? (ledger.exportedByPlatform[id]?.length ?? 0);
      return {
        id,
        label: meta.label,
        configPath: shortenHome(meta.configPath),
        installed,
        enabled,
        mode: meta.mode,
        syncedCount: installed && enabled ? syncedCount : 0,
        lastError: this.platformErrors.get(id) ?? null,
      };
    });

    return {
      enabled: cfg.syncCliConfigs,
      lastSyncAt: ledger.lastSyncAt,
      importedCount,
      platforms,
    };
  }

  async getStatus(): Promise<SyncSummary> {
    const cfg = await this.readConfig();
    return this.buildSummary(cfg, this.lastImportedCount);
  }

  scheduleSync(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow().catch((err) => {
        console.warn("[mcpsly] Background CLI sync failed:", err);
      });
    }, WATCH_DEBOUNCE_MS);
  }

  async startWatchers(): Promise<void> {
    this.stopWatchers();
    const cfg = await this.readConfig();
    const canonicalPath = path.resolve(resolveConfigPath(cfg.configPath));

    // Watch parent directories (survives atomic renameSync replacements).
    const dirTargets = new Map<string, Set<string>>();
    const registerDirTarget = (filePath: string) => {
      const resolved = path.resolve(filePath);
      const dir = path.dirname(resolved);
      const base = path.basename(resolved);
      // Avoid noisy FSEvents on the user's entire home directory; use watchFile for ~/.claude.json.
      if (dir === path.resolve(homedir())) {
        if (!this.watchedFiles.has(resolved)) {
          this.watchedFiles.add(resolved);
          watchFile(resolved, { interval: 3_000, persistent: false }, (curr, prev) => {
            if (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size) return;
            if (this.isSelfWrite(resolved)) return;
            this.scheduleSync();
          });
        }
        return;
      }
      if (!existsSync(dir)) return;
      let set = dirTargets.get(dir);
      if (!set) {
        set = new Set();
        dirTargets.set(dir, set);
      }
      set.add(base);
    };

    registerDirTarget(canonicalPath);
    for (const id of SYNC_PLATFORM_IDS) {
      if (!detectPlatformInstalled(id)) continue;
      registerDirTarget(platformMeta(id).configPath);
    }

    for (const [dir, names] of dirTargets) {
      try {
        const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
          const name = typeof filename === "string" ? filename : "";
          if (name && !names.has(name)) return;
          if (name) {
            const fullPath = path.join(dir, name);
            if (this.isSelfWrite(fullPath)) return;
          } else {
            // Filename omitted on some platforms: check if any tracked file in dir was just written by us.
            const allSelf = [...names].every((n) => this.isSelfWrite(path.join(dir, n)));
            if (allSelf) return;
          }
          if (name && path.resolve(path.join(dir, name)) === canonicalPath) {
            this.onCatalogChanged();
          }
          this.scheduleSync();
        });
        watcher.on("error", () => {
          // Ignore transient watcher errors.
        });
        this.watchers.push(watcher);
      } catch {
        // Best-effort directory watch.
      }
    }
  }

  stopWatchers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore.
      }
    }
    this.watchers = [];
    for (const filePath of this.watchedFiles) {
      try {
        unwatchFile(filePath);
      } catch {
        // Ignore.
      }
    }
    this.watchedFiles.clear();
  }
}
