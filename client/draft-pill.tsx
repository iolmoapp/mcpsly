import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
import * as jsxRuntimeNs from "react/jsx-runtime";
import {
  getSessionStateRpc,
  type McpServerSummary,
  type SessionStatePayload,
  setServersRpc,
  stateChangesSub,
} from "../shared/contracts";
import {
  type McpslyTheme,
  type PillStyleHints,
  resolveDraftTheme,
  useCachedTheme,
} from "./theme-store";
import { ToggleSwitch } from "./toggle-switch";

type JsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface MutableJsxRuntime {
  jsx: JsxFn;
  jsxs: JsxFn;
  [key: symbol]: unknown;
}

interface DraftHandler {
  getOwnServerId: () => string | null;
  client: PluginClientContext;
}

interface PatchedRuntimeState {
  origJsx: JsxFn;
  origJsxs: JsxFn;
  handlers: Set<DraftHandler>;
}

interface DraftContextValue {
  serverId: string;
  workspaceId: string;
  hasImportPill: boolean;
}

const PATCH_STATE_KEY = Symbol.for("mcpsly.draftPillPatch.v3");
const NEW_WORKSPACE_DRAFT_KEY = "__new_workspace__";
const DraftCtx = createContext<DraftContextValue | null>(null);
const InsideImportPillCtx = createContext(false);
const InsideDraftComposerCtx = createContext(false);

// Shared reactive icon URI so local PluginTile("MCPsly") renders icon.png instead of placeholder "M".
let mcpslyIconUri: string | null = null;
const iconListeners = new Set<() => void>();

export function setMcpslyIconUri(uri: string | null): void {
  if (mcpslyIconUri === uri) return;
  mcpslyIconUri = uri;
  for (const listener of iconListeners) listener();
}

function subscribeIcon(listener: () => void): () => void {
  iconListeners.add(listener);
  return () => iconListeners.delete(listener);
}

function getIconSnapshot(): string | null {
  return mcpslyIconUri;
}

function isMcpslyLocalPluginTileProps(props: Record<string, unknown>): boolean {
  if (props.name !== "MCPsly" || props.icon) return false;
  if (props.size !== undefined && props.size !== "lg" && props.size !== "md") return false;
  for (const key of Object.keys(props)) {
    if (key !== "name" && key !== "size" && key !== "icon" && key !== "key") return false;
  }
  return true;
}

function resolveMutableJsxRuntime(): MutableJsxRuntime | null {
  const candidates: MutableJsxRuntime[] = [];
  let cur: unknown = jsxRuntimeNs;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    const obj = cur as MutableJsxRuntime & { default?: unknown };
    if (typeof obj.jsx === "function" && typeof obj.jsxs === "function") {
      candidates.push(obj);
    }
    if (obj.default && obj.default !== cur) {
      cur = obj.default;
    } else {
      break;
    }
  }
  // Check deepest first to patch underlying module.exports rather than an ESM wrapper.
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]!;
    const jsxDesc = Object.getOwnPropertyDescriptor(candidate, "jsx");
    const jsxsDesc = Object.getOwnPropertyDescriptor(candidate, "jsxs");
    if (
      jsxDesc &&
      jsxsDesc &&
      (jsxDesc.writable || jsxDesc.configurable) &&
      (jsxsDesc.writable || jsxsDesc.configurable)
    ) {
      return candidate;
    }
  }
  return null;
}

function pickHandler(
  handlers: Set<DraftHandler>,
  serverId: string | undefined,
): DraftHandler | null {
  let fallback: DraftHandler | null = null;
  for (const h of handlers) {
    const own = h.getOwnServerId();
    if (own && serverId && own === serverId) return h;
    if (!own || !serverId) fallback = h;
  }
  return fallback;
}

