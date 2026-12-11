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
  }),
});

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
