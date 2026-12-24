import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG_PATH } from "../shared/contracts";

export interface RawOAuthConfig {
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  clientRegistration?: string;
}

export interface RawAuthConfig {
  provider?: string;
}

export interface ParsedMcpServer {
  name: string;
  transport: "http" | "sse" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  oauth?: RawOAuthConfig;
  auth?: RawAuthConfig;
  description?: string;
  defaultEnabled: boolean;
  target: string;
  raw: Record<string, unknown>;
}

export interface LoadedMcpConfig {
  configPath: string;
  configExists: boolean;
  servers: ParsedMcpServer[];
}

type RawServer = Record<string, unknown>;

export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return path.join(homedir(), ".agents", "mcps", "mcp.json");
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveConfigPath(configuredPath?: string): string {
  const fromEnv = process.env.MCPSLY_CONFIG?.trim();
  if (fromEnv) return expandHomePath(fromEnv);
  return expandHomePath(configuredPath?.trim() || DEFAULT_CONFIG_PATH);
}

export function readJsonSafe<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function summarizeHttpTarget(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const cleanPath = u.pathname.replace(/\/+$/, "");
    return cleanPath && cleanPath !== "/" ? `${u.host}${cleanPath}` : u.host;
  } catch {
    return rawUrl;
  }
}

function summarizeStdioTarget(command: string, args?: string[]): string {
  const base = path.basename(command);
  const firstArg = args?.find((arg) => arg && !arg.startsWith("-"));
  if (firstArg && /^(?:node|python\d*(?:\.\d+)*|bun|deno|uv|npx|tsx)$/i.test(base)) {
    return `${base} ${path.basename(firstArg)}`;
  }
  return base;
}

function parseOAuth(value: unknown): RawOAuthConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const out: RawOAuthConfig = {};
  if (typeof obj.clientId === "string" && obj.clientId) out.clientId = obj.clientId;
  if (typeof obj.clientSecret === "string" && obj.clientSecret) out.clientSecret = obj.clientSecret;
  if (typeof obj.callbackPort === "number") out.callbackPort = obj.callbackPort;
  if (typeof obj.clientRegistration === "string") out.clientRegistration = obj.clientRegistration;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseAuth(value: unknown): RawAuthConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.provider === "string" && obj.provider.trim()) {
    return { provider: obj.provider.trim() };
  }
  return undefined;
}

function parseServerEntry(name: string, raw: RawServer): ParsedMcpServer | undefined {
  // Never override Paseo's reserved internal MCP server.
  if (!name || name === "paseo") return undefined;

  const defaultEnabled = raw.enabled !== false && raw.disabled !== true;
  const description = typeof raw.description === "string" && raw.description.trim()
    ? raw.description.trim()
    : undefined;

  const rawUrl = typeof raw.url === "string"
    ? raw.url.trim()
    : typeof raw.serverUrl === "string"
      ? raw.serverUrl.trim()
      : undefined;

  if (rawUrl) {
    const transport = raw.type === "sse" ? "sse" : "http";
    const headers = asStringRecord(raw.headers);
    return {
      name,
      transport,
      url: rawUrl,
      ...(headers ? { headers } : {}),
      ...(parseOAuth(raw.oauth) ? { oauth: parseOAuth(raw.oauth) } : {}),
      ...(parseAuth(raw.auth) ? { auth: parseAuth(raw.auth) } : {}),
      ...(description ? { description } : {}),
      defaultEnabled,
      target: summarizeHttpTarget(rawUrl),
      raw: { ...raw },
    };
  }

  if (typeof raw.command === "string" && raw.command.trim()) {
    const command = raw.command.trim();
    const args = Array.isArray(raw.args)
      ? raw.args.filter((item): item is string => typeof item === "string")
      : undefined;
    const env = asStringRecord(raw.env);
    return {
      name,
      transport: "stdio",
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
      ...(description ? { description } : {}),
      defaultEnabled,
      target: summarizeStdioTarget(command, args),
      raw: { ...raw },
    };
  }

  return undefined;
}

export function loadMcpConfig(configuredPath?: string): LoadedMcpConfig {
  const configPath = resolveConfigPath(configuredPath);
  const configExists = existsSync(configPath);
  if (!configExists) {
    return { configPath, configExists: false, servers: [] };
  }

  const doc = readJsonSafe<{
    mcpServers?: Record<string, RawServer>;
    "mcp-servers"?: Record<string, RawServer>;
  }>(configPath);

  const rawMap = doc?.mcpServers ?? doc?.["mcp-servers"] ?? {};
  const servers: ParsedMcpServer[] = [];
  for (const [name, raw] of Object.entries(rawMap)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const parsed = parseServerEntry(name, raw);
    if (parsed) servers.push(parsed);
  }
  return { configPath, configExists: true, servers };
}

