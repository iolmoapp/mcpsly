import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useSubscription,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Markdown,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Image, Pressable, Text, View } from "react-native";
import {
  DEFAULT_CONFIG_PATH,
  getListingAssetsRpc,
  getSessionStateRpc,
  mcpslySettings,
  setServersRpc,
  stateChangesSub,
} from "../shared/contracts";
import { setMcpslyIconUri } from "./draft-pill";
import { setCachedTheme } from "./theme-store";

const PROVIDER_BADGES = [
  { label: "Antigravity", detail: "HTTP & stdio over ACP" },
  { label: "Pi", detail: "Registered via Paseo extension" },
  { label: "Codex", detail: "Per-session MCP config" },
  { label: "Claude Code", detail: "Full HTTP & stdio MCPs" },
  { label: "OpenCode / Copilot / ACP", detail: "Universal hook delivery" },
  { label: "Paseo Bots", detail: "Inherited on every Bot run" },
] as const;

export function McpslySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  useEffect(() => {
    setCachedTheme(theme);
  }, [theme]);
  const settings = useSettings(mcpslySettings);
  const queryClient = useQueryClient();
  const fetchState = useRpc(getSessionStateRpc);
  const updateServers = useRpc(setServersRpc);
  const fetchAssets = useRpc(getListingAssetsRpc);
  const toast = useToast();

  const [selectedIdx, setSelectedIdx] = useState(0);
  const [draftPath, setDraftPath] = useState(DEFAULT_CONFIG_PATH);

  const settingsValues = settings.status === "ready" ? settings.values : undefined;
  const settingsRevision = settings.status === "ready" ? settings.revision : undefined;

  useEffect(() => {
    if (settingsValues?.configPath) {
      setDraftPath(settingsValues.configPath);
    }
  }, [settingsValues?.configPath]);

  const stateQuery = useQuery({
    queryKey: ["mcpsly", "global"],
    queryFn: () => fetchState({}),
    staleTime: 0,
  });

  const assetsQuery = useQuery({
    queryKey: ["mcpsly", "listing-assets"],
    queryFn: () => fetchAssets({}),
    staleTime: 60_000,
  });

  useEffect(() => {
    if (assetsQuery.data?.iconUri) {
      setMcpslyIconUri(assetsQuery.data.iconUri);
    }
  }, [assetsQuery.data?.iconUri]);

  const subInput = useMemo(() => ({}), []);
  const handleSubEvent = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["mcpsly", "global"] });
  }, [queryClient]);

  useSubscription(stateChangesSub, subInput, handleSubEvent);

  const toggleMutation = useMutation({
    mutationFn: (updates: Record<string, boolean>) => updateServers({ updates }),
    onSuccess: (nextData) => {
      queryClient.setQueryData(["mcpsly", "global"], nextData);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to update default");
    },
  });

  const saveConfigPath = async () => {
    if (!settingsValues || !settingsRevision) return;
    const trimmed = draftPath.trim() || DEFAULT_CONFIG_PATH;
    const ok = await settings.save({ ...settingsValues, configPath: trimmed }, settingsRevision);
    if (ok) {
      toast.show("Saved MCP config path", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["mcpsly", "global"] });
    }
  };

  const toggleAutoReload = async (next: boolean) => {
    if (!settingsValues || !settingsRevision) return;
    await settings.save({ ...settingsValues, autoReload: next }, settingsRevision);
  };

  const servers = stateQuery.data?.servers ?? [];
  const enabledCount = servers.filter((s) => s.defaultEnabled).length;
  const allEnabled = servers.length > 0 && enabledCount === servers.length;
  const noneEnabled = servers.length > 0 && enabledCount === 0;

  const setAllDefaults = (next: boolean) => {
    const updates: Record<string, boolean> = {};
    for (const s of servers) updates[s.name] = next;
    toggleMutation.mutate(updates);
  };

  const colors = theme.colors;
  const styles = useMemo(
    () => ({
      container: {
        gap: 18,
      },
      inlineActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      actionBtn: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      actionBtnPrimary: {
        borderColor: colors.accent,
        backgroundColor: colors.accent,
      },
      actionBtnText: {
        color: colors.foreground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      actionBtnPrimaryText: {
        color: colors.accentForeground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      mediaCard: {
        borderRadius: 14,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: "hidden" as const,
      },
      imageWrap: {
        width: "100%" as const,
        aspectRatio: 16 / 9,
        backgroundColor: colors.surface0,
      },
      image: {
        width: "100%" as const,
        height: "100%" as const,
      },
      mediaFooter: {
        padding: layout.compact ? 12 : 14,
        gap: 10,
        borderTopWidth: 1,
        borderTopColor: colors.border,
      },
      tabsRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        flexWrap: "wrap" as const,
      },
      pills: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexWrap: "wrap" as const,
      },
      pill: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      pillActive: {
        borderColor: colors.accent,
        backgroundColor: colors.accent,
      },
      pillText: {
        fontSize: 12,
        fontWeight: "600" as const,
        color: colors.foregroundMuted,
      },
      pillTextActive: {
        color: colors.accentForeground,
      },
      navBtns: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      navBtn: {
        width: 28,
        height: 28,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      caption: {
        fontSize: 12.5,
        lineHeight: 18,
        color: colors.foregroundMuted,
      },
      badgesGrid: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      providerChip: {
        flexGrow: 1,
        minWidth: layout.compact ? 140 : 170,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        gap: 2,
      },
      providerName: {
        fontSize: 13,
        fontWeight: "600" as const,
        color: colors.foreground,
      },
      providerDetail: {
        fontSize: 11.5,
        color: colors.foregroundMuted,
      },
      overviewPad: {
        padding: layout.compact ? 14 : 18,
      },
      emptyPad: {
        padding: 16,
      },
      emptyText: {
        color: colors.foregroundMuted,
        fontSize: 12.5,
      },
    }),
    [colors, layout.compact],
  );

  const media = assetsQuery.data?.media ?? [];
  const safeIndex = media.length > 0 ? selectedIdx % media.length : 0;
  const activeSlide = media[safeIndex];
  const stepSlide = (delta: number) => {
    if (media.length === 0) return;
    setSelectedIdx((prev) => (prev + delta + media.length) % media.length);
  };

  const pathDirty = Boolean(
    settingsValues && draftPath.trim() !== (settingsValues.configPath || DEFAULT_CONFIG_PATH),
  );

  return (
    <View style={styles.container}>
      <SettingsSection title="Configuration">
        <SettingsCard>
          <SettingsInput
            label="Shared MCP config file"
            hint={
              stateQuery.data
                ? stateQuery.data.configExists
                  ? `Loaded ${stateQuery.data.totalCount} server${stateQuery.data.totalCount === 1 ? "" : "s"} from ${stateQuery.data.configPath}`
                  : `Not found at ${stateQuery.data.configPath}`
                : "JSON file in standard mcpServers format"
            }
            initialValue={settingsValues?.configPath ?? DEFAULT_CONFIG_PATH}
            onChangeText={setDraftPath}
            placeholder={DEFAULT_CONFIG_PATH}
            disabled={settings.status !== "ready" || settings.saving}
          >
            {pathDirty ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save MCP config path"
                onPress={() => void saveConfigPath()}
                style={({ pressed }) => [
                  styles.actionBtn,
                  styles.actionBtnPrimary,
                  { opacity: pressed ? 0.8 : 1 },
                ]}
              >
                <Text style={styles.actionBtnPrimaryText}>Save</Text>
              </Pressable>
            ) : null}
          </SettingsInput>

          <SettingsSwitch
            label="Auto-reload idle sessions"
            hint="Automatically reload the active session when you toggle MCPs in the MCPsly pill. Busy turns apply when they finish."
            value={settingsValues?.autoReload ?? true}
            onValueChange={(next) => void toggleAutoReload(next)}
            disabled={settings.status !== "ready" || settings.saving}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={`Default MCP servers for new sessions (${enabledCount}/${servers.length})`}
        trailing={
          servers.length > 0 ? (
            <View style={styles.inlineActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Enable all default MCP servers"
                disabled={allEnabled}
                onPress={() => setAllDefaults(true)}
                style={({ pressed }) => [
                  styles.actionBtn,
                  { opacity: allEnabled ? 0.45 : pressed ? 0.75 : 1 },
                ]}
              >
                <Text style={styles.actionBtnText}>All on</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Disable all default MCP servers"
                disabled={noneEnabled}
                onPress={() => setAllDefaults(false)}
                style={({ pressed }) => [
                  styles.actionBtn,
                  { opacity: noneEnabled ? 0.45 : pressed ? 0.75 : 1 },
                ]}
              >
                <Text style={styles.actionBtnText}>All off</Text>
              </Pressable>
            </View>
          ) : undefined
        }
      >
        <SettingsCard>
          {stateQuery.isLoading ? (
            <View style={{ padding: 20, alignItems: "center" }}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : servers.length === 0 ? (
            <View style={styles.emptyPad}>
              <Text style={styles.emptyText}>
                Add servers under "mcpServers" in {stateQuery.data?.configPath ?? DEFAULT_CONFIG_PATH}.
              </Text>
            </View>
          ) : (
            servers.map((server) => {
              const authNote = server.authReady ? "" : " · auth missing";
              const hint = `${server.transport.toUpperCase()} · ${server.description || server.target}${authNote}`;
              return (
                <SettingsSwitch
                  key={server.name}
                  label={server.name}
                  hint={hint}
                  value={server.defaultEnabled}
                  onValueChange={(next) => toggleMutation.mutate({ [server.name]: next })}
                />
              );
            })
          )}
        </SettingsCard>
      </SettingsSection>

      {activeSlide ? (
        <SettingsSection title="Preview">
          <View style={styles.mediaCard}>
            <View style={styles.imageWrap}>
              <Image
                source={{ uri: activeSlide.uri }}
                resizeMode="contain"
                style={styles.image}
                accessibilityLabel={activeSlide.title}
              />
            </View>
            <View style={styles.mediaFooter}>
              <View style={styles.tabsRow}>
                <View style={styles.pills}>
                  {media.map((slide, idx) => {
                    const active = idx === safeIndex;
                    return (
                      <Pressable
                        key={slide.id}
                        accessibilityRole="button"
                        accessibilityLabel={`Show ${slide.title}`}
                        onPress={() => setSelectedIdx(idx)}
                        style={({ pressed }) => [
                          styles.pill,
                          active ? styles.pillActive : null,
                          { opacity: pressed ? 0.8 : 1 },
                        ]}
                      >
                        <Text
                          style={[
                            styles.pillText,
                            active ? styles.pillTextActive : null,
                          ]}
                        >
                          {slide.title}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                {media.length > 1 ? (
                  <View style={styles.navBtns}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Previous preview image"
                      onPress={() => stepSlide(-1)}
                      style={({ pressed }) => [styles.navBtn, { opacity: pressed ? 0.7 : 1 }]}
                    >
                      <Icon name="ChevronLeft" size={14} color={colors.foreground} />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Next preview image"
                      onPress={() => stepSlide(1)}
                      style={({ pressed }) => [styles.navBtn, { opacity: pressed ? 0.7 : 1 }]}
                    >
                      <Icon name="ChevronRight" size={14} color={colors.foreground} />
                    </Pressable>
                  </View>
                ) : null}
              </View>
              <Text style={styles.caption}>{activeSlide.caption}</Text>
            </View>
          </View>
        </SettingsSection>
      ) : null}

      <SettingsSection title="Works everywhere">
        <View style={styles.badgesGrid}>
          {PROVIDER_BADGES.map((item) => (
            <View key={item.label} style={styles.providerChip}>
              <Text style={styles.providerName}>{item.label}</Text>
              <Text style={styles.providerDetail}>{item.detail}</Text>
            </View>
          ))}
        </View>
      </SettingsSection>

      {assetsQuery.data?.overview ? (
        <SettingsSection title="Overview">
          <SettingsCard>
            <View style={styles.overviewPad}>
              <Markdown>{assetsQuery.data.overview}</Markdown>
            </View>
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </View>
  );
}
