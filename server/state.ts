import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { SessionSyncStatus } from "../shared/contracts";
import type { ParsedMcpServer } from "./config";

export const NEW_WORKSPACE_DRAFT_KEY = "__new_workspace__";

export interface SyncLedger {
  knownServers: string[];
  exportedByPlatform: Record<string, string[]>;
  lastSyncAt: string | null;
}

interface PersistedState {
  version: 1;
  defaults: Record<string, boolean>;
  sessions: Record<string, Record<string, boolean>>;
  sync?: SyncLedger;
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
  private draftOverrides = new Map<string, Record<string, boolean>>();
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
      let sync: SyncLedger | undefined;
      if (parsed.sync && typeof parsed.sync === "object") {
        const knownServers = Array.isArray(parsed.sync.knownServers)
          ? parsed.sync.knownServers.filter((s): s is string => typeof s === "string")
          : [];
        const exportedByPlatform: Record<string, string[]> = {};
        if (parsed.sync.exportedByPlatform && typeof parsed.sync.exportedByPlatform === "object") {
          for (const [k, v] of Object.entries(parsed.sync.exportedByPlatform)) {
            if (Array.isArray(v)) {
              exportedByPlatform[k] = v.filter((s): s is string => typeof s === "string");
            }
          }
        }
        const lastSyncAt = typeof parsed.sync.lastSyncAt === "string" ? parsed.sync.lastSyncAt : null;
        sync = { knownServers, exportedByPlatform, lastSyncAt };
      }
      this.data = { version: 1, defaults, sessions, ...(sync ? { sync } : {}) };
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

