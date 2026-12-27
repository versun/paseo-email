import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import { Animated, Easing, Platform, Pressable, Text, View } from "react-native";
import {
  computeAnchoredDropdownLayout,
  describeProviderModelSummary,
  extractMetadataGenerationProviders,
  extractPreferredProviders,
  FALLBACK_THINKING_OPTIONS,
  getModeDisplayLabel,
  getModelDisplayLabel,
  getProviderDisplayLabel,
  getSelectableModels,
  normalizeAgentModelFields,
  resolveMetadataGenerationTarget,
  resolvePaseoPrimaryTarget,
  resolveProviderDefaultModel,
  supportsThinkingOption,
  type AnchoredDropdownLayout,
  type PreferredProviderSpec,
  type ProviderCatalogEntry,
  type ProviderModeOption,
  type RectMetrics,
} from "../shared/provider-models";
import { useEmailTranslation } from "./i18n";

const NO_ENTRIES: readonly ProviderCatalogEntry[] = [];
const NO_PREFERRED: readonly string[] = [];
const NO_METADATA_SPECS: readonly PreferredProviderSpec[] = [];
const NO_MODES: readonly ProviderModeOption[] = [];

export interface PaseoProviderCatalog {
  entries: readonly ProviderCatalogEntry[];
  preferredProviders: readonly string[];
  primaryTarget: ReturnType<typeof resolvePaseoPrimaryTarget>;
  fastTarget: ReturnType<typeof resolveMetadataGenerationTarget>;
  isLoading: boolean;
  isError: boolean;
}

export interface AgentModelPickerValue {
  provider: string;
  model: string;
  thinking: string;
  modeId?: string;
}

export interface OverlayHostHandle {
  dismiss(): void;
  hasOverlay(): boolean;
}

export interface InlineSelectOption {
  value: string;
  label: string;
}

interface OverlayEntry {
  id: string;
  node: ReactNode;
  onDismiss?: () => void;
}

interface OverlayPortalApi {
  setOverlay(id: string, node: ReactNode, onDismiss?: () => void): void;
  clearOverlay(id: string): void;
  measureHost(callback: (rect: RectMetrics | null) => void): void;
}

const OverlayPortalContext = createContext<OverlayPortalApi | null>(null);

/**
 * Modal-scoped overlay host. Render inside Modal.Content wrapping scrollable
 * content so anchored floating dropdown menus paint on the very top layer above
 * every form card, input, and scroll view on both desktop and mobile.
 */
export const OverlayHost = forwardRef<OverlayHostHandle, { children: ReactNode }>(
  function OverlayHost({ children }, ref) {
    const hostRef = useRef<ComponentRef<typeof View> | null>(null);
    const [overlay, setOverlayState] = useState<OverlayEntry | null>(null);
    const overlayRef = useRef<OverlayEntry | null>(null);
    overlayRef.current = overlay;

    const setOverlay = useCallback((id: string, node: ReactNode, onDismiss?: () => void) => {
      setOverlayState({ id, node, onDismiss });
    }, []);

    const clearOverlay = useCallback((id: string) => {
      setOverlayState((current) => (current?.id === id ? null : current));
    }, []);

    const measureHost = useCallback((callback: (rect: RectMetrics | null) => void) => {
      const node = hostRef.current;
      if (!node || typeof node.measureInWindow !== "function") {
        callback(null);
        return;
      }
      node.measureInWindow((x, y, width, height) => {
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          callback(null);
          return;
        }
        callback({ x, y, width, height });
      });
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        dismiss() {
          const current = overlayRef.current;
          if (!current) return;
          setOverlayState(null);
          current.onDismiss?.();
        },
        hasOverlay() {
          return overlayRef.current !== null;
        },
      }),
      [],
    );

    const api = useMemo<OverlayPortalApi>(
      () => ({ setOverlay, clearOverlay, measureHost }),
      [setOverlay, clearOverlay, measureHost],
    );

    return (
      <OverlayPortalContext.Provider value={api}>
        <View
          ref={hostRef}
          collapsable={false}
          style={{ flex: 1, minHeight: 0, width: "100%", position: "relative" }}
        >
          {children}
          {overlay ? (
            <View
              pointerEvents="box-none"
              style={{
                position: "absolute",
                top: 0,
                right: 0,
                bottom: 0,
                left: 0,
                zIndex: 1000,
                elevation: 24,
              }}
            >
              {overlay.node}
            </View>
          ) : null}
        </View>
      </OverlayPortalContext.Provider>
    );
  },
);

