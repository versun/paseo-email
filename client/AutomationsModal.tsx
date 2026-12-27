import {
  type PluginHostNavigationActions,
  type PluginHostProps,
  usePaseo,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import {
  AgentChat,
  Icon,
  Loading,
  Modal,
  ScrollView,
  SettingsCard,
  SettingsRow,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { resolveCleanLaunchProfile } from "../shared/clean-launch";
import {
  clearTriggerRunsRpc,
  deleteTriggerRuleRpc,
  emailEventsSub,
  getTriggersStateRpc,
  isValidProviderModel,
  reorderTriggerRulesRpc,
  resetTriggerRuleSessionRpc,
  retryTriggerRunRpc,
  saveTriggerRuleRpc,
  type AccountPublic,
  type AiPermissionMode,
  type StoredFolder,
  type TriggerAction,
  type TriggerEventType,
  type TriggerExecutionMode,
  type TriggerFlagChange,
  type TriggerKeywordCondition,
  type TriggerKeywordField,
  type TriggerKeywordLogic,
  type TriggerKeywordOperator,
  type TriggerNotifyPolicy,
  type TriggerRule,
  type TriggerRuleInput,
  type TriggerRunRecord,
  type TriggerRunStatus,
  type TriggerSessionMode,
} from "../shared/contracts";
import { formatAccountDisplayLabel, formatAccountEmailLabel } from "../shared/format";
import {
  describeProviderModelSummary,
  FALLBACK_THINKING_OPTIONS,
  formatProviderSpec,
  getModeDisplayLabel,
  normalizeAgentModelFields,
  parseRuleModelSelection,
} from "../shared/provider-models";
import {
  TRIGGER_RULE_TEMPLATES,
  type TriggerTemplateId,
} from "../shared/settings";
import {
  countActivePermissionChips,
  EMAIL_PERMISSION_CHIPS,
  expandTriggerActions,
  isPermissionChipActive,
  isPermissionChipExceedingGlobal,
  mergeKeywordTokens,
  normalizeKeywordConditions,
  parseKeywordTokens,
  resolveEffectiveTriggerActions,
  resolveGlobalAiAllowedActions,
  resolveTriggerKeywordConditions,
  summarizeExceedingPermissionChips,
  summarizeTriggerKeywordFilters,
  togglePermissionChip,
  TRIGGER_MAX_KEYWORD_CONDITIONS,
  TRIGGER_MAX_KEYWORDS_PER_CONDITION,
  type PermissionChipId,
} from "../shared/triggers";
import {
  AgentModelPicker,
  InlineSelect,
  OverlayHost,
  usePaseoProviderCatalog,
  type InlineSelectOption,
  type OverlayHostHandle,
} from "./AgentModelPicker";
import { useEmailTranslation } from "./i18n";

export const TRIGGERS_QUERY_KEY = ["email", "triggers"] as const;

const TEMPLATE_VARS_TEXT = "{{subject}}, {{from}}, {{to}}, {{folder}}, {{event}}";

type AutomationTab = "rules" | "runs";

type AutomationModalView =
  | { kind: "workbench" }
  | { kind: "editor"; mode: "new"; templateId?: TriggerTemplateId }
  | { kind: "editor"; mode: "edit"; rule: TriggerRule }
  | { kind: "chat"; run: TriggerRunRecord; likelyArchived: boolean };

interface AutomationsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: PluginHostProps["theme"];
  navigation?: PluginHostNavigationActions;
  hostId?: string;
  compact: boolean;
  accounts: readonly AccountPublic[];
  aiToolsEnabled: boolean;
  aiPermissionMode: AiPermissionMode;
  aiAllowedActions?: readonly TriggerAction[];
  aiAllowedAccountIds: readonly string[];
  syncIntervalMinutes?: number;
  onEnableAutoSync?: () => Promise<void> | void;
  onOpenSettings: () => void;
}

function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${ms}ms`;
  const secs = Math.round(ms / 100) / 10;
  return `${secs}s`;
}

function formatRunTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

interface RuleEnableSwitchProps {
  value: boolean;
  disabled?: boolean;
  accessibilityLabel: string;
  accessibilityHint?: string;
  theme: PluginHostProps["theme"];
  onValueChange: (next: boolean) => void;
}

function RuleEnableSwitch({
  value,
  disabled = false,
  accessibilityLabel,
  accessibilityHint,
  theme,
  onValueChange,
}: RuleEnableSwitchProps) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      hitSlop={6}
      onPress={() => {
        if (!disabled) onValueChange(!value);
      }}
      style={({ pressed }) => [
        styles.ruleSwitchTrack,
        {
          backgroundColor: value ? theme.colors.accent : theme.colors.surface2,
          borderColor: value ? theme.colors.accent : theme.colors.border,
          alignItems: value ? "flex-end" : "flex-start",
          opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
        },
      ]}
    >
      <View
        style={[
          styles.ruleSwitchThumb,
          {
            backgroundColor: value
              ? theme.colors.accentForeground
              : theme.colors.foregroundMuted,
          },
        ]}
      />
    </Pressable>
  );
}

export function AutomationsModal({
  open,
  onOpenChange,
  theme,
  navigation,
  hostId,
  compact,
  accounts,
  aiToolsEnabled,
  aiPermissionMode,
  aiAllowedActions,
  aiAllowedAccountIds,
  syncIntervalMinutes = 5,
  onEnableAutoSync,
  onOpenSettings,
}: AutomationsModalProps) {
  const { t } = useEmailTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const [view, setView] = useState<AutomationModalView>({ kind: "workbench" });
  const overlayHostRef = useRef<OverlayHostHandle | null>(null);
  const lastScrollYRef = useRef(0);

  useEffect(() => {
    if (!open || !aiToolsEnabled) {
      setView({ kind: "workbench" });
    }
  }, [open, aiToolsEnabled]);

  const effectiveView: AutomationModalView = aiToolsEnabled ? view : { kind: "workbench" };

  const modalTitle =
    effectiveView.kind === "editor"
      ? effectiveView.mode === "edit"
        ? t("triggers.editRuleTitle")
        : t("triggers.newRuleTitle")
      : effectiveView.kind === "chat"
        ? t("triggers.runChatTitle")
        : t("triggers.workbenchTitle");

  const modalIcon =
    effectiveView.kind === "chat" ? (
      <Icon name="MessageSquare" size={16} color={theme.colors.accent} />
    ) : (
      <Icon name="Zap" size={16} color={theme.colors.accent} />
    );

  const isChatView = effectiveView.kind === "chat";
  const modalBodyHeight = Math.min(
    600,
    Math.max(260, windowHeight - 160),
    Math.max(420, Math.round(windowHeight * 0.68)),
  );

  const workbenchNode = open ? (
    <AutomationsWorkbench
      theme={theme}
      navigation={navigation}
      hostId={hostId}
      compact={compact}
      accounts={accounts}
      aiToolsEnabled={aiToolsEnabled}
      aiPermissionMode={aiPermissionMode}
      aiAllowedActions={aiAllowedActions}
      aiAllowedAccountIds={aiAllowedAccountIds}
      syncIntervalMinutes={syncIntervalMinutes}
      onEnableAutoSync={onEnableAutoSync}
      onOpenSettings={onOpenSettings}
      view={effectiveView}
      onViewChange={setView}
      onCloseModal={() => onOpenChange(false)}
    />
  ) : null;

  return (
    <Modal open={open} onOpenChange={onOpenChange} title={modalTitle} icon={modalIcon}>
      <Modal.Content
        scrollable={false}
        style={isChatView ? styles.chatModalContent : undefined}
        contentContainerStyle={
          isChatView
            ? { flex: 1, padding: 0, gap: 0 }
            : { padding: 0, gap: 0, height: modalBodyHeight }
        }
      >
        <OverlayHost ref={overlayHostRef}>
          {isChatView ? (
            <View
              style={[
                styles.chatBodyWrap,
                { padding: compact ? 10 : 12, gap: 10 },
              ]}
            >
              {workbenchNode}
            </View>
          ) : (
            <ScrollView
              style={styles.modalScroll}
              contentContainerStyle={{ padding: compact ? 14 : 18, gap: 14 }}
              keyboardShouldPersistTaps="handled"
              scrollEventThrottle={16}
              onScrollBeginDrag={() => {
                overlayHostRef.current?.dismiss();
              }}
              onScroll={(e) => {
                const nextY = e.nativeEvent.contentOffset.y;
                if (
                  Math.abs(nextY - lastScrollYRef.current) > 2 &&
                  overlayHostRef.current?.hasOverlay()
                ) {
                  overlayHostRef.current.dismiss();
                }
                lastScrollYRef.current = nextY;
              }}
            >
              {workbenchNode}
            </ScrollView>
          )}
        </OverlayHost>
      </Modal.Content>
    </Modal>
  );
}

interface AutomationsWorkbenchProps {
  theme: PluginHostProps["theme"];
  navigation?: PluginHostNavigationActions;
  hostId?: string;
  compact: boolean;
  accounts: readonly AccountPublic[];
  aiToolsEnabled: boolean;
  aiPermissionMode: AiPermissionMode;
  aiAllowedActions?: readonly TriggerAction[];
  aiAllowedAccountIds: readonly string[];
  syncIntervalMinutes: number;
  onEnableAutoSync?: () => Promise<void> | void;
  onOpenSettings: () => void;
  view: AutomationModalView;
  onViewChange: (next: AutomationModalView) => void;
  onCloseModal: () => void;
}

function AutomationsWorkbench({
  theme,
  navigation,
  hostId,
  compact,
  accounts,
  aiToolsEnabled,
  aiPermissionMode,
  aiAllowedActions,
  aiAllowedAccountIds,
  syncIntervalMinutes,
  onEnableAutoSync,
  onOpenSettings,
  view,
  onViewChange,
  onCloseModal,
}: AutomationsWorkbenchProps) {
  const { t } = useEmailTranslation();
  const toast = useToast();
  const paseo = usePaseo();
  const queryClient = useQueryClient();

  const fetchTriggersState = useRpc(getTriggersStateRpc);
  const saveRuleRpc = useRpc(saveTriggerRuleRpc);
  const deleteRuleRpc = useRpc(deleteTriggerRuleRpc);
  const reorderRulesRpc = useRpc(reorderTriggerRulesRpc);
  const resetSessionRpc = useRpc(resetTriggerRuleSessionRpc);
  const retryRunRpc = useRpc(retryTriggerRunRpc);
  const clearRunsRpc = useRpc(clearTriggerRunsRpc);

  const [activeTab, setActiveTab] = useState<AutomationTab>("rules");
  const [confirmDeleteRuleId, setConfirmDeleteRuleId] = useState<string | null>(null);
  const [confirmClearRuns, setConfirmClearRuns] = useState(false);
  const [visibleRunCount, setVisibleRunCount] = useState(12);
  const [enablingAutoSync, setEnablingAutoSync] = useState(false);

  const triggersQuery = useQuery({
    queryKey: TRIGGERS_QUERY_KEY,
    queryFn: () => fetchTriggersState({}),
    staleTime: 10_000,
    enabled: aiToolsEnabled,
  });

  useSubscription(emailEventsSub, {}, (event) => {
    if (event.type === "triggersUpdated") {
      void queryClient.invalidateQueries({ queryKey: TRIGGERS_QUERY_KEY });
    }
  });

  const workspacesQuery = useQuery({
    queryKey: ["email", "triggers", "workspaces"],
    queryFn: async () => {
      const res = await paseo.workspaces.list();
      return res.entries ?? [];
    },
    staleTime: 30_000,
    enabled: aiToolsEnabled,
  });

  const agentsQuery = useQuery({
    queryKey: ["email", "triggers", "agents"],
    queryFn: async () => {
      const res = await paseo.agents.list();
      return (res.entries ?? []).filter((e) => !e.agent.archivedAt);
    },
    staleTime: 15_000,
    enabled: aiToolsEnabled,
  });

  const allowedAccounts = useMemo(() => {
    if (aiAllowedAccountIds.length === 0) return accounts;
    const set = new Set(aiAllowedAccountIds);
    return accounts.filter((a) => set.has(a.id));
  }, [accounts, aiAllowedAccountIds]);

  const allowedAccountIdSet = useMemo(
    () => new Set(allowedAccounts.map((a) => a.id)),
    [allowedAccounts],
  );
  const allAccountIdSet = useMemo(() => new Set(accounts.map((a) => a.id)), [accounts]);

  const data = triggersQuery.data;
  const rules = data?.rules ?? [];
  const runs = data?.runs ?? [];

  const invalidateTriggers = () => {
    void queryClient.invalidateQueries({ queryKey: TRIGGERS_QUERY_KEY });
  };

  const saveRuleMutation = useMutation({
    mutationFn: (input: TriggerRuleInput) => saveRuleRpc(input),
    onSuccess: () => {
      invalidateTriggers();
      onViewChange({ kind: "workbench" });
      toast.show(t("triggers.saveRuleSuccess"), { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("settings.saveError"));
    },
  });

  const toggleRuleMutation = useMutation({
    mutationFn: ({ rule, enabled }: { rule: TriggerRule; enabled: boolean }) =>
      saveRuleRpc({
        id: rule.id,
        name: rule.name,
        enabled,
        event: rule.event,
        includeRemoteSync: rule.includeRemoteSync,
        filter: rule.filter,
        prompt: rule.prompt,
        executionMode: rule.executionMode,
        allowedActions: rule.allowedActions,
        sessionMode: rule.sessionMode,
        autoArchive: rule.autoArchive,
        cleanLaunch: rule.cleanLaunch,
        targetAgentId: rule.targetAgentId,
        providerModel:
          !enabled && rule.providerModel && !isValidProviderModel(rule.providerModel)
            ? undefined
            : rule.providerModel,
        agentProvider: rule.agentProvider,
        agentModel: rule.agentModel,
        thinkingOptionId: rule.thinkingOptionId,
        workspaceId: rule.workspaceId,
        agentModeId: rule.agentModeId,
        stopOnMatch: rule.stopOnMatch,
        allowCascade: rule.allowCascade,
        notifyPolicy: rule.notifyPolicy,
        timeoutSeconds: rule.timeoutSeconds,
      }),
    onMutate: async ({ rule, enabled }) => {
      await queryClient.cancelQueries({ queryKey: TRIGGERS_QUERY_KEY });
      const previous = queryClient.getQueryData<NonNullable<typeof data>>(TRIGGERS_QUERY_KEY);
      queryClient.setQueryData<NonNullable<typeof data>>(TRIGGERS_QUERY_KEY, (current) => {
        if (!current) return current;
        return {
          ...current,
          rules: current.rules.map((item) =>
            item.id === rule.id ? { ...item, enabled } : item,
          ),
        };
      });
      return { previous };
    },
    onSuccess: () => {
      invalidateTriggers();
    },
    onError: (err, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(TRIGGERS_QUERY_KEY, context.previous);
      }
      toast.error(err instanceof Error ? err.message : t("settings.saveError"));
    },
  });

  const deleteRuleMutation = useMutation({
    mutationFn: (id: string) => deleteRuleRpc({ id }),
    onSuccess: () => {
      setConfirmDeleteRuleId(null);
      invalidateTriggers();
      toast.show(t("triggers.deleteRuleSuccess"), { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("settings.saveError"));
    },
  });

  const reorderMutation = useMutation({
    mutationFn: (ruleIds: string[]) => reorderRulesRpc({ ruleIds }),
    onSuccess: () => {
      invalidateTriggers();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("settings.saveError"));
    },
  });

  const resetSessionMutation = useMutation({
    mutationFn: (id: string) => resetSessionRpc({ id }),
    onSuccess: () => {
      invalidateTriggers();
      toast.show(t("triggers.resetSessionSuccess"), { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("settings.saveError"));
    },
  });

  const retryRunMutation = useMutation({
    mutationFn: (runId: string) => retryRunRpc({ runId }),
    onSuccess: () => {
      invalidateTriggers();
      toast.show(t("triggers.runRetriedToast"), { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("settings.saveError"));
    },
  });

  const clearRunsMutation = useMutation({
    mutationFn: () => clearRunsRpc({}),
    onSuccess: (res) => {
      setConfirmClearRuns(false);
      invalidateTriggers();
      toast.show(t("triggers.runsClearedToast", { count: res.cleared }), {
        variant: "success",
      });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t("settings.saveError"));
    },
  });

  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;

  const eventLabel = (ev: TriggerEventType): string => {
    switch (ev) {
      case "on_receive":
        return t("triggers.eventReceive");
      case "on_sent":
        return t("triggers.eventSent");
      case "on_move":
        return t("triggers.eventMove");
      case "on_flag_change":
        return t("triggers.eventFlagChange");
    }
  };

  const sessionLabel = (mode: TriggerSessionMode): string => {
    switch (mode) {
      case "fresh":
        return t("triggers.sessionFresh");
      case "reuse_own":
        return t("triggers.sessionReuseOwn");
      case "existing_agent":
        return t("triggers.sessionExisting");
    }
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

  const templateTitle = (id: TriggerTemplateId): string => {
    switch (id) {
      case "spam_triage":
        return t("triggers.tplSpamTriageName");
      case "important_alert":
        return t("triggers.tplImportantAlertName");
      case "draft_reply":
        return t("triggers.tplDraftReplyName");
      case "custom":
        return t("triggers.tplCustomName");
    }
  };

  const statusMeta = (status: TriggerRunStatus): { label: string; color: string } => {
    switch (status) {
      case "completed":
        return { label: t("triggers.statusCompleted"), color: theme.colors.statusSuccess };
      case "running":
        return { label: t("triggers.statusRunning"), color: theme.colors.accent };
      case "queued":
        return { label: t("triggers.statusQueued"), color: theme.colors.accent };
      case "awaiting_permission":
        return {
          label: t("triggers.statusAwaitingPermission"),
          color: theme.colors.statusWarning,
        };
      case "failed":
        return { label: t("triggers.statusFailed"), color: theme.colors.statusDanger };
      case "timeout":
        return { label: t("triggers.statusTimeout"), color: theme.colors.statusDanger };
      case "canceled":
        return { label: t("triggers.statusCanceled"), color: theme.colors.foregroundMuted };
    }
  };

  const handleMoveRule = (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= rules.length) return;
    const ids = rules.map((r) => r.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(targetIdx, 0, moved);
    reorderMutation.mutate(ids);
  };

  const handleInspectRunAgent = (run: TriggerRunRecord) => {
    if (!run.agentId) return;
    if (Boolean(AgentChat)) {
      const rule = rules.find((r) => r.id === run.ruleId);
      const likelyArchived =
        run.sessionMode === "fresh" &&
        run.status !== "running" &&
        run.status !== "awaiting_permission" &&
        (rule?.autoArchive ?? true);
      onViewChange({ kind: "chat", run, likelyArchived });
    } else if (navigation?.openAgent) {
      navigation.openAgent({ agentId: run.agentId });
    }
  };

  if (!aiToolsEnabled) {
    return (
      <SettingsCard>
        <View style={styles.disabledCard}>
          <Icon name="Info" size={18} color={theme.colors.foregroundMuted} />
          <Text
            style={{
              fontSize: fontSizeSm,
              color: theme.colors.foregroundMuted,
              textAlign: "center",
            }}
          >
            {t("triggers.disabledByAiHint")}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={onOpenSettings}
            style={[styles.primaryChipBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Icon name="Settings" size={13} color={theme.colors.accentForeground} />
            <Text
              style={{
                color: theme.colors.accentForeground,
                fontSize: fontSizeSm,
                fontWeight: "600",
              }}
            >
              {t("triggers.openSettingsAction")}
            </Text>
          </Pressable>
        </View>
      </SettingsCard>
    );
  }

  if (triggersQuery.isLoading && !data) {
    return (
      <SettingsCard>
        <View style={styles.loadingRow}>
          <Loading />
          <Text style={{ fontSize: fontSizeSm, color: theme.colors.foregroundMuted }}>
            {t("app.loading")}
          </Text>
        </View>
      </SettingsCard>
    );
  }

  if (triggersQuery.isError && !data) {
    return (
      <SettingsCard>
        <View style={styles.disabledCard}>
          <Icon name="AlertCircle" size={22} color={theme.colors.statusDanger} />
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: fontSizeBase,
              fontWeight: "600",
              textAlign: "center",
            }}
          >
            {t("triggers.loadError")}
          </Text>
          <Text
            style={{
              fontSize: fontSizeSm,
              color: theme.colors.foregroundMuted,
              textAlign: "center",
            }}
          >
            {triggersQuery.error instanceof Error
              ? triggersQuery.error.message
              : t("triggers.loadErrorHint")}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={triggersQuery.isFetching}
            onPress={() => void triggersQuery.refetch()}
            style={[
              styles.primaryChipBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: triggersQuery.isFetching ? 0.5 : 1,
              },
            ]}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.accentForeground} />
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
      </SettingsCard>
    );
  }

  if (view.kind === "chat" && view.run.agentId) {
    return (
      <AutomationRunChatView
        theme={theme}
        run={view.run}
        likelyArchived={view.likelyArchived}
        navigation={navigation}
        onBack={() => onViewChange({ kind: "workbench" })}
        onOpenInPaseo={(agentId) => {
          onViewChange({ kind: "workbench" });
          onCloseModal();
          navigation?.openAgent?.({ agentId });
        }}
      />
    );
  }

  if (view.kind === "editor") {
    return (
      <AutomationRuleEditorView
        key={view.mode === "edit" ? `edit:${view.rule.id}` : `new:${view.templateId ?? "custom"}`}
        theme={theme}
        hostId={hostId}
        compact={compact}
        initialRule={view.mode === "edit" ? view.rule : null}
        initialTemplateId={view.mode === "new" ? view.templateId : undefined}
        globalDefaultProviderModel={data?.config.defaultProviderModel ?? ""}
        aiPermissionMode={aiPermissionMode}
        aiAllowedActions={aiAllowedActions}
        aiAllowedAccountIds={aiAllowedAccountIds}
        syncIntervalMinutes={syncIntervalMinutes}
        onEnableAutoSync={onEnableAutoSync}
        allAccounts={accounts}
        allowedAccounts={allowedAccounts}
        workspaces={workspacesQuery.data ?? []}
        agents={agentsQuery.data ?? []}
        saving={saveRuleMutation.isPending}
        permissionChipLabel={permissionChipLabel}
        templateTitle={templateTitle}
        onCancel={() => onViewChange({ kind: "workbench" })}
        onSave={(input) => saveRuleMutation.mutate(input)}
      />
    );
  }

  return (
    <View style={styles.stackGap}>
      {/* Segmented Tabs: Rules / Run History */}
      <View
        style={[
          styles.tabBar,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          onPress={() => setActiveTab("rules")}
          style={[
            styles.tabBtn,
            activeTab === "rules" && {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon
            name="Zap"
            size={13}
            color={activeTab === "rules" ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <Text
            style={{
              fontSize: fontSizeSm,
              fontWeight: activeTab === "rules" ? "600" : "500",
              color:
                activeTab === "rules" ? theme.colors.foreground : theme.colors.foregroundMuted,
            }}
          >
            {t("triggers.rulesTitle")} ({rules.length})
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          onPress={() => setActiveTab("runs")}
          style={[
            styles.tabBtn,
            activeTab === "runs" && {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon
            name="History"
            size={13}
            color={activeTab === "runs" ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <Text
            style={{
              fontSize: fontSizeSm,
              fontWeight: activeTab === "runs" ? "600" : "500",
              color:
                activeTab === "runs" ? theme.colors.foreground : theme.colors.foregroundMuted,
            }}
          >
            {t("triggers.runsTitle")} ({runs.length})
          </Text>
          {data && (data.activeCount > 0 || data.queuedCount > 0) ? (
            <View style={[styles.statusDot, { backgroundColor: theme.colors.accent }]} />
          ) : null}
        </Pressable>
      </View>

      {activeTab === "rules" ? (
        <SettingsCard>
          {syncIntervalMinutes <= 0 &&
          rules.some((r) => r.enabled && r.event === "on_receive") ? (
            <View
              style={[
                styles.warningBanner,
                {
                  marginHorizontal: 14,
                  marginTop: 12,
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.statusWarning,
                  flexDirection: "column",
                  alignItems: "flex-start",
                  gap: 8,
                },
              ]}
            >
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                <Text
                  style={{ flex: 1, color: theme.colors.statusWarning, fontSize: fontSizeSm }}
                >
                  {t("triggers.manualSyncWarning")}
                </Text>
              </View>
              {onEnableAutoSync ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={enablingAutoSync}
                  onPress={() => {
                    if (enablingAutoSync) return;
                    setEnablingAutoSync(true);
                    void Promise.resolve()
                      .then(() => onEnableAutoSync())
                      .catch((err) => {
                        toast.error(err instanceof Error ? err.message : t("settings.saveError"));
                      })
                      .finally(() => {
                        setEnablingAutoSync(false);
                      });
                  }}
                  style={[
                    styles.miniBtn,
                    {
                      backgroundColor: theme.colors.accent,
                      borderColor: theme.colors.accent,
                      opacity: enablingAutoSync ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="RefreshCw" size={12} color={theme.colors.accentForeground} />
                  <Text
                    style={{
                      color: theme.colors.accentForeground,
                      fontSize: 11,
                      fontWeight: "600",
                    }}
                  >
                    {t("triggers.enableAutoSyncAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          <View style={styles.cardHeader}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: fontSizeBase,
                  fontWeight: "600",
                }}
              >
                {t("triggers.rulesTitle")}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("triggers.conventionsHint")}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={() => onViewChange({ kind: "editor", mode: "new" })}
              style={[styles.primaryChipBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Icon name="Plus" size={13} color={theme.colors.accentForeground} />
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: fontSizeSm,
                  fontWeight: "600",
                }}
              >
                {t("triggers.addRule")}
              </Text>
            </Pressable>
          </View>

          {rules.length === 0 ? (
            <View style={styles.emptyWrap}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
                {t("triggers.rulesEmpty")}
              </Text>
              <View style={styles.chipWrap}>
                {TRIGGER_RULE_TEMPLATES.filter((tpl) => tpl.id !== "custom").map((tpl) => (
                  <Pressable
                    key={tpl.id}
                    accessibilityRole="button"
                    onPress={() =>
                      onViewChange({ kind: "editor", mode: "new", templateId: tpl.id })
                    }
                    style={[
                      styles.templateChip,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Icon name="Sparkles" size={12} color={theme.colors.accent} />
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: fontSizeSm,
                        fontWeight: "500",
                      }}
                    >
                      {templateTitle(tpl.id)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : (
            <View style={styles.listWrap}>
              {rules.map((rule, index) => {
                const { exceedsGlobalActions } = resolveEffectiveTriggerActions(
                  rule.allowedActions,
                  aiPermissionMode,
                  aiAllowedActions,
                );
                const keywordSummary = summarizeTriggerKeywordFilters(rule.filter);
                const hasExcludedAccounts = rule.filter.accountIds.some((id) =>
                  aiAllowedAccountIds.length > 0
                    ? !allowedAccountIdSet.has(id)
                    : !allAccountIdSet.has(id),
                );
                const confirmingDelete = confirmDeleteRuleId === rule.id;
                return (
                  <View
                    key={rule.id}
                    style={[
                      styles.ruleCard,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        opacity: rule.enabled ? 1 : 0.72,
                      },
                    ]}
                  >
                    <View style={styles.ruleTopRow}>
                      <View style={{ flex: 1, gap: 4 }}>
                        <View style={styles.titleLine}>
                          <Text
                            style={{
                              color: theme.colors.foregroundMuted,
                              fontSize: fontSizeSm,
                              fontWeight: "600",
                            }}
                          >
                            #{index + 1}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              color: theme.colors.foreground,
                              fontSize: fontSizeBase,
                              fontWeight: "600",
                            }}
                          >
                            {rule.name}
                          </Text>
                          <RuleEnableSwitch
                            accessibilityLabel={`${rule.name}: ${t("triggers.ruleEnabledLabel")}`}
                            accessibilityHint={t("triggers.ruleEnabledHint")}
                            disabled={toggleRuleMutation.isPending}
                            theme={theme}
                            value={rule.enabled}
                            onValueChange={(next) =>
                              toggleRuleMutation.mutate({ rule, enabled: next })
                            }
                          />
                        </View>

                        <View style={styles.badgeWrap}>
                          <View
                            style={[
                              styles.badge,
                              {
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                              {eventLabel(rule.event)}
                            </Text>
                          </View>
                          {keywordSummary.includeCount > 0 ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.statusSuccess,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  color: theme.colors.statusSuccess,
                                  fontSize: 11,
                                  fontWeight: "600",
                                }}
                              >
                                {t("triggers.tagKeywordsInclude", {
                                  count: keywordSummary.includeCount,
                                })}
                              </Text>
                            </View>
                          ) : null}
                          {keywordSummary.excludeCount > 0 ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.statusDanger,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  color: theme.colors.statusDanger,
                                  fontSize: 11,
                                  fontWeight: "600",
                                }}
                              >
                                {t("triggers.tagKeywordsExclude", {
                                  count: keywordSummary.excludeCount,
                                })}
                              </Text>
                            </View>
                          ) : null}
                          {keywordSummary.conditionCount > 1 && keywordSummary.logic === "any" ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                                {t("triggers.tagKeywordLogicAny")}
                              </Text>
                            </View>
                          ) : null}
                          {rule.executionMode === "full_agent" &&
                          rule.sessionMode !== "existing_agent" ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                                {t("triggers.modeFullAgent")}
                              </Text>
                            </View>
                          ) : null}
                          {rule.sessionMode !== "fresh" ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                                {sessionLabel(rule.sessionMode)}
                              </Text>
                            </View>
                          ) : null}
                          {rule.stopOnMatch ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                                {t("triggers.tagStopOnMatch")}
                              </Text>
                            </View>
                          ) : null}
                          {rule.allowCascade ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                                {t("triggers.tagCascade")}
                              </Text>
                            </View>
                          ) : null}
                          {rule.sessionMode === "reuse_own" && rule.reuseAgentId ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.statusSuccess,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.statusSuccess, fontSize: 11 }}>
                                {t("triggers.tagActiveSession")}
                              </Text>
                            </View>
                          ) : null}
                          {exceedsGlobalActions.length > 0 ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.statusWarning,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
                                {rule.sessionMode === "existing_agent"
                                  ? t("triggers.tagLimitedBySession")
                                  : t("triggers.tagOverridesGlobal")}
                              </Text>
                            </View>
                          ) : null}
                          {hasExcludedAccounts ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.statusWarning,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
                                {t("triggers.tagExcludedAccounts")}
                              </Text>
                            </View>
                          ) : null}
                        </View>

                        <Text
                          numberOfLines={2}
                          style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}
                        >
                          {rule.prompt}
                        </Text>
                      </View>
                    </View>

                    <View style={styles.ruleActionsRow}>
                      {rules.length > 1 ? (
                        <>
                          <Pressable
                            accessibilityRole="button"
                            disabled={index === 0 || reorderMutation.isPending}
                            onPress={() => handleMoveRule(index, -1)}
                            style={[
                              styles.miniBtn,
                              {
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
                                opacity: index === 0 ? 0.4 : 1,
                              },
                            ]}
                          >
                            <Icon name="ArrowUp" size={12} color={theme.colors.foreground} />
                          </Pressable>

                          <Pressable
                            accessibilityRole="button"
                            disabled={index === rules.length - 1 || reorderMutation.isPending}
                            onPress={() => handleMoveRule(index, 1)}
                            style={[
                              styles.miniBtn,
                              {
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
                                opacity: index === rules.length - 1 ? 0.4 : 1,
                              },
                            ]}
                          >
                            <Icon name="ArrowDown" size={12} color={theme.colors.foreground} />
                          </Pressable>
                        </>
                      ) : null}

                      <Pressable
                        accessibilityRole="button"
                        onPress={() => onViewChange({ kind: "editor", mode: "edit", rule })}
                        style={[
                          styles.miniBtn,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Icon name="Pencil" size={12} color={theme.colors.foreground} />
                        <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                          {t("triggers.editRule")}
                        </Text>
                      </Pressable>

                      {rule.sessionMode === "reuse_own" && rule.reuseAgentId ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={resetSessionMutation.isPending}
                          onPress={() => resetSessionMutation.mutate(rule.id)}
                          style={[
                            styles.miniBtn,
                            {
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Icon name="RotateCcw" size={12} color={theme.colors.foreground} />
                          <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                            {t("triggers.resetSession")}
                          </Text>
                        </Pressable>
                      ) : null}

                      <Pressable
                        accessibilityRole="button"
                        disabled={deleteRuleMutation.isPending}
                        onPress={() => {
                          if (confirmingDelete) {
                            deleteRuleMutation.mutate(rule.id);
                          } else {
                            setConfirmDeleteRuleId(rule.id);
                          }
                        }}
                        style={[
                          styles.miniBtn,
                          {
                            backgroundColor: confirmingDelete
                              ? theme.colors.statusDanger
                              : theme.colors.surface1,
                            borderColor: confirmingDelete
                              ? theme.colors.statusDanger
                              : theme.colors.border,
                          },
                        ]}
                      >
                        <Icon
                          name="Trash2"
                          size={12}
                          color={
                            confirmingDelete
                              ? theme.colors.accentForeground
                              : theme.colors.statusDanger
                          }
                        />
                        <Text
                          style={{
                            color: confirmingDelete
                              ? theme.colors.accentForeground
                              : theme.colors.statusDanger,
                            fontSize: 11,
                          }}
                        >
                          {confirmingDelete ? t("triggers.deleteRuleConfirm") : t("app.delete")}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </SettingsCard>
      ) : (
        <SettingsCard>
          <View style={styles.cardHeader}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: fontSizeBase,
                  fontWeight: "600",
                }}
              >
                {t("triggers.runsTitle")} ({runs.length})
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {data && (data.activeCount > 0 || data.queuedCount > 0)
                  ? t("triggers.runsActiveBadge", {
                      active: data.activeCount,
                      queued: data.queuedCount,
                    })
                  : t("triggers.runsSubtitle")}
              </Text>
            </View>
            <View style={styles.headerBtnGroup}>
              <Pressable
                accessibilityRole="button"
                disabled={triggersQuery.isFetching}
                onPress={() => void triggersQuery.refetch()}
                style={[
                  styles.miniBtn,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    opacity: triggersQuery.isFetching ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
                <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                  {t("triggers.runsRefresh")}
                </Text>
              </Pressable>
              {runs.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={clearRunsMutation.isPending}
                  onPress={() => {
                    if (confirmClearRuns) {
                      clearRunsMutation.mutate();
                    } else {
                      setConfirmClearRuns(true);
                    }
                  }}
                  style={[
                    styles.miniBtn,
                    {
                      backgroundColor: confirmClearRuns
                        ? theme.colors.statusDanger
                        : theme.colors.surface0,
                      borderColor: confirmClearRuns
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: confirmClearRuns
                        ? theme.colors.accentForeground
                        : theme.colors.statusDanger,
                      fontSize: 11,
                    }}
                  >
                    {confirmClearRuns ? t("triggers.runsClearConfirm") : t("triggers.runsClear")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          {runs.length === 0 ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: fontSizeSm,
                paddingHorizontal: 14,
                paddingBottom: 14,
              }}
            >
              {t("triggers.runsEmpty")}
            </Text>
          ) : (
            <View style={styles.listWrap}>
              {runs.slice(0, visibleRunCount).map((run: TriggerRunRecord) => {
                const st = statusMeta(run.status);
                const canOpenChat = Boolean(
                  run.agentId && (Boolean(AgentChat) || navigation?.openAgent),
                );
                return (
                  <View
                    key={run.id}
                    style={[
                      styles.runCard,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <View style={styles.runTopLine}>
                      <View style={[styles.statusDot, { backgroundColor: st.color }]} />
                      <Text style={{ color: st.color, fontSize: 11, fontWeight: "600" }}>
                        {st.label}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          color: theme.colors.foreground,
                          fontSize: fontSizeSm,
                          fontWeight: "600",
                        }}
                      >
                        {run.ruleName}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                        {formatRunTime(run.startedAt)}
                        {run.durationMs !== undefined ? ` · ${formatDuration(run.durationMs)}` : ""}
                      </Text>
                    </View>

                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foreground, fontSize: fontSizeSm }}
                    >
                      {run.messageSubject}
                    </Text>

                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                    >
                      {run.messageFrom} · {eventLabel(run.event)}
                      {run.eventDetail ? ` (${run.eventDetail})` : ""}
                    </Text>

                    {run.actions.length > 0 ? (
                      <Text
                        numberOfLines={2}
                        style={{ color: theme.colors.statusSuccess, fontSize: 11 }}
                      >
                        {run.actions.map((a) => a.summary).join(" · ")}
                      </Text>
                    ) : run.status === "completed" ? (
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                        {run.responseSummary || t("triggers.runNoActions")}
                      </Text>
                    ) : null}

                    {run.error ? (
                      <Text
                        numberOfLines={2}
                        style={{ color: theme.colors.statusDanger, fontSize: 11 }}
                      >
                        {run.error}
                      </Text>
                    ) : null}

                    <View style={styles.runActionsRow}>
                      {canOpenChat && run.agentId ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => handleInspectRunAgent(run)}
                          style={[
                            styles.miniBtn,
                            {
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Icon name="MessageSquare" size={12} color={theme.colors.foreground} />
                          <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                            {t("triggers.runViewChat")}
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        disabled={retryRunMutation.isPending}
                        onPress={() => retryRunMutation.mutate(run.id)}
                        style={[
                          styles.miniBtn,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Icon name="RotateCw" size={12} color={theme.colors.foreground} />
                        <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                          {t("triggers.runRetry")}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })}

              {runs.length > visibleRunCount ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setVisibleRunCount((c) => c + 20)}
                  style={[
                    styles.showMoreBtn,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm }}>
                    {t("triggers.runsShowMore", { remaining: runs.length - visibleRunCount })}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )}
        </SettingsCard>
      )}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Inline Agent Chat Viewer (Single-Modal View, No Nested ScrollView)
// ---------------------------------------------------------------------------

interface AutomationRunChatViewProps {
  theme: PluginHostProps["theme"];
  run: TriggerRunRecord;
  likelyArchived: boolean;
  navigation?: PluginHostNavigationActions;
  onBack: () => void;
  onOpenInPaseo: (agentId: string) => void;
}

function AutomationRunChatView({
  theme,
  run,
  likelyArchived,
  navigation,
  onBack,
  onOpenInPaseo,
}: AutomationRunChatViewProps) {
  const { t } = useEmailTranslation();
  const paseo = usePaseo();
  const agentId = run.agentId!;
  const fontSizeSm = theme.fontSize?.sm ?? 12;

  const agentDetailQuery = useQuery({
    queryKey: ["email", "triggers", "agent-detail", agentId],
    queryFn: async () => {
      try {
        return await paseo.agents.ref(agentId).refresh();
      } catch {
        return null;
      }
    },
    staleTime: 10_000,
  });

  const isArchived = agentDetailQuery.data?.agent
    ? Boolean(agentDetailQuery.data.agent.archivedAt)
    : likelyArchived;

  return (
    <View style={styles.chatViewRoot}>
      <View style={styles.chatHeaderActions}>
        <Pressable
          accessibilityRole="button"
          onPress={onBack}
          style={[
            styles.miniBtn,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="ArrowLeft" size={12} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm }}>
            {t("app.back")}
          </Text>
        </Pressable>

        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: theme.colors.foregroundMuted,
            fontSize: fontSizeSm,
            textAlign: "center",
          }}
        >
          {run.ruleName}
        </Text>

        {navigation?.openAgent ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpenInPaseo(agentId)}
            style={[
              styles.miniBtn,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="ExternalLink" size={12} color={theme.colors.foreground} />
            <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm }}>
              {t("triggers.runOpenInPaseo")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {isArchived ? (
        <View
          style={[
            styles.infoBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Archive" size={13} color={theme.colors.foregroundMuted} />
          <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
            {t("triggers.runChatArchivedHint")}
          </Text>
        </View>
      ) : null}

      {Boolean(AgentChat) ? (
        <View
          style={[
            styles.chatFrameWrap,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
          ]}
        >
          <AgentChat
            agentId={agentId}
            composer={isArchived ? false : { controls: "none" }}
          />
        </View>
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
          {t("triggers.runChatUnavailable")}
        </Text>
      )}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Multi-Keyword Chip Input (Supports Enter, Delimiters, and Batch Paste)
// ---------------------------------------------------------------------------

interface EditableKeywordConditionRow {
  key: string;
  field: TriggerKeywordField;
  operator: TriggerKeywordOperator;
  keywords: string[];
  draft: string;
}

const KEYWORD_DELIMITER_RE = /[,，;；\r\n]/;

interface KeywordTokenInputProps {
  keywords: readonly string[];
  draft: string;
  isExclude: boolean;
  placeholder: string;
  morePlaceholder: string;
  addLabel: string;
  removeLabelFor: (keyword: string) => string;
  theme: PluginHostProps["theme"];
  onDraftChange: (next: string) => void;
  onCommitTokens: (tokens: string[]) => void;
  onRemoveKeyword: (index: number) => void;
}

function KeywordTokenInput({
  keywords,
  draft,
  isExclude,
  placeholder,
  morePlaceholder,
  addLabel,
  removeLabelFor,
  theme,
  onDraftChange,
  onCommitTokens,
  onRemoveKeyword,
}: KeywordTokenInputProps) {
  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const accentColor = isExclude ? theme.colors.statusDanger : theme.colors.accent;
  const atLimit = keywords.length >= TRIGGER_MAX_KEYWORDS_PER_CONDITION;

  const commitDraft = (raw: string) => {
    const tokens = parseKeywordTokens(raw);
    if (tokens.length > 0) {
      onCommitTokens(tokens);
    }
    onDraftChange("");
  };

  const handleChangeText = (next: string) => {
    if (KEYWORD_DELIMITER_RE.test(next)) {
      commitDraft(next);
      return;
    }
    onDraftChange(next);
  };

  return (
    <View
      style={[
        styles.tokenBox,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: isExclude ? theme.colors.statusDanger : theme.colors.border,
        },
      ]}
    >
      {keywords.length > 0 ? (
        <View style={styles.tokenChipWrap}>
          {keywords.map((kw, index) => (
            <View
              key={`${kw.toLowerCase()}-${index}`}
              style={[
                styles.keywordChip,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: accentColor,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: accentColor,
                  fontSize: 11,
                  fontWeight: "600",
                  maxWidth: 180,
                }}
              >
                {isExclude ? "−" : "+"} {kw}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={removeLabelFor(kw)}
                hitSlop={4}
                onPress={() => onRemoveKeyword(index)}
                style={styles.keywordChipRemove}
              >
                <Icon name="X" size={11} color={accentColor} />
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}

      {!atLimit ? (
        <View style={styles.tokenInputRow}>
          <TextInput
            value={draft}
            onChangeText={handleChangeText}
            onSubmitEditing={() => commitDraft(draft)}
            onKeyPress={(e) => {
              if (
                e.nativeEvent.key === "Backspace" &&
                draft.length === 0 &&
                keywords.length > 0
              ) {
                onRemoveKeyword(keywords.length - 1);
              }
            }}
            returnKeyType="done"
            submitBehavior="submit"
            placeholder={keywords.length > 0 ? morePlaceholder : placeholder}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.tokenTextInput,
              {
                color: theme.colors.foreground,
                fontSize: fontSizeSm,
              },
            ]}
          />
          {draft.trim().length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => commitDraft(draft)}
              style={[
                styles.tokenAddBtn,
                {
                  backgroundColor: accentColor,
                },
              ]}
            >
              <Icon name="Plus" size={11} color={theme.colors.accentForeground} />
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {addLabel}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// When-If-Then Rule Editor View (Inline in Single Modal)
// ---------------------------------------------------------------------------

interface AutomationRuleEditorViewProps {
  theme: PluginHostProps["theme"];
  hostId?: string;
  compact: boolean;
  initialRule: TriggerRule | null;
  initialTemplateId?: TriggerTemplateId;
  globalDefaultProviderModel: string;
  aiPermissionMode: AiPermissionMode;
  aiAllowedActions?: readonly TriggerAction[];
  aiAllowedAccountIds: readonly string[];
  syncIntervalMinutes: number;
  onEnableAutoSync?: () => Promise<void> | void;
  allAccounts: readonly AccountPublic[];
  allowedAccounts: readonly AccountPublic[];
  workspaces: ReadonlyArray<{ id: string; name?: string | null; workspaceDirectory?: string | null }>;
  agents: ReadonlyArray<{
    agent: { id: string; title?: string | null; cwd?: string | null; status?: string };
  }>;
  saving: boolean;
  permissionChipLabel: (chipId: PermissionChipId) => string;
  templateTitle: (id: TriggerTemplateId) => string;
  onCancel: () => void;
  onSave: (input: TriggerRuleInput) => void;
}

function AutomationRuleEditorView({
  theme,
  hostId,
  compact,
  initialRule,
  initialTemplateId,
  globalDefaultProviderModel,
  aiPermissionMode,
  aiAllowedActions,
  aiAllowedAccountIds,
  syncIntervalMinutes,
  onEnableAutoSync,
  allAccounts,
  allowedAccounts,
  workspaces,
  agents,
  saving,
  permissionChipLabel,
  templateTitle,
  onCancel,
  onSave,
}: AutomationRuleEditorViewProps) {
  const { t, locale } = useEmailTranslation();
  const toast = useToast();
  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;
  const nextRowKeyRef = useRef(1);

  const globalAllowedActions = useMemo(
    () => resolveGlobalAiAllowedActions(aiPermissionMode, aiAllowedActions),
    [aiPermissionMode, aiAllowedActions],
  );

  const templatePrompt = (id: TriggerTemplateId): string => {
    switch (id) {
      case "spam_triage":
        return t("triggers.tplSpamTriagePrompt");
      case "important_alert":
        return t("triggers.tplImportantAlertPrompt");
      case "draft_reply":
        return t("triggers.tplDraftReplyPrompt");
      case "custom":
        return "";
    }
  };

  const resolveTemplateSeed = (id?: TriggerTemplateId) => {
    if (!id || id === "custom") {
      return {
        name: "",
        event: "on_receive" as TriggerEventType,
        prompt: "",
        allowedActions: globalAllowedActions,
        notifyPolicy: "on_error" as TriggerNotifyPolicy,
      };
    }
    const tpl = TRIGGER_RULE_TEMPLATES.find((item) => item.id === id);
    return {
      name: templateTitle(id),
      event: tpl?.event ?? ("on_receive" as TriggerEventType),
      prompt: templatePrompt(id),
      allowedActions: expandTriggerActions(tpl ? tpl.allowedActions : globalAllowedActions),
      notifyPolicy: tpl?.notifyPolicy ?? ("on_error" as TriggerNotifyPolicy),
    };
  };

  const seed = initialRule ? null : resolveTemplateSeed(initialTemplateId);

  const [selectedTemplate, setSelectedTemplate] = useState<TriggerTemplateId>(
    initialTemplateId ?? "custom",
  );
  const [name, setName] = useState(initialRule?.name ?? seed?.name ?? "");
  const [enabled, setEnabled] = useState(initialRule?.enabled ?? true);
  const [event, setEvent] = useState<TriggerEventType>(
    initialRule?.event ?? seed?.event ?? "on_receive",
  );
  const [prompt, setPrompt] = useState(initialRule?.prompt ?? seed?.prompt ?? "");

  // IF pre-filters (scope + structured multi-keyword conditions)
  const [accountIds, setAccountIds] = useState<string[]>(initialRule?.filter.accountIds ?? []);
  const [folder, setFolder] = useState<StoredFolder | "">(initialRule?.filter.folder ?? "");
  const [targetMailbox, setTargetMailbox] = useState(initialRule?.filter.targetMailbox ?? "");
  const [flagChange, setFlagChange] = useState<TriggerFlagChange>(
    initialRule?.filter.flagChange ?? "any",
  );
  const [keywordLogic, setKeywordLogic] = useState<TriggerKeywordLogic>(
    initialRule?.filter.keywordLogic ?? "all",
  );
  const [keywordRows, setKeywordRows] = useState<EditableKeywordConditionRow[]>(() => {
    const initialConditions: TriggerKeywordCondition[] = initialRule
      ? resolveTriggerKeywordConditions(initialRule.filter)
      : [];
    return initialConditions.map((cond, idx) => {
      nextRowKeyRef.current = Math.max(nextRowKeyRef.current, idx + 2);
      return {
        key: `kw_${idx + 1}`,
        field: cond.field,
        operator: cond.operator,
        keywords: [...cond.keywords],
        draft: "",
      };
    });
  });
  const [openDropdownKey, setOpenDropdownKey] = useState<string | null>(null);

  // Advanced options (all backed by sensible CoC defaults)
  const [executionMode, setExecutionMode] = useState<TriggerExecutionMode>(
    initialRule?.executionMode ?? "safe_triage",
  );
  const [allowedActions, setAllowedActions] = useState<TriggerAction[]>(
    initialRule
      ? expandTriggerActions(initialRule.allowedActions)
      : (seed?.allowedActions ?? globalAllowedActions),
  );
  const [sessionMode, setSessionMode] = useState<TriggerSessionMode>(
    initialRule?.sessionMode ?? "fresh",
  );
  const [autoArchive, setAutoArchive] = useState(initialRule?.autoArchive ?? true);
  const [cleanLaunch, setCleanLaunch] = useState(initialRule?.cleanLaunch ?? true);
  const initialModel = parseRuleModelSelection(initialRule);
  const [targetAgentId, setTargetAgentId] = useState(initialRule?.targetAgentId ?? "");
  const [agentProvider, setAgentProvider] = useState(initialModel.provider);
  const [agentModel, setAgentModel] = useState(initialModel.model);
  const [thinkingOptionId, setThinkingOptionId] = useState(initialModel.thinkingOptionId);
  const [workspaceId, setWorkspaceId] = useState(initialRule?.workspaceId ?? "");
  const [agentModeId, setAgentModeId] = useState(initialRule?.agentModeId ?? "");
  const [stopOnMatch, setStopOnMatch] = useState(initialRule?.stopOnMatch ?? false);
  const [allowCascade, setAllowCascade] = useState(initialRule?.allowCascade ?? false);
  const [includeRemoteSync, setIncludeRemoteSync] = useState(
    initialRule?.includeRemoteSync ?? false,
  );
  const [notifyPolicy, setNotifyPolicy] = useState<TriggerNotifyPolicy>(
    initialRule?.notifyPolicy ?? seed?.notifyPolicy ?? "on_error",
  );

  const hasInitialTechOptions = Boolean(
    initialRule &&
      (initialRule.stopOnMatch ||
        initialRule.allowCascade ||
        (initialRule.sessionMode === "fresh" && !initialRule.autoArchive) ||
        (initialRule.sessionMode !== "existing_agent" && initialRule.cleanLaunch === false) ||
        ((initialRule.event === "on_move" || initialRule.event === "on_flag_change") &&
          initialRule.includeRemoteSync)),
  );

  const hasInitialAdvanced = Boolean(
    initialRule &&
      (initialRule.executionMode !== "safe_triage" ||
        initialRule.sessionMode !== "fresh" ||
        Boolean(
          initialModel.provider ||
            initialModel.model ||
            initialModel.thinkingOptionId ||
            initialRule.agentModeId,
        ) ||
        hasInitialTechOptions),
  );

  const [showFilters, setShowFilters] = useState(true);
  const [showAdvanced, setShowAdvanced] = useState(hasInitialAdvanced);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showMoreTech, setShowMoreTech] = useState(hasInitialTechOptions);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [enablingAutoSync, setEnablingAutoSync] = useState(false);

  const providerCatalog = usePaseoProviderCatalog(
    hostId,
    showAdvanced && sessionMode !== "existing_agent",
  );

  const fieldOptions = useMemo<InlineSelectOption[]>(
    () => [
      { value: "from", label: t("triggers.filterFieldFrom") },
      { value: "subject", label: t("triggers.filterFieldSubject") },
      { value: "body", label: t("triggers.filterFieldBody") },
      { value: "subject_or_body", label: t("triggers.filterFieldSubjectOrBody") },
    ],
    [t],
  );

  const operatorOptions = useMemo<InlineSelectOption[]>(
    () => [
      { value: "contains_any", label: t("triggers.filterOpContainsAny") },
      { value: "contains_all", label: t("triggers.filterOpContainsAll") },
      { value: "excludes_any", label: t("triggers.filterOpExcludesAny") },
    ],
    [t],
  );

  const addKeywordRow = (operator: TriggerKeywordOperator = "contains_any") => {
    setKeywordRows((prev) => {
      if (prev.length >= TRIGGER_MAX_KEYWORD_CONDITIONS) return prev;
      const flushed = prev.map((row) => {
        if (!row.draft.trim()) return row;
        const tokens = parseKeywordTokens(row.draft);
        return {
          ...row,
          keywords: mergeKeywordTokens(row.keywords, tokens),
          draft: "",
        };
      });
      const key = `kw_${nextRowKeyRef.current++}`;
      const defaultField: TriggerKeywordField =
        operator === "excludes_any" ? "subject_or_body" : "subject";
      return [
        ...flushed,
        {
          key,
          field: defaultField,
          operator,
          keywords: [],
          draft: "",
        },
      ];
    });
  };

  const updateKeywordRow = (
    key: string,
    updater: (row: EditableKeywordConditionRow) => EditableKeywordConditionRow,
  ) => {
    setKeywordRows((prev) => prev.map((row) => (row.key === key ? updater(row) : row)));
  };

  const removeKeywordRow = (key: string) => {
    setOpenDropdownKey((prev) => (prev && prev.startsWith(`${key}:`) ? null : prev));
    setKeywordRows((prev) => prev.filter((row) => row.key !== key));
  };

  const applyTemplate = (id: TriggerTemplateId) => {
    setSelectedTemplate(id);
    setErrorText(null);
    const next = resolveTemplateSeed(id);
    setName(next.name);
    setEvent(next.event);
    setPrompt(next.prompt);
    setAllowedActions(next.allowedActions);
    setNotifyPolicy(next.notifyPolicy);
  };

  const customMailboxes = useMemo(() => {
    const map = new Map<string, string>();
    const scopedAccounts =
      accountIds.length > 0
        ? allowedAccounts.filter((a) => accountIds.includes(a.id))
        : allowedAccounts;
    for (const acc of scopedAccounts) {
      for (const mb of acc.subscribedMailboxes ?? []) {
        if (!map.has(mb.path)) {
          map.set(mb.path, mb.name || mb.path);
        }
      }
    }
    return Array.from(map.entries()).map(([path, label]) => ({ path, label }));
  }, [allowedAccounts, accountIds]);

  const allowedAccountIdSet = useMemo(
    () => new Set(allowedAccounts.map((a) => a.id)),
    [allowedAccounts],
  );
  const allAccountsById = useMemo(
    () => new Map(allAccounts.map((a) => [a.id, a])),
    [allAccounts],
  );
  const excludedSelectedAccountIds = useMemo(
    () =>
      accountIds.filter((id) =>
        aiAllowedAccountIds.length > 0
          ? !allowedAccountIdSet.has(id)
          : !allAccountsById.has(id),
      ),
    [accountIds, aiAllowedAccountIds, allowedAccountIdSet, allAccountsById],
  );
  const excludedSelectedAccountSet = useMemo(
    () => new Set(excludedSelectedAccountIds),
    [excludedSelectedAccountIds],
  );

  const formatAccountIdLabel = (id: string): string => {
    const acc = allAccountsById.get(id);
    if (!acc) return id;
    const displayName = formatAccountDisplayLabel(acc);
    const emailLabel = formatAccountEmailLabel(acc.email);
    return displayName.toLowerCase() === emailLabel.toLowerCase()
      ? emailLabel
      : `${displayName} (${emailLabel})`;
  };

  const removeExcludedAccounts = () => {
    setAccountIds((prev) => prev.filter((id) => !excludedSelectedAccountSet.has(id)));
  };

  const { effectiveActions, exceedsGlobalActions } = useMemo(
    () => resolveEffectiveTriggerActions(allowedActions, aiPermissionMode, aiAllowedActions),
    [allowedActions, aiPermissionMode, aiAllowedActions],
  );

  const exceedingChipIds = useMemo(
    () => summarizeExceedingPermissionChips(exceedsGlobalActions),
    [exceedsGlobalActions],
  );

  const listSeparator = locale.toLowerCase().startsWith("zh") ? "、" : ", ";
  const exceedingActionsLabel = useMemo(
    () => exceedingChipIds.map(permissionChipLabel).join(listSeparator),
    [exceedingChipIds, permissionChipLabel, listSeparator],
  );

  const handleTogglePermissionChip = (chipId: PermissionChipId) => {
    setAllowedActions((prev) => togglePermissionChip(prev, chipId));
  };

  const toggleAccount = (id: string) => {
    setAccountIds((prev) => (prev.includes(id) ? prev.filter((a) => a !== id) : [...prev, id]));
  };

  const handleSubmit = () => {
    if (!name.trim()) {
      setErrorText(t("triggers.validationNameRequired"));
      return;
    }
    if (!prompt.trim()) {
      setErrorText(t("triggers.validationPromptRequired"));
      return;
    }
    if (executionMode === "full_agent" && sessionMode !== "existing_agent" && !workspaceId.trim()) {
      setShowAdvanced(true);
      setErrorText(t("triggers.validationWorkspaceRequired"));
      return;
    }
    if (sessionMode === "existing_agent" && !targetAgentId.trim()) {
      setShowAdvanced(true);
      setErrorText(t("triggers.validationTargetAgentRequired"));
      return;
    }
    setErrorText(null);
    const cleanedAccountIds = accountIds.filter((id) => !excludedSelectedAccountSet.has(id));
    const resolvedKeywordConditions = normalizeKeywordConditions(
      keywordRows.map((row) => ({
        field: row.field,
        operator: row.operator,
        keywords: mergeKeywordTokens(row.keywords, parseKeywordTokens(row.draft)),
      })),
    );
    const normalizedModel =
      sessionMode !== "existing_agent"
        ? normalizeAgentModelFields(agentProvider, agentModel)
        : {};
    const combinedProviderModel =
      normalizedModel.provider && normalizedModel.model
        ? formatProviderSpec(normalizedModel.provider, normalizedModel.model)
        : "";
    onSave({
      ...(initialRule ? { id: initialRule.id } : {}),
      name: name.trim(),
      enabled,
      event,
      includeRemoteSync:
        event === "on_move" || event === "on_flag_change" ? includeRemoteSync : false,
      filter: {
        accountIds: cleanedAccountIds,
        ...(folder ? { folder } : {}),
        ...(folder === "custom" && targetMailbox.trim()
          ? { targetMailbox: targetMailbox.trim() }
          : {}),
        ...(event === "on_flag_change" ? { flagChange } : {}),
        ...(resolvedKeywordConditions.length > 0
          ? {
              keywordLogic,
              keywordConditions: resolvedKeywordConditions,
            }
          : { keywordConditions: [] }),
      },
      prompt: prompt.trim(),
      executionMode: sessionMode === "existing_agent" ? "safe_triage" : executionMode,
      allowedActions,
      sessionMode,
      autoArchive,
      cleanLaunch,
      ...(sessionMode === "existing_agent" ? { targetAgentId: targetAgentId.trim() } : {}),
      ...(combinedProviderModel ? { providerModel: combinedProviderModel } : {}),
      ...(normalizedModel.provider ? { agentProvider: normalizedModel.provider } : {}),
      ...(normalizedModel.model ? { agentModel: normalizedModel.model } : {}),
      ...(sessionMode !== "existing_agent" && thinkingOptionId.trim()
        ? { thinkingOptionId: thinkingOptionId.trim() }
        : {}),
      ...(executionMode === "full_agent" && sessionMode !== "existing_agent" && workspaceId.trim()
        ? { workspaceId: workspaceId.trim() }
        : {}),
      ...(executionMode === "full_agent" && sessionMode !== "existing_agent" && agentModeId.trim()
        ? { agentModeId: agentModeId.trim() }
        : {}),
      stopOnMatch,
      allowCascade,
      notifyPolicy,
      timeoutSeconds: initialRule?.timeoutSeconds ?? 180,
    });
  };

  const folderSelectValue =
    folder === "custom" && targetMailbox ? `custom:${targetMailbox}` : folder || "__any__";

  const folderOptions = useMemo(() => {
    const base = [
      { label: t("triggers.filterAnyFolder"), value: "__any__" },
      { label: t("folders.inbox"), value: "inbox" },
      { label: t("folders.sent"), value: "sent" },
      { label: t("folders.drafts"), value: "drafts" },
      { label: t("folders.archive"), value: "archive" },
      { label: t("folders.spam"), value: "spam" },
      { label: t("folders.trash"), value: "trash" },
    ];
    for (const mb of customMailboxes) {
      base.push({ label: mb.label, value: `custom:${mb.path}` });
    }
    return base;
  }, [customMailboxes, t]);

  const runModeCard: "single" | "memory" | "advanced" =
    sessionMode === "existing_agent" || executionMode === "full_agent"
      ? "advanced"
      : sessionMode === "reuse_own"
        ? "memory"
        : "single";

  const hasModelOverride = Boolean(
    agentProvider.trim() ||
      agentModel.trim() ||
      thinkingOptionId.trim() ||
      (executionMode === "full_agent" && agentModeId.trim()),
  );

  const techOverrideCount =
    (stopOnMatch ? 1 : 0) +
    (allowCascade ? 1 : 0) +
    (sessionMode === "fresh" && !autoArchive ? 1 : 0) +
    (sessionMode !== "existing_agent" && !cleanLaunch ? 1 : 0) +
    ((event === "on_move" || event === "on_flag_change") && includeRemoteSync ? 1 : 0);

  const actionsDifferFromGlobal = useMemo(() => {
    const a = new Set(effectiveActions);
    const b = new Set(globalAllowedActions);
    if (a.size !== b.size) return true;
    for (const item of a) {
      if (!b.has(item)) return true;
    }
    return false;
  }, [effectiveActions, globalAllowedActions]);

  const advancedSummaryText = useMemo(() => {
    const parts: string[] = [];
    if (runModeCard === "memory") {
      parts.push(t("triggers.runModeMemoryTitle"));
    } else if (sessionMode === "existing_agent") {
      parts.push(t("triggers.runModeExistingTab"));
    } else if (executionMode === "full_agent") {
      parts.push(t("triggers.runModeWorkspaceTab"));
    }

    if (actionsDifferFromGlobal) {
      const chipCount = countActivePermissionChips(effectiveActions);
      parts.push(
        chipCount === 0
          ? t("triggers.advancedSummaryReadOnly")
          : t("triggers.advancedSummaryActions", { count: chipCount }),
      );
    }

    if (notifyPolicy === "on_action") {
      parts.push(t("triggers.notifySegAll"));
    } else if (notifyPolicy === "silent") {
      parts.push(t("triggers.notifySegSilent"));
    }

    if (sessionMode !== "existing_agent" && hasModelOverride) {
      parts.push(t("triggers.advancedSummaryCustomModel"));
    }

    if (techOverrideCount > 0) {
      parts.push(t("triggers.advancedSummaryFlowControl", { count: techOverrideCount }));
    }

    return parts.length > 0 ? parts.join(" · ") : t("triggers.advancedSummaryDefault");
  }, [
    runModeCard,
    sessionMode,
    executionMode,
    actionsDifferFromGlobal,
    effectiveActions,
    notifyPolicy,
    hasModelOverride,
    techOverrideCount,
    t,
  ]);

  const effectiveModelSummary = useMemo(() => {
    const trimmedProvider = agentProvider.trim();
    const trimmedModel = agentModel.trim();
    const trimmedThinking = thinkingOptionId.trim();
    const trimmedMode = executionMode === "full_agent" ? agentModeId.trim() : "";

    let base: string;
    if (trimmedProvider || trimmedModel) {
      const spec =
        trimmedProvider && trimmedModel
          ? formatProviderSpec(trimmedProvider, trimmedModel)
          : trimmedProvider || trimmedModel;
      base = describeProviderModelSummary(spec, providerCatalog.entries);
    } else if (globalDefaultProviderModel.trim()) {
      base = t("triggers.modelSummaryGlobalDefault", {
        summary: describeProviderModelSummary(globalDefaultProviderModel, providerCatalog.entries),
      });
    } else if (providerCatalog.primaryTarget) {
      base = t("triggers.modelSummaryPaseoDefaultWithTarget", {
        summary: `${providerCatalog.primaryTarget.providerLabel} · ${providerCatalog.primaryTarget.modelLabel}`,
      });
    } else {
      base = t("triggers.modelSummaryPaseoDefault");
    }

    const extras: string[] = [];
    if (trimmedThinking) {
      const thinkingLabel =
        FALLBACK_THINKING_OPTIONS.find((opt) => opt.id === trimmedThinking)?.label ??
        trimmedThinking;
      extras.push(thinkingLabel);
    }
    if (trimmedMode) {
      const effectiveProvider =
        trimmedProvider ||
        normalizeAgentModelFields(globalDefaultProviderModel).provider ||
        providerCatalog.primaryTarget?.provider ||
        "";
      const providerEntry = providerCatalog.entries.find((e) => e.provider === effectiveProvider);
      const modeObj = providerEntry?.modes?.find((m) => m.id === trimmedMode);
      extras.push(modeObj ? getModeDisplayLabel(modeObj) : trimmedMode);
    }

    return extras.length > 0 ? `${base} · ${extras.join(" · ")}` : base;
  }, [
    agentProvider,
    agentModel,
    thinkingOptionId,
    agentModeId,
    executionMode,
    globalDefaultProviderModel,
    providerCatalog.entries,
    providerCatalog.primaryTarget,
    t,
  ]);

  const notifyPolicyHint =
    notifyPolicy === "on_action"
      ? t("triggers.notifyHintAll")
      : notifyPolicy === "silent"
        ? t("triggers.notifyHintSilent")
        : t("triggers.notifyHintError");

  const effectiveCleanProvider =
    agentProvider.trim() ||
    normalizeAgentModelFields(globalDefaultProviderModel).provider ||
    providerCatalog.primaryTarget?.provider ||
    "";
  const cleanLaunchProfile = resolveCleanLaunchProfile(effectiveCleanProvider);
  const cleanLaunchHint = !cleanLaunch
    ? t("triggers.cleanLaunchHintOff")
    : cleanLaunchProfile?.level === "full"
      ? t("triggers.cleanLaunchHintFull", { flags: cleanLaunchProfile.flagsSummary })
      : cleanLaunchProfile
        ? t("triggers.cleanLaunchHintPartial", { flags: cleanLaunchProfile.flagsSummary })
        : effectiveCleanProvider
          ? t("triggers.cleanLaunchHintGeneric")
          : t("triggers.cleanLaunchHintAuto");

  const activeKeywordRowCount = keywordRows.filter(
    (row) => row.keywords.length > 0 || row.draft.trim().length > 0,
  ).length;

  const activeFilterCount =
    (accountIds.length > 0 ? 1 : 0) +
    (folder ? 1 : 0) +
    (event === "on_flag_change" && flagChange !== "any" ? 1 : 0) +
    activeKeywordRowCount;

  return (
    <View style={styles.stackGap}>
      <View style={styles.editorTopBar}>
        <Pressable
          accessibilityRole="button"
          disabled={saving}
          onPress={onCancel}
          style={[
            styles.miniBtn,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="ArrowLeft" size={12} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm }}>
            {t("app.back")}
          </Text>
        </Pressable>
      </View>

      {errorText ? (
        <View
          style={[
            styles.warningBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
          <Text style={{ flex: 1, color: theme.colors.statusDanger, fontSize: fontSizeSm }}>
            {errorText}
          </Text>
        </View>
      ) : null}

      {/* Quick-Start Templates (new rule only) */}
      {!initialRule ? (
        <View style={styles.templateSection}>
          <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foregroundMuted }}>
            {t("triggers.templatesLabel")}
          </Text>
          <View style={styles.chipWrap}>
            {TRIGGER_RULE_TEMPLATES.map((tpl) => {
              const active = selectedTemplate === tpl.id;
              return (
                <Pressable
                  key={tpl.id}
                  accessibilityRole="button"
                  onPress={() => applyTemplate(tpl.id)}
                  style={[
                    styles.selectChip,
                    {
                      backgroundColor: active ? theme.colors.accent : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accentForeground : theme.colors.foreground,
                      fontSize: fontSizeSm,
                      fontWeight: active ? "600" : "400",
                    }}
                  >
                    {templateTitle(tpl.id)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Step 1: WHEN — Rule identity & trigger event */}
      <SettingsCard>
        <View
          style={[
            styles.sectionStepHeader,
            { borderBottomColor: theme.colors.border },
          ]}
        >
          <View
            style={[
              styles.stepBadge,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.accent,
              },
            ]}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "700" }}>
              {t("triggers.sectionWhenBadge")}
            </Text>
          </View>
          <Text
            style={{
              flex: 1,
              color: theme.colors.foreground,
              fontSize: fontSizeSm + 1,
              fontWeight: "600",
            }}
          >
            {t("triggers.sectionWhenTitle")}
          </Text>
        </View>

        <SettingsRow label={t("triggers.ruleNameLabel")}>
          <TextInput
            value={name}
            onChangeText={(text) => {
              setName(text);
              if (errorText) setErrorText(null);
            }}
            placeholder={t("triggers.ruleNamePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.textInput,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
                fontSize: fontSizeBase,
              },
            ]}
          />
        </SettingsRow>

        <SettingsSwitch
          label={t("triggers.ruleEnabledLabel")}
          hint={t("triggers.ruleEnabledHint")}
          value={enabled}
          disabled={saving}
          onValueChange={setEnabled}
        />

        <SettingsSelect<TriggerEventType>
          label={t("triggers.eventLabel")}
          value={event}
          options={[
            { label: t("triggers.eventReceive"), value: "on_receive" },
            { label: t("triggers.eventSent"), value: "on_sent" },
            { label: t("triggers.eventMove"), value: "on_move" },
            { label: t("triggers.eventFlagChange"), value: "on_flag_change" },
          ]}
          onValueChange={(next) => {
            if (
              next === "on_receive" ||
              next === "on_sent" ||
              next === "on_move" ||
              next === "on_flag_change"
            ) {
              setEvent(next);
            }
          }}
        />
      </SettingsCard>

      {/* Contextual Warnings (surfaced even while Advanced Options remain collapsed) */}
      {event === "on_receive" && syncIntervalMinutes <= 0 ? (
        <View
          style={[
            styles.warningBanner,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.statusWarning,
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 8,
            },
          ]}
        >
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
            <Text style={{ flex: 1, color: theme.colors.statusWarning, fontSize: fontSizeSm }}>
              {t("triggers.manualSyncWarning")}
            </Text>
          </View>
          {onEnableAutoSync ? (
            <Pressable
              accessibilityRole="button"
              disabled={enablingAutoSync}
              onPress={() => {
                if (enablingAutoSync) return;
                setEnablingAutoSync(true);
                void Promise.resolve()
                  .then(() => onEnableAutoSync())
                  .catch((err) => {
                    toast.error(err instanceof Error ? err.message : t("settings.saveError"));
                  })
                  .finally(() => {
                    setEnablingAutoSync(false);
                  });
              }}
              style={[
                styles.miniBtn,
                {
                  backgroundColor: theme.colors.accent,
                  borderColor: theme.colors.accent,
                  opacity: enablingAutoSync ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="RefreshCw" size={12} color={theme.colors.accentForeground} />
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {t("triggers.enableAutoSyncAction")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {excludedSelectedAccountIds.length > 0 ? (
        <View
          style={[
            styles.warningBanner,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.statusWarning,
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 8,
            },
          ]}
        >
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
            <Text style={{ flex: 1, color: theme.colors.statusWarning, fontSize: fontSizeSm }}>
              {t("triggers.filterExcludedAccountsWarning", {
                accounts: excludedSelectedAccountIds.map(formatAccountIdLabel).join(", "),
              })}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={removeExcludedAccounts}
            style={[
              styles.miniBtn,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.statusWarning,
              },
            ]}
          >
            <Icon name="X" size={12} color={theme.colors.statusWarning} />
            <Text
              style={{
                color: theme.colors.statusWarning,
                fontSize: 11,
                fontWeight: "600",
              }}
            >
              {t("triggers.filterRemoveExcludedAccounts")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {!showAdvanced && exceedsGlobalActions.length > 0 ? (
        <View
          style={[
            styles.warningBanner,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.statusWarning,
            },
          ]}
        >
          <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
          <Text style={{ flex: 1, color: theme.colors.statusWarning, fontSize: fontSizeSm }}>
            {sessionMode === "existing_agent"
              ? t("triggers.existingAgentPermissionWarning", {
                  actions: exceedingActionsLabel,
                })
              : t("triggers.permissionOverrideWarning", {
                  actions: exceedingActionsLabel,
                })}
          </Text>
        </View>
      ) : null}

      {/* Step 2: IF — Zero-Token Pre-filters & Multi-Keyword Condition Builder */}
      <SettingsCard>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setOpenDropdownKey(null);
            setShowFilters((v) => !v);
          }}
          style={[
            styles.collapseHeader,
            showFilters ? { borderBottomWidth: 1, borderBottomColor: theme.colors.border } : null,
          ]}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon
              name={showFilters ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
            <View
              style={[
                styles.stepBadge,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "700" }}>
                {t("triggers.sectionIfBadge")}
              </Text>
            </View>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: fontSizeSm + 1,
                fontWeight: "600",
              }}
            >
              {t("triggers.sectionIfTitle")}
            </Text>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {activeFilterCount > 0
              ? t("triggers.filterSummaryCounts", { conditions: activeFilterCount })
              : t("triggers.filterSummaryNone")}
          </Text>
        </Pressable>

        {showFilters ? (
          <>
            {allowedAccounts.length > 1 || excludedSelectedAccountIds.length > 0 ? (
              <SettingsRow
                label={t("triggers.filterAccountsLabel")}
                hint={t("triggers.filterAccountsHint")}
              >
                <View style={styles.chipWrap}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setAccountIds([])}
                    style={[
                      styles.selectChip,
                      {
                        backgroundColor:
                          accountIds.length === 0 ? theme.colors.accent : theme.colors.surface0,
                        borderColor:
                          accountIds.length === 0 ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color:
                          accountIds.length === 0
                            ? theme.colors.accentForeground
                            : theme.colors.foreground,
                        fontSize: fontSizeSm,
                        fontWeight: accountIds.length === 0 ? "600" : "400",
                      }}
                    >
                      {t("triggers.filterAllAllowedAccounts")}
                    </Text>
                  </Pressable>
                  {allowedAccounts.map((acc) => {
                    const selected = accountIds.includes(acc.id);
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
                        onPress={() => toggleAccount(acc.id)}
                        style={[
                          styles.selectChip,
                          {
                            backgroundColor: selected
                              ? theme.colors.accent
                              : theme.colors.surface0,
                            borderColor: selected ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={{
                            color: selected
                              ? theme.colors.accentForeground
                              : theme.colors.foreground,
                            fontSize: fontSizeSm,
                            maxWidth: 200,
                          }}
                        >
                          {chipLabel}
                        </Text>
                      </Pressable>
                    );
                  })}
                  {excludedSelectedAccountIds.map((id) => (
                    <Pressable
                      key={`excluded-${id}`}
                      accessibilityRole="button"
                      onPress={() => toggleAccount(id)}
                      style={[
                        styles.selectChip,
                        {
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.statusWarning,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          color: theme.colors.statusWarning,
                          fontSize: fontSizeSm,
                          maxWidth: 180,
                        }}
                      >
                        {formatAccountIdLabel(id)}
                      </Text>
                      <Icon name="X" size={11} color={theme.colors.statusWarning} />
                    </Pressable>
                  ))}
                </View>
              </SettingsRow>
            ) : null}

            <SettingsSelect
              label={
                event === "on_move"
                  ? t("triggers.filterTargetFolderLabel")
                  : t("triggers.filterFolderLabel")
              }
              value={folderSelectValue}
              options={folderOptions}
              onValueChange={(next) => {
                if (next === "__any__") {
                  setFolder("");
                  setTargetMailbox("");
                } else if (next.startsWith("custom:")) {
                  setFolder("custom");
                  setTargetMailbox(next.slice("custom:".length));
                } else {
                  setFolder(next as StoredFolder);
                  setTargetMailbox("");
                }
              }}
            />

            {event === "on_flag_change" ? (
              <SettingsSelect<TriggerFlagChange>
                label={t("triggers.filterFlagChangeLabel")}
                value={flagChange}
                options={[
                  { label: t("triggers.filterFlagAny"), value: "any" },
                  { label: t("triggers.filterFlagRead"), value: "read" },
                  { label: t("triggers.filterFlagUnread"), value: "unread" },
                  { label: t("triggers.filterFlagStarred"), value: "starred" },
                  { label: t("triggers.filterFlagUnstarred"), value: "unstarred" },
                ]}
                onValueChange={(next) => {
                  if (
                    next === "any" ||
                    next === "read" ||
                    next === "unread" ||
                    next === "starred" ||
                    next === "unstarred"
                  ) {
                    setFlagChange(next);
                  }
                }}
              />
            ) : null}

            {/* Structured Keyword Conditions Builder */}
            <View style={styles.keywordBuilderSection}>
              <View style={styles.keywordBuilderHeader}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: fontSizeSm + 1,
                      fontWeight: "600",
                    }}
                  >
                    {t("triggers.filterKeywordsTitle")}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("triggers.filterKeywordsHint")}
                  </Text>
                </View>

                {keywordRows.length > 0 ? (
                  <View
                    style={[
                      styles.logicSegmented,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: keywordLogic === "all" }}
                      onPress={() => setKeywordLogic("all")}
                      style={[
                        styles.logicSegBtn,
                        keywordLogic === "all"
                          ? {
                              backgroundColor: theme.colors.accent,
                            }
                          : null,
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: keywordLogic === "all" ? "600" : "500",
                          color:
                            keywordLogic === "all"
                              ? theme.colors.accentForeground
                              : theme.colors.foregroundMuted,
                        }}
                      >
                        {t("triggers.filterLogicAll")}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: keywordLogic === "any" }}
                      onPress={() => setKeywordLogic("any")}
                      style={[
                        styles.logicSegBtn,
                        keywordLogic === "any"
                          ? {
                              backgroundColor: theme.colors.accent,
                            }
                          : null,
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: keywordLogic === "any" ? "600" : "500",
                          color:
                            keywordLogic === "any"
                              ? theme.colors.accentForeground
                              : theme.colors.foregroundMuted,
                        }}
                      >
                        {t("triggers.filterLogicAny")}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>

              {keywordRows.length === 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
                  {t("triggers.filterKeywordsEmpty")}
                </Text>
              ) : (
                <View style={styles.conditionRowsList}>
                  {keywordRows.map((row) => {
                    const fieldDropdownKey = `${row.key}:field`;
                    const opDropdownKey = `${row.key}:op`;
                    const isExclude = row.operator === "excludes_any";
                    return (
                      <View
                        key={row.key}
                        style={[
                          styles.conditionRowCard,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: isExclude
                              ? theme.colors.statusDanger
                              : theme.colors.border,
                          },
                        ]}
                      >
                        <View
                          style={[
                            styles.conditionSelectsRow,
                            compact ? styles.conditionSelectsRowCompact : null,
                          ]}
                        >
                          <View style={styles.conditionSelectCell}>
                            <InlineSelect
                              compact
                              inlineLabel={t("triggers.filterFieldLabel")}
                              value={row.field}
                              options={fieldOptions}
                              expanded={openDropdownKey === fieldDropdownKey}
                              cancelLabel={t("app.cancel")}
                              onToggle={() =>
                                setOpenDropdownKey((prev) =>
                                  prev === fieldDropdownKey ? null : fieldDropdownKey,
                                )
                              }
                              onClose={() =>
                                setOpenDropdownKey((prev) =>
                                  prev === fieldDropdownKey ? null : prev,
                                )
                              }
                              onValueChange={(next) => {
                                if (
                                  next === "from" ||
                                  next === "subject" ||
                                  next === "body" ||
                                  next === "subject_or_body"
                                ) {
                                  updateKeywordRow(row.key, (r) => ({ ...r, field: next }));
                                }
                                setOpenDropdownKey(null);
                              }}
                              theme={theme}
                            />
                          </View>

                          <View style={styles.conditionSelectCell}>
                            <InlineSelect
                              compact
                              inlineLabel={t("triggers.filterOperatorLabel")}
                              value={row.operator}
                              options={operatorOptions}
                              expanded={openDropdownKey === opDropdownKey}
                              cancelLabel={t("app.cancel")}
                              onToggle={() =>
                                setOpenDropdownKey((prev) =>
                                  prev === opDropdownKey ? null : opDropdownKey,
                                )
                              }
                              onClose={() =>
                                setOpenDropdownKey((prev) =>
                                  prev === opDropdownKey ? null : prev,
                                )
                              }
                              onValueChange={(next) => {
                                if (
                                  next === "contains_any" ||
                                  next === "contains_all" ||
                                  next === "excludes_any"
                                ) {
                                  updateKeywordRow(row.key, (r) => ({ ...r, operator: next }));
                                }
                                setOpenDropdownKey(null);
                              }}
                              theme={theme}
                            />
                          </View>

                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t("triggers.filterRemoveCondition")}
                            onPress={() => removeKeywordRow(row.key)}
                            style={[
                              styles.removeConditionBtn,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                          </Pressable>
                        </View>

                        <KeywordTokenInput
                          keywords={row.keywords}
                          draft={row.draft}
                          isExclude={isExclude}
                          placeholder={t("triggers.filterKeywordInputPlaceholder")}
                          morePlaceholder={t("triggers.filterKeywordInputMorePlaceholder")}
                          addLabel={t("triggers.filterAddKeywordAction")}
                          removeLabelFor={(keyword) =>
                            t("triggers.filterRemoveKeyword", { keyword })
                          }
                          theme={theme}
                          onDraftChange={(next) =>
                            updateKeywordRow(row.key, (r) => ({ ...r, draft: next }))
                          }
                          onCommitTokens={(tokens) =>
                            updateKeywordRow(row.key, (r) => ({
                              ...r,
                              keywords: mergeKeywordTokens(r.keywords, tokens),
                            }))
                          }
                          onRemoveKeyword={(idx) =>
                            updateKeywordRow(row.key, (r) => ({
                              ...r,
                              keywords: r.keywords.filter((_, i) => i !== idx),
                            }))
                          }
                        />
                      </View>
                    );
                  })}
                </View>
              )}

              {keywordRows.length < TRIGGER_MAX_KEYWORD_CONDITIONS ? (
                <View style={styles.addConditionRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => addKeywordRow("contains_any")}
                    style={[
                      styles.addConditionBtn,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.accent,
                      },
                    ]}
                  >
                    <Icon name="Plus" size={12} color={theme.colors.accent} />
                    <Text
                      style={{
                        color: theme.colors.accent,
                        fontSize: fontSizeSm,
                        fontWeight: "600",
                      }}
                    >
                      {t("triggers.filterAddIncludeCondition")}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => addKeywordRow("excludes_any")}
                    style={[
                      styles.addConditionBtn,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.statusDanger,
                      },
                    ]}
                  >
                    <Icon name="Minus" size={12} color={theme.colors.statusDanger} />
                    <Text
                      style={{
                        color: theme.colors.statusDanger,
                        fontSize: fontSizeSm,
                        fontWeight: "600",
                      }}
                    >
                      {t("triggers.filterAddExcludeCondition")}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          </>
        ) : null}
      </SettingsCard>

      {/* Step 3: THEN — Agent Prompt Instructions */}
      <SettingsCard>
        <View
          style={[
            styles.sectionStepHeader,
            { borderBottomColor: theme.colors.border },
          ]}
        >
          <View
            style={[
              styles.stepBadge,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.accent,
              },
            ]}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "700" }}>
              {t("triggers.sectionThenBadge")}
            </Text>
          </View>
          <Text
            style={{
              flex: 1,
              color: theme.colors.foreground,
              fontSize: fontSizeSm + 1,
              fontWeight: "600",
            }}
          >
            {t("triggers.sectionThenTitle")}
          </Text>
        </View>

        <SettingsRow
          label={t("triggers.promptLabel")}
          hint={t("triggers.promptHint", { vars: TEMPLATE_VARS_TEXT })}
        >
          <TextInput
            value={prompt}
            onChangeText={(text) => {
              setPrompt(text);
              if (errorText) setErrorText(null);
            }}
            multiline
            numberOfLines={4}
            placeholder={t("triggers.promptPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.promptInput,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
                fontSize: fontSizeSm,
              },
            ]}
          />
        </SettingsRow>
      </SettingsCard>

        {/* Collapsible Advanced Options (Version A) */}
        <SettingsCard>
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowAdvanced((v) => !v)}
            style={[
              styles.collapseHeader,
              showAdvanced
                ? { borderBottomWidth: 1, borderBottomColor: theme.colors.border }
                : null,
            ]}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <Icon
                name={showAdvanced ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={theme.colors.foregroundMuted}
              />
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: fontSizeSm + 1,
                  fontWeight: "600",
                }}
              >
                {t("triggers.advancedTitle")}
              </Text>
            </View>
            <View style={styles.advancedHeaderRight}>
              {!showAdvanced && exceedingChipIds.length > 0 ? (
                <View
                  style={[
                    styles.inlineWarnBadge,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.statusWarning,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: theme.colors.statusWarning,
                      fontSize: 10,
                      fontWeight: "600",
                    }}
                  >
                    {t("triggers.chipExceedsGlobalBadge")}
                  </Text>
                </View>
              ) : null}
              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                  flexShrink: 1,
                  textAlign: "right",
                }}
              >
                {advancedSummaryText}
              </Text>
            </View>
          </Pressable>

          {showAdvanced ? (
            <>
              {/* 1. Run Mode (3-card intent selector) */}
              <SettingsRow label={t("triggers.runModeLabel")}>
                <View style={{ gap: 10 }}>
                  <View
                    style={[
                      styles.runModeGrid,
                      compact ? styles.runModeGridCompact : null,
                    ]}
                  >
                    {(
                      [
                        {
                          id: "single" as const,
                          icon: "Zap",
                          title: t("triggers.runModeSingleTitle"),
                          desc: t("triggers.runModeSingleDesc"),
                          showDefaultBadge: true,
                          onSelect: () => {
                            setExecutionMode("safe_triage");
                            setSessionMode("fresh");
                          },
                        },
                        {
                          id: "memory" as const,
                          icon: "History",
                          title: t("triggers.runModeMemoryTitle"),
                          desc: t("triggers.runModeMemoryDesc"),
                          showDefaultBadge: false,
                          onSelect: () => {
                            setExecutionMode("safe_triage");
                            setSessionMode("reuse_own");
                          },
                        },
                        {
                          id: "advanced" as const,
                          icon: "Layers",
                          title: t("triggers.runModeAdvancedTitle"),
                          desc: t("triggers.runModeAdvancedDesc"),
                          showDefaultBadge: false,
                          onSelect: () => {
                            if (
                              executionMode !== "full_agent" &&
                              sessionMode !== "existing_agent"
                            ) {
                              setExecutionMode("full_agent");
                              setSessionMode("fresh");
                            }
                          },
                        },
                      ] as const
                    ).map((card) => {
                      const active = runModeCard === card.id;
                      return (
                        <Pressable
                          key={card.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={card.onSelect}
                          style={[
                            styles.runModeCard,
                            compact ? null : styles.runModeCardWide,
                            {
                              backgroundColor: active
                                ? theme.colors.surface1
                                : theme.colors.surface0,
                              borderColor: active
                                ? theme.colors.accent
                                : theme.colors.border,
                            },
                          ]}
                        >
                          <View style={styles.runModeCardHeader}>
                            <Icon
                              name={card.icon}
                              size={13}
                              color={
                                active ? theme.colors.accent : theme.colors.foregroundMuted
                              }
                            />
                            <Text
                              numberOfLines={1}
                              style={{
                                flex: 1,
                                color: theme.colors.foreground,
                                fontSize: fontSizeSm,
                                fontWeight: active ? "600" : "500",
                              }}
                            >
                              {card.title}
                            </Text>
                            {card.showDefaultBadge && active ? (
                              <View
                                style={[
                                  styles.defaultMiniBadge,
                                  {
                                    backgroundColor: theme.colors.accent,
                                  },
                                ]}
                              >
                                <Text
                                  style={{
                                    color: theme.colors.accentForeground,
                                    fontSize: 10,
                                    fontWeight: "600",
                                  }}
                                >
                                  {t("triggers.runModeDefaultBadge")}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text
                            style={{
                              color: theme.colors.foregroundMuted,
                              fontSize: 11,
                              lineHeight: 15,
                            }}
                          >
                            {card.desc}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  {runModeCard === "advanced" ? (
                    <View
                      style={[
                        styles.runModeSubPanel,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.segmentedBar,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{
                            selected: sessionMode !== "existing_agent",
                          }}
                          onPress={() => {
                            setExecutionMode("full_agent");
                            if (sessionMode === "existing_agent") {
                              setSessionMode("fresh");
                            }
                          }}
                          style={[
                            styles.segmentedBtn,
                            sessionMode !== "existing_agent"
                              ? { backgroundColor: theme.colors.accent }
                              : null,
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: fontSizeSm,
                              fontWeight:
                                sessionMode !== "existing_agent" ? "600" : "500",
                              color:
                                sessionMode !== "existing_agent"
                                  ? theme.colors.accentForeground
                                  : theme.colors.foregroundMuted,
                            }}
                          >
                            {t("triggers.runModeWorkspaceTab")}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{
                            selected: sessionMode === "existing_agent",
                          }}
                          onPress={() => {
                            setSessionMode("existing_agent");
                            setShowModelPicker(false);
                          }}
                          style={[
                            styles.segmentedBtn,
                            sessionMode === "existing_agent"
                              ? { backgroundColor: theme.colors.accent }
                              : null,
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: fontSizeSm,
                              fontWeight:
                                sessionMode === "existing_agent" ? "600" : "500",
                              color:
                                sessionMode === "existing_agent"
                                  ? theme.colors.accentForeground
                                  : theme.colors.foregroundMuted,
                            }}
                          >
                            {t("triggers.runModeExistingTab")}
                          </Text>
                        </Pressable>
                      </View>

                      {sessionMode === "existing_agent" ? (
                        <View style={{ gap: 8 }}>
                          {agents.length > 0 ? (
                            <SettingsSelect
                              label={t("triggers.targetAgentPlaceholder")}
                              value={
                                agents.some((a) => a.agent.id === targetAgentId)
                                  ? targetAgentId
                                  : "__manual__"
                              }
                              options={[
                                {
                                  label: t("triggers.targetAgentIdPlaceholder"),
                                  value: "__manual__",
                                },
                                ...agents.map((a) => ({
                                  label: `${a.agent.title || a.agent.id} (${a.agent.id.slice(0, 8)})`,
                                  value: a.agent.id,
                                })),
                              ]}
                              onValueChange={(next) => {
                                if (next !== "__manual__") {
                                  setTargetAgentId(next);
                                }
                              }}
                            />
                          ) : (
                            <Text
                              style={{
                                color: theme.colors.foregroundMuted,
                                fontSize: fontSizeSm,
                              }}
                            >
                              {t("triggers.targetAgentEmpty")}
                            </Text>
                          )}
                          <TextInput
                            value={targetAgentId}
                            onChangeText={setTargetAgentId}
                            placeholder={t("triggers.targetAgentIdPlaceholder")}
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={[
                              styles.textInput,
                              {
                                color: theme.colors.foreground,
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
                                fontSize: fontSizeSm,
                              },
                            ]}
                          />
                          <View
                            style={[
                              styles.infoBanner,
                              {
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
                            <Text
                              style={{
                                flex: 1,
                                color: theme.colors.foregroundMuted,
                                fontSize: 11,
                              }}
                            >
                              {t("triggers.existingAgentPolicyNotice")}
                            </Text>
                          </View>
                        </View>
                      ) : (
                        <View style={{ gap: 6 }}>
                          {workspaces.length > 0 ? (
                            <SettingsSelect
                              label={t("triggers.workspaceLabel")}
                              value={workspaceId || "__none__"}
                              options={[
                                {
                                  label: t("triggers.workspacePlaceholder"),
                                  value: "__none__",
                                },
                                ...workspaces.map((ws) => ({
                                  label: ws.name || ws.workspaceDirectory || ws.id,
                                  value: ws.id,
                                })),
                              ]}
                              onValueChange={(next) => {
                                setWorkspaceId(next === "__none__" ? "" : next);
                              }}
                            />
                          ) : (
                            <View style={{ gap: 4 }}>
                              <Text
                                style={{
                                  color: theme.colors.foregroundMuted,
                                  fontSize: 11,
                                }}
                              >
                                {t("triggers.workspaceEmpty")}
                              </Text>
                              <TextInput
                                value={workspaceId}
                                onChangeText={setWorkspaceId}
                                placeholder={t("triggers.workspacePlaceholder")}
                                placeholderTextColor={theme.colors.foregroundMuted}
                                style={[
                                  styles.textInput,
                                  {
                                    color: theme.colors.foreground,
                                    backgroundColor: theme.colors.surface1,
                                    borderColor: theme.colors.border,
                                    fontSize: fontSizeSm,
                                  },
                                ]}
                              />
                            </View>
                          )}

                          <SettingsSwitch
                            label={t("triggers.reuseWorkspaceSessionLabel")}
                            hint={t("triggers.reuseWorkspaceSessionHint")}
                            value={sessionMode === "reuse_own"}
                            onValueChange={(next) =>
                              setSessionMode(next ? "reuse_own" : "fresh")
                            }
                          />
                        </View>
                      )}
                    </View>
                  ) : null}
                </View>
              </SettingsRow>

              {/* 2. Allowed Email Actions (5 direct toggle chips) */}
              <SettingsRow
                label={t("triggers.allowedActionsLabel")}
                hint={t("triggers.allowedActionsHint")}
              >
                <View style={{ gap: 8 }}>
                  <View style={styles.chipWrap}>
                    {EMAIL_PERMISSION_CHIPS.map((chip) => {
                      const selected = isPermissionChipActive(allowedActions, chip.id);
                      const exceedsGlobal = isPermissionChipExceedingGlobal(
                        allowedActions,
                        exceedsGlobalActions,
                        chip.id,
                      );
                      return (
                        <Pressable
                          key={chip.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => handleTogglePermissionChip(chip.id)}
                          style={[
                            styles.permChip,
                            {
                              backgroundColor: selected
                                ? exceedsGlobal
                                  ? theme.colors.surface1
                                  : theme.colors.accent
                                : theme.colors.surface0,
                              borderColor: selected
                                ? exceedsGlobal
                                  ? theme.colors.statusWarning
                                  : theme.colors.accent
                                : theme.colors.border,
                            },
                          ]}
                        >
                          {selected ? (
                            <Icon
                              name={exceedsGlobal ? "AlertTriangle" : "Check"}
                              size={12}
                              color={
                                exceedsGlobal
                                  ? theme.colors.statusWarning
                                  : theme.colors.accentForeground
                              }
                            />
                          ) : null}
                          <Text
                            style={{
                              color: selected
                                ? exceedsGlobal
                                  ? theme.colors.statusWarning
                                  : theme.colors.accentForeground
                                : theme.colors.foreground,
                              fontSize: fontSizeSm,
                              fontWeight: selected ? "600" : "400",
                            }}
                          >
                            {permissionChipLabel(chip.id)}
                          </Text>
                          {exceedsGlobal ? (
                            <View
                              style={[
                                styles.chipMiniTag,
                                {
                                  borderColor: theme.colors.statusWarning,
                                  backgroundColor: theme.colors.surface0,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  color: theme.colors.statusWarning,
                                  fontSize: 10,
                                  fontWeight: "600",
                                }}
                              >
                                {t("triggers.chipExceedsGlobalBadge")}
                              </Text>
                            </View>
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>

                  {exceedingChipIds.length > 0 ? (
                    <View
                      style={[
                        styles.warningBanner,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.statusWarning,
                        },
                      ]}
                    >
                      <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                      <Text
                        style={{ flex: 1, color: theme.colors.statusWarning, fontSize: fontSizeSm }}
                      >
                        {sessionMode === "existing_agent"
                          ? t("triggers.existingAgentPermissionWarning", {
                              actions: exceedingActionsLabel,
                            })
                          : t("triggers.permissionOverrideWarning", {
                              actions: exceedingActionsLabel,
                            })}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </SettingsRow>

              {/* 3. Notification Policy (3-option segmented bar + dynamic 1-line hint) */}
              <SettingsRow
                label={t("triggers.notifyPolicyLabel")}
                hint={notifyPolicyHint}
              >
                <View
                  style={[
                    styles.segmentedBar,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  {(
                    [
                      { value: "on_action" as const, label: t("triggers.notifySegAll") },
                      { value: "on_error" as const, label: t("triggers.notifySegError") },
                      { value: "silent" as const, label: t("triggers.notifySegSilent") },
                    ] as const
                  ).map((opt) => {
                    const active = notifyPolicy === opt.value;
                    return (
                      <Pressable
                        key={opt.value}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => setNotifyPolicy(opt.value)}
                        style={[
                          styles.segmentedBtn,
                          active ? { backgroundColor: theme.colors.accent } : null,
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: fontSizeSm,
                            fontWeight: active ? "600" : "500",
                            color: active
                              ? theme.colors.accentForeground
                              : theme.colors.foregroundMuted,
                          }}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </SettingsRow>

              {/* 4. AI Model (Single-line summary + Change toggle) */}
              {sessionMode !== "existing_agent" ? (
                <SettingsRow label={t("triggers.modelOverrideLabel")}>
                  <View style={{ gap: 8 }}>
                    <View
                      style={[
                        styles.modelSummaryBar,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        ellipsizeMode="tail"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          color: theme.colors.foreground,
                          fontSize: fontSizeSm,
                          fontWeight: hasModelOverride ? "600" : "400",
                        }}
                      >
                        {effectiveModelSummary}
                      </Text>
                      {hasModelOverride ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            setAgentProvider("");
                            setAgentModel("");
                            setThinkingOptionId("");
                            setAgentModeId("");
                          }}
                          style={styles.modelResetLink}
                        >
                          <Text
                            style={{
                              color: theme.colors.foregroundMuted,
                              fontSize: 11,
                              fontWeight: "500",
                            }}
                          >
                            {t("triggers.modelResetAction")}
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setShowModelPicker((v) => !v)}
                        style={[
                          styles.miniBtn,
                          {
                            backgroundColor: showModelPicker
                              ? theme.colors.accent
                              : theme.colors.surface1,
                            borderColor: showModelPicker
                              ? theme.colors.accent
                              : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: showModelPicker
                              ? theme.colors.accentForeground
                              : theme.colors.foreground,
                            fontSize: 11,
                            fontWeight: "600",
                          }}
                        >
                          {showModelPicker
                            ? t("triggers.modelDoneAction")
                            : t("triggers.modelChangeAction")}
                        </Text>
                      </Pressable>
                    </View>

                    {showModelPicker ? (
                      <AgentModelPicker
                        compact
                        hostId={hostId}
                        open={showAdvanced && showModelPicker}
                        provider={agentProvider}
                        model={agentModel}
                        thinking={thinkingOptionId}
                        modeId={executionMode === "full_agent" ? agentModeId : undefined}
                        defaultProviderModel={globalDefaultProviderModel}
                        onChange={(next) => {
                          setAgentProvider(next.provider);
                          setAgentModel(next.model);
                          setThinkingOptionId(next.thinking);
                          if (next.modeId !== undefined) {
                            setAgentModeId(next.modeId);
                          }
                          if (errorText) setErrorText(null);
                        }}
                        theme={theme}
                      />
                    ) : null}
                  </View>
                </SettingsRow>
              ) : null}

              {/* 5. Secondary Collapse: More Technical Options (Flow Control & Sync) */}
              <View
                style={[
                  styles.moreTechSection,
                  { borderTopColor: theme.colors.border },
                ]}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setShowMoreTech((v) => !v)}
                  style={styles.moreTechHeader}
                >
                  <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Icon
                      name={showMoreTech ? "ChevronDown" : "ChevronRight"}
                      size={13}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        color: theme.colors.foregroundMuted,
                        fontSize: fontSizeSm,
                        fontWeight: "500",
                      }}
                    >
                      {t("triggers.moreTechTitle")}
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.badge,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor:
                          techOverrideCount > 0 ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color:
                          techOverrideCount > 0
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted,
                        fontSize: 10,
                        fontWeight: techOverrideCount > 0 ? "600" : "400",
                      }}
                    >
                      {techOverrideCount > 0
                        ? t("triggers.moreTechActiveCount", { count: techOverrideCount })
                        : t("triggers.moreTechAllDefault")}
                    </Text>
                  </View>
                </Pressable>

                {showMoreTech ? (
                  <View>
                    <SettingsSwitch
                      label={t("triggers.stopOnMatchLabel")}
                      hint={t("triggers.stopOnMatchHint")}
                      value={stopOnMatch}
                      onValueChange={setStopOnMatch}
                    />

                    <SettingsSwitch
                      label={t("triggers.allowCascadeLabel")}
                      hint={t("triggers.allowCascadeHint")}
                      value={allowCascade}
                      onValueChange={setAllowCascade}
                    />

                    {sessionMode !== "existing_agent" ? (
                      <SettingsSwitch
                        label={t("triggers.cleanLaunchLabel")}
                        hint={cleanLaunchHint}
                        value={cleanLaunch}
                        onValueChange={setCleanLaunch}
                      />
                    ) : null}

                    {sessionMode === "fresh" ? (
                      <SettingsSwitch
                        label={t("triggers.autoArchiveLabel")}
                        hint={t("triggers.autoArchiveHint")}
                        value={autoArchive}
                        onValueChange={setAutoArchive}
                      />
                    ) : null}

                    {event === "on_move" || event === "on_flag_change" ? (
                      <SettingsSwitch
                        label={t("triggers.includeRemoteSyncLabel")}
                        hint={t("triggers.includeRemoteSyncHint")}
                        value={includeRemoteSync}
                        onValueChange={setIncludeRemoteSync}
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>
            </>
          ) : null}
        </SettingsCard>

        <View style={styles.modalFooter}>
          <Pressable
            accessibilityRole="button"
            disabled={saving}
            onPress={onCancel}
            style={[
              styles.footerBtn,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "600" }}>
              {t("app.cancel")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={saving}
            onPress={handleSubmit}
            style={[
              styles.footerBtn,
              {
                backgroundColor: theme.colors.accent,
                borderColor: theme.colors.accent,
                opacity: saving ? 0.5 : 1,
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
              {t("app.save")}
            </Text>
          </Pressable>
        </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stackGap: {
    gap: 12,
  },
  tabBar: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 7,
    borderWidth: 1,
    gap: 4,
  },
  tabBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderRadius: 5,
    borderWidth: 1,
    borderColor: "transparent",
  },
  disabledCard: {
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    padding: 20,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 14,
  },
  emptyWrap: {
    paddingHorizontal: 14,
    paddingBottom: 14,
    gap: 10,
  },
  templateSection: {
    gap: 6,
  },
  templateChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  collapseHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 11,
    gap: 8,
  },
  textInput: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  promptInput: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 88,
    textAlignVertical: "top",
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 10,
  },
  headerBtnGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  primaryChipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 5,
  },
  listWrap: {
    paddingHorizontal: 12,
    paddingBottom: 12,
    gap: 8,
  },
  ruleCard: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 10,
    gap: 8,
  },
  ruleTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  badgeWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
  },
  badge: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  ruleSwitchTrack: {
    flexShrink: 0,
    marginLeft: 8,
    width: 36,
    height: 20,
    borderRadius: 10,
    borderWidth: 1,
    padding: 2,
    justifyContent: "center",
  },
  ruleSwitchThumb: {
    width: 14,
    height: 14,
    borderRadius: 7,
  },
  ruleActionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  miniBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  runCard: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 10,
    gap: 4,
  },
  runTopLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  runActionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },
  showMoreBtn: {
    borderWidth: 1,
    borderRadius: 5,
    paddingVertical: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  chipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  selectChip: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  warningBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    padding: 10,
    borderRadius: 5,
    borderWidth: 1,
  },
  modalFooter: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 4,
  },
  footerBtn: {
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  editorTopBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-start",
  },
  chatModalContent: {
    flex: 1,
    minHeight: 0,
  },
  chatBodyWrap: {
    flex: 1,
    minHeight: 0,
  },
  modalScroll: {
    flex: 1,
    minHeight: 0,
  },
  chatViewRoot: {
    flex: 1,
    minHeight: 0,
    gap: 10,
  },
  infoBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 5,
    borderWidth: 1,
  },
  chatHeaderActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  chatFrameWrap: {
    flex: 1,
    minHeight: 0,
    borderWidth: 1,
    borderRadius: 6,
    overflow: "hidden",
  },
  sectionStepHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  stepBadge: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  keywordBuilderSection: {
    paddingHorizontal: 14,
    paddingVertical: 11,
    gap: 10,
  },
  keywordBuilderHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  logicSegmented: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 6,
    padding: 2,
    gap: 2,
  },
  logicSegBtn: {
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  conditionRowsList: {
    gap: 8,
  },
  conditionRowCard: {
    borderWidth: 1,
    borderRadius: 7,
    padding: 9,
    gap: 8,
  },
  conditionSelectsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  conditionSelectsRowCompact: {
    flexWrap: "wrap",
  },
  conditionSelectCell: {
    flex: 1,
    minWidth: 120,
  },
  removeConditionBtn: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  tokenBox: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 6,
  },
  tokenChipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
  },
  keywordChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 5,
    paddingLeft: 7,
    paddingRight: 5,
    paddingVertical: 3,
  },
  keywordChipRemove: {
    padding: 1,
  },
  tokenInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  tokenTextInput: {
    flex: 1,
    minHeight: 24,
    paddingHorizontal: 2,
    paddingVertical: 2,
  },
  tokenAddBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderRadius: 4,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  addConditionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  addConditionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  advancedHeaderRight: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 6,
    minWidth: 0,
  },
  inlineWarnBadge: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    flexShrink: 0,
  },
  runModeGrid: {
    flexDirection: "row",
    gap: 8,
  },
  runModeGridCompact: {
    flexDirection: "column",
  },
  runModeCard: {
    borderWidth: 1,
    borderRadius: 7,
    padding: 9,
    gap: 4,
  },
  runModeCardWide: {
    flex: 1,
    minWidth: 0,
  },
  runModeCardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  defaultMiniBadge: {
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  runModeSubPanel: {
    borderWidth: 1,
    borderRadius: 7,
    padding: 10,
    gap: 10,
  },
  segmentedBar: {
    flexDirection: "row",
    borderWidth: 1,
    borderRadius: 6,
    padding: 2,
    gap: 2,
  },
  segmentedBtn: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  permChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  chipMiniTag: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  modelSummaryBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  modelResetLink: {
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  moreTechSection: {
    borderTopWidth: 1,
  },
  moreTechHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
});
