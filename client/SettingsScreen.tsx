import {
  type PluginHostProps,
  type PluginSurfaceProps,
  usePaseo,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { EmailSettings, listStateRpc, type AiPermissionMode } from "../shared/contracts";
import { formatAccountDisplayLabel, formatAccountEmailLabel } from "../shared/format";
import {
  computeNextAiAllowedAccountIds,
  resolveAiAccountWhitelistState,
} from "./aiAccountWhitelist";
import { useEmailTranslation } from "./i18n";

const PRESET_INTERVALS = [0, 1, 3, 5, 10, 15, 30, 60] as const;
const PRESET_SET = new Set<number>(PRESET_INTERVALS);

function parseCustomMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 120) return null;
  return parsed;
}

interface EmailSettingsFormProps {
  theme: PluginHostProps["theme"];
}

export function EmailSettingsForm({ theme }: EmailSettingsFormProps) {
  const { t } = useEmailTranslation();
  const toast = useToast();
  const fetchState = useRpc(listStateRpc);
  const settings = useSettings(EmailSettings);
  const paseo = usePaseo();
  const providersQuery = useQuery({
    queryKey: ["email", "translationModels"],
    queryFn: () => paseo.providers.snapshot(),
    staleTime: 60_000,
  });

  const stateQuery = useQuery({
    queryKey: ["email", "state"],
    queryFn: () => fetchState({}),
    staleTime: 30_000,
  });
  const accounts = stateQuery.data?.accounts ?? [];

  const [customMode, setCustomMode] = useState(false);
  const [customInput, setCustomInput] = useState("10");
  const [customError, setCustomError] = useState<string | null>(null);
  const [languageInput, setLanguageInput] = useState<string | null>(null);

  const readyMinutes = settings.status === "ready" ? settings.values.syncIntervalMinutes : null;

  useEffect(() => {
    if (readyMinutes === null) return;
    if (!PRESET_SET.has(readyMinutes)) {
      setCustomMode(true);
      setCustomInput(String(readyMinutes));
      setCustomError(null);
    } else {
      setCustomMode(false);
      setCustomError(null);
    }
  }, [readyMinutes]);

  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;

  if (settings.status === "loading") {
    return (
      <View style={styles.stateWrap}>
        <Loading />
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View
        style={[
          styles.stateCard,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <Icon name="AlertCircle" size={24} color={theme.colors.statusDanger} />
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: fontSizeBase,
            fontWeight: "600",
            textAlign: "center",
          }}
        >
          {t("settings.loadError")}
        </Text>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: fontSizeSm,
            textAlign: "center",
          }}
        >
          {settings.error}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void settings.reload()}
          style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
        >
          <Text
            style={{
              color: theme.colors.accentForeground,
              fontSize: fontSizeSm,
              fontWeight: "600",
            }}
          >
            {t("app.retry")}
          </Text>
        </Pressable>
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <View
        style={[
          styles.stateCard,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <Icon name="AlertTriangle" size={24} color={theme.colors.statusWarning} />
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: fontSizeBase,
            fontWeight: "600",
            textAlign: "center",
          }}
        >
          {t("settings.invalidError")}
        </Text>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: fontSizeSm,
            textAlign: "center",
          }}
        >
          {settings.error}
        </Text>
        <Pressable
          accessibilityRole="button"
          disabled={settings.saving}
          onPress={async () => {
            const ok = await settings.reset();
            if (ok) {
              setCustomMode(false);
              setCustomError(null);
              toast.show(t("settings.resetSuccess"), { variant: "success" });
            } else {
              toast.error(t("settings.saveError"));
            }
          }}
          style={[
            styles.primaryBtn,
            { backgroundColor: theme.colors.accent, opacity: settings.saving ? 0.5 : 1 },
          ]}
        >
          <Text
            style={{
              color: theme.colors.accentForeground,
              fontSize: fontSizeSm,
              fontWeight: "600",
            }}
          >
            {t("settings.resetAction")}
          </Text>
        </Pressable>
      </View>
    );
  }

  const { values, revision } = settings;

  const persist = async (nextValues: typeof values) => {
    const ok = await settings.save(nextValues, revision);
    if (!ok) {
      toast.error(t("settings.saveError"));
      return false;
    }
    toast.show(t("settings.savedToast"), { variant: "success" });
    return true;
  };

  const isCustomActive = customMode || !PRESET_SET.has(values.syncIntervalMinutes);
  const selectValue = isCustomActive ? "custom" : String(values.syncIntervalMinutes);

  const handleSelectInterval = (val: string) => {
    if (settings.saving) return;
    if (val === "custom") {
      setCustomMode(true);
      setCustomInput(values.syncIntervalMinutes > 0 ? String(values.syncIntervalMinutes) : "10");
      setCustomError(null);
      return;
    }
    const parsed = Number.parseInt(val, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 120) return;
    setCustomMode(false);
    setCustomError(null);
    if (parsed !== values.syncIntervalMinutes) {
      void persist({ ...values, syncIntervalMinutes: parsed });
    }
  };

  const handleApplyCustomInterval = async () => {
    if (settings.saving) return;
    const parsed = parseCustomMinutes(customInput);
    if (parsed === null) {
      setCustomError(t("settings.syncCustomInvalid"));
      return;
    }
    setCustomError(null);
    if (parsed === values.syncIntervalMinutes) {
      if (PRESET_SET.has(parsed)) {
        setCustomMode(false);
      }
      return;
    }
    const ok = await persist({ ...values, syncIntervalMinutes: parsed });
    if (ok && PRESET_SET.has(parsed)) {
      setCustomMode(false);
    }
  };

  const handleReset = async () => {
    if (settings.saving) return;
    const ok = await settings.reset();
    if (ok) {
      setCustomMode(false);
      setCustomError(null);
      toast.show(t("settings.resetSuccess"), { variant: "success" });
    } else {
      toast.error(t("settings.saveError"));
    }
  };

  const notifyHint =
    values.syncIntervalMinutes === 0 && values.notifyNewMail
      ? t("settings.notifyManualWarning")
      : t("settings.notifyNewMailHint");

  const availableAccountIds = accounts.map((a) => a.id);
  const isAccountsLoading = stateQuery.isLoading && !stateQuery.data;
  const isAccountsError = stateQuery.isError && !stateQuery.data;
  const { activeWhitelist, isAllAccountsAllowed, hasStaleEmptyWhitelist } =
    resolveAiAccountWhitelistState(
      values.aiAllowedAccountIds,
      availableAccountIds,
      isAccountsLoading || isAccountsError,
    );
  const aiControlsDisabled = settings.saving || !values.aiToolsEnabled;
  // The language is saved when the field is left or submitted, not on every keystroke
  const applyTranslationLanguage = () => {
    const next = languageInput?.trim();
    setLanguageInput(null);
    if (next === undefined || next === values.translationLanguage || aiControlsDisabled) return;
    void persist({ ...values, translationLanguage: next });
  };
  const translationModelOptions = [
    { label: t("settings.translationModelNone"), value: "" },
    ...(providersQuery.data?.entries ?? [])
      .filter((entry) => entry.enabled)
      .flatMap((entry) =>
        (entry.models ?? [])
          .filter((model) => model.isSelectable !== false && !model.legacy)
          // The models the host chose to show; an unset or empty list shows them all
          .filter((model) => !entry.shownModels?.length || entry.shownModels.includes(model.id))
          .map((model) => ({
            label: `${entry.label ?? entry.provider} · ${model.label}`,
            value: `${entry.provider}/${model.id}`,
          })),
      ),
  ];
  if (!translationModelOptions.some((option) => option.value === values.translationModel)) {
    translationModelOptions.push({
      label: values.translationModel,
      value: values.translationModel,
    });
  }
  const aiAllowedAccountsHint =
    hasStaleEmptyWhitelist && accounts.length === 0
      ? t("settings.aiAllowedAccountsStaleWarning")
      : t("settings.aiAllowedAccountsHint");

  const handleSelectAllAiAccounts = () => {
    if (aiControlsDisabled || isAllAccountsAllowed) return;
    void persist({ ...values, aiAllowedAccountIds: [] });
  };

  const handleToggleAiAccount = (accountId: string) => {
    if (aiControlsDisabled) return;
    const next = computeNextAiAllowedAccountIds(
      values.aiAllowedAccountIds,
      availableAccountIds,
      accountId,
    );
    if (next === null) return;
    void persist({ ...values, aiAllowedAccountIds: next });
  };

  return (
    <View style={styles.formWrap}>
      {settings.saveError ? (
        <View
          style={[
            styles.errorBanner,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusDanger },
          ]}
        >
          <Icon name="AlertCircle" size={15} color={theme.colors.statusDanger} />
          <Text style={{ flex: 1, fontSize: fontSizeSm, color: theme.colors.statusDanger }}>
            {settings.saveError}
          </Text>
        </View>
      ) : null}

      <SettingsSection title={t("settings.sectionLayout")}>
        <SettingsCard>
          <SettingsSelect
            label={t("settings.layoutMode")}
            hint={t("settings.layoutModeHint")}
            value={values.layoutMode}
            options={[
              { label: t("settings.layoutClassic"), value: "classic" },
              { label: t("settings.layoutVertical"), value: "vertical" },
            ]}
            disabled={settings.saving}
            onValueChange={(next) => {
              if ((next === "classic" || next === "vertical") && next !== values.layoutMode) {
                void persist({ ...values, layoutMode: next });
              }
            }}
          />

          <SettingsSelect
            label={t("settings.messageListStyle")}
            hint={t("settings.messageListStyleHint")}
            value={values.messageListStyle}
            options={[
              { label: t("settings.listTable"), value: "table" },
              { label: t("settings.listCards"), value: "cards" },
            ]}
            disabled={settings.saving}
            onValueChange={(next) => {
              if ((next === "table" || next === "cards") && next !== values.messageListStyle) {
                void persist({ ...values, messageListStyle: next });
              }
            }}
          />

          <SettingsSwitch
            label={t("settings.unifiedFolders")}
            hint={t("settings.unifiedFoldersHint")}
            value={values.unifiedFolders}
            disabled={settings.saving}
            onValueChange={(next) => {
              if (settings.saving) return;
              void persist({ ...values, unifiedFolders: next });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionSync")}>
        <SettingsCard>
          <SettingsSelect
            label={t("settings.syncInterval")}
            hint={t("settings.syncIntervalHint")}
            value={selectValue}
            options={[
              { label: t("settings.syncManual"), value: "0" },
              { label: t("settings.sync1m"), value: "1" },
              { label: t("settings.sync3m"), value: "3" },
              { label: t("settings.sync5m"), value: "5" },
              { label: t("settings.sync10m"), value: "10" },
              { label: t("settings.sync15m"), value: "15" },
              { label: t("settings.sync30m"), value: "30" },
              { label: t("settings.sync60m"), value: "60" },
              { label: t("settings.syncCustom"), value: "custom" },
            ]}
            disabled={settings.saving}
            onValueChange={handleSelectInterval}
          />

          {isCustomActive && (
            <SettingsRow
              label={t("settings.syncCustomLabel")}
              hint={t("settings.syncCustomHint")}
              error={customError}
            >
              <View style={styles.customInputRow}>
                <TextInput
                  value={customInput}
                  onChangeText={(text) => {
                    setCustomInput(text);
                    if (customError) setCustomError(null);
                  }}
                  onSubmitEditing={() => void handleApplyCustomInterval()}
                  keyboardType="number-pad"
                  placeholder={t("settings.syncCustomPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  editable={!settings.saving}
                  style={[
                    styles.customInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface0,
                      borderColor: customError ? theme.colors.statusDanger : theme.colors.border,
                      fontSize: fontSizeBase,
                    },
                  ]}
                />
                <Pressable
                  accessibilityRole="button"
                  disabled={settings.saving}
                  onPress={() => void handleApplyCustomInterval()}
                  style={[
                    styles.applyBtn,
                    {
                      backgroundColor: theme.colors.accent,
                      opacity: settings.saving ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: theme.colors.accentForeground,
                      fontSize: fontSizeSm,
                      fontWeight: "600",
                    }}
                  >
                    {t("settings.apply")}
                  </Text>
                </Pressable>
              </View>
            </SettingsRow>
          )}

          <SettingsSwitch
            label={t("settings.notifyNewMail")}
            hint={notifyHint}
            value={values.notifyNewMail}
            disabled={settings.saving}
            onValueChange={(next) => {
              void persist({ ...values, notifyNewMail: next });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionReading")}>
        <SettingsCard>
          <SettingsSelect
            label={t("settings.defaultFormat")}
            hint={t("settings.defaultFormatHint")}
            value={values.defaultFormat}
            options={[
              { label: t("settings.formatHtml"), value: "html" },
              { label: t("settings.formatTxt"), value: "txt" },
              { label: t("settings.formatEml"), value: "eml" },
            ]}
            disabled={settings.saving}
            onValueChange={(next) => {
              if (settings.saving) return;
              if (
                (next === "html" || next === "txt" || next === "eml") &&
                next !== values.defaultFormat
              ) {
                void persist({ ...values, defaultFormat: next });
              }
            }}
          />

          <SettingsSwitch
            label={t("settings.blockTrackers")}
            hint={t("settings.blockTrackersHint")}
            value={values.blockTrackers}
            disabled={settings.saving}
            onValueChange={(next) => {
              if (settings.saving) return;
              void persist({ ...values, blockTrackers: next });
            }}
          />

          <SettingsSwitch
            label={t("settings.blockExternalImages")}
            hint={t("settings.blockExternalImagesHint")}
            value={!values.autoLoadImages}
            disabled={settings.saving}
            onValueChange={(next) => {
              if (settings.saving) return;
              void persist({ ...values, autoLoadImages: !next });
            }}
          />

          <SettingsSwitch
            label={t("settings.blockTrackingLinks")}
            hint={t("settings.blockTrackingLinksHint")}
            value={values.blockTrackingLinks}
            disabled={settings.saving}
            onValueChange={(next) => {
              if (settings.saving) return;
              void persist({ ...values, blockTrackingLinks: next });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionAi")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.aiToolsEnabled")}
            hint={t("settings.aiToolsEnabledHint")}
            value={values.aiToolsEnabled}
            disabled={settings.saving}
            onValueChange={(next) => {
              if (settings.saving) return;
              void persist({ ...values, aiToolsEnabled: next });
            }}
          />

          <SettingsSelect<AiPermissionMode>
            label={t("settings.aiPermissionMode")}
            hint={t("settings.aiPermissionModeHint")}
            value={values.aiPermissionMode}
            options={[
              { label: t("settings.aiModeReadOnly"), value: "read_only" },
              { label: t("settings.aiModeDraftOnly"), value: "draft_only" },
              { label: t("settings.aiModeFull"), value: "full" },
            ]}
            disabled={aiControlsDisabled}
            onValueChange={(next) => {
              if (aiControlsDisabled) return;
              if (
                (next === "read_only" || next === "draft_only" || next === "full") &&
                next !== values.aiPermissionMode
              ) {
                void persist({ ...values, aiPermissionMode: next });
              }
            }}
          />

          <SettingsSwitch
            label={t("settings.aiAllowBackgroundAgents")}
            hint={t("settings.aiAllowBackgroundAgentsHint")}
            value={values.aiAllowBackgroundAgents}
            disabled={aiControlsDisabled}
            onValueChange={(next) => {
              if (aiControlsDisabled) return;
              void persist({ ...values, aiAllowBackgroundAgents: next });
            }}
          />

          <SettingsSelect
            label={t("settings.translationModel")}
            hint={t("settings.translationModelHint")}
            value={values.translationModel}
            options={translationModelOptions}
            disabled={aiControlsDisabled}
            onValueChange={(next) => {
              if (aiControlsDisabled || next === values.translationModel) return;
              void persist({ ...values, translationModel: next });
            }}
          />

          <SettingsRow
            label={t("settings.translationLanguage")}
            hint={t("settings.translationLanguageHint")}
          >
            <TextInput
              value={languageInput ?? values.translationLanguage}
              onChangeText={setLanguageInput}
              onBlur={applyTranslationLanguage}
              onSubmitEditing={applyTranslationLanguage}
              maxLength={64}
              placeholder={t("settings.translationLanguagePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              editable={!aiControlsDisabled}
              style={[
                styles.customInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  fontSize: fontSizeBase,
                  width: 160,
                  textAlign: "left",
                },
              ]}
            />
          </SettingsRow>

          <SettingsRow
            label={t("settings.aiAllowedAccounts")}
            hint={aiAllowedAccountsHint}
          >
            {isAccountsLoading ? (
              <View style={styles.accountsLoadingRow}>
                <Loading />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
                  {t("app.loading")}
                </Text>
              </View>
            ) : isAccountsError ? (
              <View style={styles.accountsErrorRow}>
                <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
                <Text style={{ color: theme.colors.statusDanger, fontSize: fontSizeSm }}>
                  {t("settings.aiAllowedAccountsLoadError")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  disabled={stateQuery.isFetching}
                  onPress={() => {
                    void stateQuery.refetch();
                  }}
                  style={[
                    styles.retryBtn,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                      opacity: stateQuery.isFetching ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: fontSizeSm,
                      fontWeight: "600",
                    }}
                  >
                    {t("app.retry")}
                  </Text>
                </Pressable>
              </View>
            ) : accounts.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
                {t("settings.aiAllowedAccountsEmpty")}
              </Text>
            ) : (
              <View style={styles.accountSelectorCol}>
                <View style={[styles.accountChipWrap, { opacity: aiControlsDisabled ? 0.5 : 1 }]}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={aiControlsDisabled}
                    onPress={handleSelectAllAiAccounts}
                    style={[
                      styles.accountChip,
                      {
                        backgroundColor: isAllAccountsAllowed
                          ? theme.colors.accent
                          : theme.colors.surface0,
                        borderColor: isAllAccountsAllowed
                          ? theme.colors.accent
                          : theme.colors.border,
                      },
                    ]}
                  >
                    <Icon
                      name={isAllAccountsAllowed ? "Check" : "Layers"}
                      size={13}
                      color={
                        isAllAccountsAllowed
                          ? theme.colors.accentForeground
                          : theme.colors.foregroundMuted
                      }
                    />
                    <Text
                      style={{
                        color: isAllAccountsAllowed
                          ? theme.colors.accentForeground
                          : theme.colors.foreground,
                        fontSize: fontSizeSm,
                        fontWeight: isAllAccountsAllowed ? "600" : "500",
                      }}
                    >
                      {t("settings.aiAllAccounts")}
                    </Text>
                  </Pressable>

                  {accounts.map((acc) => {
                    const selected = !isAllAccountsAllowed && activeWhitelist.includes(acc.id);
                    const displayName = formatAccountDisplayLabel(acc);
                    const emailLabel = formatAccountEmailLabel(acc.email);
                    const chipLabel =
                      displayName.toLowerCase() === emailLabel.toLowerCase()
                        ? emailLabel
                        : `${displayName} (${emailLabel})`;
                    return (
                      <Pressable
                        key={acc.id}
                        accessibilityRole="button"
                        disabled={aiControlsDisabled}
                        onPress={() => handleToggleAiAccount(acc.id)}
                        style={[
                          styles.accountChip,
                          {
                            backgroundColor: selected
                              ? theme.colors.accent
                              : theme.colors.surface0,
                            borderColor: selected ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <View
                          style={[
                            styles.accountDot,
                            {
                              backgroundColor: selected
                                ? theme.colors.accentForeground
                                : acc.color || theme.colors.accent,
                            },
                          ]}
                        />
                        <Text
                          numberOfLines={1}
                          style={{
                            color: selected
                              ? theme.colors.accentForeground
                              : theme.colors.foreground,
                            fontSize: fontSizeSm,
                            fontWeight: selected ? "600" : "400",
                            maxWidth: 220,
                          }}
                        >
                          {chipLabel}
                        </Text>
                        {selected ? (
                          <Icon name="Check" size={12} color={theme.colors.accentForeground} />
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>

                {hasStaleEmptyWhitelist ? (
                  <View
                    style={[
                      styles.staleWarningBanner,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.statusWarning,
                      },
                    ]}
                  >
                    <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                    <Text style={{ flex: 1, fontSize: fontSizeSm, color: theme.colors.statusWarning }}>
                      {t("settings.aiAllowedAccountsStaleWarning")}
                    </Text>
                  </View>
                ) : null}
              </View>
            )}
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionReset")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.resetLabel")}
            hint={t("settings.resetHint")}
            actionLabel={t("settings.resetAction")}
            disabled={settings.saving}
            onPress={() => {
              void handleReset();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

/** Mounted inside Paseo's Settings > Plugins > Email panel. */
export function EmailSettingsScreen({ theme }: PluginSurfaceProps) {
  return <EmailSettingsForm theme={theme} />;
}

interface EmailSettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: PluginHostProps["theme"];
  compact: boolean;
}

export function EmailSettingsModal({
  open,
  onOpenChange,
  theme,
  compact,
}: EmailSettingsModalProps) {
  const { t } = useEmailTranslation();

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t("settings.title")}
      icon={<Icon name="Settings" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content contentContainerStyle={{ padding: compact ? 14 : 18, gap: 14 }}>
        {open ? <EmailSettingsForm theme={theme} /> : null}
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  formWrap: {
    gap: 18,
  },
  stateWrap: {
    paddingVertical: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  stateCard: {
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    padding: 24,
    borderRadius: 6,
    borderWidth: 1,
  },
  primaryBtn: {
    marginTop: 4,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 4,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 5,
    borderWidth: 1,
  },
  customInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  customInput: {
    width: 84,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 4,
    borderWidth: 1,
    textAlign: "center",
  },
  applyBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 4,
  },
  accountsLoadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  accountsErrorRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 8,
    maxWidth: 360,
  },
  retryBtn: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 4,
    borderWidth: 1,
  },
  accountSelectorCol: {
    gap: 8,
    alignItems: "flex-end",
    maxWidth: 360,
  },
  accountChipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    justifyContent: "flex-end",
    maxWidth: 360,
  },
  staleWarningBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 5,
    borderWidth: 1,
    width: "100%",
  },
  accountChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
    borderWidth: 1,
  },
  accountDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
});
