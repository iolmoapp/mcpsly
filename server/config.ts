import { existsSync, readFileSync } from "node:fs";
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
