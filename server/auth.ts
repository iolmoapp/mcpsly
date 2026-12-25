import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { type ParsedMcpServer, readJsonSafe } from "./config";
import { resolveExecutableOnHost } from "./runtime-bin";

type LaunchMcpServer = PluginSessionOpenRequest["mcpServers"][string];

interface StoredOAuthEntry {
  serverUrl?: string;
  discovery?: {
    authorizationServerUrl?: string;
    authorizationServerMetadata?: {
      authorization_endpoint?: string;
      token_endpoint?: string;
      registration_endpoint?: string;
      scopes_supported?: string[];
    };
    resourceMetadata?: {
      authorization_servers?: string[];
      resource?: string;
      scopes_supported?: string[];
    };
  };
  clientInformation?: { client_id?: string; client_secret?: string };
  tokens?: { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; token_type?: string };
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

function oauthStoreKey(name: string, url: string): string {
  return `mcp__${name.replace(/-/g, "_")}|${url}`;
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
  // Only fall back by URL when no explicit per-name oauth config distinguishes multiple accounts (e.g. gmail vs gmail-personal).
  if (!name.includes("-")) {
    const byUrl = Object.entries(store).find(
      ([key, entry]) => !key.startsWith("__") && entry?.serverUrl === url,
    );
    if (byUrl) return { key: byUrl[0], entry: byUrl[1] };
  }
  return undefined;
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

function writeOAuthStore(store: Record<string, StoredOAuthEntry>): void {
  const filePath = mcpAuthPath();
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.mcpsly.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, filePath);
}

function invalidateStoredOAuthTokens(key: string): void {
  const filePath = mcpAuthPath();
  if (!existsSync(filePath)) return;
  try {
    const store = readJsonSafe<Record<string, StoredOAuthEntry>>(filePath);
    if (!store || !store[key]) return;
    delete store[key]!.tokens;
    delete store[key]!.tokensExpireAt;
    writeOAuthStore(store);
  } catch {
    // Best-effort cleanup of revoked tokens.
  }
}

function persistRefreshedOAuth(
  key: string,
  tokens: { access_token: string; refresh_token?: string; expires_in?: number; scope?: string; token_type?: string },
  extra?: { serverUrl?: string; discovery?: StoredOAuthEntry["discovery"]; clientInformation?: StoredOAuthEntry["clientInformation"] },
): void {
  try {
    const store = readJsonSafe<Record<string, StoredOAuthEntry>>(mcpAuthPath()) ?? {};
    const entry: StoredOAuthEntry = store[key] ?? { ...(extra?.serverUrl ? { serverUrl: extra.serverUrl } : {}) };
    if (extra?.serverUrl) entry.serverUrl = extra.serverUrl;
    if (extra?.discovery) entry.discovery = extra.discovery;
    if (extra?.clientInformation) entry.clientInformation = extra.clientInformation;
    entry.tokens = {
      ...(entry.tokens ?? {}),
      access_token: tokens.access_token,
      ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
      ...(typeof tokens.expires_in === "number" ? { expires_in: tokens.expires_in } : {}),
      ...(tokens.scope ? { scope: tokens.scope } : {}),
      ...(tokens.token_type ? { token_type: tokens.token_type } : {}),
    };
    if (typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in)) {
      entry.tokensExpireAt = Date.now() + tokens.expires_in * 1000;
    }
    store[key] = entry;
    writeOAuthStore(store);
  } catch {
    // Best-effort persistence: in-memory token still attaches to the current session.
  }
}

async function resolveOAuthToken(
  server: ParsedMcpServer,
  forceRefresh = false,
): Promise<string | undefined> {
  if (!server.url) return undefined;
  const record = findOAuthRecord(server.name, server.url);
  if (!record) return undefined;
  const { key, entry } = record;
  const access = entry.tokens?.access_token;
  const refresh = entry.tokens?.refresh_token;
  if (!access && !refresh) return undefined;

  const expiresAt = entry.tokensExpireAt ?? 0;
  if (!forceRefresh && access && expiresAt > 0 && expiresAt - Date.now() > REFRESH_MARGIN_MS) {
    return access;
  }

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
      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        // Clear revoked/expired tokens (e.g. invalid_grant) so authReady reflects reality immediately.
        if (response.status === 400 && /invalid_grant|invalid_token/i.test(errBody)) {
          invalidateStoredOAuthTokens(key);
          return undefined;
        }
        return access;
      }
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
    const cmdOk = Boolean(
      server.command &&
        (existsSync(server.command) || resolveExecutableOnHost(server.command)),
    );
    return { authKind: "none", authReady: cmdOk };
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

