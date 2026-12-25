import type {
  PluginHookContext,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";

type PaseoApi = PluginHookContext["paseo"];
import { getListingAssets } from "./server/assets";
import {
  closeAllOAuthListeners,
  inspectServerAuth,
  prepareLaunchServer,
  probeMcpServer,
  startInteractiveOAuthSignIn,
} from "./server/auth";
import { loadMcpConfig } from "./server/config";
import { cleanupSessionIsolationDir, prepareSessionIsolation } from "./server/isolation";
import { McpslyStateStore } from "./server/state";
import { McpslySyncManager, type SyncRuntimeConfig } from "./server/sync";
import {
  createServerRpc,
  DEFAULT_CONFIG_PATH,
  deleteServerRpc,
  getListingAssetsRpc,
  getServerConfigRpc,
  getSessionStateRpc,
  getSyncStatusRpc,
  mcpslySettings,
  reconnectServerRpc,
  reloadSessionRpc,
  runSyncRpc,
  type SessionStatePayload,
  setServersRpc,
  stateChangesSub,
  updateServerRpc,
} from "./shared/contracts";

const RELOAD_DEBOUNCE_MS = 650;
const SKIPPED_PROVIDERS = new Set(["mock-slow", "mock-load-test"]);
const PI_VALID_MCP_NAME = /^[A-Za-z0-9_-]+$/;

interface CapabilitiesAwareRequest extends PluginSessionOpenRequest {
  capabilities?: {
    mcpServers?: boolean;
  };
}

interface RuntimeSettings extends SyncRuntimeConfig {
  autoReload: boolean;
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(mcpslySettings);
  const store = new McpslyStateStore();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  async function readRuntimeSettings(): Promise<RuntimeSettings> {
    const state = await settings.read().catch(() => undefined);
    if (state?.status === "ready") {
      return {
        configPath: state.values.configPath || DEFAULT_CONFIG_PATH,
        autoReload: state.values.autoReload,
        syncCliConfigs: state.values.syncCliConfigs ?? true,
        disabledSyncPlatforms: Array.isArray(state.values.disabledSyncPlatforms)
          ? state.values.disabledSyncPlatforms
          : [],
      };
    }
    return {
      configPath: DEFAULT_CONFIG_PATH,
      autoReload: true,
      syncCliConfigs: true,
      disabledSyncPlatforms: [],
    };
  }

  const syncManager = new McpslySyncManager(store, readRuntimeSettings, () => {
    store.emit(null);
  });

  // Initial sync & watcher setup on plugin startup (non-blocking).
  void syncManager
    .syncNow()
    .then(() => syncManager.startWatchers())
    .catch((err) => {
      console.warn("[mcpsly] Initial CLI sync failed:", err);
    });

  const removeSettingsSub = settings.subscribe(() => {
    store.emit(null);
    void syncManager
      .syncNow()
      .then(() => syncManager.startWatchers())
      .catch((err) => {
        console.warn("[mcpsly] Settings-triggered CLI sync failed:", err);
      });
  });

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
    // Pi advertises supportsMcpServers=false statically until startSessionWithMcp probes its extension;
    // Antigravitly (Gemini) loads per-session MCPs via MCPSLY_GEMINI_MCP_CONFIG.
    if (
      caps?.mcpServers === false &&
      request.provider !== "pi" &&
      request.provider !== "antigravitly"
    ) {
      return;
    }
    if (SKIPPED_PROVIDERS.has(request.provider)) return;

    const runtime = await readRuntimeSettings();
    const loaded = loadMcpConfig(runtime.configPath);
    if (!loaded.configExists || loaded.servers.length === 0) return;

    const enabledPlatforms = syncManager.getEnabledPlatforms(runtime);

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
      if (request.provider === "pi") {
        if (!PI_VALID_MCP_NAME.test(entry.name)) {
          console.warn(`[mcpsly] Skipping "${entry.name}" for Pi: name must match /^[A-Za-z0-9_-]+$/.`);
          return false;
        }
        if (entry.transport === "sse") {
          console.warn(`[mcpsly] Skipping SSE server "${entry.name}" for Pi: Pi supports stdio and streamable HTTP only.`);
          return false;
        }
      }
      return true;
    });

    const isolation = prepareSessionIsolation({
      request,
      enabledPlatforms,
      allServers: loaded.servers,
      enabledServers,
      configPath: loaded.configPath,
    });
    const nativeDelivered = isolation.nativeDeliveredServers ?? new Set<string>();
    const bridgeServers = enabledServers.filter((entry) => !nativeDelivered.has(entry.name));

    const prepared = await Promise.all(
      bridgeServers.map(async (entry) => ({
        name: entry.name,
        config: await prepareLaunchServer(entry),
      })),
    );

    const injected: PluginSessionOpenRequest["mcpServers"] = {};
    const appliedMap: Record<string, boolean> = {};
    for (const entry of loaded.servers) {
      appliedMap[entry.name] = false;
    }
    for (const name of nativeDelivered) {
      appliedMap[name] = true;
    }
    for (const item of prepared) {
      if (!item.config) continue;
      injected[item.name] = item.config;
      appliedMap[item.name] = true;
    }

    store.markApplied(request.agentId, appliedMap);

    const hasInjected = Object.keys(injected).length > 0;
    const hasIsolationEnv = Boolean(isolation.env && Object.keys(isolation.env).length > 0);
    const hasIsolationWrap = Boolean(isolation.wrap && !request.wrap);
    if (!hasInjected && !hasIsolationEnv && !hasIsolationWrap) return;

    return {
      ...request,
      ...(hasIsolationEnv ? { env: { ...request.env, ...isolation.env } } : {}),
      ...(hasIsolationWrap ? { wrap: isolation.wrap } : {}),
      ...(hasInjected
        ? {
            mcpServers: {
              ...request.mcpServers,
              ...injected,
            },
          }
        : {}),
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
    cleanupSessionIsolationDir(agent.id);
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
    await syncManager.syncNow().catch((err) => {
      console.warn("[mcpsly] Sync after default toggle failed:", err);
    });
    return buildStatePayload({});
  });

  server.handle(reloadSessionRpc, async ({ agentId, force }, { paseo }) => {
    await applySessionReload(paseo, agentId, Boolean(force));
    return buildStatePayload({ agentId });
  });

  server.handle(createServerRpc, async (input) => {
    await syncManager.createServer(input);
    return buildStatePayload({});
  });

  server.handle(getServerConfigRpc, async ({ name }) => {
    const runtime = await readRuntimeSettings();
    const loaded = loadMcpConfig(runtime.configPath);
    const entry = loaded.servers.find((s) => s.name === name);
    if (!entry) {
      throw new Error(`MCP server "${name}" was not found.`);
    }
    const { authKind, authReady } = inspectServerAuth(entry);
    return {
      name: entry.name,
      transport: entry.transport,
      ...(entry.url ? { url: entry.url } : {}),
      ...(entry.headers ? { headers: entry.headers } : {}),
      ...(entry.command ? { command: entry.command } : {}),
      ...(entry.args ? { args: entry.args } : {}),
      ...(entry.env ? { env: entry.env } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      defaultEnabled: store.resolveDefault(entry),
      authKind,
      authReady,
    };
  });

  server.handle(updateServerRpc, async (input) => {
    await syncManager.updateServer(input);
    return buildStatePayload({});
  });

  server.handle(reconnectServerRpc, async ({ name }, { paseo }) => {
    const runtime = await readRuntimeSettings();
    const loaded = loadMcpConfig(runtime.configPath);
    const entry = loaded.servers.find((s) => s.name === name);
    if (!entry) {
      throw new Error(`MCP server "${name}" was not found.`);
    }

    const reloadMatchingSessions = async () => {
      let reloadedSessions = 0;
      let queuedSessions = 0;
      const listed = await paseo.agents.list({ scope: "active" }).catch(() => null);
      const entries = listed?.entries ?? [];
      for (const item of entries) {
        const agent = item.agent;
        if (!agent || agent.archivedAt || agent.status === "closed") continue;
        if (SKIPPED_PROVIDERS.has(agent.provider)) continue;
        const desiredMap = store.resolveMap({ agentId: agent.id }, loaded.servers);
        if (!desiredMap[entry.name]) continue;

        const isBusy =
          Boolean(agent.activeTurn) ||
          agent.status === "running" ||
          agent.status === "initializing";
        if (isBusy) {
          store.setPendingAfterTurn(agent.id, true);
          queuedSessions += 1;
        } else {
          await applySessionReload(paseo, agent.id, false);
          reloadedSessions += 1;
        }
      }
      return { reloadedSessions, queuedSessions };
    };

    const probe = await probeMcpServer(entry);
    const { authKind, authReady } = inspectServerAuth(entry);

    // If OAuth credentials are missing or rejected (401/403/invalid_grant), launch interactive browser OAuth sign-in.
    const needsOAuthSignIn =
      entry.transport !== "stdio" &&
      (((authKind === "oauth" || Boolean(entry.oauth)) && !authReady) ||
        (!probe.ok &&
          (authKind === "oauth" || Boolean(entry.oauth) || /401|403|auth/i.test(probe.message))));

    let oauthStartError: string | null = null;
    if (needsOAuthSignIn) {
      const oauthFlow = await startInteractiveOAuthSignIn(entry, async () => {
        if (runtime.syncCliConfigs) {
          await syncManager.syncNow().catch(() => undefined);
        }
        await reloadMatchingSessions();
        store.emit(null);
      }).catch((err: unknown) => {
        oauthStartError = err instanceof Error ? err.message : String(err);
        return null;
      });

      if (oauthFlow?.authUrl) {
        store.emit(null);
        const state = await buildStatePayload({});
        return {
          name: entry.name,
          ok: false,
          toolCount: null,
          authKind,
          authReady,
          authUrl: oauthFlow.authUrl,
          reloadedSessions: 0,
          queuedSessions: 0,
          message: "Complete OAuth sign-in in your browser",
          state,
        };
      }
    }

    if (runtime.syncCliConfigs) {
      await syncManager.syncNow().catch((err) => {
        console.warn("[mcpsly] Sync during reconnect failed:", err);
      });
    }

    const { reloadedSessions, queuedSessions } = await reloadMatchingSessions();

    store.emit(null);
    const state = await buildStatePayload({});
    return {
      name: entry.name,
      ok: probe.ok,
      toolCount: probe.toolCount,
      authKind,
      authReady,
      reloadedSessions,
      queuedSessions,
      message: oauthStartError ? `${probe.message} (${oauthStartError})` : probe.message,
      state,
    };
  });

  server.handle(deleteServerRpc, async ({ name }) => {
    await syncManager.deleteServerEverywhere(name);
    return buildStatePayload({});
  });

  server.handle(getSyncStatusRpc, async () => {
    return syncManager.getStatus();
  });

  server.handle(runSyncRpc, async () => {
    const result = await syncManager.syncNow();
    await syncManager.startWatchers();
    store.emit(null);
    return result;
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
    closeAllOAuthListeners();
    syncManager.stopWatchers();
    removeSettingsSub();
    removeOpenHook();
    removeTurnAfterHook();
    removeArchiveHook();
  };
}
