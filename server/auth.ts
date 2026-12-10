import { execFileSync } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { type ParsedMcpServer, readJsonSafe } from "./config";

type LaunchMcpServer = PluginSessionOpenRequest["mcpServers"][string];

interface StoredOAuthEntry {
  serverUrl?: string;
  discovery?: { authorizationServerMetadata?: { token_endpoint?: string } };
  clientInformation?: { client_id?: string; client_secret?: string };
  tokens?: { access_token?: string; refresh_token?: string; expires_in?: number };
  tokensExpireAt?: number;
}

interface ProviderAuthEntry {
  access?: string;
  refresh?: string;
  expires?: number;
}

const REFRESH_MARGIN_MS = 60_000;
const inFlightRefreshes = new Map<string, Promise<string | undefined>>();

function piAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(homedir(), ".pi", "agent");
}

function mcpAuthPath(): string {
  return path.join(piAgentDir(), "mcp-auth.json");
}

function piAuthPath(): string {
  return path.join(piAgentDir(), "auth.json");
}

function piFallbackMcpPath(): string {
  return path.join(piAgentDir(), "mcp.json");
}

function expandEnvRefs(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    return process.env[name] ?? "";
  });
}

function resolveHeaders(headers: Record<string, string>): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(headers)) {
    const trimmed = rawValue.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("!")) {
      const expanded = expandEnvRefs(rawValue);
      if (expanded.trim()) resolved[key] = expanded;
      continue;
    }
    try {
      const output = execFileSync("/bin/sh", ["-c", trimmed.slice(1)], {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (output.trim()) resolved[key] = output.trim();
    } catch {
      // Drop failed shell header expressions so one failing token does not block the whole session open.
    }
  }
  return resolved;
}

function resolveEnv(env: Record<string, string>): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    resolved[key] = expandEnvRefs(value);
  }
  return resolved;
}

function findOAuthRecord(
  name: string,
  url: string,
): { key: string; entry: StoredOAuthEntry } | undefined {
  const store = readJsonSafe<Record<string, StoredOAuthEntry>>(mcpAuthPath()) ?? {};
  const prefixes = [`mcp__${name.replace(/-/g, "_")}|`, `mcp__${name}|`];
  for (const prefix of prefixes) {
    const found = Object.entries(store).find(
      ([key, entry]) => key.startsWith(prefix) && entry?.serverUrl === url,
    );
    if (found) return { key: found[0], entry: found[1] };
  }
  const byUrl = Object.entries(store).find(
    ([key, entry]) => !key.startsWith("__") && entry?.serverUrl === url,
  );
  return byUrl ? { key: byUrl[0], entry: byUrl[1] } : undefined;
}

function lookupFallbackClientCreds(name: string, url: string): { id?: string; secret?: string } {
  const doc = readJsonSafe<{
    mcpServers?: Record<string, { url?: string; oauth?: { clientId?: string; clientSecret?: string } }>;
  }>(piFallbackMcpPath());
  const map = doc?.mcpServers ?? {};
  const entry = map[name] ?? Object.values(map).find((s) => s?.url === url);
  return { id: entry?.oauth?.clientId, secret: entry?.oauth?.clientSecret };
}

function resolveTokenEndpoint(entry: StoredOAuthEntry, serverUrl: string): string | undefined {
  const discovered = entry.discovery?.authorizationServerMetadata?.token_endpoint;
  if (discovered) return discovered;
  try {
    const host = new URL(serverUrl).hostname;
    if (host.endsWith(".googleapis.com")) {
      return "https://oauth2.googleapis.com/token";
    }
  } catch {
    // Ignore invalid URL.
  }
  return undefined;
}