function extractPillHints(
  styleProp: unknown,
  childrenProp: unknown,
): PillStyleHints | undefined {
  const hints: PillStyleHints = {};
  try {
    // Use the base (unhovered) style entry when passed as [pillStyles.body, isHovered && pillStyles.bodyActive].
    const baseBodyStyle = Array.isArray(styleProp) ? styleProp[0] : styleProp;
    const flatBody = StyleSheet.flatten(baseBodyStyle as never) as
      | Record<string, unknown>
      | undefined;
    if (flatBody) {
      if (typeof flatBody.backgroundColor === "string") {
        hints.backgroundColor = flatBody.backgroundColor;
      }
      if (typeof flatBody.borderColor === "string") {
        hints.borderColor = flatBody.borderColor;
      }
    }
    const list = Array.isArray(childrenProp) ? childrenProp : [childrenProp];
    for (const child of list) {
      if (!child || typeof child !== "object") continue;
      const childProps = (child as { props?: Record<string, unknown> }).props;
      if (!childProps?.style) continue;
      const baseTextStyle = Array.isArray(childProps.style)
        ? childProps.style[0]
        : childProps.style;
      const flatText = StyleSheet.flatten(baseTextStyle as never) as
        | Record<string, unknown>
        | undefined;
      if (flatText && typeof flatText.color === "string") {
        hints.textColor = flatText.color;
        if (typeof flatText.fontSize === "number") {
          hints.fontSize = flatText.fontSize;
        }
        break;
      }
    }
  } catch {
    // Ignore style introspection issues and use theme defaults.
  }
  return Object.keys(hints).length > 0 ? hints : undefined;
}

function transportLabel(transport: McpServerSummary["transport"]): string {
  if (transport === "stdio") return "STDIO";
  if (transport === "sse") return "SSE";
  return "HTTP";
}

