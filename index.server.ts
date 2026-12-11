import type {
  PluginHookContext,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";

type PaseoApi = PluginHookContext["paseo"];
import { getListingAssets } from "./server/assets";
import { inspectServerAuth, prepareLaunchServer } from "./server/auth";
import { loadMcpConfig } from "./server/config";
import { McpslyStateStore } from "./server/state";
import {
  DEFAULT_CONFIG_PATH,
  getListingAssetsRpc,
  getSessionStateRpc,
  mcpslySettings,
  reloadSessionRpc,
  type SessionStatePayload,
  setServersRpc,
  stateChangesSub,
} from "./shared/contracts";

const RELOAD_DEBOUNCE_MS = 650;
const SKIPPED_PROVIDERS = new Set(["mock-slow", "mock-load-test"]);
const PI_VALID_MCP_NAME = /^[A-Za-z0-9_-]+$/;

interface CapabilitiesAwareRequest extends PluginSessionOpenRequest {
  capabilities?: {
    mcpServers?: boolean;
  };
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(mcpslySettings);
  const store = new McpslyStateStore();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const removeSettingsSub = settings.subscribe(() => {
    store.emit(null);
  });

  async function readRuntimeSettings(): Promise<{ configPath: string; autoReload: boolean }> {
    const state = await settings.read().catch(() => undefined);
    if (state?.status === "ready") {
      return {
        configPath: state.values.configPath || DEFAULT_CONFIG_PATH,
        autoReload: state.values.autoReload,
      };
    }
    return { configPath: DEFAULT_CONFIG_PATH, autoReload: true };
  }

  async function buildStatePayload(options: {
    agentId?: string;
    draftKey?: string;
  } = {}): Promise<SessionStatePayload> {
    const { agentId, draftKey } = options;
    const runtime = await readRuntimeSettings();
    const loaded = loadMcpConfig(runtime.configPath);
    const desiredMap = store.resolveMap({ agentId, draftKey }, loaded.servers);
    const appliedMap = store.getAppliedMap(agentId);

    const servers = loaded.servers.map((entry) => {
      const { authKind, authReady } = inspectServerAuth(entry);
      const enabled = desiredMap[entry.name] ?? entry.defaultEnabled;
      const defaultEnabled = store.resolveDefault(entry);
      return {
        name: entry.name,
        transport: entry.transport,
        target: entry.target,
        ...(entry.description ? { description: entry.description } : {}),
        authKind,
        authReady,
        enabled,
        defaultEnabled,
        applied: appliedMap ? (appliedMap[entry.name] ?? false) : null,
      };
    });

    const enabledCount = servers.filter((s) => s.enabled).length;

    return {
      configPath: loaded.configPath,
      configExists: loaded.configExists,
      autoReload: runtime.autoReload,
      revision: store.getRevision(),
      syncStatus: store.getSyncStatus(agentId, desiredMap),
      syncError: store.getSyncError(agentId),
      enabledCount,
      totalCount: servers.length,
      servers,
    };
  }

  async function applySessionReload(paseo: PaseoApi, agentId: string, force = false): Promise<void> {
    const timer = debounceTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(agentId);
    }

    const handle = paseo.agents.ref(agentId);
    const snapshot = (await handle.refresh().catch(() => null))?.agent;
    if (!snapshot || snapshot.archivedAt) {
      store.setPendingDebounce(agentId, false);
      return;
    }

    if (snapshot.status === "closed") {
      // Closed sessions pick up the updated MCPs automatically on next open.
      store.setPendingDebounce(agentId, false);
      store.setPendingAfterTurn(agentId, false);
      return;
    }

    const isBusy = Boolean(snapshot.activeTurn) || snapshot.status === "running" || snapshot.status === "initializing";
    if (isBusy && !force) {
      store.setPendingDebounce(agentId, false);
      store.setPendingAfterTurn(agentId, true);
      return;
    }

    // Pi creates its .jsonl session file on the first message; reloading before any turn hits ENOENT in getHistory.
    if (snapshot.provider === "pi" && !force) {
      const page = await handle.timeline.refetch({ direction: "tail", limit: 1 }).catch(() => null);
      if (page && page.entries.length === 0) {
        store.setPendingDebounce(agentId, false);
        store.setPendingAfterTurn(agentId, true);
        return;
      }
    }

    store.setReloading(agentId, true);
    try {
      await handle.reload();
      store.setSyncError(agentId, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to reload session";
      if (/ENOENT/i.test(message) && /sessions\//i.test(message)) {
        store.setPendingAfterTurn(agentId, true);
      } else {
        store.setSyncError(agentId, message);
      }
    } finally {
      store.setReloading(agentId, false);
    }
  }

  function scheduleSessionReload(paseo: PaseoApi, agentId: string): void {
    const existing = debounceTimers.get(agentId);
    if (existing) clearTimeout(existing);
    store.setPendingDebounce(agentId, true);
    const timer = setTimeout(() => {
      debounceTimers.delete(agentId);
      void applySessionReload(paseo, agentId, false);
    }, RELOAD_DEBOUNCE_MS);
    debounceTimers.set(agentId, timer);
  }

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive") return;

    const caps = (request as CapabilitiesAwareRequest).capabilities;
    if (caps?.mcpServers === false) return;
    if (SKIPPED_PROVIDERS.has(request.provider)) return;

    const runtime = await readRuntimeSettings();
    const loaded = loadMcpConfig(runtime.configPath);
    if (!loaded.configExists || loaded.servers.length === 0) return;

    const sessionMap = store.ensureSessionSnapshot(
      request.agentId,
      loaded.servers,
      request.reason === "create"
        ? { workspaceId: request.workspaceId, background: Boolean(request.background) }
        : undefined,
    );
    const enabledServers = loaded.servers.filter((entry) => {
      if (!sessionMap[entry.name]) return false;
      if (request.mcpServers?.[entry.name]) return false;
      if (request.provider === "pi" && !PI_VALID_MCP_NAME.test(entry.name)) {
        console.warn(`[mcpsly] Skipping "${entry.name}" for Pi: name must match /^[A-Za-z0-9_-]+$/.`);
        return false;
      }
      return true;
    });

    const prepared = await Promise.all(
      enabledServers.map(async (entry) => ({
        name: entry.name,
        config: await prepareLaunchServer(entry),
      })),
    );

    const injected: PluginSessionOpenRequest["mcpServers"] = {};
    const appliedMap: Record<string, boolean> = {};
    for (const entry of loaded.servers) {
      appliedMap[entry.name] = false;
    }
    for (const item of prepared) {
      if (!item.config) continue;
      injected[item.name] = item.config;
      appliedMap[item.name] = true;
    }

    store.markApplied(request.agentId, appliedMap);

    if (Object.keys(injected).length === 0) return;
    return {
      ...request,
      mcpServers: {
        ...request.mcpServers,
        ...injected,
      },
    };
  });

  const removeTurnAfterHook = server.addHook("agent.turn.after", async ({ agent }, { paseo }) => {
    if (!store.consumePendingAfterTurn(agent.id)) return;
    void applySessionReload(paseo, agent.id, false);
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async ({ agent }) => {
    const timer = debounceTimers.get(agent.id);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(agent.id);
    }
    store.removeSession(agent.id);
  });

  server.handle(getSessionStateRpc, async ({ agentId, draftKey }) => {
    return buildStatePayload({ agentId, draftKey });
  });

  server.handle(setServersRpc, async ({ agentId, draftKey, updates, applyImmediately }, { paseo }) => {
    const runtime = await readRuntimeSettings();
    const loaded = loadMcpConfig(runtime.configPath);

    if (agentId) {
      const { changedForSession } = store.applySessionUpdates(agentId, updates, loaded.servers);
      if (changedForSession) {
        if (applyImmediately) {
          await applySessionReload(paseo, agentId, false);
        } else if (runtime.autoReload) {
          scheduleSessionReload(paseo, agentId);
        }
      }
      return buildStatePayload({ agentId });
    }

    if (draftKey) {
      store.applyDraftUpdates(draftKey, updates, loaded.servers);
      return buildStatePayload({ draftKey });
    }

    store.applyDefaultUpdates(updates, loaded.servers);
    return buildStatePayload({});
  });

  server.handle(reloadSessionRpc, async ({ agentId, force }, { paseo }) => {
    await applySessionReload(paseo, agentId, Boolean(force));
    return buildStatePayload({ agentId });
  });

  server.handle(getListingAssetsRpc, async () => {
    return getListingAssets();
  });

  server.handle(stateChangesSub, (input, { push, signal }) => {
    const unsubscribe = store.subscribe((event) => {
      if (signal.aborted) return;
      if (input.agentId && event.agentId && event.agentId !== input.agentId) return;
      void push(event).catch(() => undefined);
    });
    signal.addEventListener("abort", unsubscribe, { once: true });
  });

  return () => {
    for (const timer of debounceTimers.values()) {
      clearTimeout(timer);
    }
    debounceTimers.clear();
    removeSettingsSub();
    removeOpenHook();
    removeTurnAfterHook();
    removeArchiveHook();
  };
}