function useOverlayPortal(): OverlayPortalApi | null {
  return useContext(OverlayPortalContext);
}

function AnchoredDropdownMenu({
  layout,
  value,
  options,
  cancelLabel,
  onSelect,
  onClose,
  theme,
  compact = false,
}: {
  layout: AnchoredDropdownLayout;
  value: string;
  options: readonly InlineSelectOption[];
  cancelLabel: string;
  onSelect: (nextValue: string) => void;
  onClose: () => void;
  theme: PluginTheme;
  compact?: boolean;
}) {
  const anim = useRef(new Animated.Value(0)).current;
  const useNativeDriver = Platform.OS !== "web";

  useEffect(() => {
    anim.setValue(0);
    Animated.timing(anim, {
      toValue: 1,
      duration: 150,
      easing: Easing.out(Easing.cubic),
      useNativeDriver,
    }).start();
  }, [anim, layout.direction, layout.top, layout.bottom, useNativeDriver]);

  const translateY = anim.interpolate({
    inputRange: [0, 1],
    outputRange: [layout.direction === "up" ? 6 : -6, 0],
  });

  const scale = anim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.98, 1],
  });

  return (
    <View style={{ flex: 1, position: "relative" }}>
      {/* Transparent outside-click catcher (no dark backdrop scrim) */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={cancelLabel}
        onPress={onClose}
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
        }}
      />

      <Animated.View
        style={{
          position: "absolute",
          left: layout.left,
          width: layout.width,
          ...(layout.top !== undefined ? { top: layout.top } : {}),
          ...(layout.bottom !== undefined ? { bottom: layout.bottom } : {}),
          maxHeight: layout.maxHeight,
          borderRadius: 9,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
          padding: 4,
          overflow: "hidden",
          shadowColor: "black",
          shadowOpacity: 0.3,
          shadowRadius: 16,
          shadowOffset: { width: 0, height: layout.direction === "up" ? -4 : 6 },
          elevation: 14,
          opacity: anim,
          transform: [{ translateY }, { scale }],
        }}
      >
        <ScrollView
          style={{ flexShrink: 1 }}
          contentContainerStyle={{ gap: 2 }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          {options.map((opt) => {
            const selected = opt.value === value;
            return (
              <Pressable
                key={opt.value || "__default__"}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => onSelect(opt.value)}
                style={({ pressed }) => ({
                  position: "relative",
                  overflow: "hidden",
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  borderRadius: 6,
                  backgroundColor: !selected && pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                {selected ? (
                  <View
                    pointerEvents="none"
                    style={{
                      position: "absolute",
                      top: 0,
                      right: 0,
                      bottom: 0,
                      left: 0,
                      backgroundColor: theme.colors.accent,
                      opacity: 0.14,
                    }}
                  />
                ) : null}
                <Text
                  numberOfLines={2}
                  style={{
                    flex: 1,
                    color: selected ? theme.colors.accent : theme.colors.foreground,
                    fontSize: compact ? 12 : 13,
                    fontWeight: selected ? "600" : "400",
                  }}
                >
                  {opt.label}
                </Text>
                {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
              </Pressable>
            );
          })}
        </ScrollView>
      </Animated.View>
    </View>
  );
}

export function InlineSelect({
  label,
  inlineLabel,
  value,
  options,
  expanded,
  cancelLabel,
  onToggle,
  onClose,
  onValueChange,
  theme,
  compact = false,
}: {
  label?: string;
  inlineLabel?: string;
  value: string;
  options: readonly InlineSelectOption[];
  expanded: boolean;
  cancelLabel: string;
  onToggle: () => void;
  onClose: () => void;
  onValueChange: (nextValue: string) => void;
  theme: PluginTheme;
  compact?: boolean;
}) {
  const overlayId = useId();
  const portal = useOverlayPortal();
  const triggerRef = useRef<ComponentRef<typeof View> | null>(null);
  const wasOpenRef = useRef(false);
  const [anchorLayout, setAnchorLayout] = useState<AnchoredDropdownLayout | null>(null);

  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleClose = useCallback(() => {
    onCloseRef.current();
  }, []);

  const handleSelect = useCallback((nextValue: string) => {
    onValueChangeRef.current(nextValue);
  }, []);

  const title = label ?? inlineLabel ?? "";

  // Measure trigger & OverlayHost coordinates when opening to anchor the floating dropdown.
  useLayoutEffect(() => {
    if (!portal || !expanded) {
      setAnchorLayout(null);
      return;
    }
    let cancelled = false;
    const triggerNode = triggerRef.current;
    if (!triggerNode || typeof triggerNode.measureInWindow !== "function") {
      setAnchorLayout(null);
      return;
    }
    portal.measureHost((hostRect) => {
      if (cancelled || !hostRect) return;
      triggerNode.measureInWindow((x, y, width, height) => {
        if (cancelled) return;
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          return;
        }
        setAnchorLayout(
          computeAnchoredDropdownLayout({
            host: hostRect,
            trigger: { x, y, width, height },
            optionCount: options.length,
          }),
        );
      });
    });
    return () => {
      cancelled = true;
    };
  }, [portal, expanded, options.length]);

  // Publish anchored dropdown into OverlayHost once measured.
  useLayoutEffect(() => {
    if (!portal) return;
    if (!expanded || !anchorLayout) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        portal.clearOverlay(overlayId);
      }
      return;
    }
    wasOpenRef.current = true;
    portal.setOverlay(
      overlayId,
      <AnchoredDropdownMenu
        layout={anchorLayout}
        value={value}
        options={options}
        cancelLabel={cancelLabel}
        onSelect={handleSelect}
        onClose={handleClose}
        theme={theme}
        compact={compact}
      />,
      handleClose,
    );
  }, [
    portal,
    overlayId,
    expanded,
    anchorLayout,
    value,
    options,
    cancelLabel,
    handleSelect,
    handleClose,
    theme,
    compact,
  ]);

  useLayoutEffect(() => {
    return () => {
      if (portal && wasOpenRef.current) {
        wasOpenRef.current = false;
        portal.clearOverlay(overlayId);
      }
    };
  }, [portal, overlayId]);

  const selectedOption =
    options.find((opt) => opt.value === value) ?? (!value ? options[0] : undefined);

  const renderFallbackOptions = () => (
    <View style={{ gap: 2 }}>
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <Pressable
            key={opt.value || "__default__"}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => onValueChange(opt.value)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderRadius: 6,
              backgroundColor: selected || pressed ? theme.colors.surface1 : "transparent",
            })}
          >
            <Text
              style={{
                flex: 1,
                color: selected ? theme.colors.accent : theme.colors.foreground,
                fontSize: compact ? 12 : 13,
                fontWeight: selected ? "600" : "400",
              }}
            >
              {opt.label}
            </Text>
            {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
          </Pressable>
        );
      })}
    </View>
  );

  return (
    <View>
      {label ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginBottom: 4 }}>
          {label}
        </Text>
      ) : null}
      <View ref={triggerRef} collapsable={false}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={title}
          accessibilityState={{ expanded }}
          onPress={onToggle}
          style={{
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: expanded ? theme.colors.accent : theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: compact ? 10 : 12,
            paddingVertical: compact ? 7 : 9,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          {inlineLabel ? (
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: "500",
                minWidth: 54,
                flexShrink: 0,
              }}
            >
              {inlineLabel}
            </Text>
          ) : null}
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              flex: 1,
              minWidth: 0,
              color: theme.colors.foreground,
              fontSize: compact ? 12 : 13,
            }}
          >
            {selectedOption?.label ?? value}
          </Text>
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={compact ? 13 : 14}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>
      </View>

      {/* Fallback only when rendered outside an OverlayHost */}
      {!portal && expanded ? (
        <View
          style={{
            marginTop: 4,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
            padding: 4,
            overflow: "hidden",
          }}
        >
          {options.length > 6 ? (
            <ScrollView nestedScrollEnabled style={{ maxHeight: 220 }}>
              {renderFallbackOptions()}
            </ScrollView>
          ) : (
            renderFallbackOptions()
          )}
        </View>
      ) : null}
    </View>
  );
}