export const VALID_MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function validateMcpServerName(raw: string): string {
  const trimmed = raw.trim();
  if (!VALID_MCP_SERVER_NAME.test(trimmed)) {
    throw new Error(
      "Server name must use only letters, digits, '_' or '-' (1–64 characters) for cross-CLI compatibility.",
    );
  }
  if (trimmed === "paseo") {
    throw new Error('"paseo" is reserved for Paseo’s built-in MCP server.');
  }
  return trimmed;
}

export interface CreateMcpServerInput {
  name: string;
  transport: "http" | "sse" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  description?: string;
}

export interface UpdateMcpServerInput extends CreateMcpServerInput {
  originalName: string;
}

function buildEntryFromInput(
  input: CreateMcpServerInput,
  previousRaw?: Record<string, unknown>,
): Record<string, unknown> {
  const description = input.description?.trim() || undefined;
  const preserveKeys = ["exposure", "toolExposure", "timeout", "codemode"] as const;
  const preserved: Record<string, unknown> = {};
  if (previousRaw) {
    for (const k of preserveKeys) {
      if (previousRaw[k] !== undefined) preserved[k] = previousRaw[k];
    }
  }

  if (input.transport === "http" || input.transport === "sse") {
    const rawUrl = input.url?.trim() ?? "";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error("Enter a valid http:// or https:// server URL.");
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("Server URL must start with http:// or https://.");
    }
    const headers: Record<string, string> = {};
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) {
        const key = k.trim();
        if (key) headers[key] = v;
      }
    }
    if (previousRaw && typeof previousRaw.url === "string") {
      if (previousRaw.oauth !== undefined) preserved.oauth = previousRaw.oauth;
      if (previousRaw.auth !== undefined) preserved.auth = previousRaw.auth;
    }
    return {
      ...preserved,
      ...(input.transport === "sse" ? { type: "sse" } : {}),
      url: rawUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(description ? { description } : {}),
    };
  }

  const command = input.command?.trim() ?? "";
  if (!command) {
    throw new Error("STDIO servers require a command (e.g. npx or /usr/local/bin/node).");
  }
  const args = (input.args ?? []).map((a) => a.trim()).filter((a) => a.length > 0);
  const env: Record<string, string> = {};
  if (input.env) {
    for (const [k, v] of Object.entries(input.env)) {
      const key = k.trim();
      if (key) env[key] = v;
    }
  }
  return {
    ...preserved,
    command,
    ...(args.length > 0 ? { args } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(description ? { description } : {}),
  };
}

function writeMcpConfigDoc(configPath: string, doc: Record<string, unknown>): void {
  mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.mcpsly.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, configPath);
}

/**
 * Adds a brand-new MCP server to the canonical mcp.json file atomically with 0600 permissions.
 */
export function addServerToMcpConfig(
  configuredPath: string | undefined,
  input: CreateMcpServerInput,
): { configPath: string; name: string } {
  const name = validateMcpServerName(input.name);
  const entry = buildEntryFromInput(input);

  const configPath = resolveConfigPath(configuredPath);
  const existing = readJsonSafe<Record<string, unknown>>(configPath) ?? {};
  const mapKey = existing["mcp-servers"] && !existing.mcpServers ? "mcp-servers" : "mcpServers";
  const currentMap =
    existing[mapKey] && typeof existing[mapKey] === "object" && !Array.isArray(existing[mapKey])
      ? { ...(existing[mapKey] as Record<string, unknown>) }
      : {};

  if (Object.prototype.hasOwnProperty.call(currentMap, name)) {
    throw new Error(`MCP server "${name}" already exists.`);
  }

  currentMap[name] = entry;
  writeMcpConfigDoc(configPath, {
    ...existing,
    [mapKey]: currentMap,
  });
  return { configPath, name };
}

/**
 * Updates an existing MCP server (and optionally renames it) in canonical mcp.json atomically,
 * preserving advanced metadata (oauth/auth/timeout/exposure/codemode) when transport stays compatible.
 */
