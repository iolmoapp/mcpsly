import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { SessionSyncStatus } from "../shared/contracts";
import type { ParsedMcpServer } from "./config";

interface PersistedState {
  version: 1;
  defaults: Record<string, boolean>;
  sessions: Record<string, Record<string, boolean>>;
}

function stateFilePath(): string {
  const home = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  return path.join(home, "plugin-data", "mcpsly", "state.json");
}

function mapsEqual(a: Record<string, boolean>, b: Record<string, boolean>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export class McpslyStateStore {
  private data: PersistedState = { version: 1, defaults: {}, sessions: {} };
  private revision = 1;
  private appliedMaps = new Map<string, Record<string, boolean>>();
  private syncErrors = new Map<string, string>();
  private reloadingAgents = new Set<string>();
  private pendingReloadAfterTurn = new Set<string>();
  private pendingDebounce = new Set<string>();
  private listeners = new Set<(event: { revision: number; agentId: string | null }) => void>();

  constructor() {
    this.load();
  }

  private load(): void {
    const filePath = stateFilePath();
    if (!existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedState>;
      const defaults: Record<string, boolean> = {};
      if (parsed.defaults && typeof parsed.defaults === "object") {
        for (const [k, v] of Object.entries(parsed.defaults)) {
          if (typeof v === "boolean") defaults[k] = v;
        }
      }
      const sessions: Record<string, Record<string, boolean>> = {};
      if (parsed.sessions && typeof parsed.sessions === "object") {
        for (const [agentId, map] of Object.entries(parsed.sessions)) {
          if (!map || typeof map !== "object") continue;
          const clean: Record<string, boolean> = {};
          for (const [k, v] of Object.entries(map)) {
            if (typeof v === "boolean") clean[k] = v;
          }
          sessions[agentId] = clean;
        }
      }
      this.data = { version: 1, defaults, sessions };
    } catch {
      this.data = { version: 1, defaults: {}, sessions: {} };
    }
  }

  private save(): void {
    const filePath = stateFilePath();
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  }

  subscribe(listener: (event: { revision: number; agentId: string | null }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(agentId: string | null = null): number {
    this.revision += 1;
    const payload = { revision: this.revision, agentId };
    for (const listener of this.listeners) {
      listener(payload);
    }
    return this.revision;
  }

  getRevision(): number {
    return this.revision;
  }

  resolveDefault(server: ParsedMcpServer): boolean {
    const stored = this.data.defaults[server.name];
    return typeof stored === "boolean" ? stored : server.defaultEnabled;
  }

  resolveSessionMap(agentId: string | undefined, servers: readonly ParsedMcpServer[]): Record<string, boolean> {
    const sessionMap = agentId ? this.data.sessions[agentId] : undefined;
    const out: Record<string, boolean> = {};
    for (const server of servers) {
      if (sessionMap && typeof sessionMap[server.name] === "boolean") {
        out[server.name] = sessionMap[server.name]!;
      } else {
        out[server.name] = this.resolveDefault(server);
      }
    }
    return out;
  }

  /**
   * Freezes the current sticky defaults onto a session when it first opens so later toggles
   * in other sessions do not unexpectedly mutate already-open sessions.
   */
  ensureSessionSnapshot(agentId: string, servers: readonly ParsedMcpServer[]): Record<string, boolean> {
    let existing = this.data.sessions[agentId];
    let dirty = false;
    if (!existing) {
      existing = {};
      this.data.sessions[agentId] = existing;
      dirty = true;
    }
    const out: Record<string, boolean> = {};
    for (const server of servers) {
      if (typeof existing[server.name] !== "boolean") {
        existing[server.name] = this.resolveDefault(server);
        dirty = true;
      }
      out[server.name] = existing[server.name]!;
    }
    if (dirty) {
      this.save();
    }
    return out;
  }

  /**
   * Updates enabled flags for this session AND updates sticky defaults so every new session
   * opened afterward inherits the same setting.
   */
  applyUpdates(
    agentId: string | undefined,
    updates: Record<string, boolean>,
    servers: readonly ParsedMcpServer[],
  ): { changedForSession: boolean; desiredMap: Record<string, boolean> } {
    let sessionMap: Record<string, boolean> | undefined;
    if (agentId) {
      // Snapshot untouched servers before mutating defaults so only toggled keys change on this session.
      sessionMap = { ...this.resolveSessionMap(agentId, servers) };
      this.data.sessions[agentId] = sessionMap;
    }

    let changedForSession = false;
    for (const [name, value] of Object.entries(updates)) {
      this.data.defaults[name] = value;
      if (sessionMap) {
        if (sessionMap[name] !== value) {
          changedForSession = true;
        }
        sessionMap[name] = value;
      }
    }

    this.save();
    if (agentId) {
      this.syncErrors.delete(agentId);
    }
    this.emit(agentId ?? null);
    return {
      changedForSession,
      desiredMap: this.resolveSessionMap(agentId, servers),
    };
  }

  markApplied(agentId: string, enabledMap: Record<string, boolean>): void {
    this.appliedMaps.set(agentId, { ...enabledMap });
    this.syncErrors.delete(agentId);
    this.pendingReloadAfterTurn.delete(agentId);
    this.pendingDebounce.delete(agentId);
    this.emit(agentId);
  }

  getAppliedMap(agentId: string | undefined): Record<string, boolean> | undefined {
    return agentId ? this.appliedMaps.get(agentId) : undefined;
  }

  setReloading(agentId: string, active: boolean): void {
    if (active) {
      this.reloadingAgents.add(agentId);
      this.pendingDebounce.delete(agentId);
      this.syncErrors.delete(agentId);
    } else {
      this.reloadingAgents.delete(agentId);
    }
    this.emit(agentId);
  }

  setPendingDebounce(agentId: string, active: boolean): void {
    if (active) {
      this.pendingDebounce.add(agentId);
    } else {
      this.pendingDebounce.delete(agentId);
    }
    this.emit(agentId);
  }

  setPendingAfterTurn(agentId: string, active: boolean): void {
    if (active) {
      this.pendingReloadAfterTurn.add(agentId);
    } else {
      this.pendingReloadAfterTurn.delete(agentId);
    }
    this.emit(agentId);
  }

  consumePendingAfterTurn(agentId: string): boolean {
    if (!this.pendingReloadAfterTurn.has(agentId)) return false;
    this.pendingReloadAfterTurn.delete(agentId);
    return true;
  }

  setSyncError(agentId: string, message: string | null): void {
    if (message) {
      this.syncErrors.set(agentId, message);
    } else {
      this.syncErrors.delete(agentId);
    }
    this.emit(agentId);
  }

  getSyncError(agentId: string | undefined): string | null {
    return agentId ? (this.syncErrors.get(agentId) ?? null) : null;
  }

  getSyncStatus(
    agentId: string | undefined,
    desiredMap: Record<string, boolean>,
    autoReload: boolean,
  ): SessionSyncStatus {
    if (!agentId) return "idle";
    if (this.reloadingAgents.has(agentId)) return "reloading";
    if (this.syncErrors.has(agentId)) return "error";
    if (this.pendingReloadAfterTurn.has(agentId)) return "pending_turn";
    if (this.pendingDebounce.has(agentId)) return "reloading";
    const applied = this.appliedMaps.get(agentId);
    if (!applied) return "idle";
    if (mapsEqual(applied, desiredMap)) return "synced";
    return autoReload ? "pending_apply" : "pending_apply";
  }

  removeSession(agentId: string): void {
    let changed = false;
    if (this.data.sessions[agentId]) {
      delete this.data.sessions[agentId];
      changed = true;
    }
    this.appliedMaps.delete(agentId);
    this.syncErrors.delete(agentId);
    this.reloadingAgents.delete(agentId);
    this.pendingReloadAfterTurn.delete(agentId);
    this.pendingDebounce.delete(agentId);
    if (changed) {
      this.save();
    }
  }
}
