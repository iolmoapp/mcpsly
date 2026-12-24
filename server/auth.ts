import { execFileSync, spawn } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { type ParsedMcpServer, readJsonSafe } from "./config";
import { resolveExecutableOnHost } from "./runtime-bin";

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
  return probeHttpServer(launch.type, launch.url, launch.headers);
}