export async function prepareLaunchServer(
  server: ParsedMcpServer,
  options?: { forceRefreshAuth?: boolean },
): Promise<LaunchMcpServer | undefined> {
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
    const token =
      (await resolveOAuthToken(server, Boolean(options?.forceRefreshAuth))) ??
      resolveProviderToken(server.auth?.provider);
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

export interface McpProbeResult {
  ok: boolean;
  toolCount: number | null;
  message: string;
}

function parseRpcFromHttpBody(contentType: string, body: string): Record<string, unknown> | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    let lastJson: Record<string, unknown> | null = null;
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") lastJson = parsed;
      } catch {
        // Ignore non-JSON SSE event data.
      }
    }
    return lastJson;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

async function probeStdioServer(
  command: string,
  args: string[] | undefined,
  env: Record<string, string> | undefined,
  timeoutMs = 12_000,
): Promise<McpProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    let stderrTail = "";
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (result: McpProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore.
        }
        setTimeout(() => {
          try {
            if (child && child.exitCode === null) child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        }, 400).unref();
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, toolCount: null, message: `Timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);

    try {
      child = spawn(command, args ?? [], {
        env: { ...process.env, ...(env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      finish({
        ok: false,
        toolCount: null,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    child.on("error", (err) => {
      finish({ ok: false, toolCount: null, message: err.message });
    });

    child.on("exit", (code) => {
      if (!settled) {
        const detail = stderrTail.trim().split(/\r?\n/).slice(-1)[0];
        finish({
          ok: false,
          toolCount: null,
          message: detail ? `Exited (${code ?? "signal"}): ${detail}` : `Process exited (${code ?? "signal"})`,
        });
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-1000);
    });

    const writeMsg = (msg: Record<string, unknown>) => {
      try {
        child?.stdin?.write(`${JSON.stringify(msg)}\n`);
      } catch {
        // Ignore broken pipe.
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            const errObj = msg.error as { message?: string };
            finish({ ok: false, toolCount: null, message: errObj.message || "Initialize failed" });
            return;
          }
          writeMsg({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
          writeMsg({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (msg.id === 2) {
          if (msg.error) {
            finish({ ok: true, toolCount: null, message: "Connected" });
            return;
          }
          const tools = (msg.result as { tools?: unknown[] } | undefined)?.tools;
          const count = Array.isArray(tools) ? tools.length : null;
          finish({
            ok: true,
            toolCount: count,
            message: count !== null ? `Connected (${count} tool${count === 1 ? "" : "s"})` : "Connected",
          });
          return;
        }
      }
    });

    writeMsg({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "mcpsly-probe", version: "1.0.0" },
      },
    });
  });
}

async function probeHttpServer(
  transport: "http" | "sse",
  url: string,
  headers: Record<string, string> | undefined,
  timeoutMs = 10_000,
): Promise<McpProbeResult> {
  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(headers ?? {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const initRes = await fetch(url, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "mcpsly-probe", version: "1.0.0" },
        },
      }),
      signal: controller.signal,
    });

    if (initRes.status === 401 || initRes.status === 403) {
      return {
        ok: false,
        toolCount: null,
        message: `Auth rejected (HTTP ${initRes.status}) — re-authenticate this server`,
      };
    }

    if (initRes.status === 405 && transport === "sse") {
      const sseController = new AbortController();
      const sseTimer = setTimeout(() => sseController.abort(), 6_000);
      try {
        const sseRes = await fetch(url, {
          method: "GET",
          headers: { accept: "text/event-stream", ...(headers ?? {}) },
          signal: sseController.signal,
        });
        sseController.abort();
        if (sseRes.ok) {
          return { ok: true, toolCount: null, message: "SSE endpoint reachable" };
        }
        return { ok: false, toolCount: null, message: `HTTP ${sseRes.status}` };
      } finally {
        clearTimeout(sseTimer);
      }
    }

    if (!initRes.ok) {
      return { ok: false, toolCount: null, message: `HTTP ${initRes.status} ${initRes.statusText}`.trim() };
    }

    const sessionId = initRes.headers.get("mcp-session-id");
    const initText = await initRes.text();
    const initRpc = parseRpcFromHttpBody(initRes.headers.get("content-type") ?? "", initText);
    if (initRpc?.error) {
      const errObj = initRpc.error as { message?: string };
      return { ok: false, toolCount: null, message: errObj.message || "Initialize failed" };
    }

    const followHeaders: Record<string, string> = {
      ...baseHeaders,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };

    void fetch(url, {
      method: "POST",
      headers: followHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
      signal: controller.signal,
    }).catch(() => undefined);

    const listRes = await fetch(url, {
      method: "POST",
      headers: followHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      signal: controller.signal,
    });
    if (!listRes.ok) {
      return { ok: true, toolCount: null, message: "Connected" };
    }
    const listText = await listRes.text();
    const listRpc = parseRpcFromHttpBody(listRes.headers.get("content-type") ?? "", listText);
    const tools = (listRpc?.result as { tools?: unknown[] } | undefined)?.tools;
    const count = Array.isArray(tools) ? tools.length : null;
    return {
      ok: true,
      toolCount: count,
      message: count !== null ? `Connected (${count} tool${count === 1 ? "" : "s"})` : "Connected",
    };
  } catch (err) {
    const msg = err instanceof Error && err.name === "AbortError"
      ? `Timed out after ${Math.round(timeoutMs / 1000)}s`
      : err instanceof Error
        ? err.message
        : String(err);
    return { ok: false, toolCount: null, message: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeMcpServer(server: ParsedMcpServer): Promise<McpProbeResult> {
  const launch = await prepareLaunchServer(server, { forceRefreshAuth: true });
  if (!launch) {
    return { ok: false, toolCount: null, message: "Invalid server configuration" };
  }
  if (launch.type === "stdio") {
    return probeStdioServer(launch.command, launch.args, launch.env);
  }
  // Some HTTP MCP endpoints (e.g. Google Workspace MCPs) answer initialize + tools/list
  // with HTTP 200 even without a Bearer token and only return 401 on tools/call.
  // Fail auth probe explicitly when configured OAuth or provider credentials are missing.
  const hasAuthHeader = Object.keys(launch.headers ?? {}).some(
    (k) => k.toLowerCase() === "authorization",
  );
  const { authKind, authReady } = inspectServerAuth(server);
  if ((authKind === "oauth" || Boolean(server.oauth)) && (!hasAuthHeader || !authReady)) {
    return {
      ok: false,
      toolCount: null,
      message: "OAuth sign-in required — authenticate in browser",
    };
  }
  if (authKind === "provider" && (!hasAuthHeader || !authReady)) {
    return {
      ok: false,
      toolCount: null,
      message: "Provider authentication missing",
    };
  }
  return probeHttpServer(launch.type, launch.url, launch.headers);
}

const activeOAuthServers = new Map<number, { server: http.Server; timer: ReturnType<typeof setTimeout> }>();

function closeActiveOAuthListener(port: number): void {
  const existing = activeOAuthServers.get(port);
  if (!existing) return;
  clearTimeout(existing.timer);
  activeOAuthServers.delete(port);
  try {
    existing.server.close();
  } catch {
    // Ignore close errors.
  }
}

export function closeAllOAuthListeners(): void {
  for (const port of [...activeOAuthServers.keys()]) {
    closeActiveOAuthListener(port);
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function findCachedDiscoveryByUrl(serverUrl: string): StoredOAuthEntry["discovery"] | undefined {
  const store = readJsonSafe<Record<string, StoredOAuthEntry>>(mcpAuthPath());
  if (!store) return undefined;
  for (const [key, entry] of Object.entries(store)) {
    if (key.startsWith("__")) continue;
    if (entry?.serverUrl === serverUrl && entry.discovery?.authorizationServerMetadata?.authorization_endpoint) {
      return entry.discovery;
    }
  }
  return undefined;
}

async function fetchJsonSafe<T>(url: string, timeoutMs = 8_000): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function discoverOAuthMetadata(
  serverUrl: string,
  existing?: StoredOAuthEntry["discovery"],
): Promise<{
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopes: string[];
  discovery: StoredOAuthEntry["discovery"];
} | null> {
  let resourceMeta = existing?.resourceMetadata;
  let authServerMeta = existing?.authorizationServerMetadata;
  let authServerUrl = existing?.authorizationServerUrl;

  if (!resourceMeta) {
    try {
      const u = new URL(serverUrl);
      const pathClean = u.pathname.replace(/\/+$/, "");
      const candidates = [
        `${u.origin}/.well-known/oauth-protected-resource${pathClean}`,
        `${u.origin}/.well-known/oauth-protected-resource`,
      ];
      for (const candidate of candidates) {
        const fetched = await fetchJsonSafe<NonNullable<StoredOAuthEntry["discovery"]>["resourceMetadata"]>(candidate);
        if (fetched && (fetched.authorization_servers?.length || fetched.scopes_supported?.length)) {
          resourceMeta = fetched;
          break;
        }
      }
    } catch {
      // Ignore invalid URL.
    }
  }

  authServerUrl = authServerUrl ?? resourceMeta?.authorization_servers?.[0];
  if (!authServerUrl) {
    try {
      const u = new URL(serverUrl);
      if (u.hostname.endsWith(".googleapis.com")) {
        authServerUrl = "https://accounts.google.com/";
      } else {
        authServerUrl = u.origin;
      }
    } catch {
      return null;
    }
  }

  if (!authServerMeta?.authorization_endpoint || !authServerMeta?.token_endpoint) {
    const base = authServerUrl.replace(/\/+$/, "");
    const fetched =
      (await fetchJsonSafe<NonNullable<StoredOAuthEntry["discovery"]>["authorizationServerMetadata"]>(
        `${base}/.well-known/oauth-authorization-server`,
      )) ??
      (await fetchJsonSafe<NonNullable<StoredOAuthEntry["discovery"]>["authorizationServerMetadata"]>(
        `${base}/.well-known/openid-configuration`,
      ));
    if (fetched) {
      authServerMeta = fetched;
    }
  }

  let authorizationEndpoint = authServerMeta?.authorization_endpoint;
  let tokenEndpoint = authServerMeta?.token_endpoint;
  if (!authorizationEndpoint || !tokenEndpoint) {
    try {
      const host = new URL(serverUrl).hostname;
      if (host.endsWith(".googleapis.com")) {
        authorizationEndpoint = authorizationEndpoint ?? "https://accounts.google.com/o/oauth2/v2/auth";
        tokenEndpoint = tokenEndpoint ?? "https://oauth2.googleapis.com/token";
      }
    } catch {
      // Ignore.
    }
  }

  if (!authorizationEndpoint || !tokenEndpoint) return null;

  const scopes =
    resourceMeta?.scopes_supported?.filter((s): s is string => typeof s === "string" && s.length > 0) ??
    authServerMeta?.scopes_supported?.filter((s): s is string => typeof s === "string" && s.length > 0) ??
    [];

  return {
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint: authServerMeta?.registration_endpoint,
    scopes,
    discovery: {
      authorizationServerUrl: authServerUrl,
      authorizationServerMetadata: authServerMeta ?? {
        authorization_endpoint: authorizationEndpoint,
        token_endpoint: tokenEndpoint,
      },
      ...(resourceMeta ? { resourceMetadata: resourceMeta } : {}),
    },
  };
}

/**
 * Starts a loopback OAuth 2.0 PKCE sign-in flow for an HTTP/SSE MCP server and returns the
 * browser authorization URL. Saves fresh tokens to `~/.pi/agent/mcp-auth.json` on callback.
 */
export async function startInteractiveOAuthSignIn(
  server: ParsedMcpServer,
  onComplete: () => Promise<void>,
): Promise<{ authUrl: string } | null> {
  if (!server.url || server.transport === "stdio") return null;

  const existingRecord = findOAuthRecord(server.name, server.url);
  const cachedDiscovery = existingRecord?.entry.discovery ?? findCachedDiscoveryByUrl(server.url);
  const discovered = await discoverOAuthMetadata(server.url, cachedDiscovery);
  if (!discovered) return null;

  const fallbackCreds = lookupFallbackClientCreds(server.name, server.url);
  let clientId =
    server.oauth?.clientId ??
    existingRecord?.entry.clientInformation?.client_id ??
    fallbackCreds.id;
  let clientSecret =
    server.oauth?.clientSecret ??
    existingRecord?.entry.clientInformation?.client_secret ??
    fallbackCreds.secret;

  const preferredPort = server.oauth?.callbackPort ?? 0;
  if (preferredPort > 0) {
    closeActiveOAuthListener(preferredPort);
  }

  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(24).toString("hex");
  const key = oauthStoreKey(server.name, server.url);

  const listener = await new Promise<{ httpServer: http.Server; port: number; redirectUri: string }>(
    (resolve, reject) => {
      const httpServer = http.createServer();
      httpServer.on("error", reject);
      httpServer.listen(preferredPort, "127.0.0.1", () => {
        const addr = httpServer.address();
        if (!addr || typeof addr === "string") {
          httpServer.close();
          reject(new Error("Failed to bind local OAuth callback port."));
          return;
        }
        resolve({
          httpServer,
          port: addr.port,
          redirectUri: `http://127.0.0.1:${addr.port}/callback`,
        });
      });
    },
  );

  // If no static clientId exists, attempt RFC 7591 dynamic client registration.
  if (!clientId && discovered.registrationEndpoint) {
    try {
      const regRes = await fetch(discovered.registrationEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: `MCPsly (${server.name})`,
          redirect_uris: [listener.redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          application_type: "native",
        }),
      });
      if (regRes.ok) {
        const reg = (await regRes.json()) as { client_id?: string; client_secret?: string };
        clientId = reg.client_id;
        clientSecret = reg.client_secret;
      }
    } catch {
      // Fall through to missing clientId check.
    }
  }

  if (!clientId) {
    listener.httpServer.close();
    return null;
  }

  const timeout = setTimeout(() => {
    closeActiveOAuthListener(listener.port);
  }, 180_000);
  timeout.unref?.();
  activeOAuthServers.set(listener.port, { server: listener.httpServer, timer: timeout });

  listener.httpServer.on("request", async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${listener.port}`);
      if (reqUrl.pathname !== "/callback") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }

      const returnedState = reqUrl.searchParams.get("state");
      const code = reqUrl.searchParams.get("code");
      const errParam = reqUrl.searchParams.get("error");
      if (errParam) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(`<h3>Authorization failed</h3><p>${escapeHtml(errParam)}</p>`);
        closeActiveOAuthListener(listener.port);
        return;
      }
      if (!code || returnedState !== state) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end("<h3>Invalid OAuth callback state</h3>");
        return;
      }

      const tokenBody = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: listener.redirectUri,
        client_id: clientId!,
        code_verifier: codeVerifier,
      });
      if (clientSecret) tokenBody.set("client_secret", clientSecret);

      const tokenRes = await fetch(discovered.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: tokenBody.toString(),
      });
      const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
        token_type?: string;
        error?: string;
        error_description?: string;
      };

      if (!tokenRes.ok || !tokenJson.access_token) {
        res.writeHead(500, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<h3>Token exchange failed</h3><p>${escapeHtml(tokenJson.error_description || tokenJson.error || `HTTP ${tokenRes.status}`)}</p>`,
        );
        closeActiveOAuthListener(listener.port);
        return;
      }

      persistRefreshedOAuth(
        key,
        {
          access_token: tokenJson.access_token,
          refresh_token: tokenJson.refresh_token,
          expires_in: tokenJson.expires_in,
          scope: tokenJson.scope ?? (discovered.scopes.length > 0 ? discovered.scopes.join(" ") : undefined),
          token_type: tokenJson.token_type,
        },
        {
          serverUrl: server.url,
          discovery: discovered.discovery,
          clientInformation: {
            client_id: clientId!,
            ...(clientSecret ? { client_secret: clientSecret } : {}),
          },
        },
      );

      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body style="font-family:-apple-system,sans-serif;padding:40px;background:#111;color:#f5f5f5"><h2>Connected ${escapeHtml(server.name)} to MCPsly</h2><p>OAuth credentials saved and synced across Paseo and CLIs. You can close this tab.</p></body></html>`,
      );
      closeActiveOAuthListener(listener.port);
      await onComplete().catch(() => undefined);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(err instanceof Error ? err.message : "OAuth error");
      closeActiveOAuthListener(listener.port);
    }
  });

  const authUrl = new URL(discovered.authorizationEndpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", listener.redirectUri);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);
  if (discovered.scopes.length > 0) {
    authUrl.searchParams.set("scope", discovered.scopes.join(" "));
  }
  if (authUrl.hostname === "accounts.google.com") {
    authUrl.searchParams.set("access_type", "offline");
    authUrl.searchParams.set("prompt", "consent");
  }

  return { authUrl: authUrl.toString() };
}
