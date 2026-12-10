import {
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  getSessionStateRpc,
  type McpServerSummary,
  reloadSessionRpc,
  type SessionStatePayload,
  setServersRpc,
  stateChangesSub,
} from "../shared/contracts";
import { setCachedTheme } from "./theme-store";
import { ToggleSwitch } from "./toggle-switch";

function transportLabel(transport: McpServerSummary["transport"]): string {
  if (transport === "stdio") return "STDIO";
  if (transport === "sse") return "SSE";
  return "HTTP";
}

function createMcpslyPopover(client: PluginClientContext, fallbackAgentId: string) {
  return function McpslyPopover({
    agentId: popoverAgentId,
    theme,
    layout,
    close,
  }: PluginComposerPillPopoverProps) {
    const agentId = popoverAgentId || fallbackAgentId;
    const queryClient = useQueryClient();
    const fetchState = useRpc(getSessionStateRpc);
    const updateServers = useRpc(setServersRpc);
    const reloadSession = useRpc(reloadSessionRpc);
    const toast = useToast();

    const [search, setSearch] = useState("");
    const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});

    const queryKey = useMemo(() => ["mcpsly", "session", agentId] as const, [agentId]);

    const stateQuery = useQuery({
      queryKey,
      queryFn: () => fetchState({ agentId }),
      staleTime: 0,
    });

    const subInput = useMemo(() => ({ agentId }), [agentId]);
    const handleSubEvent = useCallback(() => {
      void queryClient.invalidateQueries({ queryKey });
    }, [queryClient, queryKey]);

    useSubscription(stateChangesSub, subInput, handleSubEvent);

    // Drop optimistic overrides once server catches up to those values.
    useEffect(() => {
      const servers = stateQuery.data?.servers;
      if (!servers) return;
      setOptimistic((prev) => {
        const keys = Object.keys(prev);
        if (keys.length === 0) return prev;
        let changed = false;
        const next: Record<string, boolean> = {};
        for (const key of keys) {
          const server = servers.find((item) => item.name === key);
          if (server && server.enabled !== prev[key]) {
            next[key] = prev[key]!;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, [stateQuery.data]);

    const toggleMutation = useMutation({
      mutationFn: (updates: Record<string, boolean>) => updateServers({ agentId, updates }),
      onSuccess: (nextData: SessionStatePayload) => {
        queryClient.setQueryData(queryKey, nextData);
      },
      onError: (error, updates) => {
        setOptimistic((prev) => {
          const next = { ...prev };
          for (const key of Object.keys(updates)) delete next[key];
          return next;
        });
        toast.error(error instanceof Error ? error.message : "Could not update MCP setting");
      },
    });

    const reloadMutation = useMutation({
      mutationFn: (force?: boolean) => reloadSession({ agentId, force }),
      onSuccess: (nextData: SessionStatePayload) => {
        queryClient.setQueryData(queryKey, nextData);
        if (nextData.syncStatus === "error" && nextData.syncError) {
          toast.error(nextData.syncError);
        } else if (nextData.syncStatus === "pending_turn") {
          toast.show("Saved — will apply after current turn", { variant: "info" });
        } else {
          toast.show("Session reloaded with current MCPs", { variant: "success" });
        }
      },
      onError: (error) => {
        toast.error(error instanceof Error ? error.message : "Failed to reload session");
      },
    });

    const data = stateQuery.data;
    const servers = data?.servers ?? [];

    const effectiveServers = useMemo(
      () =>
        servers.map((server) => ({
          ...server,
          enabled: server.name in optimistic ? optimistic[server.name]! : server.enabled,
        })),
      [servers, optimistic],
    );

    const enabledCount = useMemo(
      () => effectiveServers.filter((s) => s.enabled).length,
      [effectiveServers],
    );

    const filteredServers = useMemo(() => {
      const q = search.trim().toLowerCase();
      if (!q) return effectiveServers;
      return effectiveServers.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.target.toLowerCase().includes(q) ||
          (s.description?.toLowerCase().includes(q) ?? false),
      );
    }, [effectiveServers, search]);

    const toggleOne = useCallback(
      (name: string, next: boolean) => {
        setOptimistic((prev) => ({ ...prev, [name]: next }));
        toggleMutation.mutate({ [name]: next });
      },
      [toggleMutation],
    );

    const toggleAll = useCallback(
      (next: boolean) => {
        if (effectiveServers.length === 0) return;
        const updates: Record<string, boolean> = {};
        for (const s of effectiveServers) {
          updates[s.name] = next;
        }
        setOptimistic((prev) => ({ ...prev, ...updates }));
        toggleMutation.mutate(updates);
      },
      [effectiveServers, toggleMutation],
    );

    const colors = theme.colors;
    useEffect(() => {
      setCachedTheme(theme);
    }, [theme]);
    const styles = useMemo(
      () => ({
        root: {
          flex: 1,
          minHeight: 0,
          padding: layout.compact ? 12 : 14,
          backgroundColor: colors.surface0,
          gap: 10,
        },
        header: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 8,
        },
        titleGroup: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 7,
          flexShrink: 1,
        },
        title: {
          color: colors.foreground,
          fontSize: 14,
          fontWeight: "600" as const,
        },
        countPill: {
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: colors.surface2,
          borderWidth: 1,
          borderColor: colors.border,
        },
        countText: {
          color: colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600" as const,
        },
        actionsRow: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 5,
        },
        miniBtn: {
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        },
        miniBtnText: {
          color: colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600" as const,
        },
        iconBtn: {
          width: 26,
          height: 26,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          alignItems: "center" as const,
          justifyContent: "center" as const,
        },
        searchWrap: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 6,
          paddingHorizontal: 9,
          paddingVertical: layout.compact ? 6 : 5,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        },
        searchInput: {
          flex: 1,
          color: colors.foreground,
          fontSize: 12.5,
          paddingVertical: 0,
        },
        banner: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        },
        bannerError: {
          borderColor: colors.statusDanger,
        },
        bannerLeft: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 6,
          flex: 1,
        },
        bannerText: {
          flex: 1,
          color: colors.foregroundMuted,
          fontSize: 11.5,
        },
        bannerErrorText: {
          flex: 1,
          color: colors.statusDanger,
          fontSize: 11.5,
        },
        bannerAction: {
          color: colors.accent,
          fontSize: 11.5,
          fontWeight: "600" as const,
        },
        scroll: {
          flex: 1,
        },
        list: {
          gap: 6,
          paddingBottom: 2,
        },
        row: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 10,
          paddingHorizontal: 10,
          paddingVertical: layout.compact ? 9 : 8,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        },
        rowOff: {
          opacity: 0.72,
        },
        rowInfo: {
          flex: 1,
          minWidth: 0,
          gap: 2,
        },
        rowTop: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 6,
        },
        serverName: {
          color: colors.foreground,
          fontSize: 13,
          fontWeight: "600" as const,
          flexShrink: 1,
        },
        tag: {
          paddingHorizontal: 5,
          paddingVertical: 1,
          borderRadius: 5,
          backgroundColor: colors.surface2,
        },
        tagText: {
          color: colors.foregroundMuted,
          fontSize: 9.5,
          fontWeight: "600" as const,
        },
        warnDot: {
          width: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: colors.statusWarning,
        },
        targetText: {
          color: colors.foregroundMuted,
          fontSize: 11.5,
        },
        emptyBox: {
          paddingVertical: 18,
          gap: 6,
          alignItems: "center" as const,
        },
        emptyTitle: {
          color: colors.foreground,
          fontSize: 13,
          fontWeight: "600" as const,
          textAlign: "center" as const,
        },
        emptySub: {
          color: colors.foregroundMuted,
          fontSize: 12,
          textAlign: "center" as const,
        },
        footer: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 8,
          paddingTop: 6,
          borderTopWidth: 1,
          borderTopColor: colors.border,
        },
        footerNote: {
          flex: 1,
          color: colors.foregroundMuted,
          fontSize: 11,
        },
        footerLink: {
          color: colors.accent,
          fontSize: 11.5,
          fontWeight: "600" as const,
        },
      }),
      [colors, layout.compact],
    );

    const isReloading = data?.syncStatus === "reloading" || reloadMutation.isPending;
    const allEnabled = effectiveServers.length > 0 && enabledCount === effectiveServers.length;
    const noneEnabled = effectiveServers.length > 0 && enabledCount === 0;

    return (
      <View style={styles.root}>
        <View style={styles.header}>
          <View style={styles.titleGroup}>
            <Icon name="Plug" size={15} color={colors.accent} />
            <Text style={styles.title}>MCPsly</Text>
            {data && effectiveServers.length > 0 ? (
              <View style={styles.countPill}>
                <Text style={styles.countText}>
                  {enabledCount}/{effectiveServers.length}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={styles.actionsRow}>
            {effectiveServers.length > 0 ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Enable all MCP servers"
                  disabled={allEnabled}
                  onPress={() => toggleAll(true)}
                  style={({ pressed }) => [
                    styles.miniBtn,
                    { opacity: allEnabled ? 0.45 : pressed ? 0.75 : 1 },
                  ]}
                >
                  <Text style={styles.miniBtnText}>All on</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Disable all MCP servers"
                  disabled={noneEnabled}
                  onPress={() => toggleAll(false)}
                  style={({ pressed }) => [
                    styles.miniBtn,
                    { opacity: noneEnabled ? 0.45 : pressed ? 0.75 : 1 },
                  ]}
                >
                  <Text style={styles.miniBtnText}>All off</Text>
                </Pressable>
              </>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Reload session MCP servers"
              disabled={isReloading}
              onPress={() => reloadMutation.mutate(false)}
              style={({ pressed }) => [
                styles.iconBtn,
                { opacity: isReloading ? 0.6 : pressed ? 0.75 : 1 },
              ]}
            >
              {isReloading ? (
                <ActivityIndicator size="small" color={colors.accent} />
              ) : (
                <Icon name="RefreshCw" size={13} color={colors.foregroundMuted} />
              )}
            </Pressable>
          </View>
        </View>

        {isReloading ? (
          <View style={styles.banner}>
            <View style={styles.bannerLeft}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={styles.bannerText}>Applying MCP changes to session…</Text>
            </View>
          </View>
        ) : data?.syncStatus === "pending_turn" ? (
          <View style={styles.banner}>
            <View style={styles.bannerLeft}>
              <Icon name="Clock" size={13} color={colors.statusWarning} />
              <Text style={styles.bannerText}>Saved · applies after current turn</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Reload session now"
              onPress={() => reloadMutation.mutate(true)}
            >
              <Text style={styles.bannerAction}>Apply now</Text>
            </Pressable>
          </View>
        ) : data?.syncStatus === "pending_apply" ? (
          <View style={styles.banner}>
            <View style={styles.bannerLeft}>
              <Icon name="Info" size={13} color={colors.accent} />
              <Text style={styles.bannerText}>Saved · reload session to apply</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Apply MCP changes now"
              onPress={() => reloadMutation.mutate(false)}
            >
              <Text style={styles.bannerAction}>Reload</Text>
            </Pressable>
          </View>
        ) : data?.syncStatus === "error" && data.syncError ? (
          <View style={[styles.banner, styles.bannerError]}>
            <View style={styles.bannerLeft}>
              <Icon name="AlertCircle" size={13} color={colors.statusDanger} />
              <Text numberOfLines={2} style={styles.bannerErrorText}>
                {data.syncError}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Retry session reload"
              onPress={() => reloadMutation.mutate(false)}
            >
              <Text style={styles.bannerAction}>Retry</Text>
            </Pressable>
          </View>
        ) : null}

        {effectiveServers.length > 6 ? (
          <View style={styles.searchWrap}>
            <Icon name="Search" size={13} color={colors.foregroundMuted} />
            <TextInput
              value={search}
              onChangeText={setSearch}
              placeholder="Filter MCP servers…"
              placeholderTextColor={colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={styles.searchInput}
            />
            {search.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear filter"
                onPress={() => setSearch("")}
                hitSlop={6}
              >
                <Icon name="X" size={13} color={colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {stateQuery.isLoading ? (
          <View style={{ paddingVertical: 22, alignItems: "center" }}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : stateQuery.isError ? (
          <View style={styles.emptyBox}>
            <Text style={styles.emptyTitle}>Could not load MCP servers</Text>
            <Text style={styles.emptySub}>
              {stateQuery.error instanceof Error ? stateQuery.error.message : "Unknown error"}
            </Text>
          </View>
        ) : !data?.configExists ? (
          <View style={styles.emptyBox}>
            <Text style={styles.emptyTitle}>No shared MCP config found</Text>
            <Text style={styles.emptySub}>
              Create {data?.configPath ?? "~/.agents/mcps/mcp.json"} or set a custom path in Settings.
            </Text>
          </View>
        ) : filteredServers.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text style={styles.emptySub}>
              {search.trim() ? `No MCP matching "${search.trim()}".` : "No MCP servers configured."}
            </Text>
          </View>
        ) : (
          <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled">
            <View style={styles.list}>
              {filteredServers.map((server) => (
                <Pressable
                  key={server.name}
                  accessibilityRole="button"
                  accessibilityLabel={`${server.enabled ? "Disable" : "Enable"} ${server.name}`}
                  onPress={() => toggleOne(server.name, !server.enabled)}
                  style={({ pressed }) => [
                    styles.row,
                    !server.enabled ? styles.rowOff : null,
                    { opacity: pressed ? 0.85 : !server.enabled ? 0.72 : 1 },
                  ]}
                >
                  <View style={styles.rowInfo}>
                    <View style={styles.rowTop}>
                      <Text numberOfLines={1} style={styles.serverName}>
                        {server.name}
                      </Text>
                      <View style={styles.tag}>
                        <Text style={styles.tagText}>{transportLabel(server.transport)}</Text>
                      </View>
                      {!server.authReady ? <View style={styles.warnDot} /> : null}
                    </View>
                    <Text numberOfLines={1} style={styles.targetText}>
                      {server.description || server.target}
                    </Text>
                  </View>

                  <ToggleSwitch
                    value={server.enabled}
                    onValueChange={(next) => toggleOne(server.name, next)}
                    accessibilityLabel={`Toggle ${server.name}`}
                    theme={theme}
                  />
                </Pressable>
              ))}
            </View>
          </ScrollView>
        )}

        <View style={styles.footer}>
          <Text numberOfLines={1} style={styles.footerNote}>
            Applies to this session & new sessions
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open MCPsly settings"
            onPress={() => {
              close();
              client.openSettings("mcpsly");
            }}
            hitSlop={6}
          >
            <Text style={styles.footerLink}>Settings</Text>
          </Pressable>
        </View>
      </View>
    );
  };
}

export function createMcpslyPill(client: PluginClientContext) {
  return function McpslyPill({ agentId, theme, openPopover }: PluginComposerPillItemProps) {
    useEffect(() => {
      setCachedTheme(theme);
    }, [theme]);
    const Popover = useMemo(() => createMcpslyPopover(client, agentId), [agentId]);
    return (
      <ComposerPill
        icon="Plug"
        label="MCPsly"
        title="Enable or disable MCP servers for this session"
        onPress={() => openPopover(Popover)}
      />
    );
  };
}