function persistRefreshedOAuth(
  key: string,
  tokens: { access_token: string; refresh_token?: string; expires_in?: number },
): void {
  const filePath = mcpAuthPath();
  if (!existsSync(filePath)) return;
  try {
    const store = readJsonSafe<Record<string, StoredOAuthEntry>>(filePath);
    if (!store || !store[key]) return;
    const entry = store[key];
    entry.tokens = {
      ...(entry.tokens ?? {}),
      access_token: tokens.access_token,
      ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
      ...(typeof tokens.expires_in === "number" ? { expires_in: tokens.expires_in } : {}),
    };
    if (typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in)) {
      entry.tokensExpireAt = Date.now() + tokens.expires_in * 1000;
    }
    const tmp = `${filePath}.mcpsly.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {
    // Best-effort persistence: in-memory token still attaches to the current session.
  }
}

async function resolveOAuthToken(server: ParsedMcpServer): Promise<string | undefined> {
  if (!server.url) return undefined;
  const record = findOAuthRecord(server.name, server.url);
  if (!record) return undefined;
  const { key, entry } = record;
  const access = entry.tokens?.access_token;
  if (!access) return undefined;

  const expiresAt = entry.tokensExpireAt ?? 0;
  if (expiresAt > 0 && expiresAt - Date.now() > REFRESH_MARGIN_MS) {
    return access;
  }

  const refresh = entry.tokens?.refresh_token;
  const endpoint = resolveTokenEndpoint(entry, server.url);
  const fallbackCreds = lookupFallbackClientCreds(server.name, server.url);
  const clientId = entry.clientInformation?.client_id ?? server.oauth?.clientId ?? fallbackCreds.id;
  const clientSecret =
    entry.clientInformation?.client_secret ?? server.oauth?.clientSecret ?? fallbackCreds.secret;

  if (!refresh || !endpoint || !clientId) {
    return access;
  }

  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;

  const task = (async () => {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: clientId,
    });
    if (clientSecret) body.set("client_secret", clientSecret);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: controller.signal,
      });
      if (!response.ok) return access;
      const refreshed = (await response.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (refreshed.access_token) {
        persistRefreshedOAuth(key, {
          access_token: refreshed.access_token,
          refresh_token: refreshed.refresh_token,
          expires_in: refreshed.expires_in,
        });
        return refreshed.access_token;
      }
      return access;
    } catch {
      return access;
    } finally {
      clearTimeout(timeout);
    }
  })().finally(() => {
    inFlightRefreshes.delete(key);
  });

  inFlightRefreshes.set(key, task);
  return task;
}

function resolveProviderToken(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  const entry = readJsonSafe<Record<string, ProviderAuthEntry>>(piAuthPath())?.[provider];
  if (!entry?.access) return undefined;
  if (typeof entry.expires === "number" && entry.expires > 0 && entry.expires - Date.now() <= REFRESH_MARGIN_MS) {
    return undefined;
  }
  return entry.access;
}

export function inspectServerAuth(server: ParsedMcpServer): {
  authKind: "none" | "headers" | "command" | "oauth" | "provider";
  authReady: boolean;
} {
  if (server.transport === "stdio") {
    return { authKind: "none", authReady: Boolean(server.command && existsSync(server.command)) };
  }
  if (server.headers && Object.keys(server.headers).length > 0) {
    const hasCmd = Object.values(server.headers).some((v) => v.trim().startsWith("!"));
    return { authKind: hasCmd ? "command" : "headers", authReady: true };
  }
  if (server.auth?.provider) {
    const token = resolveProviderToken(server.auth.provider);
    return { authKind: "provider", authReady: Boolean(token) };
  }
  if (server.url) {
    const record = findOAuthRecord(server.name, server.url);
    if (record || server.oauth) {
      const hasAccess = Boolean(record?.entry.tokens?.access_token);
      const hasRefresh = Boolean(record?.entry.tokens?.refresh_token);
      return { authKind: "oauth", authReady: hasAccess || hasRefresh };
    }
  }
  return { authKind: "none", authReady: true };
}

export async function prepareLaunchServer(server: ParsedMcpServer): Promise<LaunchMcpServer | undefined> {
  if (server.transport === "stdio") {
    if (!server.command) return undefined;
    return {
      type: "stdio",
      command: server.command,
      ...(server.args ? { args: server.args } : {}),
      ...(server.env ? { env: resolveEnv(server.env) } : {}),
    };
  }

  if (!server.url) return undefined;
  const resolvedHeaders = server.headers ? resolveHeaders(server.headers) : {};
  const hasAuthHeader = Object.keys(resolvedHeaders).some((k) => k.toLowerCase() === "authorization");

  if (!hasAuthHeader) {
    const token = (await resolveOAuthToken(server)) ?? resolveProviderToken(server.auth?.provider);
    if (token) {
      resolvedHeaders.Authorization = `Bearer ${token}`;
    }
  }

  return {
    type: server.transport,
    url: server.url,
    ...(Object.keys(resolvedHeaders).length > 0 ? { headers: resolvedHeaders } : {}),
  };
}
