export interface ProviderThinkingOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

export interface ProviderModeOption {
  id: string;
  label: string;
  description?: string;
  isUnattended?: boolean;
}

export interface ProviderModelOption {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  thinkingOptions?: readonly ProviderThinkingOption[];
  defaultThinkingOptionId?: string;
}

export interface ProviderCatalogEntry {
  provider: string;
  label?: string;
  status?: string;
  enabled?: boolean;
  launchWrap?: boolean;
  models?: readonly ProviderModelOption[];
  modes?: readonly ProviderModeOption[];
  defaultModeId?: string | null;
}

export interface ResolvedModelTarget {
  provider: string;
  providerLabel: string;
  model: ProviderModelOption;
  modelId: string;
  modelLabel: string;
}

export interface PreferredProviderSpec {
  provider: string;
  model?: string;
  thinkingOptionId?: string;
}

export interface ResolvedFastModelTarget extends ResolvedModelTarget {
  preferredThinkingOptionId?: string;
}

export interface NormalizedAgentModelFields {
  provider?: string;
  model?: string;
}

export interface RuleModelSelection {
  provider: string;
  model: string;
  thinkingOptionId: string;
}

export const FALLBACK_THINKING_OPTIONS: readonly ProviderThinkingOption[] = [
  { id: "off", label: "Off" },
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "XHigh" },
  { id: "max", label: "Max" },
];

