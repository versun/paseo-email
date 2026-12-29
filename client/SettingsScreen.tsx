import {
  type PluginHostNavigationActions,
  type PluginHostProps,
  type PluginSurfaceProps,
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
import {
  EmailSettings,
  listStateRpc,
  MAX_TRANSLATE_CUSTOM_PROMPT_CHARS,
  resolveDefaultTranslateLanguage,
  TRANSLATE_TARGET_LANGUAGES,
  type TranslateTargetLanguageSetting,
} from "../shared/contracts";
import { formatAccountDisplayLabel, formatAccountEmailLabel } from "../shared/format";
import { normalizeSyncPreset } from "../shared/settings";
import {
  deriveAiPermissionModeFromActions,
  EMAIL_PERMISSION_CHIPS,
  isPermissionChipActive,
  resolveGlobalAiAllowedActions,
  togglePermissionChip,
  type PermissionChipId,
} from "../shared/triggers";
import { AgentModelPicker, type AgentModelPickerValue } from "./AgentModelPicker";
import {
  computeNextAiAllowedAccountIds,
  resolveAiAccountWhitelistState,
} from "./aiAccountWhitelist";
import { useEmailTranslation } from "./i18n";

interface EmailSettingsFormProps {
  theme: PluginHostProps["theme"];
  navigation?: PluginHostNavigationActions;
}

export function EmailSettingsForm({ theme }: EmailSettingsFormProps) {
  const { t, locale } = useEmailTranslation();
  const toast = useToast();
  const fetchState = useRpc(listStateRpc);
  const settings = useSettings(EmailSettings);
  const stateQuery = useQuery({
    queryKey: ["email", "state"],
    queryFn: () => fetchState({}),
    staleTime: 30_000,
  });
  const accounts = stateQuery.data?.accounts ?? [];

  const savedTranslatePrompt =
    settings.status === "ready" ? (settings.values.translateCustomPrompt ?? "") : "";
  const [translatePromptDraft, setTranslatePromptDraft] = useState(savedTranslatePrompt);
  const [showTranslateAdvanced, setShowTranslateAdvanced] = useState(false);
  useEffect(() => {
    setTranslatePromptDraft(savedTranslatePrompt);
  }, [savedTranslatePrompt]);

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

  const syncPreset = normalizeSyncPreset(values.syncIntervalMinutes);
  const effectiveAiAllowedActions = resolveGlobalAiAllowedActions(
    values.aiPermissionMode,
    values.aiAllowedActions,
  );

  const handleSelectSyncPreset = (val: string) => {
    if (settings.saving) return;
    const parsed = Number.parseInt(val, 10);
    if (parsed !== 0 && parsed !== 5 && parsed !== 15) return;
    if (parsed !== values.syncIntervalMinutes) {
      void persist({ ...values, syncIntervalMinutes: parsed });
    }
  };

  const handleToggleAiEnabled = (next: boolean) => {
    if (settings.saving) return;
    if (next !== values.aiToolsEnabled) {
      void persist({ ...values, aiToolsEnabled: next });
    }
  };

  const handleToggleGlobalPermissionChip = (chipId: PermissionChipId) => {
    if (settings.saving) return;
    const nextActions = togglePermissionChip(effectiveAiAllowedActions, chipId);
    const nextMode = deriveAiPermissionModeFromActions(nextActions);
    void persist({
      ...values,
      aiAllowedActions: nextActions,
      aiPermissionMode: nextMode,
    });
  };

  const permissionChipLabel = (chipId: PermissionChipId): string => {
    switch (chipId) {
      case "move":
        return t("triggers.permMove");
      case "mark_read":
        return t("triggers.permMarkRead");
      case "star":
        return t("triggers.permStar");
      case "save_draft":
        return t("triggers.permSaveDraft");
      case "send_mail":
        return t("triggers.permSendMail");
    }
  };

  const handleReset = async () => {
    if (settings.saving) return;
    const ok = await settings.reset();
    if (ok) {
      toast.show(t("settings.resetSuccess"), { variant: "success" });
    } else {
      toast.error(t("settings.saveError"));
    }
  };

  const availableAccountIds = accounts.map((a) => a.id);
  const isAccountsLoading = stateQuery.isLoading && !stateQuery.data;
  const isAccountsError = stateQuery.isError && !stateQuery.data;
  const { activeWhitelist, isAllAccountsAllowed, hasStaleEmptyWhitelist } =
    resolveAiAccountWhitelistState(
      values.aiAllowedAccountIds,
      availableAccountIds,
      isAccountsLoading || isAccountsError,
    );
  const showAiAccountScope =
    values.aiToolsEnabled &&
    (isAccountsLoading || isAccountsError || accounts.length > 1 || hasStaleEmptyWhitelist);
  const aiAllowedAccountsHint =
    hasStaleEmptyWhitelist && accounts.length === 0
      ? t("settings.aiAllowedAccountsStaleWarning")
      : undefined;

  const handleSelectAllAiAccounts = () => {
    if (settings.saving || isAllAccountsAllowed) return;
    void persist({ ...values, aiAllowedAccountIds: [] });
  };

  const handleToggleAiAccount = (accountId: string) => {
    if (settings.saving) return;
    const next = computeNextAiAllowedAccountIds(
      values.aiAllowedAccountIds,
      availableAccountIds,
      accountId,
    );
    if (next === null) return;
    void persist({ ...values, aiAllowedAccountIds: next });
  };

  const autoLangCode = resolveDefaultTranslateLanguage(locale);
  const autoLangLabel =
    TRANSLATE_TARGET_LANGUAGES.find((item) => item.code === autoLangCode)?.label ?? autoLangCode;
  const translateTargetLangOptions: { label: string; value: TranslateTargetLanguageSetting }[] = [
    { label: t("settings.translateTargetLangAuto", { lang: autoLangLabel }), value: "auto" },
    ...TRANSLATE_TARGET_LANGUAGES.map((lang) => ({ label: lang.label, value: lang.code })),
  ];

  const handleSelectTranslateTargetLang = (nextLang: TranslateTargetLanguageSetting) => {
    if (settings.saving) return;
    if (nextLang !== values.translateTargetLang) {
      void persist({ ...values, translateTargetLang: nextLang });
    }
  };

  const handleChangeTranslateModel = (next: AgentModelPickerValue) => {
    if (settings.saving) return;
    if (
      next.provider === values.translateProvider &&
      next.model === values.translateModel &&
      next.thinking === values.translateThinking
    ) {
      return;
    }
    void persist({
      ...values,
      translateProvider: next.provider,
      translateModel: next.model,
      translateThinking: next.thinking,
    });
  };

  const trimmedTranslatePromptDraft = translatePromptDraft.trim();
  const translatePromptDirty = trimmedTranslatePromptDraft !== savedTranslatePrompt.trim();

  const handleSaveTranslatePrompt = () => {
    if (settings.saving || !translatePromptDirty) return;
    const clamped = trimmedTranslatePromptDraft.slice(0, MAX_TRANSLATE_CUSTOM_PROMPT_CHARS);
    void persist({ ...values, translateCustomPrompt: clamped });
  };

  const handleClearTranslatePrompt = () => {
    if (settings.saving) return;
    setTranslatePromptDraft("");
    if (savedTranslatePrompt.trim().length > 0) {
      void persist({ ...values, translateCustomPrompt: "" });
    }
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

      <SettingsSection title={t("settings.sectionGeneral")}>
        <SettingsCard>
          <SettingsSelect
            label={t("settings.syncInterval")}
            value={String(syncPreset)}
            options={[
              { label: t("settings.syncAuto5m"), value: "5" },
              { label: t("settings.syncBattery15m"), value: "15" },
              { label: t("settings.syncManual"), value: "0" },
            ]}
            disabled={settings.saving}
            onValueChange={handleSelectSyncPreset}
          />

          {syncPreset > 0 ? (
            <SettingsSwitch
              label={t("settings.notifyNewMail")}
              value={values.notifyNewMail}
              disabled={settings.saving}
              onValueChange={(next) => {
                void persist({ ...values, notifyNewMail: next });
              }}
            />
          ) : null}

          <SettingsSwitch
            label={t("settings.autoLoadImages")}
            value={values.autoLoadImages}
            disabled={settings.saving}
            onValueChange={(next) => {
              if (settings.saving) return;
              void persist({ ...values, autoLoadImages: next });
            }}
          />

          <SettingsSelect
            label={t("settings.layoutMode")}
            value={values.layoutMode}
            options={[
              { label: t("settings.layoutVertical"), value: "vertical" },
              { label: t("settings.layoutClassic"), value: "classic" },
            ]}
            disabled={settings.saving}
            onValueChange={(next) => {
              if (settings.saving || (next !== "vertical" && next !== "classic")) return;
              if (next !== values.layoutMode) {
                void persist({ ...values, layoutMode: next });
              }
            }}
          />

          <SettingsSelect
            label={t("settings.messageListStyle")}
            value={values.messageListStyle}
            options={[
              { label: t("settings.listCards"), value: "cards" },
              { label: t("settings.listTable"), value: "table" },
            ]}
            disabled={settings.saving}
            onValueChange={(next) => {
              if (settings.saving || (next !== "cards" && next !== "table")) return;
              if (next !== values.messageListStyle) {
                void persist({ ...values, messageListStyle: next });
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.sectionAi")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.aiToolsEnabled")}
            value={values.aiToolsEnabled}
            disabled={settings.saving}
            onValueChange={handleToggleAiEnabled}
          />

          {values.aiToolsEnabled ? (
            <SettingsRow
              label={t("settings.aiPermissionMode")}
              hint={t("settings.aiAllowedActionsHint")}
            >
              <View style={[styles.accountChipWrap, { opacity: settings.saving ? 0.5 : 1 }]}>
                {EMAIL_PERMISSION_CHIPS.map((chip) => {
                  const selected = isPermissionChipActive(effectiveAiAllowedActions, chip.id);
                  return (
                    <Pressable
                      key={chip.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      disabled={settings.saving}
                      onPress={() => handleToggleGlobalPermissionChip(chip.id)}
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
                      {selected ? (
                        <Icon name="Check" size={12} color={theme.colors.accentForeground} />
                      ) : null}
                      <Text
                        style={{
                          color: selected
                            ? theme.colors.accentForeground
                            : theme.colors.foreground,
                          fontSize: fontSizeSm,
                          fontWeight: selected ? "600" : "400",
                        }}
                      >
                        {permissionChipLabel(chip.id)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </SettingsRow>
          ) : null}

          {showAiAccountScope ? (
            <SettingsRow label={t("settings.aiAllowedAccounts")} hint={aiAllowedAccountsHint}>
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
              ) : (
                <View style={styles.accountSelectorCol}>
                  <View style={[styles.accountChipWrap, { opacity: settings.saving ? 0.5 : 1 }]}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={settings.saving}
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
                          disabled={settings.saving}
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
                      <Text
                        style={{
                          flex: 1,
                          fontSize: fontSizeSm,
                          color: theme.colors.statusWarning,
                        }}
                      >
                        {t("settings.aiAllowedAccountsStaleWarning")}
                      </Text>
                    </View>
                  ) : null}
                </View>
              )}
            </SettingsRow>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {values.aiToolsEnabled ? (
        <SettingsSection title={t("settings.sectionTranslation")}>
          <SettingsCard>
            <SettingsSelect
              label={t("settings.translateTargetLang")}
              value={values.translateTargetLang}
              options={translateTargetLangOptions}
              disabled={settings.saving}
              onValueChange={handleSelectTranslateTargetLang}
            />

            <Pressable
              accessibilityRole="button"
              onPress={() => setShowTranslateAdvanced((v) => !v)}
              style={[
                styles.advancedToggleRow,
                { borderTopColor: theme.colors.border },
              ]}
            >
              <Icon
                name={showTranslateAdvanced ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={theme.colors.foregroundMuted}
              />
              <Text
                style={{
                  fontSize: fontSizeSm,
                  fontWeight: "500",
                  color: theme.colors.foregroundMuted,
                }}
              >
                {t("settings.translateAdvanced")}
              </Text>
            </Pressable>

            {showTranslateAdvanced ? (
              <>
                <SettingsRow label={t("settings.translateModel")}>
                  <View style={styles.translationControlCol}>
                    <AgentModelPicker
                      provider={values.translateProvider}
                      model={values.translateModel}
                      thinking={values.translateThinking}
                      preferFastAuto
                      disabled={settings.saving}
                      compact
                      onChange={handleChangeTranslateModel}
                      theme={theme}
                    />
                  </View>
                </SettingsRow>

                <SettingsRow label={t("settings.translateCustomPrompt")}>
                  <View style={styles.translationControlCol}>
                    <TextInput
                      value={translatePromptDraft}
                      onChangeText={setTranslatePromptDraft}
                      placeholder={t("settings.translateCustomPromptPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      multiline
                      numberOfLines={3}
                      maxLength={MAX_TRANSLATE_CUSTOM_PROMPT_CHARS}
                      editable={!settings.saving}
                      textAlignVertical="top"
                      style={[
                        styles.promptTextInput,
                        {
                          color: theme.colors.foreground,
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                          fontSize: fontSizeSm,
                          opacity: settings.saving ? 0.6 : 1,
                        },
                      ]}
                    />
                    <View style={styles.promptFooterRow}>
                      <Text
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: Math.max(11, fontSizeSm - 1),
                        }}
                      >
                        {translatePromptDraft.length}/{MAX_TRANSLATE_CUSTOM_PROMPT_CHARS}
                      </Text>
                      <View style={styles.promptActionGroup}>
                        {translatePromptDraft.length > 0 || savedTranslatePrompt.length > 0 ? (
                          <Pressable
                            accessibilityRole="button"
                            disabled={settings.saving}
                            onPress={handleClearTranslatePrompt}
                            style={[
                              styles.retryBtn,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: theme.colors.border,
                                opacity: settings.saving ? 0.5 : 1,
                              },
                            ]}
                          >
                            <Text
                              style={{
                                color: theme.colors.foreground,
                                fontSize: fontSizeSm,
                                fontWeight: "500",
                              }}
                            >
                              {t("settings.translateCustomPromptClear")}
                            </Text>
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          disabled={settings.saving || !translatePromptDirty}
                          onPress={handleSaveTranslatePrompt}
                          style={[
                            styles.promptSaveBtn,
                            {
                              backgroundColor: theme.colors.accent,
                              opacity: settings.saving || !translatePromptDirty ? 0.45 : 1,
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
                            {t("settings.translateCustomPromptSave")}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  </View>
                </SettingsRow>
              </>
            ) : null}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsCard>
        <SettingsAction
          label={t("settings.resetLabel")}
          actionLabel={t("settings.resetAction")}
          disabled={settings.saving}
          onPress={() => {
            void handleReset();
          }}
        />
      </SettingsCard>
    </View>
  );
}

/** Mounted inside Paseo's Settings > Plugins > Email panel. */
export function EmailSettingsScreen({ theme, navigation }: PluginSurfaceProps) {
  return <EmailSettingsForm theme={theme} navigation={navigation} />;
}

interface EmailSettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: PluginHostProps["theme"];
  navigation?: PluginHostNavigationActions;
  compact: boolean;
}

export function EmailSettingsModal({
  open,
  onOpenChange,
  theme,
  navigation,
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
        {open ? <EmailSettingsForm theme={theme} navigation={navigation} /> : null}
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  formWrap: {
    gap: 16,
  },
  advancedToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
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
    paddingVertical: 10,
    borderRadius: 6,
    borderWidth: 1,
  },
  accountsLoadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  accountsErrorRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    paddingVertical: 4,
  },
  retryBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 4,
    borderWidth: 1,
  },
  accountSelectorCol: {
    gap: 8,
  },
  accountChipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  accountChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: 1,
  },
  accountDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  staleWarningBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
  },
  translationControlCol: {
    width: "100%",
    gap: 8,
  },
  promptTextInput: {
    minHeight: 74,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
  },
  promptFooterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  promptActionGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  promptSaveBtn: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 4,
  },
});
