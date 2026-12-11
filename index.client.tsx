import type { PluginClientContext } from "@getpaseo/plugin/client";
import { installDraftComposerPill, setMcpslyIconUri } from "./client/draft-pill";
import { createMcpslyPill } from "./client/mcpsly-pill";
import { McpslySettingsScreen } from "./client/settings-screen";
import {
  getListingAssetsRpc,
  getSessionStateRpc,
  reloadSessionRpc,
  setServersRpc,
} from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];
  let ownServerId: string | null = null;

  void client.paseo.hosts
    .list()
    .then((directory) => {
      ownServerId = directory.self.serverId;
    })
    .catch(() => undefined);

  // Preload MCPsly's icon so Settings -> Plugins replaces the placeholder "M" tile immediately.
  void client
    .rpc(getListingAssetsRpc, {})
    .then((assets) => {
      if (assets.iconUri) setMcpslyIconUri(assets.iconUri);
    })
    .catch(() => undefined);

  const stopDraftPill = installDraftComposerPill({
    getOwnServerId: () => ownServerId,
    client,
  });
  if (stopDraftPill) {
    cleanups.push(stopDraftPill);
  }

  cleanups.push(
    client.addComposerPillItem({
      id: "mcpsly-pill",
      title: "MCPsly",
      Component: createMcpslyPill(client),
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "mcpsly",
      title: "MCPsly",
      icon: "Plug",
      Component: McpslySettingsScreen,
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "mcpsly-settings",
      title: "MCPsly: Manage shared MCP servers",
      icon: "Plug",
      keywords: ["mcp", "mcpsly", "servers", "tools", "toggle"],
      context: "global",
      onSelect({ openSettings }) {
        openSettings("mcpsly");
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "mcpsly",
      description: "Enable, disable, or reload MCP servers for this session",
      argumentHint: "[on|off|toggle <name> | all on|off | reload]",
      context: "agent",
      async onSubmit({ args, agent, rpc, openSettings }) {
        const trimmed = args.trim();
        if (!trimmed) {
          openSettings("mcpsly");
          return;
        }

        const parts = trimmed.split(/\s+/);
        const cmd = parts[0]?.toLowerCase();
        const target = parts[1];

        if (cmd === "reload") {
          await rpc(reloadSessionRpc, { agentId: agent.id, force: false });
          return;
        }

        if (cmd === "all" && (target === "on" || target === "off")) {
          const current = await rpc(getSessionStateRpc, { agentId: agent.id });
          const next = target === "on";
          const updates: Record<string, boolean> = {};
          for (const server of current.servers) {
            updates[server.name] = next;
          }
          await rpc(setServersRpc, { agentId: agent.id, updates });
          return;
        }

        if ((cmd === "on" || cmd === "off" || cmd === "toggle") && target) {
          const current = await rpc(getSessionStateRpc, { agentId: agent.id });
          const found = current.servers.find((s) => s.name === target);
          if (!found) {
            throw new Error(`Unknown MCP server "${target}".`);
          }
          const next = cmd === "on" ? true : cmd === "off" ? false : !found.enabled;
          await rpc(setServersRpc, { agentId: agent.id, updates: { [found.name]: next } });
          return;
        }

        throw new Error("Usage: /mcpsly [on|off|toggle <name> | all on|off | reload]");
      },
    }),
  );

  return () => {
    for (const remove of cleanups) {
      remove();
    }
  };
}