export function usePaseoProviderCatalog(hostId = "default", enabled = true): PaseoProviderCatalog {
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ["email", "paseo-providers", hostId] as const, [hostId]);

  const query = useQuery({
    queryKey,
    enabled,
    staleTime: 60_000,
    queryFn: async () => {
      const [snapshot, configResult] = await Promise.all([
        paseo.providers.snapshot(),
        typeof paseo.config?.get === "function"
          ? paseo.config.get().catch(() => null)
          : Promise.resolve(null),
      ]);
      return {
        entries: (snapshot.entries as readonly ProviderCatalogEntry[] | undefined) ?? [],
        preferredProviders: extractPreferredProviders(configResult),
        metadataGenerationProviders: extractMetadataGenerationProviders(configResult),
      };
    },
  });

  useEffect(() => {
    if (!enabled || typeof paseo.providers?.subscribe !== "function") return;
    return paseo.providers.subscribe((update) => {
      const payload = update as
        | { cwd?: string; entries?: readonly ProviderCatalogEntry[] }
        | null
        | undefined;
      if (payload?.cwd !== undefined) return;
      if (Array.isArray(payload?.entries) && queryClient.getQueryData(queryKey)) {
        queryClient.setQueryData(
          queryKey,
          (
            prev:
              | {
                  entries: readonly ProviderCatalogEntry[];
                  preferredProviders: readonly string[];
                  metadataGenerationProviders: readonly PreferredProviderSpec[];
                }
              | undefined,
          ) => (prev ? { ...prev, entries: payload.entries! } : prev),
        );
      } else {
        void queryClient.invalidateQueries({ queryKey });
      }
    });
  }, [enabled, queryKey, paseo, queryClient]);

  const entries = query.data?.entries ?? NO_ENTRIES;
  const preferredProviders = query.data?.preferredProviders ?? NO_PREFERRED;
  const metadataGenerationProviders =
    query.data?.metadataGenerationProviders ?? NO_METADATA_SPECS;
  const primaryTarget = useMemo(
    () => resolvePaseoPrimaryTarget(entries, preferredProviders),
    [entries, preferredProviders],
  );
  const fastTarget = useMemo(
    () => resolveMetadataGenerationTarget(entries, metadataGenerationProviders),
    [entries, metadataGenerationProviders],
  );

  return {
    entries,
    preferredProviders,
    primaryTarget,
    fastTarget,
    isLoading: query.isLoading,
    isError: query.isError,
  };
}

