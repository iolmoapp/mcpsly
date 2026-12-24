#!/usr/bin/env node
// MCPsly stdio-to-Streamable-HTTP bridge for standalone CLIs (supports !cmd headers, OAuth refresh, and provider tokens).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const serverName = process.argv[2];
const explicitConfigPath = process.argv[3];

if (!serverName) {
  process.stderr.write("Usage: mcp-bridge.mjs <serverName> [configPath]\n");
  process.exit(1);
}

const REFRESH_MARGIN_MS = 60_000;
const CMD_HEADER_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

function expandHome(rawPath) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return path.join(os.homedir(), ".agents", "mcps", "mcp.json");
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

const configPath = expandHome(
  explicitConfigPath || process.env.MCPSLY_CONFIG || "~/.agents/mcps/mcp.json",
);
const piAgentDir =
  process.env.MCPSLY_PI_AGENT_DIR?.trim() ||
  process.env.PI_CODING_AGENT_DIR?.trim() ||
  path.join(os.homedir(), ".pi", "agent");
const mcpAuthPath = path.join(piAgentDir, "mcp-auth.json");
const piAuthPath = path.join(piAgentDir, "auth.json");

let cachedConfigMtime = -1;
let cachedServerCfg = null;
let sessionId = null;
let protocolVersion = null;
const cmdHeaderCache = new Map();

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(filePath, data) {
  // Follow symlinks so per-session shadow dirs still update the real credential file.
  const target = fs.existsSync(filePath) ? fs.realpathSync(filePath) : filePath;
  const tmp = `${target}.mcpsly-bridge.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, target);
}

function loadServerConfig() {
  try {
    const stat = fs.statSync(configPath);
    if (cachedServerCfg && stat.mtimeMs === cachedConfigMtime) {
      return cachedServerCfg;
    }
    const doc = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const map = doc?.mcpServers || doc?.["mcp-servers"] || {};
    const cfg = map[serverName];
    if (!cfg || typeof cfg !== "object") {
      throw new Error(`MCP server "${serverName}" not found in ${configPath}`);
    }
    const url = typeof cfg.url === "string" ? cfg.url.trim() : typeof cfg.serverUrl === "string" ? cfg.serverUrl.trim() : "";
    if (!url) {
      throw new Error(`MCP server "${serverName}" has no HTTP url in ${configPath}`);
    }
    cachedConfigMtime = stat.mtimeMs;
    cachedServerCfg = { ...cfg, url };
    return cachedServerCfg;
  } catch (err) {
    if (cachedServerCfg) return cachedServerCfg;
    throw err;
  }
}

function expandEnvRefs(value) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) => process.env[name] ?? "");
}

function resolveCommandHeader(expr, forceRefresh) {
  const now = Date.now();
  const cached = cmdHeaderCache.get(expr);
  if (!forceRefresh && cached && now - cached.ts < CMD_HEADER_TTL_MS) {
    return cached.value;
  }
  const output = execFileSync("/bin/sh", ["-c", expr.slice(1)], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  if (output) {
    cmdHeaderCache.set(expr, { value: output, ts: now });
  }
  return output;
}

function findOAuthRecord(name, url) {
  const store = readJsonSafe(mcpAuthPath);
  if (!store || typeof store !== "object") return undefined;
  const prefixes = [`mcp__${name.replace(/-/g, "_")}|`, `mcp__${name}|`];
  for (const prefix of prefixes) {
    const found = Object.entries(store).find(
      ([key, entry]) => key.startsWith(prefix) && entry?.serverUrl === url,
    );
    if (found) return { key: found[0], entry: found[1] };
  }
  if (!name.includes("-")) {
    const byUrl = Object.entries(store).find(
      ([key, entry]) => !key.startsWith("__") && entry?.serverUrl === url,
    );
    if (byUrl) return { key: byUrl[0], entry: byUrl[1] };
  }
  return undefined;
}

function resolveTokenEndpoint(entry, serverUrl) {
  const discovered = entry?.discovery?.authorizationServerMetadata?.token_endpoint;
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

async function resolveOAuthToken(serverCfg, forceRefresh) {
  const record = findOAuthRecord(serverName, serverCfg.url);
  if (!record) return undefined;
  const { key, entry } = record;
  const access = entry?.tokens?.access_token;
  const expiresAt = entry?.tokensExpireAt || 0;

  if (!forceRefresh && access && expiresAt > 0 && expiresAt - Date.now() > REFRESH_MARGIN_MS) {
    return access;
  }

  const refreshToken = entry?.tokens?.refresh_token;
  const endpoint = resolveTokenEndpoint(entry, serverCfg.url);
  const clientId = entry?.clientInformation?.client_id || serverCfg.oauth?.clientId;
  const clientSecret = entry?.clientInformation?.client_secret || serverCfg.oauth?.clientSecret;

  if (!refreshToken || !endpoint || !clientId) {
    return access;
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });
  if (clientSecret) body.set("client_secret", clientSecret);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      if (res.status === 400 && /invalid_grant|invalid_token/i.test(errText)) {
        try {
          const latestStore = readJsonSafe(mcpAuthPath);
          if (latestStore && latestStore[key]) {
            delete latestStore[key].tokens;
            delete latestStore[key].tokensExpireAt;
            writeJsonAtomic(mcpAuthPath, latestStore);
          }
        } catch {
          // Best-effort cleanup of revoked tokens.
        }
        throw new Error("OAuth token expired or revoked — reconnect this server in MCPsly Settings");
      }
      if (access) return access;
      throw new Error(`OAuth token refresh failed (${res.status})`);
    }
    const refreshed = await res.json();
    if (refreshed?.access_token) {
      try {
        const latestStore = readJsonSafe(mcpAuthPath) || {};
        if (latestStore[key]) {
          latestStore[key].tokens = {
            ...(latestStore[key].tokens || {}),
            access_token: refreshed.access_token,
            ...(refreshed.refresh_token ? { refresh_token: refreshed.refresh_token } : {}),
            ...(typeof refreshed.expires_in === "number" ? { expires_in: refreshed.expires_in } : {}),
          };
          if (typeof refreshed.expires_in === "number" && Number.isFinite(refreshed.expires_in)) {
            latestStore[key].tokensExpireAt = Date.now() + refreshed.expires_in * 1000;
          }
          writeJsonAtomic(mcpAuthPath, latestStore);
        }
      } catch {
        // Persist is best-effort; still return refreshed token.
      }
      return refreshed.access_token;
    }
    return access;
  } finally {
    clearTimeout(timer);
  }
}

function resolveProviderToken(serverCfg) {
  const provider = serverCfg?.auth?.provider;
  if (!provider) return undefined;
  const auth = readJsonSafe(piAuthPath);
  const entry = auth?.[provider];
  return typeof entry?.access === "string" && entry.access ? entry.access : undefined;
}

async function resolveHeaders(serverCfg, forceRefresh) {
  const headers = {};
  if (serverCfg.headers && typeof serverCfg.headers === "object") {
    for (const [k, v] of Object.entries(serverCfg.headers)) {
      if (typeof v !== "string") continue;
      const trimmed = v.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("!")) {
        const val = resolveCommandHeader(trimmed, forceRefresh);
        if (val) headers[k] = val;
      } else {
        const expanded = expandEnvRefs(v);
        if (expanded.trim()) headers[k] = expanded;
      }
    }
  }

  const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
  if (!hasAuth) {
    const token = (await resolveOAuthToken(serverCfg, forceRefresh)) || resolveProviderToken(serverCfg);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

function sendOut(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function emitSsePayloads(body) {
  let dataLines = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload) return;
    try {
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) {
        for (const item of parsed) sendOut(item);
      } else {
        sendOut(parsed);
      }
    } catch {
      process.stdout.write(`${payload}\n`);
    }
  };
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  flush();
}

async function forward(rawLine, attempt = 0) {
  let msg;
  try {
    msg = JSON.parse(rawLine);
  } catch {
    return;
  }

  if (msg?.method === "initialize" && typeof msg?.params?.protocolVersion === "string") {
    protocolVersion = msg.params.protocolVersion;
  }

  const serverCfg = loadServerConfig();
  const authHeaders = await resolveHeaders(serverCfg, attempt > 0);
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...authHeaders,
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(serverCfg.url, {
      method: "POST",
      headers,
      body: rawLine,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401 && attempt === 0) {
    return forward(rawLine, 1);
  }

  const sid = res.headers.get("mcp-session-id");
  if (sid) sessionId = sid;

  if (res.status === 202 || res.status === 204) return;

  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const body = await res.text();
  if (!body.trim()) return;

  if (!res.ok) {
    if (msg && msg.id !== undefined) {
      sendOut({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: `HTTP ${res.status}: ${body.slice(0, 300)}` },
      });
    }
    return;
  }

  if (ct.includes("text/event-stream")) {
    emitSsePayloads(body);
  } else {
    try {
      const parsed = JSON.parse(body);
      if (parsed?.result?.protocolVersion && typeof parsed.result.protocolVersion === "string") {
        protocolVersion = parsed.result.protocolVersion;
      }
      if (Array.isArray(parsed)) {
        for (const item of parsed) sendOut(item);
      } else {
        sendOut(parsed);
      }
    } catch {
      process.stdout.write(`${body.trim()}\n`);
    }
  }
}

let inFlight = 0;
let stdinClosed = false;
let exiting = false;
let initPromise = null;

function maybeExit() {
  if (stdinClosed && inFlight === 0 && !exiting) {
    exiting = true;
    // Drain stdout before exiting so >64KB JSON-RPC responses (e.g. tools/list) are never truncated.
    process.stdout.end(() => process.exit(0));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  inFlight += 1;

  let isInit = false;
  try {
    isInit = JSON.parse(trimmed)?.method === "initialize";
  } catch {
    // Let forward handle malformed lines.
  }

  const run = async () => {
    // Wait for an in-flight initialize handshake so sessionId & protocolVersion are set before tools/list.
    if (!isInit && initPromise) {
      await initPromise.catch(() => undefined);
    }
    await forward(trimmed);
  };

  const task = run()
    .catch((err) => {
      try {
        const msg = JSON.parse(trimmed);
        if (msg && msg.id !== undefined) {
          sendOut({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: String(err?.message || err) },
          });
        }
      } catch {
        // Ignore unparseable line.
      }
    })
    .finally(() => {
      if (isInit && initPromise === task) {
        initPromise = null;
      }
      inFlight -= 1;
      maybeExit();
    });

  if (isInit) {
    initPromise = task;
  }
});

rl.on("close", () => {
  stdinClosed = true;
  maybeExit();
});
