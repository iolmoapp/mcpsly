export interface ParsedCodexServer {
  name: string;
  managed: boolean;
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  bearerTokenEnvVar?: string;
  enabled: boolean;
  /** Codex-only server options MCPsly does not model (e.g. `startup_timeout_sec`, `env_vars`). */
  extra?: Record<string, CodexOptionValue>;
}

export type CodexOptionValue = string | number | boolean | string[];

export interface CodexRenderServer {
  name: string;
  url?: string;
  httpHeaders?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  extra?: Record<string, CodexOptionValue>;
}

/** Keys MCPsly renders itself; never carried through as Codex extras. */
export const CODEX_MODELED_KEYS: ReadonlySet<string> = new Set([
  "url",
  "command",
  "args",
  "env",
  "http_headers",
  "headers",
  "bearer_token_env_var",
  "enabled",
  "disabled",
]);

const START_MARKER = "# mcpsly:start";
const END_MARKER = "# mcpsly:end";

function stripInlineComment(raw: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseTomlString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return undefined;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inDouble) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
      current += ch;
    } else if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === delimiter && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function parseKeyPath(headerInner: string): string[] {
  const segments = splitTopLevel(headerInner.trim(), ".");
  return segments
    .map((seg) => {
      const t = seg.trim();
      const unquoted = parseTomlString(t);
      return unquoted !== undefined ? unquoted : t;
    })
    .filter((seg) => seg.length > 0);
}

function parseStringArray(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items = splitTopLevel(inner, ",");
  const out: string[] = [];
  for (const item of items) {
    const cleaned = item.trim();
    if (!cleaned) continue;
    const str = parseTomlString(cleaned);
    if (str !== undefined) out.push(str);
  }
  return out;
}