  resolveMap(
    options: { agentId?: string; draftKey?: string },
    servers: readonly ParsedMcpServer[],
  ): Record<string, boolean> {
    const sessionMap = options.agentId
      ? this.data.sessions[options.agentId]
      : options.draftKey
        ? this.draftOverrides.get(options.draftKey)
        : undefined;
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

  private consumeDraftOverride(workspaceId: string | null): Record<string, boolean> | undefined {
    if (workspaceId && this.draftOverrides.has(workspaceId)) {
      const found = this.draftOverrides.get(workspaceId);
      this.draftOverrides.delete(workspaceId);
      return found;
    }
    if (this.draftOverrides.has(NEW_WORKSPACE_DRAFT_KEY)) {
      const found = this.draftOverrides.get(NEW_WORKSPACE_DRAFT_KEY);
      this.draftOverrides.delete(NEW_WORKSPACE_DRAFT_KEY);
      return found;
    }
    return undefined;
  }

  /**
   * Freezes the initial MCP map onto a session when it first opens. New foreground sessions
   * consume any pending pre-send draft override for that workspace; otherwise they inherit
   * General Settings defaults so future sessions stay consistent with plugin settings.
   */
  ensureSessionSnapshot(
    agentId: string,
    servers: readonly ParsedMcpServer[],
    draftConsumeContext?: { workspaceId: string | null; background: boolean },
  ): Record<string, boolean> {
    let existing = this.data.sessions[agentId];
    let dirty = false;
    if (!existing) {
      const pendingDraft =
        draftConsumeContext && !draftConsumeContext.background
          ? this.consumeDraftOverride(draftConsumeContext.workspaceId)
          : undefined;
      existing = pendingDraft ? { ...pendingDraft } : {};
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

  /** Updates MCP switches for ONE active session only (never mutates general settings defaults). */
  applySessionUpdates(
    agentId: string,
    updates: Record<string, boolean>,
    servers: readonly ParsedMcpServer[],
  ): { changedForSession: boolean; desiredMap: Record<string, boolean> } {
    const sessionMap = { ...this.resolveMap({ agentId }, servers) };
    this.data.sessions[agentId] = sessionMap;

    let changedForSession = false;
    for (const [name, value] of Object.entries(updates)) {
      if (sessionMap[name] !== value) {
        changedForSession = true;
      }
      sessionMap[name] = value;
    }

    this.save();
    this.syncErrors.delete(agentId);
    this.emit(agentId);
    return { changedForSession, desiredMap: sessionMap };
  }

  /** Stores one-shot pre-send switches for a draft conversation (never mutates general defaults). */
  applyDraftUpdates(
    draftKey: string,
    updates: Record<string, boolean>,
    servers: readonly ParsedMcpServer[],
  ): Record<string, boolean> {
    const draftMap = { ...this.resolveMap({ draftKey }, servers) };
    for (const [name, value] of Object.entries(updates)) {
      draftMap[name] = value;
    }
    this.draftOverrides.set(draftKey, draftMap);
    this.emit(null);
    return draftMap;
  }

  /** Updates general settings defaults used by all future sessions. */
  applyDefaultUpdates(
    updates: Record<string, boolean>,
    servers: readonly ParsedMcpServer[],
  ): Record<string, boolean> {
    for (const [name, value] of Object.entries(updates)) {
      this.data.defaults[name] = value;
    }
    this.save();
    this.emit(null);
    return this.resolveMap({}, servers);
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
  ): SessionSyncStatus {
    if (!agentId) return "idle";
    if (this.reloadingAgents.has(agentId)) return "reloading";
    if (this.syncErrors.has(agentId)) return "error";
    if (this.pendingReloadAfterTurn.has(agentId)) return "pending_turn";
    if (this.pendingDebounce.has(agentId)) return "reloading";
    const applied = this.appliedMaps.get(agentId);
    if (!applied) return "idle";
    if (mapsEqual(applied, desiredMap)) return "synced";
    return "pending_apply";
  }

  getSyncLedger(): SyncLedger {
    return {
      knownServers: [...(this.data.sync?.knownServers ?? [])],
      exportedByPlatform: Object.fromEntries(
        Object.entries(this.data.sync?.exportedByPlatform ?? {}).map(([k, v]) => [k, [...v]]),
      ),
      lastSyncAt: this.data.sync?.lastSyncAt ?? null,
    };
  }

  updateSyncLedger(next: SyncLedger): void {
    const prev = this.data.sync;
    const same =
      prev &&
      prev.lastSyncAt === next.lastSyncAt &&
      JSON.stringify(prev.knownServers) === JSON.stringify(next.knownServers) &&
      JSON.stringify(prev.exportedByPlatform) === JSON.stringify(next.exportedByPlatform);
    if (same) return;
    this.data.sync = {
      knownServers: [...next.knownServers],
      exportedByPlatform: Object.fromEntries(
        Object.entries(next.exportedByPlatform).map(([k, v]) => [k, [...v]]),
      ),
      lastSyncAt: next.lastSyncAt,
    };
    this.save();
  }

  renameServer(oldName: string, newName: string): void {
    if (!oldName || !newName || oldName === newName) return;
    let changed = false;
    if (oldName in this.data.defaults) {
      this.data.defaults[newName] = this.data.defaults[oldName]!;
      delete this.data.defaults[oldName];
      changed = true;
    }
    for (const map of Object.values(this.data.sessions)) {
      if (oldName in map) {
        map[newName] = map[oldName]!;
        delete map[oldName];
        changed = true;
      }
    }
    for (const map of this.draftOverrides.values()) {
      if (oldName in map) {
        map[newName] = map[oldName]!;
        delete map[oldName];
      }
    }
    for (const map of this.appliedMaps.values()) {
      if (oldName in map) {
        map[newName] = map[oldName]!;
        delete map[oldName];
      }
    }
    if (this.data.sync) {
      if (this.data.sync.knownServers.includes(oldName)) {
        this.data.sync.knownServers = [
          ...new Set(this.data.sync.knownServers.map((s) => (s === oldName ? newName : s))),
        ].sort();
        changed = true;
      }
      for (const [platformId, list] of Object.entries(this.data.sync.exportedByPlatform)) {
        if (list.includes(oldName)) {
          this.data.sync.exportedByPlatform[platformId] = [
            ...new Set(list.map((s) => (s === oldName ? newName : s))),
          ];
          changed = true;
        }
      }
    }
    if (changed) {
      this.save();
    }
  }

  purgeServer(name: string): void {
    let changed = false;
    if (name in this.data.defaults) {
      delete this.data.defaults[name];
      changed = true;
    }
    for (const map of Object.values(this.data.sessions)) {
      if (name in map) {
        delete map[name];
        changed = true;
      }
    }
    for (const map of this.draftOverrides.values()) {
      delete map[name];
    }
    for (const map of this.appliedMaps.values()) {
      delete map[name];
    }
    if (this.data.sync) {
      const nextKnown = this.data.sync.knownServers.filter((item) => item !== name);
      if (nextKnown.length !== this.data.sync.knownServers.length) {
        this.data.sync.knownServers = nextKnown;
        changed = true;
      }
      for (const [platformId, list] of Object.entries(this.data.sync.exportedByPlatform)) {
        const filtered = list.filter((item) => item !== name);
        if (filtered.length !== list.length) {
          this.data.sync.exportedByPlatform[platformId] = filtered;
          changed = true;
        }
      }
    }
    if (changed) {
      this.save();
    }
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