function DraftMcpslyModal({
  visible,
  onClose,
  client,
  draftKey,
  theme,
}: {
  visible: boolean;
  onClose: () => void;
  client: PluginClientContext;
  draftKey: string;
  theme: McpslyTheme;
}) {
  const { width } = useWindowDimensions();
  const isCompact = Platform.OS !== "web" || width < 640;

  const [data, setData] = useState<SessionStatePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
  const hasDataRef = useRef(false);

  const loadState = useCallback(async () => {
    if (!hasDataRef.current) setLoading(true);
    try {
      const next = await client.rpc(getSessionStateRpc, { draftKey });
      hasDataRef.current = true;
      setData(next);
      setError(null);
      setOptimistic((prev) => {
        const keys = Object.keys(prev);
        if (keys.length === 0) return prev;
        let changed = false;
        const remaining: Record<string, boolean> = {};
        for (const key of keys) {
          const srv = next.servers.find((s) => s.name === key);
          if (srv && srv.enabled !== prev[key]) {
            remaining[key] = prev[key]!;
          } else {
            changed = true;
          }
        }
        return changed ? remaining : prev;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load MCP servers");
    } finally {
      setLoading(false);
    }
  }, [client, draftKey]);

  useEffect(() => {
    if (!visible) return;
    void loadState();
    const release = client.subscribe(stateChangesSub, { draftKey }, () => {
      void loadState();
    });
    return () => {
      release();
    };
  }, [visible, client, draftKey, loadState]);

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

  const applyUpdates = useCallback(
    async (updates: Record<string, boolean>) => {
      setOptimistic((prev) => ({ ...prev, ...updates }));
      try {
        const next = await client.rpc(setServersRpc, { draftKey, updates });
        setData(next);
        setError(null);
      } catch (err) {
        setOptimistic((prev) => {
          const reverted = { ...prev };
          for (const key of Object.keys(updates)) delete reverted[key];
          return reverted;
        });
        setError(err instanceof Error ? err.message : "Could not update MCP setting");
      }
    },
    [client, draftKey],
  );

  const toggleAll = useCallback(
    (next: boolean) => {
      if (effectiveServers.length === 0) return;
      const updates: Record<string, boolean> = {};
      for (const s of effectiveServers) updates[s.name] = next;
      void applyUpdates(updates);
    },
    [effectiveServers, applyUpdates],
  );

  const colors = theme.colors;
  const allEnabled = effectiveServers.length > 0 && enabledCount === effectiveServers.length;
  const noneEnabled = effectiveServers.length > 0 && enabledCount === 0;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View
        style={{
          flex: 1,
          backgroundColor: "rgba(0, 0, 0, 0.52)",
          justifyContent: isCompact ? "flex-end" : "center",
          alignItems: "center",
          padding: isCompact ? 0 : 20,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close MCPsly dialog"
          onPress={onClose}
          style={StyleSheet.absoluteFill}
        />

        <View
          style={{
            width: "100%",
            maxWidth: isCompact ? undefined : 400,
            maxHeight: isCompact ? "82%" : 520,
            backgroundColor: colors.surface0,
            borderColor: colors.border,
            borderWidth: 1,
            borderRadius: isCompact ? 0 : 14,
            borderTopLeftRadius: isCompact ? 20 : 14,
            borderTopRightRadius: isCompact ? 20 : 14,
            paddingHorizontal: isCompact ? 14 : 16,
            paddingTop: isCompact ? 10 : 14,
            paddingBottom: isCompact ? (Platform.OS === "ios" ? 28 : 16) : 14,
            gap: 10,
            overflow: "hidden",
          }}
        >
          {isCompact ? (
            <View
              style={{
                width: 36,
                height: 4,
                borderRadius: 2,
                backgroundColor: colors.border,
                alignSelf: "center",
                marginBottom: 2,
              }}
            />
          ) : null}

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1 }}>
              <Icon name="Plug" size={15} color={colors.accent} />
              <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
                MCPsly
              </Text>
              {data && effectiveServers.length > 0 ? (
                <View
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 999,
                    backgroundColor: colors.surface2,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: "600",
                    }}
                  >
                    {enabledCount}/{effectiveServers.length}
                  </Text>
                </View>
              ) : null}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              {effectiveServers.length > 0 ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Enable all MCP servers"
                    disabled={allEnabled}
                    onPress={() => toggleAll(true)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                      opacity: allEnabled ? 0.45 : pressed ? 0.75 : 1,
                    })}
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                      All on
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Disable all MCP servers"
                    disabled={noneEnabled}
                    onPress={() => toggleAll(false)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                      opacity: noneEnabled ? 0.45 : pressed ? 0.75 : 1,
                    })}
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                      All off
                    </Text>
                  </Pressable>
                </>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close MCPsly"
                onPress={onClose}
                style={({ pressed }) => ({
                  width: 26,
                  height: 26,
                  borderRadius: 7,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: pressed ? 0.75 : 1,
                })}
              >
                <Icon name="X" size={13} color={colors.foregroundMuted} />
              </Pressable>
            </View>
          </View>

          {error ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 10,
                paddingVertical: 7,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.statusDanger,
                backgroundColor: colors.surface1,
              }}
            >
              <Icon name="AlertCircle" size={13} color={colors.statusDanger} />
              <Text style={{ flex: 1, color: colors.statusDanger, fontSize: 11.5 }}>{error}</Text>
            </View>
          ) : null}

          {effectiveServers.length > 6 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 9,
                paddingVertical: isCompact ? 7 : 5,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Icon name="Search" size={13} color={colors.foregroundMuted} />
              <TextInput
                value={search}
                onChangeText={setSearch}
                placeholder="Filter MCP servers…"
                placeholderTextColor={colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  fontSize: 12.5,
                  paddingVertical: 0,
                }}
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

          {loading && !data ? (
            <View style={{ paddingVertical: 28, alignItems: "center" }}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : data && !data.configExists ? (
            <View style={{ paddingVertical: 20, gap: 6, alignItems: "center" }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                No shared MCP config found
              </Text>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 12,
                  textAlign: "center",
                }}
              >
                Create {data.configPath} or set a custom path in Settings.
              </Text>
            </View>
          ) : filteredServers.length === 0 ? (
            <View style={{ paddingVertical: 20, alignItems: "center" }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {search.trim() ? `No MCP matching "${search.trim()}".` : "No MCP servers configured."}
              </Text>
            </View>
          ) : (
            <ScrollView
              style={{ maxHeight: isCompact ? 360 : 340 }}
              keyboardShouldPersistTaps="handled"
            >
              <View style={{ gap: 6, paddingBottom: 2 }}>
                {filteredServers.map((server) => (
                  <Pressable
                    key={server.name}
                    accessibilityRole="button"
                    accessibilityLabel={`${server.enabled ? "Disable" : "Enable"} ${server.name}`}
                    onPress={() => void applyUpdates({ [server.name]: !server.enabled })}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      paddingHorizontal: 10,
                      paddingVertical: isCompact ? 9 : 8,
                      borderRadius: 9,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                      opacity: pressed ? 0.85 : !server.enabled ? 0.72 : 1,
                    })}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            color: colors.foreground,
                            fontSize: 13,
                            fontWeight: "600",
                            flexShrink: 1,
                          }}
                        >
                          {server.name}
                        </Text>
                        <View
                          style={{
                            paddingHorizontal: 5,
                            paddingVertical: 1,
                            borderRadius: 5,
                            backgroundColor: colors.surface2,
                          }}
                        >
                          <Text
                            style={{
                              color: colors.foregroundMuted,
                              fontSize: 9.5,
                              fontWeight: "600",
                            }}
                          >
                            {transportLabel(server.transport)}
                          </Text>
                        </View>
                        {!server.authReady ? (
                          <View
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: 3,
                              backgroundColor: colors.statusWarning,
                            }}
                          />
                        ) : null}
                      </View>
                      <Text
                        numberOfLines={1}
                        style={{ color: colors.foregroundMuted, fontSize: 11.5 }}
                      >
                        {server.description || server.target}
                      </Text>
                    </View>

                    <ToggleSwitch
                      value={server.enabled}
                      onValueChange={(next) => void applyUpdates({ [server.name]: next })}
                      accessibilityLabel={`Toggle ${server.name}`}
                      theme={theme}
                    />
                  </Pressable>
                ))}
              </View>
            </ScrollView>
          )}

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingTop: 6,
              borderTopWidth: 1,
              borderTopColor: colors.border,
            }}
          >
            <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: 11 }}>
              Applies to this session only
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open MCPsly settings"
              onPress={() => {
                onClose();
                client.openSettings("mcpsly");
              }}
              hitSlop={6}
            >
              <Text style={{ color: colors.accent, fontSize: 11.5, fontWeight: "600" }}>
                Settings
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function DraftMcpslyPillButton({
  client,
  draftKey,
  hints,
}: {
  client: PluginClientContext;
  draftKey: string;
  hints?: PillStyleHints;
}) {
  const cachedTheme = useCachedTheme();
  const colorScheme = useColorScheme();
  const [hovered, setHovered] = useState(false);
  const [open, setOpen] = useState(false);

  const theme = useMemo(
    () => resolveDraftTheme(cachedTheme, colorScheme, hints),
    [cachedTheme, colorScheme, hints],
  );
  const { colors } = theme;
  const active = hovered || open;
  const pillBg = active ? colors.surface2 : (hints?.backgroundColor ?? colors.surface1);
  const pillBorder = hints?.borderColor ?? colors.border;
  const labelColor = active ? colors.foreground : (hints?.textColor ?? colors.foregroundMuted);
  const fontSize = hints?.fontSize ?? 13;

  return (
    <>
      <Pressable
        testID="mcpsly-draft-pill"
        accessibilityRole="button"
        accessibilityLabel="MCPsly"
        onPress={() => setOpen(true)}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 32,
          paddingHorizontal: 12,
          paddingVertical: 4,
          borderRadius: 16,
          borderWidth: 1,
          borderColor: pillBorder,
          backgroundColor: pressed ? colors.surface2 : pillBg,
          maxWidth: 160,
        })}
      >
        <Icon name="Plug" size={14} color={labelColor} />
        <Text numberOfLines={1} style={{ fontSize, color: labelColor }}>
          MCPsly
        </Text>
      </Pressable>

      <DraftMcpslyModal
        visible={open}
        onClose={() => setOpen(false)}
        client={client}
        draftKey={draftKey}
        theme={theme}
      />
    </>
  );
}