export function updateServerInMcpConfig(
  configuredPath: string | undefined,
  input: UpdateMcpServerInput,
): { configPath: string; originalName: string; name: string } {
  const originalName = input.originalName.trim();
  if (!originalName || originalName === "paseo") {
    throw new Error("Invalid MCP server name.");
  }
  const name = validateMcpServerName(input.name);
  const configPath = resolveConfigPath(configuredPath);
  const existing = readJsonSafe<Record<string, unknown>>(configPath);
  if (!existing || typeof existing !== "object") {
    throw new Error(`MCP config file not found at ${configPath}.`);
  }
  const mapKey = existing["mcp-servers"] && !existing.mcpServers ? "mcp-servers" : "mcpServers";
  const currentMap =
    existing[mapKey] && typeof existing[mapKey] === "object" && !Array.isArray(existing[mapKey])
      ? (existing[mapKey] as Record<string, unknown>)
      : {};

  if (!Object.prototype.hasOwnProperty.call(currentMap, originalName)) {
    throw new Error(`MCP server "${originalName}" was not found.`);
  }
  if (name !== originalName && Object.prototype.hasOwnProperty.call(currentMap, name)) {
    throw new Error(`MCP server "${name}" already exists.`);
  }

  const prevRaw =
    currentMap[originalName] &&
    typeof currentMap[originalName] === "object" &&
    !Array.isArray(currentMap[originalName])
      ? (currentMap[originalName] as Record<string, unknown>)
      : undefined;
  const updatedEntry = buildEntryFromInput(input, prevRaw);

  const nextMap: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(currentMap)) {
    if (k === originalName) {
      nextMap[name] = updatedEntry;
    } else {
      nextMap[k] = v;
    }
  }

  writeMcpConfigDoc(configPath, {
    ...existing,
    [mapKey]: nextMap,
  });
  return { configPath, originalName, name };
}

/**
 * Permanently removes a named MCP server from the canonical mcp.json file atomically.
 */
export function removeServerFromMcpConfig(
  configuredPath: string | undefined,
  serverName: string,
): { configPath: string; removed: boolean } {
  const name = serverName.trim();
  if (!name || name === "paseo") {
    throw new Error("Invalid MCP server name.");
  }

  const configPath = resolveConfigPath(configuredPath);
  if (!existsSync(configPath)) return { configPath, removed: false };

  const existing = readJsonSafe<Record<string, unknown>>(configPath);
  if (!existing || typeof existing !== "object") return { configPath, removed: false };

  let removed = false;
  const nextDoc: Record<string, unknown> = { ...existing };

  for (const mapKey of ["mcpServers", "mcp-servers"] as const) {
    const rawMap = nextDoc[mapKey];
    if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
      const copy = { ...(rawMap as Record<string, unknown>) };
      if (Object.prototype.hasOwnProperty.call(copy, name)) {
        delete copy[name];
        nextDoc[mapKey] = copy;
        removed = true;
      }
    }
  }

  if (removed) {
    writeMcpConfigDoc(configPath, nextDoc);
  }
  return { configPath, removed };
}

/**
 * Merges newly discovered external MCP servers into the canonical mcp.json file atomically,
 * preserving all existing entries and top-level keys untouched.
 */
export function mergeServersIntoMcpConfig(
  configuredPath: string | undefined,
  additions: Record<string, Record<string, unknown>>,
): { configPath: string; added: string[] } {
  const configPath = resolveConfigPath(configuredPath);
  const keys = Object.keys(additions);
  if (keys.length === 0) return { configPath, added: [] };

  const existing =
    readJsonSafe<Record<string, unknown>>(configPath) ?? {};
  const mapKey = existing["mcp-servers"] && !existing.mcpServers ? "mcp-servers" : "mcpServers";
  const currentMap =
    existing[mapKey] && typeof existing[mapKey] === "object" && !Array.isArray(existing[mapKey])
      ? { ...(existing[mapKey] as Record<string, unknown>) }
      : {};

  const added: string[] = [];
  for (const [name, entry] of Object.entries(additions)) {
    if (!name || name === "paseo") continue;
    if (Object.prototype.hasOwnProperty.call(currentMap, name)) continue;
    currentMap[name] = entry;
    added.push(name);
  }

  if (added.length === 0) return { configPath, added };

  const nextDoc = {
    ...existing,
    [mapKey]: currentMap,
  };
  mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.mcpsly.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(nextDoc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, configPath);
  return { configPath, added };
}