export function extractMetadataGenerationProviders(
  daemonConfig:
    | {
        config?: {
          metadataGeneration?: {
            providers?: ReadonlyArray<{
              provider?: string | null;
              model?: string | null;
              thinkingOptionId?: string | null;
            }>;
          };
        };
      }
    | null
    | undefined,
): PreferredProviderSpec[] {
  const result: PreferredProviderSpec[] = [];
  for (const entry of daemonConfig?.config?.metadataGeneration?.providers ?? []) {
    const normalized = normalizeAgentModelFields(
      entry.provider ?? undefined,
      entry.model ?? undefined,
    );
    if (!normalized.provider) continue;
    const thinkingOptionId = entry.thinkingOptionId?.trim() || undefined;
    result.push({
      provider: normalized.provider,
      ...(normalized.model ? { model: normalized.model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    });
  }
  return result;
}

export const extractPreferredProviders = (
  daemonConfig:
    | { config?: { metadataGeneration?: { providers?: ReadonlyArray<{ provider?: string | null }> } } }
    | null
    | undefined,
): string[] =>
  daemonConfig?.config?.metadataGeneration?.providers
    ?.map((e) => e.provider?.trim())
    .filter((p): p is string => Boolean(p)) ?? [];

export function normalizeAgentModelFields(
  rawProvider?: string,
  rawModel?: string,
): NormalizedAgentModelFields {
  let provider = rawProvider?.trim() || undefined;
  let model = rawModel?.trim() || undefined;
  if (provider) {
    const slashIdx = provider.indexOf("/");
    if (slashIdx > 0) {
      const embedded = provider.slice(slashIdx + 1).trim();
      provider = provider.slice(0, slashIdx).trim() || undefined;
      if (!model && embedded) model = embedded;
    }
  }
  if (provider && model?.startsWith(`${provider}/`)) {
    model = model.slice(provider.length + 1).trim() || undefined;
  }
  return { provider, model };
}

export function parseRuleModelSelection(
  rule:
    | {
        agentProvider?: string;
        agentModel?: string;
        providerModel?: string;
        thinkingOptionId?: string;
      }
    | null
    | undefined,
): RuleModelSelection {
  if (!rule) {
    return { provider: "", model: "", thinkingOptionId: "" };
  }
  const hasExplicitStructured = Boolean(rule.agentProvider?.trim() || rule.agentModel?.trim());
  const normalized = hasExplicitStructured
    ? normalizeAgentModelFields(rule.agentProvider, rule.agentModel)
    : normalizeAgentModelFields(rule.providerModel);
  return {
    provider: normalized.provider ?? "",
    model: normalized.model ?? "",
    thinkingOptionId: rule.thinkingOptionId?.trim() ?? "",
  };
}

export const supportsThinkingOption = (
  model: Pick<ProviderModelOption, "thinkingOptions"> | null | undefined,
  thinkingId: string,
): boolean =>
  Boolean(
    thinkingId.trim() &&
      model &&
      (model.thinkingOptions ?? []).some((o) => o.id === thinkingId.trim()),
  );

export const supportsModeOption = (
  modes: readonly ProviderModeOption[] | null | undefined,
  modeId: string,
): boolean => Boolean(modeId.trim() && modes && modes.some((m) => m.id === modeId.trim()));

export const getSelectableModels = (
  entry: Pick<ProviderCatalogEntry, "models"> | null | undefined,
): readonly ProviderModelOption[] =>
  (entry?.models ?? []).filter((m) => m.isSelectable !== false);

export function resolveProviderDefaultModel(
  models: readonly ProviderModelOption[] | null | undefined,
): ProviderModelOption | null {
  const selectable = getSelectableModels({ models: models ?? undefined });
  return selectable.find((m) => m.isDefault === true) ?? selectable[0] ?? null;
}

export const getProviderDisplayLabel = (
  entry: Pick<ProviderCatalogEntry, "provider" | "label"> | null | undefined,
  fallback = "",
): string => entry?.label?.trim() || entry?.provider || fallback;

export const getModelDisplayLabel = (
  model: Pick<ProviderModelOption, "id" | "label"> | null | undefined,
  fallback = "",
): string => model?.label?.trim() || model?.id || fallback;

export const getModeDisplayLabel = (
  mode: Pick<ProviderModeOption, "id" | "label"> | null | undefined,
  fallback = "",
): string => mode?.label?.trim() || mode?.id || fallback;

export function resolvePaseoPrimaryTarget(
  entries: readonly ProviderCatalogEntry[],
  preferredProviders?: readonly string[],
): ResolvedModelTarget | null {
  const enabled = entries.filter((e) => e.enabled !== false);
  const ready = enabled.filter(
    (e) => (e.status === undefined || e.status === "ready") && getSelectableModels(e).length > 0,
  );
  const pool =
    ready.length > 0 ? ready : enabled.filter((e) => getSelectableModels(e).length > 0);
  if (pool.length === 0) return null;

  const pick = (entry: ProviderCatalogEntry): ResolvedModelTarget | null => {
    const model = resolveProviderDefaultModel(entry.models);
    return model
      ? {
          provider: entry.provider,
          providerLabel: getProviderDisplayLabel(entry),
          model,
          modelId: model.id,
          modelLabel: getModelDisplayLabel(model),
        }
      : null;
  };

  for (const rawPref of preferredProviders ?? []) {
    const found = rawPref.trim() ? pool.find((e) => e.provider === rawPref.trim()) : undefined;
    const resolved = found ? pick(found) : null;
    if (resolved) return resolved;
  }

  return pick(
    pool.find((e) => getSelectableModels(e).some((m) => m.isDefault === true)) ?? pool[0]!,
  );
}

export function resolveMetadataGenerationTarget(
  entries: readonly ProviderCatalogEntry[],
  specs: readonly PreferredProviderSpec[],
): ResolvedFastModelTarget | null {
  const enabled = entries.filter((e) => e.enabled !== false);
  const ready = enabled.filter(
    (e) => (e.status === undefined || e.status === "ready") && (e.models?.length ?? 0) > 0,
  );
  const pool = ready.length > 0 ? ready : enabled.filter((e) => (e.models?.length ?? 0) > 0);
  if (pool.length === 0) return null;

  for (const spec of specs) {
    if (!spec.model) continue;
    const entry = pool.find((e) => e.provider === spec.provider);
    if (!entry) continue;
    const modelObj =
      getSelectableModels(entry).find((m) => m.id === spec.model) ??
      entry.models?.find((m) => m.id === spec.model) ??
      null;
    if (!modelObj) continue;
    return {
      provider: entry.provider,
      providerLabel: getProviderDisplayLabel(entry),
      model: modelObj,
      modelId: modelObj.id,
      modelLabel: getModelDisplayLabel(modelObj),
      ...(spec.thinkingOptionId ? { preferredThinkingOptionId: spec.thinkingOptionId } : {}),
    };
  }
  return null;
}

export function formatProviderSpec(provider: string, model: string): string {
  const p = provider.trim();
  const m = model.trim();
  if (!p) throw new Error("Agent provider cannot be empty.");
  if (!m) throw new Error(`Provider "${p}" has no model specified.`);
  return m.startsWith(`${p}/`) ? m : `${p}/${m}`;
}

export function describeProviderModelSummary(
  rawProviderModel: string,
  entries: readonly ProviderCatalogEntry[] = [],
): string {
  const { provider, model } = normalizeAgentModelFields(rawProviderModel);
  if (!provider) return rawProviderModel.trim();
  const entry = entries.find((e) => e.provider === provider);
  const providerLabel = getProviderDisplayLabel(entry, provider);
  const modelObj = model
    ? getSelectableModels(entry).find((m) => m.id === model) ??
      entry?.models?.find((m) => m.id === model) ??
      null
    : resolveProviderDefaultModel(entry?.models);
  const modelLabel = modelObj ? getModelDisplayLabel(modelObj) : model ?? "";
  return modelLabel ? `${providerLabel} · ${modelLabel}` : providerLabel;
}

export interface RectMetrics {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AnchoredDropdownLayout {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  direction: "down" | "up";
}

export function computeAnchoredDropdownLayout(params: {
  host: RectMetrics;
  trigger: RectMetrics;
  optionCount: number;
  gap?: number;
  edgePadding?: number;
  maxMenuHeight?: number;
  estimatedRowHeight?: number;
}): AnchoredDropdownLayout {
  const {
    host,
    trigger,
    optionCount,
    gap = 4,
    edgePadding = 8,
    maxMenuHeight = 220,
    estimatedRowHeight = 36,
  } = params;

  const menuChrome = 10;
  const estimatedHeight = Math.min(
    maxMenuHeight,
    Math.max(44, optionCount * estimatedRowHeight + menuChrome),
  );
  const spaceBelow = Math.max(0, host.y + host.height - (trigger.y + trigger.height) - gap - edgePadding);
  const spaceAbove = Math.max(0, trigger.y - host.y - gap - edgePadding);
  const flipUp = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;

  const maxWidth = Math.max(120, host.width - edgePadding * 2);
  const width = Math.min(maxWidth, Math.max(trigger.width, 180));
  const rawLeft = trigger.x - host.x;
  const left = Math.max(edgePadding, Math.min(rawLeft, host.width - edgePadding - width));

  if (flipUp) {
    const bottom = Math.max(edgePadding, host.y + host.height - trigger.y + gap);
    const maxHeight = Math.max(88, Math.min(maxMenuHeight, spaceAbove));
    return { left, width, bottom, maxHeight, direction: "up" };
  }

  const top = Math.max(edgePadding, trigger.y + trigger.height - host.y + gap);
  const maxHeight = Math.max(88, Math.min(maxMenuHeight, spaceBelow));
  return { left, width, top, maxHeight, direction: "down" };
}