function createDraftPillComponents(state: PatchedRuntimeState) {
  const { origJsx } = state;

  function DraftProvider(props: {
    serverId: string;
    workspaceId: string;
    hasImportPill: boolean;
    children: unknown;
  }) {
    const { serverId, workspaceId, hasImportPill, children } = props;
    const value = useMemo<DraftContextValue>(
      () => ({ serverId, workspaceId, hasImportPill }),
      [serverId, workspaceId, hasImportPill],
    );
    return origJsx(DraftCtx.Provider, { value, children });
  }

  function McpslyPluginTileWrapper(rawProps: Record<string, unknown>) {
    const { __mcpslyOrigType: OrigType, ...props } = rawProps;
    const iconUri = useSyncExternalStore(subscribeIcon, getIconSnapshot, getIconSnapshot);
    return origJsx(OrigType, iconUri ? { ...props, icon: iconUri } : props);
  }

  function DraftImportPillRow(rawProps: Record<string, unknown>) {
    const { __mcpslyOrigType: OrigType, ...props } = rawProps;
    const alreadyWrapped = useContext(InsideImportPillCtx);
    const draft = useContext(DraftCtx);
    const origEl = origJsx(OrigType, props);
    // React Native Pressable forwards testID + onPress to its inner View; wrap only the outermost one.
    if (alreadyWrapped) return origEl;

    const handler = pickHandler(state.handlers, draft?.serverId);
    if (!handler) return origEl;

    const draftKey = draft?.workspaceId || NEW_WORKSPACE_DRAFT_KEY;
    const hints = extractPillHints(props.style, props.children);
    const guardedOrig = origJsx(InsideImportPillCtx.Provider, {
      value: true,
      children: origEl,
    });
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        {guardedOrig as never}
        <DraftMcpslyPillButton client={handler.client} draftKey={draftKey} hints={hints} />
      </View>
    );
  }

  function DraftComposerWithPill(rawProps: Record<string, unknown>) {
    const { __mcpslyOrigType: OrigType, __mcpslyForceRow: forceRow, ...props } = rawProps;
    const alreadyWrapped = useContext(InsideDraftComposerCtx);
    const draft = useContext(DraftCtx);
    const origEl = origJsx(OrigType, props);
    if (alreadyWrapped) return origEl;

    const shouldRenderStandaloneRow =
      Boolean(forceRow) || Boolean(draft && !draft.hasImportPill);
    if (!shouldRenderStandaloneRow || props.isSubmitLoading === true) {
      return origEl;
    }

    const serverId =
      typeof props.serverId === "string" ? props.serverId : draft?.serverId;
    const handler = pickHandler(state.handlers, serverId);
    if (!handler) return origEl;

    const draftKey =
      (typeof props.workspaceId === "string" && props.workspaceId) ||
      draft?.workspaceId ||
      NEW_WORKSPACE_DRAFT_KEY;
    const guardedOrig = origJsx(InsideDraftComposerCtx.Provider, {
      value: true,
      children: origEl,
    });
    return (
      <>
        <View
          style={{
            width: "100%",
            paddingHorizontal: 16,
            paddingTop: 8,
            paddingBottom: 8,
            alignItems: "center",
          }}
        >
          <View
            style={{
              width: "100%",
              maxWidth: 768,
              flexDirection: "row",
              alignItems: "center",
            }}
          >
            <DraftMcpslyPillButton client={handler.client} draftKey={draftKey} />
          </View>
        </View>
        {guardedOrig as never}
      </>
    );
  }

  return { DraftProvider, McpslyPluginTileWrapper, DraftImportPillRow, DraftComposerWithPill };
}

