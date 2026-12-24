import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_CONFIG_PATH = "~/.agents/mcps/mcp.json";

export const mcpslySettings = defineSettings({
  id: "mcpsly",
  scope: "host",
  version: 1,
  schema: z.object({
    configPath: z.string().default(DEFAULT_CONFIG_PATH),
    autoReload: z.boolean().default(true),
    syncCliConfigs: z.boolean().default(true),
    disabledSyncPlatforms: z.array(z.string()).default([]),
  }),
});

export const SYNC_PLATFORM_IDS = [
  "pi",
  "antigravity",
  "antigravitly",
  "gem",
  "codex",
  "opencode",
  "claude",
  "paseo-bots",
] as const;

export const SyncPlatformIdSchema = z.enum(SYNC_PLATFORM_IDS);
export type SyncPlatformId = z.infer<typeof SyncPlatformIdSchema>;

export const PlatformSyncInfoSchema = z.object({
  id: SyncPlatformIdSchema,
  label: z.string(),
  configPath: z.string(),
  installed: z.boolean(),
  enabled: z.boolean(),
  mode: z.enum(["bidirectional", "import_and_hook"]),
  syncedCount: z.number(),
  lastError: z.string().nullable(),
});

export const SyncSummarySchema = z.object({
  enabled: z.boolean(),
  lastSyncAt: z.string().nullable(),
  importedCount: z.number(),
  platforms: z.array(PlatformSyncInfoSchema),
});

export type PlatformSyncInfo = z.infer<typeof PlatformSyncInfoSchema>;
export type SyncSummary = z.infer<typeof SyncSummarySchema>;

export const McpTransportSchema = z.enum(["http", "sse", "stdio"]);
export const McpAuthKindSchema = z.enum(["none", "headers", "command", "oauth", "provider"]);
export const SessionSyncStatusSchema = z.enum([
  "synced",
  "reloading",
  "pending_turn",
  "pending_apply",
  "closed",
  "error",
  "idle",
]);

export const McpServerSummarySchema = z.object({
  name: z.string(),
  transport: McpTransportSchema,
  target: z.string(),
  description: z.string().optional(),
  authKind: McpAuthKindSchema,
  authReady: z.boolean(),
  enabled: z.boolean(),
  defaultEnabled: z.boolean(),
  applied: z.boolean().nullable(),
});

export type McpServerSummary = z.infer<typeof McpServerSummarySchema>;
export type SessionSyncStatus = z.infer<typeof SessionSyncStatusSchema>;

export const SessionStatePayloadSchema = z.object({
  configPath: z.string(),
  configExists: z.boolean(),
  autoReload: z.boolean(),
  revision: z.number(),
  syncStatus: SessionSyncStatusSchema,
  syncError: z.string().nullable(),
  enabledCount: z.number(),
  totalCount: z.number(),
  servers: z.array(McpServerSummarySchema),
});

export type SessionStatePayload = z.infer<typeof SessionStatePayloadSchema>;

export const getSessionStateRpc = defineRpc({
  name: "mcpsly.session.get",
  input: z.object({
    agentId: z.string().optional(),
    draftKey: z.string().optional(),
  }),
  output: SessionStatePayloadSchema,
});

export const setServersRpc = defineRpc({
  name: "mcpsly.session.set",
  input: z.object({
    agentId: z.string().optional(),
    draftKey: z.string().optional(),
    updates: z.record(z.string(), z.boolean()),
    applyImmediately: z.boolean().optional(),
  }),
  output: SessionStatePayloadSchema,
});

export const reloadSessionRpc = defineRpc({
  name: "mcpsly.session.reload",
  input: z.object({
    agentId: z.string(),
    force: z.boolean().optional(),
  }),
  output: SessionStatePayloadSchema,
});

export const createServerRpc = defineRpc({
  name: "mcpsly.server.create",
  input: z.object({
    name: z.string().min(1).max(64),
    transport: McpTransportSchema,
    url: z.string().max(2048).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    command: z.string().max(1024).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    description: z.string().max(400).optional(),
    enabledByDefault: z.boolean().optional(),
  }),
  output: SessionStatePayloadSchema,
});

export const getServerConfigRpc = defineRpc({
  name: "mcpsly.server.get",
  input: z.object({
    name: z.string().min(1).max(128),
  }),
  output: z.object({
    name: z.string(),
    transport: McpTransportSchema,
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    description: z.string().optional(),
    defaultEnabled: z.boolean(),
    authKind: McpAuthKindSchema,
    authReady: z.boolean(),
  }),
});

export const updateServerRpc = defineRpc({
  name: "mcpsly.server.update",
  input: z.object({
    originalName: z.string().min(1).max(128),
    name: z.string().min(1).max(64),
    transport: McpTransportSchema,
    url: z.string().max(2048).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    command: z.string().max(1024).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    description: z.string().max(400).optional(),
    enabledByDefault: z.boolean().optional(),
  }),
  output: SessionStatePayloadSchema,
});

export const reconnectServerRpc = defineRpc({
  name: "mcpsly.server.reconnect",
  input: z.object({
    name: z.string().min(1).max(128),
  }),
  output: z.object({
    name: z.string(),
    ok: z.boolean(),
    toolCount: z.number().nullable(),
    authKind: McpAuthKindSchema,
    authReady: z.boolean(),
    authUrl: z.string().optional(),
    reloadedSessions: z.number(),
    queuedSessions: z.number(),
    message: z.string(),
    state: SessionStatePayloadSchema,
  }),
});

export const deleteServerRpc = defineRpc({
  name: "mcpsly.server.delete",
  input: z.object({
    name: z.string().min(1).max(128),
  }),
  output: SessionStatePayloadSchema,
});

export const getListingAssetsRpc = defineRpc({
  name: "mcpsly.assets.get",
  input: z.object({}),
  output: z.object({
    iconUri: z.string().nullable(),
    media: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        caption: z.string(),
        uri: z.string(),
      }),
    ),
    overview: z.string(),
    version: z.string(),
    description: z.string(),
  }),
});

export const getSyncStatusRpc = defineRpc({
  name: "mcpsly.sync.status",
  input: z.object({}),
  output: SyncSummarySchema,
});

export const runSyncRpc = defineRpc({
  name: "mcpsly.sync.run",
  input: z.object({}),
  output: SyncSummarySchema,
});

export const stateChangesSub = defineSubscription({
  name: "mcpsly.state.changes",
  input: z.object({
    agentId: z.string().optional(),
    draftKey: z.string().optional(),
  }),
  event: z.object({
    revision: z.number(),
    agentId: z.string().nullable(),
  }),
});