export function AgentModelPicker({
  hostId = "default",
  open = true,
  provider,
  model,
  thinking,
  modeId,
  defaultProviderModel = "",
  preferFastAuto = false,
  disabled = false,
  onChange,
  theme,
  compact = true,
}: {
  hostId?: string;
  open?: boolean;
  provider: string;
  model: string;
  thinking: string;
  modeId?: string;
  defaultProviderModel?: string;
  preferFastAuto?: boolean;
  disabled?: boolean;
  onChange: (next: AgentModelPickerValue) => void;
  theme: PluginTheme;
  compact?: boolean;
}) {
  const { t } = useEmailTranslation();
  const paseo = usePaseo();
  const catalog = usePaseoProviderCatalog(hostId, open);
  const showModePicker = modeId !== undefined;
  const enabledEntries = useMemo(
    () => catalog.entries.filter((e) => e.enabled !== false),
    [catalog.entries],
  );

  const normalized = useMemo(() => normalizeAgentModelFields(provider, model), [provider, model]);
  const trimmedProvider = normalized.provider ?? "";
  const trimmedModel = normalized.model ?? "";
  const trimmedThinking = thinking.trim();
  const trimmedModeId = (modeId ?? "").trim();

  const globalDefault = useMemo(
    () => normalizeAgentModelFields(defaultProviderModel),
    [defaultProviderModel],
  );
  const hasGlobalDefault = Boolean(globalDefault.provider);

  const autoTarget = preferFastAuto
    ? (catalog.fastTarget ?? catalog.primaryTarget)
    : catalog.primaryTarget;
  const effectiveProviderId =
    trimmedProvider || globalDefault.provider || autoTarget?.provider || "";
  const effectiveEntry = useMemo(
    () => catalog.entries.find((e) => e.provider === effectiveProviderId) ?? null,
    [catalog.entries, effectiveProviderId],
  );

  const snapshotModes = effectiveEntry?.modes;
  const hasSnapshotModes = Boolean(snapshotModes && snapshotModes.length > 0);
  const shouldFetchModesFallback =
    showModePicker &&
    open &&
    Boolean(effectiveProviderId) &&
    !hasSnapshotModes &&
    typeof paseo.providers?.listModes === "function";
  const modesFallbackQuery = useQuery({
    queryKey: ["email", "paseo-provider-modes", hostId, effectiveProviderId] as const,
    enabled: shouldFetchModesFallback,
    staleTime: 60_000,
    queryFn: async () => {
      const res = await paseo.providers.listModes(effectiveProviderId);
      return (res?.modes as readonly ProviderModeOption[] | undefined) ?? [];
    },
  });
  const effectiveModes = hasSnapshotModes
    ? snapshotModes!
    : (modesFallbackQuery.data ?? snapshotModes ?? NO_MODES);
  const modesKnown =
    hasSnapshotModes ||
    (shouldFetchModesFallback
      ? modesFallbackQuery.data !== undefined || modesFallbackQuery.isError
      : snapshotModes !== undefined);
  const providerDefaultMode = useMemo(() => {
    const defId = effectiveEntry?.defaultModeId?.trim();
    return defId ? effectiveModes.find((m) => m.id === defId) ?? null : null;
  }, [effectiveEntry?.defaultModeId, effectiveModes]);

  const selectableModels = useMemo(() => getSelectableModels(effectiveEntry), [effectiveEntry]);
  const providerDefaultModel = useMemo(
    () => resolveProviderDefaultModel(effectiveEntry?.models),
    [effectiveEntry],
  );

  const inheritsGlobalModel =
    !trimmedProvider && hasGlobalDefault && Boolean(globalDefault.model);
  const inheritsFastAutoModel =
    !trimmedProvider && !hasGlobalDefault && preferFastAuto && Boolean(catalog.fastTarget);
  const inheritedModelId = inheritsGlobalModel
    ? globalDefault.model!
    : inheritsFastAutoModel
      ? catalog.fastTarget!.modelId
      : providerDefaultModel?.id || "";
  const inheritedModelObj = useMemo(
    () =>
      inheritsFastAutoModel
        ? catalog.fastTarget!.model
        : inheritedModelId
          ? selectableModels.find((m) => m.id === inheritedModelId) ?? null
          : providerDefaultModel,
    [
      inheritsFastAutoModel,
      catalog.fastTarget,
      selectableModels,
      inheritedModelId,
      providerDefaultModel,
    ],
  );
  const activeModelObj = useMemo(
    () =>
      trimmedModel
        ? selectableModels.find((m) => m.id === trimmedModel) ?? null
        : inheritedModelObj,
    [selectableModels, trimmedModel, inheritedModelObj],
  );

  const providerOptions = useMemo(() => {
    const defaultLabel = hasGlobalDefault
      ? t("modelPicker.followGlobal", {
          summary: describeProviderModelSummary(defaultProviderModel, catalog.entries),
        })
      : preferFastAuto
        ? catalog.fastTarget
          ? t("modelPicker.autoFastWithTarget", {
              provider: catalog.fastTarget.providerLabel,
              model: catalog.fastTarget.modelLabel,
            })
          : catalog.primaryTarget
            ? t("modelPicker.autoPrimaryWithTarget", {
                provider: catalog.primaryTarget.providerLabel,
                model: catalog.primaryTarget.modelLabel,
              })
            : t("modelPicker.autoFast")
        : catalog.primaryTarget
          ? t("modelPicker.autoPrimaryWithTarget", {
              provider: catalog.primaryTarget.providerLabel,
              model: catalog.primaryTarget.modelLabel,
            })
          : t("modelPicker.autoPrimary");

    const opts: InlineSelectOption[] = [
      { label: defaultLabel, value: "" },
      ...enabledEntries.map((entry) => ({
        value: entry.provider,
        label:
          getProviderDisplayLabel(entry) +
          (entry.status && entry.status !== "ready" ? ` (${entry.status})` : ""),
      })),
    ];
    if (trimmedProvider && !opts.some((o) => o.value === trimmedProvider)) {
      opts.push({
        value: trimmedProvider,
        label: t("modelPicker.unavailable", { name: trimmedProvider }),
      });
    }
    return opts;
  }, [
    hasGlobalDefault,
    defaultProviderModel,
    preferFastAuto,
    catalog.entries,
    catalog.fastTarget,
    catalog.primaryTarget,
    enabledEntries,
    trimmedProvider,
    t,
  ]);

  const modelOptions = useMemo(() => {
    const defaultLabel = !trimmedProvider
      ? hasGlobalDefault
        ? inheritedModelObj
          ? t("modelPicker.followDefaultWithName", { model: getModelDisplayLabel(inheritedModelObj) })
          : inheritedModelId
            ? t("modelPicker.followDefaultWithName", { model: inheritedModelId })
            : t("modelPicker.followDefault")
        : preferFastAuto && catalog.fastTarget
          ? t("modelPicker.followFastModelWithName", { model: catalog.fastTarget.modelLabel })
          : catalog.primaryTarget
            ? t("modelPicker.followPrimaryModelWithName", { model: catalog.primaryTarget.modelLabel })
            : preferFastAuto
              ? t("modelPicker.followFastModel")
              : t("modelPicker.followPrimaryModel")
      : providerDefaultModel
        ? t("modelPicker.followProviderDefaultWithName", {
            model: getModelDisplayLabel(providerDefaultModel),
          })
        : t("modelPicker.followProviderDefault");

    const labelCounts = new Map<string, number>();
    for (const m of selectableModels) {
      const lbl = getModelDisplayLabel(m);
      labelCounts.set(lbl, (labelCounts.get(lbl) ?? 0) + 1);
    }
    const opts: InlineSelectOption[] = [
      { label: defaultLabel, value: "" },
      ...selectableModels.map((m) => {
        const base = getModelDisplayLabel(m);
        const disambiguated = (labelCounts.get(base) ?? 0) > 1 ? `${base} (${m.id})` : base;
        return {
          value: m.id,
          label: m.isDefault
            ? t("modelPicker.modelDefaultSuffix", { label: disambiguated })
            : disambiguated,
        };
      }),
    ];
    if (trimmedModel && !opts.some((o) => o.value === trimmedModel)) {
      opts.push({
        value: trimmedModel,
        label: t("modelPicker.unavailable", { name: trimmedModel }),
      });
    }
    return opts;
  }, [
    trimmedProvider,
    trimmedModel,
    hasGlobalDefault,
    preferFastAuto,
    catalog.fastTarget,
    catalog.primaryTarget,
    providerDefaultModel,
    inheritedModelObj,
    inheritedModelId,
    selectableModels,
    t,
  ]);

  const thinkingOptionsList = useMemo(() => {
    const rawOptions = activeModelObj
      ? activeModelObj.thinkingOptions ?? []
      : catalog.entries.length > 0
        ? []
        : FALLBACK_THINKING_OPTIONS;
    const defaultLabel = preferFastAuto
      ? t("modelPicker.autoFastThinking")
      : activeModelObj?.defaultThinkingOptionId
        ? t("modelPicker.followModelDefaultThinking", {
            thinking: activeModelObj.defaultThinkingOptionId,
          })
        : t("modelPicker.followModelDefault");
    const opts: InlineSelectOption[] = [
      { label: defaultLabel, value: "" },
      ...rawOptions.map((o) => ({ value: o.id, label: o.label })),
    ];
    if (trimmedThinking && !opts.some((o) => o.value === trimmedThinking)) {
      opts.push({ value: trimmedThinking, label: trimmedThinking });
    }
    return opts;
  }, [activeModelObj, catalog.entries.length, preferFastAuto, trimmedThinking, t]);

  const modeOptions = useMemo(() => {
    const defaultLabel = providerDefaultMode
      ? t("modelPicker.followProviderDefaultModeWithName", {
          mode: getModeDisplayLabel(providerDefaultMode),
        })
      : modesKnown && effectiveModes.length === 0
        ? t("modelPicker.followProviderDefaultModeNone")
        : t("modelPicker.followProviderDefaultMode");

    const labelCounts = new Map<string, number>();
    for (const m of effectiveModes) {
      const lbl = getModeDisplayLabel(m);
      labelCounts.set(lbl, (labelCounts.get(lbl) ?? 0) + 1);
    }
    const opts: InlineSelectOption[] = [
      { label: defaultLabel, value: "" },
      ...effectiveModes.map((m) => {
        const base = getModeDisplayLabel(m);
        const disambiguated = (labelCounts.get(base) ?? 0) > 1 ? `${base} (${m.id})` : base;
        return { value: m.id, label: disambiguated };
      }),
    ];
    if (trimmedModeId && !opts.some((o) => o.value === trimmedModeId)) {
      opts.push({
        value: trimmedModeId,
        label: t("modelPicker.unavailable", { name: trimmedModeId }),
      });
    }
    return opts;
  }, [providerDefaultMode, modesKnown, effectiveModes, trimmedModeId, t]);

  const [openField, setOpenField] = useState<"provider" | "model" | "thinking" | "mode" | null>(
    null,
  );
  useEffect(() => {
    if (!open || disabled) setOpenField(null);
  }, [open, disabled]);

  const labelProps = (
    key:
      | "modelPicker.providerLabel"
      | "modelPicker.modelLabel"
      | "modelPicker.thinkingLabel"
      | "modelPicker.modeLabel",
  ) => (compact ? { inlineLabel: t(key) } : { label: t(key) });

  const emitChange = (next: AgentModelPickerValue) => {
    if (disabled) return;
    onChange(showModePicker ? { ...next, modeId: next.modeId ?? trimmedModeId } : next);
  };

  const closePicker = useCallback(() => setOpenField(null), []);
  const toggleField = (field: "provider" | "model" | "thinking" | "mode") => {
    if (disabled) return;
    setOpenField((c) => (c === field ? null : field));
  };
  const cancelLabel = t("app.cancel");

  return (
    <View style={{ gap: compact ? 8 : 10, opacity: disabled ? 0.6 : 1 }}>
      <InlineSelect
        {...labelProps("modelPicker.providerLabel")}
        compact={compact}
        value={trimmedProvider}
        options={providerOptions}
        expanded={openField === "provider"}
        cancelLabel={cancelLabel}
        onToggle={() => toggleField("provider")}
        onClose={closePicker}
        onValueChange={(nextProvider) => {
          setOpenField(null);
          emitChange({ provider: nextProvider, model: "", thinking: "", modeId: "" });
        }}
        theme={theme}
      />

      <InlineSelect
        {...labelProps("modelPicker.modelLabel")}
        compact={compact}
        value={trimmedModel}
        options={modelOptions}
        expanded={openField === "model"}
        cancelLabel={cancelLabel}
        onToggle={() => toggleField("model")}
        onClose={closePicker}
        onValueChange={(nextModel) => {
          setOpenField(null);
          const nextProvider =
            nextModel && !trimmedProvider && effectiveProviderId
              ? effectiveProviderId
              : trimmedProvider;
          const targetModelObj = nextModel
            ? selectableModels.find((m) => m.id === nextModel) ?? null
            : inheritedModelObj;
          const keepThinking =
            !trimmedThinking ||
            !targetModelObj ||
            supportsThinkingOption(targetModelObj, trimmedThinking);
          emitChange({
            provider: nextProvider,
            model: nextModel,
            thinking: keepThinking ? trimmedThinking : "",
          });
        }}
        theme={theme}
      />

      {thinkingOptionsList.length > 1 || Boolean(trimmedThinking) ? (
        <InlineSelect
          {...labelProps("modelPicker.thinkingLabel")}
          compact={compact}
          value={trimmedThinking}
          options={thinkingOptionsList}
          expanded={openField === "thinking"}
          cancelLabel={cancelLabel}
          onToggle={() => toggleField("thinking")}
          onClose={closePicker}
          onValueChange={(nextThinking) => {
            setOpenField(null);
            emitChange({
              provider: trimmedProvider,
              model: trimmedModel,
              thinking: nextThinking,
            });
          }}
          theme={theme}
        />
      ) : null}

      {showModePicker ? (
        <InlineSelect
          {...labelProps("modelPicker.modeLabel")}
          compact={compact}
          value={trimmedModeId}
          options={modeOptions}
          expanded={openField === "mode"}
          cancelLabel={cancelLabel}
          onToggle={() => toggleField("mode")}
          onClose={closePicker}
          onValueChange={(nextModeId) => {
            setOpenField(null);
            emitChange({
              provider: trimmedProvider,
              model: trimmedModel,
              thinking: trimmedThinking,
              modeId: nextModeId,
            });
          }}
          theme={theme}
        />
      ) : null}

      {catalog.isLoading ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("modelPicker.loading")}
        </Text>
      ) : catalog.isError ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
          {t("modelPicker.loadError")}
        </Text>
      ) : null}
    </View>
  );
}