function parseCodexOptionValue(raw: string): CodexOptionValue | undefined {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^[+-]?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[")) return parseStringArray(trimmed);
  return parseTomlString(trimmed);
}

function formatCodexOptionValue(value: CodexOptionValue): string {
  if (Array.isArray(value)) return `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

function parseInlineTable(raw: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return {};
  const pairs = splitTopLevel(inner, ",");
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const eqIdx = findKeyValueEquals(pair);
    if (eqIdx === -1) continue;
    const rawKey = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    const key = parseTomlString(rawKey) ?? rawKey;
    const val = parseTomlString(rawVal);
    if (key && val !== undefined) out[key] = val;
  }
  return out;
}

function findKeyValueEquals(line: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "=") return i;
  }
  return -1;
}

function parseTableHeader(line: string): string[] | null {
  const cleaned = stripInlineComment(line);
  if (!cleaned.startsWith("[") || cleaned.startsWith("[[") || !cleaned.endsWith("]")) {
    return null;
  }
  return parseKeyPath(cleaned.slice(1, -1));
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function formatInlineStringTable(map: Record<string, string>): string {
  const entries = Object.entries(map).map(
    ([k, v]) => `${formatTomlKey(k)} = ${JSON.stringify(v)}`,
  );
  return `{ ${entries.join(", ")} }`;
}

/**
 * Parses all `[mcp_servers.<name>]` entries from a Codex config.toml string,
 * tracking whether each entry lives inside MCPsly's managed marker block.
 */
export function parseCodexMcpServers(tomlText: string): ParsedCodexServer[] {
  const lines = tomlText.split(/\r?\n/);
  const servers = new Map<string, ParsedCodexServer>();
  let inManaged = false;
  let currentServer: string | null = null;
  let currentSubtable: "root" | "env" | "headers" | null = null;

  const ensureServer = (name: string, managed: boolean): ParsedCodexServer => {
    let entry = servers.get(name);
    if (!entry) {
      entry = { name, managed, enabled: true };
      servers.set(name, entry);
    } else if (!managed) {
      entry.managed = false;
    }
    return entry;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed === START_MARKER) {
      inManaged = true;
      currentServer = null;
      currentSubtable = null;
      continue;
    }
    if (trimmed === END_MARKER) {
      inManaged = false;
      currentServer = null;
      currentSubtable = null;
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;

    const header = parseTableHeader(trimmed);
    if (header) {
      if (header[0] === "mcp_servers" && header.length >= 2) {
        currentServer = header[1]!;
        ensureServer(currentServer, inManaged);
        if (header.length === 2) {
          currentSubtable = "root";
        } else if (header[2] === "env") {
          currentSubtable = "env";
        } else if (header[2] === "http_headers" || header[2] === "headers") {
          currentSubtable = "headers";
        } else {
          currentSubtable = null;
        }
      } else {
        currentServer = null;
        currentSubtable = null;
      }
      continue;
    }

    if (!currentServer || !currentSubtable) continue;
    const entry = servers.get(currentServer);
    if (!entry) continue;

    let stmt = stripInlineComment(rawLine);
    // Support multiline string arrays like args = [\n "a",\n "b"\n]
    while (
      (stmt.includes("[") && !stmt.includes("]")) ||
      (stmt.includes("{") && !stmt.includes("}"))
    ) {
      if (i + 1 >= lines.length) break;
      i += 1;
      stmt += ` ${stripInlineComment(lines[i]!)}`;
    }

    const eqIdx = findKeyValueEquals(stmt);
    if (eqIdx === -1) continue;
    const rawKey = stmt.slice(0, eqIdx).trim();
    const rawVal = stmt.slice(eqIdx + 1).trim();
    const key = parseTomlString(rawKey) ?? rawKey;

    if (currentSubtable === "env") {
      const val = parseTomlString(rawVal);
      if (key && val !== undefined) {
        entry.env = { ...(entry.env ?? {}), [key]: val };
      }
      continue;
    }

    if (currentSubtable === "headers") {
      const val = parseTomlString(rawVal);
      if (key && val !== undefined) {
        entry.headers = { ...(entry.headers ?? {}), [key]: val };
      }
      continue;
    }

    if (key === "url") {
      const val = parseTomlString(rawVal);
      if (val) entry.url = val;
    } else if (key === "command") {
      const val = parseTomlString(rawVal);
      if (val) entry.command = val;
    } else if (key === "args") {
      const arr = parseStringArray(rawVal);
      if (arr) entry.args = arr;
    } else if (key === "env") {
      const map = parseInlineTable(rawVal);
      if (map) entry.env = { ...(entry.env ?? {}), ...map };
    } else if (key === "http_headers" || key === "headers") {
      const map = parseInlineTable(rawVal);
      if (map) entry.headers = { ...(entry.headers ?? {}), ...map };
    } else if (key === "bearer_token_env_var") {
      const val = parseTomlString(rawVal);
      if (val) entry.bearerTokenEnvVar = val;
    } else if (key === "enabled") {
      if (rawVal === "false") entry.enabled = false;
      else if (rawVal === "true") entry.enabled = true;
    } else if (key === "disabled") {
      if (rawVal === "true") entry.enabled = false;
    } else if (key && !CODEX_MODELED_KEYS.has(key)) {
      const val = parseCodexOptionValue(rawVal);
      if (val !== undefined) entry.extra = { ...(entry.extra ?? {}), [key]: val };
    }
  }

  return [...servers.values()];
}

function stripCodexMcpSectionsFiltered(
  tomlText: string,
  shouldStripExternal: (name: string) => boolean,
): string {
  const lines = tomlText.split(/\r?\n/);
  const out: string[] = [];
  let inManaged = false;
  let skippingExternal = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === START_MARKER) {
      inManaged = true;
      skippingExternal = false;
      continue;
    }
    if (trimmed === END_MARKER) {
      inManaged = false;
      continue;
    }
    if (inManaged) continue;

    // Never swallow another tool's marker block comments (e.g. # freellmapi:start).
    if (skippingExternal && /^#\s*[a-zA-Z0-9_-]+:(?:start|end)\b/.test(trimmed)) {
      skippingExternal = false;
    }

    const header = parseTableHeader(trimmed);
    if (header) {
      if (header[0] === "mcp_servers" && header.length >= 2) {
        skippingExternal = shouldStripExternal(header[1]!);
        if (skippingExternal) continue;
      } else {
        skippingExternal = false;
      }
    }

    if (skippingExternal) continue;
    out.push(line);
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()
    .concat(out.some((l) => l.trim().length > 0) ? "\n" : "");
}

/** Removes every `[mcp_servers.*]` section and MCPsly managed block (used for Paseo Codex shadow isolation). */
export function stripAllCodexMcpSections(tomlText: string): string {
  return stripCodexMcpSectionsFiltered(tomlText, () => true);
}

/** Renders the `# mcpsly:start ... # mcpsly:end` block for Codex `config.toml`. */
export function renderCodexManagedBlock(servers: readonly CodexRenderServer[]): string {
  if (servers.length === 0) return "";
  const blocks: string[] = [START_MARKER];
  for (const server of servers) {
    blocks.push(`[mcp_servers.${formatTomlKey(server.name)}]`);
    if (server.url) {
      blocks.push(`url = ${JSON.stringify(server.url)}`);
      if (server.httpHeaders && Object.keys(server.httpHeaders).length > 0) {
        blocks.push(`http_headers = ${formatInlineStringTable(server.httpHeaders)}`);
      }
    } else if (server.command) {
      blocks.push(`command = ${JSON.stringify(server.command)}`);
      if (server.args && server.args.length > 0) {
        blocks.push(`args = [${server.args.map((a) => JSON.stringify(a)).join(", ")}]`);
      }
      if (server.env && Object.keys(server.env).length > 0) {
        blocks.push(`env = ${formatInlineStringTable(server.env)}`);
      }
    }
    for (const [key, value] of Object.entries(server.extra ?? {})) {
      if (CODEX_MODELED_KEYS.has(key)) continue;
      blocks.push(`${formatTomlKey(key)} = ${formatCodexOptionValue(value)}`);
    }
    blocks.push("");
  }
  blocks.push(END_MARKER);
  return `${blocks.join("\n")}\n`;
}

/**
 * Removes a single `[mcp_servers.<name>]` section (and its subtables) whether inside or outside
 * MCPsly's managed marker block, preserving every other MCP server and unrelated TOML section.
 */
export function removeCodexMcpServer(tomlText: string, targetName: string): string {
  const lines = tomlText.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === START_MARKER || trimmed === END_MARKER) {
      skipping = false;
      out.push(line);
      continue;
    }

    if (skipping && /^#\s*[a-zA-Z0-9_-]+:(?:start|end)\b/.test(trimmed)) {
      skipping = false;
    }

    const header = parseTableHeader(trimmed);
    if (header) {
      if (header[0] === "mcp_servers" && header.length >= 2 && header[1] === targetName) {
        skipping = true;
        continue;
      }
      skipping = false;
    }

    if (skipping) continue;
    out.push(line);
  }

  // Drop empty `# mcpsly:start ... # mcpsly:end` wrapper if no managed servers remain inside it.
  const cleaned: string[] = [];
  for (let i = 0; i < out.length; i += 1) {
    if (out[i]!.trim() === START_MARKER) {
      let endIdx = -1;
      let hasContent = false;
      for (let j = i + 1; j < out.length; j += 1) {
        const t = out[j]!.trim();
        if (t === END_MARKER) {
          endIdx = j;
          break;
        }
        if (t.length > 0) hasContent = true;
      }
      if (endIdx !== -1 && !hasContent) {
        i = endIdx;
        continue;
      }
    }
    cleaned.push(out[i]!);
  }

  return cleaned
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()
    .concat(cleaned.some((l) => l.trim().length > 0) ? "\n" : "");
}

/**
 * Replaces MCPsly's managed block in Codex `config.toml` and removes any external
 * `[mcp_servers.<name>]` entries whose names are now managed by MCPsly so the output
 * stays 100% valid TOML with all unrelated sections preserved verbatim.
 */
export function replaceCodexManagedBlock(
  tomlText: string,
  servers: readonly CodexRenderServer[],
  managedNamesToDedupe: ReadonlySet<string>,
): string {
  const base = stripCodexMcpSectionsFiltered(tomlText, (name) => managedNamesToDedupe.has(name));
  const block = renderCodexManagedBlock(servers);
  if (!block) return base;
  if (!base.trim()) return block;
  return `${base.trimEnd()}\n\n${block}`;
}