/**
 * Adds the MCPsly pill above the composer on new draft conversations and the New Workspace screen
 * (before the first message is sent), where Paseo's addComposerPillItem does not mount yet.
 * Works across Desktop, Web, iOS, and Android. Returns a cleanup function or null if unpatchable.
 */
export function installDraftComposerPill(handler: DraftHandler): (() => void) | null {
  const runtime = resolveMutableJsxRuntime();
  if (!runtime) return null;

  let state = runtime[PATCH_STATE_KEY] as PatchedRuntimeState | undefined;
  if (!state) {
    const origJsx = runtime.jsx;
    const origJsxs = runtime.jsxs;
    state = {
      origJsx,
      origJsxs,
      handlers: new Set(),
    };
    const { DraftProvider, McpslyPluginTileWrapper, DraftImportPillRow, DraftComposerWithPill } =
      createDraftPillComponents(state);

    const wrapCall = (orig: JsxFn): JsxFn =>
      function mcpslyDraftJsx(
        type: unknown,
        props: Record<string, unknown>,
        key?: unknown,
      ): unknown {
        if (props && typeof props === "object" && state!.handlers.size > 0) {
          const resolvedKey = key !== undefined ? key : props.key;

          // 1. WorkspaceDraftComposer root (new conversation tab in a workspace).
          if (
            typeof props.draftId === "string" &&
            typeof props.tabId === "string" &&
            typeof props.serverId === "string" &&
            typeof props.workspaceId === "string" &&
            typeof props.onCreated === "function"
          ) {
            const inner = orig(type, props);
            return origJsx(
              DraftProvider,
              {
                serverId: props.serverId,
                workspaceId: props.workspaceId,
                hasImportPill: typeof props.onOpenImportSheet === "function",
                children: inner,
              },
              resolvedKey,
            );
          }

          // 2. ComposerImportPill button above a draft composer -> place MCPsly pill right beside it.
          if (
            props.testID === "composer-import-agent-pill" &&
            typeof props.onPress === "function" &&
            type !== DraftImportPillRow
          ) {
            return origJsx(
              DraftImportPillRow,
              { ...props, __mcpslyOrigType: type },
              resolvedKey,
            );
          }

          // 3. New Workspace chat composer (no Import session pill above it).
          if (
            props.submitButtonTestID === "workspace-create-submit" &&
            typeof props.serverId === "string" &&
            type !== DraftComposerWithPill
          ) {
            return origJsx(
              DraftComposerWithPill,
              { ...props, __mcpslyOrigType: type, __mcpslyForceRow: true },
              resolvedKey,
            );
          }

          // 4. Local PluginTile for MCPsly in Settings -> Plugins (replaces placeholder "M" with icon.png).
          if (
            type !== McpslyPluginTileWrapper &&
            typeof type === "function" &&
            isMcpslyLocalPluginTileProps(props)
          ) {
            return origJsx(
              McpslyPluginTileWrapper,
              { ...props, __mcpslyOrigType: type },
              resolvedKey,
            );
          }
        }
        return orig(type, props, key);
      };

    try {
      runtime.jsx = wrapCall(origJsx);
      runtime.jsxs = wrapCall(origJsxs);
      runtime[PATCH_STATE_KEY] = state;
    } catch {
      runtime.jsx = origJsx;
      runtime.jsxs = origJsxs;
      return null;
    }
  }

  state.handlers.add(handler);
  return () => {
    state!.handlers.delete(handler);
    if (state!.handlers.size === 0 && runtime[PATCH_STATE_KEY] === state) {
      runtime.jsx = state!.origJsx;
      runtime.jsxs = state!.origJsxs;
      delete runtime[PATCH_STATE_KEY];
    }
  };
}
