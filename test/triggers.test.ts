import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
  PaseoAgentCreateOptions,
  PaseoAgentHandle,
  PaseoAgentRunOptions,
  PaseoAgentRunResult,
  PaseoAgentUpdate,
  PaseoApi,
  PaseoWorkspaceAgentCreateOptions,
} from "@getpaseo/client";
import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginNotifications,
  PluginNotificationSendInput,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import contributeServer from "../index.server";
import {
  EMAIL_TRIGGER_METADATA_KEY,
  EmailAgentTools,
  type EmailTriggerAgentMetadata,
} from "../server/agent-tools";
import { EmailService } from "../server/service";
import { EmailTriggerEngine } from "../server/triggers";
import {
  deleteTriggerRuleRpc,
  getTriggersStateRpc,
  isValidProviderModel,
  reorderTriggerRulesRpc,
  saveTriggerConfigRpc,
  saveTriggerRuleRpc,
  TriggerGlobalConfigSchema,
  TriggerRuleInputSchema,
  type MessageSummary,
  type TriggerRule,
  type TriggerRunRecord,
} from "../shared/contracts";
import {
  computeAnchoredDropdownLayout,
  describeProviderModelSummary,
  extractPreferredProviders,
  formatProviderSpec,
  normalizeAgentModelFields,
  parseRuleModelSelection,
  resolvePaseoPrimaryTarget,
  resolveProviderDefaultModel,
  supportsThinkingOption,
} from "../shared/provider-models";
import {
  applyAiAccessLevel,
  defaultActionsForAiMode,
  normalizeSyncPreset,
  resolveAiAccessLevel,
  resolveRuleNotifyPolicy,
  TRIGGER_RULE_TEMPLATES,
} from "../shared/settings";
import {
  buildSafeTriageToolPolicy,
  buildTriggerToolGuide,
  countActivePermissionChips,
  deriveAiPermissionModeFromActions,
  EMAIL_PERMISSION_CHIPS,
  expandTriggerActions,
  isPermissionChipActive,
  isPermissionChipExceedingGlobal,
  matchesKeywordCondition,
  matchesTriggerRule,
  mergeKeywordTokens,
  normalizeKeywordConditions,
  OUTBOUND_TRIGGER_ACTIONS,
  parseKeywordTokens,
  PASEO_INTERNAL_MCP_SERVER_NAME,
  pruneTriggerRuns,
  renderTriggerUserPrompt,
  resolveAllowedEmailToolNames,
  resolveEffectiveTriggerActions,
  resolveGlobalAiAllowedActions,
  resolveTriggerKeywordConditions,
  ruleUsesBodyKeywordFilter,
  SAFE_TRIAGE_TOOL_POLICY_VERSION,
  summarizeExceedingPermissionChips,
  summarizeTriggerKeywordFilters,
  togglePermissionChip,
  type SafeTriageToolPolicy,
} from "../shared/triggers";

function makeMessage(overrides: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id: overrides.id ?? "msg-1",
    accountId: overrides.accountId ?? "acc-1",
    folder: overrides.folder ?? "inbox",
    subject: overrides.subject ?? "Weekly Promo Offer",
    from: overrides.from ?? { name: "Promo Bot", address: "promo@ads.example.com" },
    to: overrides.to ?? [{ address: "me@example.com" }],
    date: overrides.date ?? "2026-12-23T08:00:00.000Z",
    snippet: overrides.snippet ?? "50% off today only!",
    read: overrides.read ?? false,
    starred: overrides.starred ?? false,
    hasAttachments: overrides.hasAttachments ?? false,
    attachmentCount: overrides.attachmentCount ?? 0,
    ...overrides,
  };
}

function makeRule(overrides: Partial<TriggerRule> = {}): TriggerRule {
  return {
    id: overrides.id ?? "rule-1",
    name: overrides.name ?? "Triage Rule",
    enabled: overrides.enabled ?? true,
    event: overrides.event ?? "on_receive",
    includeRemoteSync: overrides.includeRemoteSync ?? false,
    filter: overrides.filter ?? { accountIds: [] },
    prompt: overrides.prompt ?? "Move promotions to spam.",
    executionMode: overrides.executionMode ?? "safe_triage",
    allowedActions: overrides.allowedActions ?? ["move", "flag", "save_draft"],
    sessionMode: overrides.sessionMode ?? "fresh",
    autoArchive: overrides.autoArchive ?? true,
    cleanLaunch: overrides.cleanLaunch ?? true,
    reuseAgentId: overrides.reuseAgentId ?? null,
    stopOnMatch: overrides.stopOnMatch ?? false,
    allowCascade: overrides.allowCascade ?? false,
    notifyPolicy: overrides.notifyPolicy ?? "on_error",
    timeoutSeconds: overrides.timeoutSeconds ?? 180,
    createdAt: overrides.createdAt ?? "2026-12-23T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-23T00:00:00.000Z",
    ...overrides,
  };
}

async function seedAccountAndMessage(
  service: EmailService,
  options?: {
    accountId?: string;
    lastSyncAt?: string | null;
    message?: Partial<MessageSummary>;
    bodyText?: string;
  },
): Promise<{ accountId: string; message: MessageSummary }> {
  const accountId = options?.accountId ?? "acc-1";
  const now = "2026-12-23T08:00:00.000Z";
  await service.storage.saveAccount({
    id: accountId,
    name: "Primary",
    email: "me@example.com",
    color: "#3b82f6",
    presetId: "custom",
    receiveProtocol: "imap",
    receiveHost: "imap.example.com",
    receivePort: 993,
    receiveSecurity: "tls",
    smtpHost: "smtp.example.com",
    smtpPort: 465,
    smtpSecurity: "tls",
    username: "me@example.com",
    password: "secret",
    lastSyncAt: options?.lastSyncAt === undefined ? now : options.lastSyncAt,
    lastError: null,
    createdAt: now,
  });

  const message = makeMessage({ accountId, ...options?.message });
  await service.storage.saveMessageBody(accountId, message.id, {
    text: options?.bodyText ?? "Buy now! Unsubscribe link inside.",
    html: null,
    attachments: [],
    hasExternalImages: false,
    externalImageOrigins: [],
  });
  await service.storage.mutateAccountIndex(accountId, (idx) => {
    idx.messages.push(message);
  });
  return { accountId, message };
}

interface MockExistingAgentState {
  archivedAt: string | null;
  status?: string;
  pendingPermissions?: Array<{ id: string }>;
  metadata?: Record<string, unknown>;
  workspaceId?: string | null;
  cwd?: string | null;
}

interface MockPaseoRecorder {
  paseo: PaseoApi;
  createdAgents: Array<{
    agentId: string;
    workspaceId?: string;
    options: PaseoAgentCreateOptions | PaseoWorkspaceAgentCreateOptions;
  }>;
  sentRuns: Array<{
    agentId: string;
    prompt: string;
    options?: PaseoAgentRunOptions;
  }>;
  archivedIds: string[];
  archivedWorkspaceIds: string[];
  reloadedIds: string[];
  existingAgents: Map<string, MockExistingAgentState>;
  emitAgentUpdate: (agentId: string, update: PaseoAgentUpdate) => void;
}

function createMockPaseo(options?: {
  onAgentTurn?: (params: {
    agentId: string;
    prompt: string;
    metadata?: Record<string, unknown>;
    workspaceId?: string;
    createOptions?: PaseoAgentCreateOptions | PaseoWorkspaceAgentCreateOptions;
  }) => Promise<PaseoAgentRunResult> | PaseoAgentRunResult;
  onReload?: (agentId: string) => void;
}): MockPaseoRecorder {
  let seq = 0;
  const createdAgents: MockPaseoRecorder["createdAgents"] = [];
  const sentRuns: MockPaseoRecorder["sentRuns"] = [];
  const archivedIds: string[] = [];
  const archivedWorkspaceIds: string[] = [];
  const reloadedIds: string[] = [];
  const existingAgents = new Map<string, MockExistingAgentState>();
  const metadataById = new Map<string, Record<string, unknown> | undefined>();
  const subscribersById = new Map<string, Set<(update: PaseoAgentUpdate) => void>>();

  const defaultResult = (): PaseoAgentRunResult => ({
    status: "idle",
    final: null,
    error: null,
    lastMessage: "Done.",
  });

  const makeHandle = (
    agentId: string,
    createTurn?: {
      prompt: string;
      workspaceId?: string;
      createOptions?: PaseoAgentCreateOptions | PaseoWorkspaceAgentCreateOptions;
    },
  ): PaseoAgentHandle => {
    return {
      id: agentId,
      get workspaceId() {
        return existingAgents.get(agentId)?.workspaceId ?? createTurn?.workspaceId ?? null;
      },
      get cwd() {
        return existingAgents.get(agentId)?.cwd ?? null;
      },
      get archivedAt() {
        return existingAgents.get(agentId)?.archivedAt ?? null;
      },
      current: () => {
        const entry = existingAgents.get(agentId);
        if (!entry || (entry.status === undefined && entry.pendingPermissions === undefined)) {
          return null;
        }
        return {
          id: agentId,
          archivedAt: entry.archivedAt,
          workspaceId: entry.workspaceId ?? createTurn?.workspaceId ?? null,
          cwd: entry.cwd ?? null,
          status: entry.status ?? "idle",
          pendingPermissions: entry.pendingPermissions ?? [],
          metadata: entry.metadata ?? metadataById.get(agentId) ?? {},
        } as unknown as ReturnType<PaseoAgentHandle["current"]>;
      },
      refresh: async () => {
        const entry = existingAgents.get(agentId);
        if (!entry) return null;
        return {
          agent: {
            id: agentId,
            archivedAt: entry.archivedAt,
            workspaceId: entry.workspaceId ?? createTurn?.workspaceId ?? null,
            cwd: entry.cwd ?? null,
            status: entry.status ?? "idle",
            pendingPermissions: entry.pendingPermissions ?? [],
            metadata: entry.metadata ?? metadataById.get(agentId) ?? {},
          },
          project: null,
        } as unknown as Awaited<ReturnType<PaseoAgentHandle["refresh"]>>;
      },
      reload: async () => {
        reloadedIds.push(agentId);
        options?.onReload?.(agentId);
        const entry = existingAgents.get(agentId);
        if (!entry) return null;
        return {
          agent: {
            id: agentId,
            archivedAt: entry.archivedAt,
            status: "idle",
            pendingPermissions: [],
            metadata: entry.metadata ?? metadataById.get(agentId) ?? {},
          },
          project: null,
        } as unknown as Awaited<ReturnType<PaseoAgentHandle["reload"]>>;
      },
      subscribe: (handler: (update: PaseoAgentUpdate) => void) => {
        let set = subscribersById.get(agentId);
        if (!set) {
          set = new Set();
          subscribersById.set(agentId, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
        };
      },
      waitForFinish: async () => {
        if (options?.onAgentTurn && createTurn) {
          return options.onAgentTurn({
            agentId,
            prompt: createTurn.prompt,
            metadata: existingAgents.get(agentId)?.metadata ?? metadataById.get(agentId),
            workspaceId: createTurn.workspaceId,
            createOptions: createTurn.createOptions,
          });
        }
        return defaultResult();
      },
      run: async (text: string, runOpts?: PaseoAgentRunOptions) => {
        sentRuns.push({ agentId, prompt: text, options: runOpts });
        if (options?.onAgentTurn) {
          return options.onAgentTurn({
            agentId,
            prompt: text,
            metadata: existingAgents.get(agentId)?.metadata ?? metadataById.get(agentId),
          });
        }
        return defaultResult();
      },
      archive: async () => {
        archivedIds.push(agentId);
        const entry = existingAgents.get(agentId);
        if (entry) entry.archivedAt = new Date().toISOString();
        return { archivedAt: new Date().toISOString() };
      },
    } as unknown as PaseoAgentHandle;
  };

  const paseo = {
    agents: {
      create: async (createOpts: PaseoAgentCreateOptions) => {
        seq += 1;
        const agentId = `agent-${seq}`;
        const tempWorkspaceId = `tmp-ws-${seq}`;
        existingAgents.set(agentId, {
          archivedAt: null,
          workspaceId: tempWorkspaceId,
          cwd: createOpts.cwd,
        });
        metadataById.set(agentId, createOpts.metadata as Record<string, unknown> | undefined);
        createdAgents.push({ agentId, workspaceId: tempWorkspaceId, options: createOpts });
        return makeHandle(agentId, {
          prompt: createOpts.prompt ?? "",
          workspaceId: tempWorkspaceId,
          createOptions: createOpts,
        });
      },
      ref: (agent: string | { id: string }) => {
        const id = typeof agent === "string" ? agent : agent.id;
        return makeHandle(id);
      },
    },
    workspaces: {
      archive: async (workspace: string | { id: string }) => {
        const workspaceId = typeof workspace === "string" ? workspace : workspace.id;
        archivedWorkspaceIds.push(workspaceId);
        return {
          requestId: `req-arch-${workspaceId}`,
          workspaceId,
          archivedAt: new Date().toISOString(),
          error: null,
        };
      },
      ref: (workspace: string | { id: string }) => {
        const workspaceId = typeof workspace === "string" ? workspace : workspace.id;
        return {
          id: workspaceId,
          archive: async () => {
            archivedWorkspaceIds.push(workspaceId);
            return {
              requestId: `req-arch-${workspaceId}`,
              workspaceId,
              archivedAt: new Date().toISOString(),
              error: null,
            };
          },
          agents: {
            create: async (createOpts: PaseoWorkspaceAgentCreateOptions) => {
              seq += 1;
              const agentId = `ws-agent-${seq}`;
              existingAgents.set(agentId, {
                archivedAt: null,
                workspaceId,
                cwd: `/user-workspaces/${workspaceId}`,
              });
              metadataById.set(agentId, createOpts.metadata as Record<string, unknown> | undefined);
              createdAgents.push({ agentId, workspaceId, options: createOpts });
              return makeHandle(agentId, {
                prompt: createOpts.prompt ?? "",
                workspaceId,
                createOptions: createOpts,
              });
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;

  const emitAgentUpdate = (agentId: string, update: PaseoAgentUpdate) => {
    const subs = subscribersById.get(agentId);
    if (!subs) return;
    for (const fn of subs) {
      fn(update);
    }
  };

  return {
    paseo,
    createdAgents,
    sentRuns,
    archivedIds,
    archivedWorkspaceIds,
    reloadedIds,
    existingAgents,
    emitAgentUpdate,
  };
}

// ---------------------------------------------------------------------------
// 1. Shared pure logic tests
// ---------------------------------------------------------------------------

test("resolveEffectiveTriggerActions overrides global AI permissions while reporting exceedsGlobalActions", () => {
  const allLegacy = ["move", "flag", "save_draft", "send", "reply", "forward"] as const;
  const allExpanded = [
    "move",
    "mark_read",
    "star",
    "save_draft",
    "send",
    "reply",
    "forward",
  ] as const;

  const readOnly = resolveEffectiveTriggerActions(allLegacy, "read_only");
  assert.deepEqual(readOnly.effectiveActions, [...allExpanded]);
  assert.deepEqual(readOnly.exceedsGlobalActions, [...allExpanded]);
  assert.deepEqual(resolveAllowedEmailToolNames([]), [
    "email_list_accounts",
    "email_list_messages",
    "email_get_message",
    "email_download_attachment",
  ]);

  const draftOnly = resolveEffectiveTriggerActions(allLegacy, "draft_only");
  assert.deepEqual(draftOnly.effectiveActions, [...allExpanded]);
  assert.deepEqual(draftOnly.exceedsGlobalActions, ["send", "reply", "forward"]);
  assert.deepEqual(resolveAllowedEmailToolNames(["move", "mark_read", "star", "save_draft"]), [
    "email_list_accounts",
    "email_list_messages",
    "email_get_message",
    "email_download_attachment",
    "email_update_messages",
    "email_save_draft",
  ]);

  // Granular global aiAllowedActions comparison
  const granularGlobal = resolveEffectiveTriggerActions(
    ["move", "mark_read", "star"],
    "draft_only",
    ["mark_read"],
  );
  assert.deepEqual(granularGlobal.effectiveActions, ["move", "mark_read", "star"]);
  assert.deepEqual(granularGlobal.exceedsGlobalActions, ["move", "star"]);

  const full = resolveEffectiveTriggerActions(allLegacy, "full");
  assert.deepEqual(full.effectiveActions, [...allExpanded]);
  assert.deepEqual(full.exceedsGlobalActions, []);
  const fullTools = resolveAllowedEmailToolNames(full.effectiveActions);
  assert.ok(fullTools.includes("email_send"));
  assert.ok(fullTools.includes("email_reply"));
  assert.ok(fullTools.includes("email_forward"));
  assert.ok(!fullTools.some((t) => t.includes("delete")));
});

test("matchesTriggerRule evaluates minimal zero-token pre-filters accurately", () => {
  const globalCtx = { aiToolsEnabled: true, aiAllowedAccountIds: ["acc-1"] };
  const msg = makeMessage({
    accountId: "acc-1",
    folder: "inbox",
    subject: "Invoice #42 from Acme",
    from: { name: "Acme Billing", address: "billing@acme.io" },
  });

  // Disabled global AI blocks all rules
  assert.equal(
    matchesTriggerRule(
      makeRule(),
      { event: "on_receive", source: "sync_receive", message: msg },
      { aiToolsEnabled: false, aiAllowedAccountIds: [] },
    ),
    false,
  );

  // Account outside global whitelist is blocked
  assert.equal(
    matchesTriggerRule(
      makeRule(),
      {
        event: "on_receive",
        source: "sync_receive",
        message: makeMessage({ accountId: "acc-2" }),
      },
      globalCtx,
    ),
    false,
  );

  // Sender + subject case-insensitive match
  const invoiceRule = makeRule({
    filter: {
      accountIds: ["acc-1"],
      folder: "inbox",
      fromContains: "acme.io",
      subjectContains: "invoice",
    },
  });
  assert.equal(
    matchesTriggerRule(
      invoiceRule,
      { event: "on_receive", source: "sync_receive", message: msg },
      globalCtx,
    ),
    true,
  );

  // on_move target folder + includeRemoteSync gating
  const moveRule = makeRule({
    event: "on_move",
    includeRemoteSync: false,
    filter: { accountIds: [], folder: "archive" },
  });
  assert.equal(
    matchesTriggerRule(
      moveRule,
      {
        event: "on_move",
        source: "remote_sync",
        message: makeMessage({ folder: "archive" }),
        previousFolder: "inbox",
      },
      globalCtx,
    ),
    false,
  );
  assert.equal(
    matchesTriggerRule(
      { ...moveRule, includeRemoteSync: true },
      {
        event: "on_move",
        source: "remote_sync",
        message: makeMessage({ folder: "archive" }),
        previousFolder: "inbox",
      },
      globalCtx,
    ),
    true,
  );

  // on_flag_change direction filter
  const starRule = makeRule({
    event: "on_flag_change",
    filter: { accountIds: [], flagChange: "starred" },
  });
  assert.equal(
    matchesTriggerRule(
      starRule,
      {
        event: "on_flag_change",
        source: "local_ui",
        message: makeMessage({ read: true }),
        flagChanges: ["read"],
      },
      globalCtx,
    ),
    false,
  );
  assert.equal(
    matchesTriggerRule(
      starRule,
      {
        event: "on_flag_change",
        source: "local_ui",
        message: makeMessage({ starred: true }),
        flagChanges: ["starred"],
      },
      globalCtx,
    ),
    true,
  );
});

test("renderTriggerUserPrompt interpolates known vars and pruneTriggerRuns enforces retention", () => {
  const rendered = renderTriggerUserPrompt(
    "Check {{subject}} from {{from}} in {{folder}} ({{unknown}})",
    {
      event: "on_receive",
      accountId: "acc-1",
      messageId: "msg-1",
      folder: "inbox",
      subject: "Hello",
      from: "alice@example.com",
      to: "me@example.com",
      date: "2026-12-23",
    },
  );
  assert.equal(rendered, "Check Hello from alice@example.com in inbox ({{unknown}})");

  const nowMs = Date.parse("2026-12-23T12:00:00.000Z");
  const baseRun: TriggerRunRecord = {
    id: "r1",
    ruleId: "rule-1",
    ruleName: "Test",
    event: "on_receive",
    accountId: "acc-1",
    messageId: "m1",
    messageSubject: "Sub",
    messageFrom: "a@b.com",
    sessionMode: "fresh",
    executionMode: "safe_triage",
    status: "completed",
    actions: [],
    cascadeDepth: 0,
    startedAt: "2026-12-23T11:00:00.000Z",
  };
  const oldRun: TriggerRunRecord = {
    ...baseRun,
    id: "old",
    startedAt: "2026-10-01T00:00:00.000Z",
  };
  const pruned = pruneTriggerRuns([oldRun, baseRun], nowMs, 30, 500);
  assert.deepEqual(
    pruned.map((r) => r.id),
    ["r1"],
  );
});

// ---------------------------------------------------------------------------
// 2. EmailAgentTools trigger-scoping & aiAllowBackgroundAgents exemption
// ---------------------------------------------------------------------------

test("EmailAgentTools exempts Email trigger background agents from aiAllowBackgroundAgents and enforces granular actions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-tools-"));
  const service = new EmailService({ dataDir: dir });
  try {
    const { accountId, message } = await seedAccountAndMessage(service);
    const agentTools = new EmailAgentTools(service, {
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only",
      aiAllowBackgroundAgents: false, // General background agents are DISABLED
      aiAllowedAccountIds: [accountId],
    });

    const recordedActions: Array<{ runId: string; summary: string }> = [];
    agentTools.setTriggerIntegration({
      recordAction: (runId, rec) => recordedActions.push({ runId, summary: rec.summary }),
    });

    type OpenHookFn = (
      payload: { request: PluginSessionOpenRequest },
      ctx: { paseo: PaseoApi },
    ) => Promise<PluginSessionOpenRequest | undefined>;
    const hooks: { open?: OpenHookFn } = {};
    const fakeServer = {
      addHook: (_name: string, fn: OpenHookFn) => {
        hooks.open = fn;
        return () => {};
      },
    } as unknown as PluginServerContext;
    agentTools.install(fakeServer);
    const openHook = hooks.open;
    assert.ok(openHook);

    const baseRequest = {
      agentId: "agent-bg-1",
      purpose: "chat",
      background: true,
      tools: [],
      appendSystemPrompt: [],
      capabilities: {
        tools: true,
        disabledTools: [],
        appendSystemPrompt: true,
        mcpServers: false,
      },
      metadata: {},
    } as unknown as PluginSessionOpenRequest;

    // 1. Ordinary background agent is blocked when aiAllowBackgroundAgents = false
    const ordinaryRes = await openHook(
      { request: baseRequest },
      { paseo: {} as PaseoApi },
    );
    assert.equal(ordinaryRes, undefined);

    // 2. Email trigger background agent IS allowed even when aiAllowBackgroundAgents = false,
    //    and receives all tools matching its rule allowedActions ("move" + "send"),
    //    overriding global draft_only permission mode while still omitting save_draft
    const triggerMeta: EmailTriggerAgentMetadata = {
      runId: "run-42",
      ruleId: "rule-move-send",
      executionMode: "safe_triage",
      allowedActions: ["move", "send"], // "send" overrides global draft_only
      allowedAccountIds: [accountId],
      allowCascade: false,
      cascadeDepth: 0,
    };
    const triggerRes = await openHook(
      {
        request: {
          ...baseRequest,
          metadata: {
            [EMAIL_TRIGGER_METADATA_KEY]: { ...triggerMeta },
          },
        } as unknown as PluginSessionOpenRequest,
      },
      { paseo: {} as PaseoApi },
    );
    assert.ok(triggerRes);
    const toolNames = triggerRes.tools.map((t: AgentToolDefinition) => t.name);
    assert.ok(toolNames.includes("email_update_messages"));
    assert.ok(!toolNames.includes("email_save_draft"));
    assert.ok(toolNames.includes("email_send"));

    // 3. Granular enforcement inside email_update_messages: move succeeds, star/mark_read are denied
    const updateTool = triggerRes.tools.find(
      (t: AgentToolDefinition) => t.name === "email_update_messages",
    )!;
    const toolContext = {
      agent: {
        id: "agent-bg-1",
        background: true,
        cwd: dir,
        metadata: { [EMAIL_TRIGGER_METADATA_KEY]: triggerMeta },
      },
      paseo: {} as PaseoApi,
      notifications: {} as PluginNotifications,
      signal: new AbortController().signal,
    } as unknown as AgentToolContext;

    const starDenied = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], starred: true },
      toolContext,
    );
    assert.equal(starDenied.isError, true);
    assert.match(starDenied.text ?? "", /does not allow "star"/i);

    const readDenied = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], read: true },
      toolContext,
    );
    assert.equal(readDenied.isError, true);
    assert.match(readDenied.text ?? "", /does not allow "mark_read"/i);

    const moveOk = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], folder: "spam" },
      toolContext,
    );
    assert.ok(!moveOk.isError);
    assert.equal(recordedActions.length, 1);
    assert.equal(recordedActions[0].runId, "run-42");
    assert.match(recordedActions[0].summary, /moved to spam/i);

    // 4. Disabling global aiToolsEnabled blocks trigger agents too
    agentTools.configure({ aiToolsEnabled: false });
    const blockedRes = await openHook(
      {
        request: {
          ...baseRequest,
          metadata: {
            [EMAIL_TRIGGER_METADATA_KEY]: { ...triggerMeta },
          },
        } as unknown as PluginSessionOpenRequest,
      },
      { paseo: {} as PaseoApi },
    );
    assert.equal(blockedRes, undefined);
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. End-to-end EmailTriggerEngine flows
// ---------------------------------------------------------------------------

test("EmailTriggerEngine skips initial sync, triggers Safe Triage on new inbox mail, and enforces stopOnMatch + latest-state re-evaluation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-e2e-"));
  let syncCalls = 0;
  const service = new EmailService({
    dataDir: dir,
    imapOps: {
      syncImapAccount: async () => {
        syncCalls += 1;
        if (syncCalls === 1) {
          // Initial sync: existing message should NOT trigger on_receive
          return {
            downloaded: [
              {
                summary: makeMessage({
                  id: "imap:INBOX:1",
                  remoteMailbox: "INBOX",
                  remoteUid: "1",
                  subject: "Old Promo",
                }),
              },
            ],
            flagUpdates: [],
            syncedWindows: [
              { folder: "inbox", remoteMailbox: "INBOX", minUid: 1, presentUids: ["1"] },
            ],
          };
        }
        // Second sync: truly new mail arrives
        return {
          downloaded: [
            {
              summary: makeMessage({
                id: "imap:INBOX:2",
                remoteMailbox: "INBOX",
                remoteUid: "2",
                subject: "Fresh Spam Promo",
              }),
            },
          ],
          flagUpdates: [],
          syncedWindows: [
            { folder: "inbox", remoteMailbox: "INBOX", minUid: 1, presentUids: ["1", "2"] },
          ],
        };
      },
      moveImapMessage: async () => ({ mailbox: "Junk", newUid: "99" }),
    },
  });

  try {
    // Seed account with lastSyncAt: null (first sync)
    await service.storage.saveAccount({
      id: "acc-1",
      name: "Work",
      email: "me@example.com",
      color: "#3b82f6",
      presetId: "custom",
      receiveProtocol: "imap",
      receiveHost: "imap.example.com",
      receivePort: 993,
      receiveSecurity: "tls",
      smtpHost: "smtp.example.com",
      smtpPort: 465,
      smtpSecurity: "tls",
      username: "me@example.com",
      password: "secret",
      lastSyncAt: null,
      lastError: null,
      createdAt: "2026-12-23T00:00:00.000Z",
    });

    const sentNotifs: PluginNotificationSendInput[] = [];
    const notifications: PluginNotifications = {
      send: async (input) => {
        sentNotifs.push(input);
        return { status: "sent", notificationId: "n-1" };
      },
    };

    const agentTools = new EmailAgentTools(service, {
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    });

    const mock = createMockPaseo({
      onAgentTurn: async ({ agentId, metadata }) => {
        const meta = metadata?.[EMAIL_TRIGGER_METADATA_KEY] as
          | EmailTriggerAgentMetadata
          | undefined;
        assert.ok(meta);
        // Simulate the agent invoking email_update_messages to move the spam mail to "spam"
        const updateTool = agentTools
          .buildToolsByName(new Set(["email_update_messages"]))[0]!;
        await updateTool.execute(
          { items: [{ accountId: "acc-1", messageId: "imap:INBOX:2" }], folder: "spam" },
          {
            agent: {
              id: agentId,
              background: true,
              cwd: dir,
              metadata: metadata ?? {},
            },
            paseo: mock.paseo,
            notifications,
            signal: new AbortController().signal,
          } as unknown as AgentToolContext,
        );
        return { status: "idle", final: null, error: null, lastMessage: "Moved to spam." };
      },
    });

    const engine = new EmailTriggerEngine({
      service,
      notifications,
      getAiConfig: () => agentTools.getConfig(),
      serverPaseo: mock.paseo,
    });
    agentTools.setTriggerIntegration({
      resolveActiveContext: (id) => engine.resolveActiveAgentContext(id),
      resolveActiveOrigin: (id) => engine.resolveActiveAgentOrigin(id),
      recordAction: (runId, rec) => engine.recordAction(runId, rec),
    });
    engine.start();

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 180,
    });

    // Rule 1: moves promo emails to spam (does NOT set stopOnMatch)
    const rule1 = await engine.saveRule({
      name: "Spam Filter",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [], folder: "inbox", subjectContains: "Promo" },
      prompt: "If promotional, move {{subject}} to spam.",
      executionMode: "safe_triage",
      allowedActions: ["move", "flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_action",
      timeoutSeconds: 120,
    });

    // Rule 2: also matches inbox emails — MUST be skipped after Rule 1 moves msg to spam!
    await engine.saveRule({
      name: "Inbox Follow-up",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [], folder: "inbox" },
      prompt: "Summarize inbox mail.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // Rule 3: on_move -> spam — MUST NOT fire because Rule 1 has allowCascade: false!
    await engine.saveRule({
      name: "Moved to Spam Watcher",
      enabled: true,
      event: "on_move",
      includeRemoteSync: false,
      filter: { accountIds: [], folder: "spam" },
      prompt: "Observe spam moves.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // First sync (initial): should NOT trigger anything
    await service.syncAccounts({ notify: false });
    await engine.waitForIdle();
    assert.equal(mock.createdAgents.length, 0);

    // Second sync: new inbox mail arrives -> ONLY Rule 1 runs!
    await service.syncAccounts({ notify: false });
    await engine.waitForIdle();

    assert.equal(mock.createdAgents.length, 1);
    const created = mock.createdAgents[0];
    const opts = created.options as PaseoAgentCreateOptions;
    assert.equal(opts.background, true);
    assert.equal(opts.autoArchive, true);
    assert.equal(opts.config.provider, "claude/claude-haiku-4-5");
    assert.equal(opts.config.toolPolicy?.unmatched, "deny");
    assert.ok(opts.prompt?.includes("<untrusted_email_content>"));
    assert.ok(opts.prompt?.includes("Fresh Spam Promo"));

    // Verify message is now in spam
    const idx = await service.storage.loadAccountIndex("acc-1");
    const movedMsg = idx.messages.find((m) => m.id === "imap:INBOX:2");
    assert.equal(movedMsg?.folder, "spam");

    // Verify run history & notification
    const state = await engine.getState();
    assert.equal(state.runs.length, 1);
    assert.equal(state.runs[0].ruleId, rule1.id);
    assert.equal(state.runs[0].status, "completed");
    assert.equal(state.runs[0].actions.length, 1);
    assert.match(state.runs[0].actions[0].summary, /moved to spam/i);
    assert.equal(sentNotifs.length, 1);
    assert.deepEqual(sentNotifs[0].open, { type: "agent", agentId: created.agentId });

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("EmailTriggerEngine enforces opt-in cascade max depth 1 and prevents self-triggering", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-cascade-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: {
      moveImapMessage: async () => ({ mailbox: "Archive", newUid: "10" }),
      updateImapFlags: async () => {},
    },
  });

  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "msg-c1", folder: "inbox", read: false, starred: false },
    });

    const agentTools = new EmailAgentTools(service, {
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    });

    const executedRuleIds: string[] = [];
    const mock = createMockPaseo({
      onAgentTurn: async ({ agentId, metadata }) => {
        const meta = metadata?.[EMAIL_TRIGGER_METADATA_KEY] as EmailTriggerAgentMetadata;
        executedRuleIds.push(meta.ruleId);
        const updateTool = agentTools.buildToolsByName(new Set(["email_update_messages"]))[0]!;
        const ctx = {
          agent: { id: agentId, background: true, cwd: dir, metadata: metadata ?? {} },
          paseo: mock.paseo,
          notifications: {} as PluginNotifications,
          signal: new AbortController().signal,
        } as unknown as AgentToolContext;

        if (meta.ruleId === "r-move") {
          // Rule 1 stars the message -> triggers on_flag_change (cascade depth 1)
          await updateTool.execute(
            { items: [{ accountId, messageId: message.id }], starred: true },
            ctx,
          );
        } else if (meta.ruleId === "r-flag") {
          // Rule 2 marks read -> would be depth 2, MUST be blocked!
          await updateTool.execute(
            { items: [{ accountId, messageId: message.id }], read: true },
            ctx,
          );
        }
        return { status: "idle", final: null, error: null, lastMessage: "ok" };
      },
    });

    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => agentTools.getConfig(),
      serverPaseo: mock.paseo,
    });
    agentTools.setTriggerIntegration({
      resolveActiveContext: (id) => engine.resolveActiveAgentContext(id),
      resolveActiveOrigin: (id) => engine.resolveActiveAgentOrigin(id),
      recordAction: (runId, rec) => engine.recordAction(runId, rec),
    });
    engine.start();

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 180,
    });

    await engine.saveRule({
      id: "r-move",
      name: "On Archive -> Star",
      enabled: true,
      event: "on_move",
      includeRemoteSync: false,
      filter: { accountIds: [], folder: "archive" },
      prompt: "Star archived mail.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: true,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    await engine.saveRule({
      id: "r-flag",
      name: "On Star -> Mark Read",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "starred" },
      prompt: "Mark starred mail as read.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: true,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    await engine.saveRule({
      id: "r-read-depth2",
      name: "On Read (should not run at depth 2)",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "read" },
      prompt: "Should never run at depth 2.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // User moves message to archive locally
    await service.updateMessage({ accountId, id: message.id, folder: "archive" });
    await engine.waitForIdle();

    assert.deepEqual(executedRuleIds, ["r-move", "r-flag"]);
    const state = await engine.getState();
    const flagRun = state.runs.find((r) => r.ruleId === "r-flag");
    assert.equal(flagRun?.cascadeDepth, 1);

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("EmailTriggerEngine handles reuse_own session lifecycle, existing_agent failure, full_agent permission notification, and retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-sessions-"));
  const service = new EmailService({ dataDir: dir });

  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "msg-s1", folder: "inbox", read: false, starred: false },
    });

    const sentNotifs: PluginNotificationSendInput[] = [];
    const notifications: PluginNotifications = {
      send: async (input) => {
        sentNotifs.push(input);
        return { status: "sent", notificationId: `n-${sentNotifs.length}` };
      },
    };

    let fullAgentNeedsPermission = true;
    const mock = createMockPaseo({
      onAgentTurn: async ({ workspaceId }) => {
        if (workspaceId === "ws-1" && fullAgentNeedsPermission) {
          return { status: "permission", final: null, error: null, lastMessage: null };
        }
        return { status: "idle", final: null, error: null, lastMessage: "Processed." };
      },
    });
    // Seed an archived existing agent
    mock.existingAgents.set("agent-archived", { archivedAt: "2026-12-20T00:00:00.000Z" });

    const engine = new EmailTriggerEngine({
      service,
      notifications,
      getAiConfig: () => ({
        aiToolsEnabled: true,
        aiPermissionMode: "draft_only",
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: [],
      }),
      serverPaseo: mock.paseo,
    });
    engine.start();

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 180,
    });

    // 1. reuse_own rule
    const reuseRule = await engine.saveRule({
      name: "Reuse Session Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "starred" },
      prompt: "Track starred emails.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "reuse_own",
      autoArchive: false,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // First star -> creates session
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();
    assert.equal(mock.createdAgents.length, 1);
    const ownedId = mock.createdAgents[0].agentId;
    let state = await engine.getState();
    assert.equal(state.rules.find((r) => r.id === reuseRule.id)?.reuseAgentId, ownedId);

    // Unstar then star again -> reuses owned session with activeTurnBehavior: "queue"
    await service.updateMessage({ accountId, id: message.id, starred: false });
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();
    assert.equal(mock.createdAgents.length, 1);
    assert.equal(mock.sentRuns.length, 1);
    assert.equal(mock.sentRuns[0].agentId, ownedId);
    assert.equal(mock.sentRuns[0].options?.activeTurnBehavior, "queue");

    // Reset session -> archives old agent and clears reuseAgentId
    await engine.resetRuleSession(reuseRule.id);
    assert.ok(mock.archivedIds.includes(ownedId));
    state = await engine.getState();
    assert.equal(state.rules.find((r) => r.id === reuseRule.id)?.reuseAgentId, null);

    // Disable reuse rule before testing existing_agent & full_agent
    await engine.saveRule({ ...reuseRule, enabled: false });

    // 2. existing_agent pointing to archived session -> fails cleanly without creating new agent
    await engine.saveRule({
      name: "Archived Target Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "read" },
      prompt: "Send to existing.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "existing_agent",
      autoArchive: false,
      targetAgentId: "agent-archived",
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_error",
      timeoutSeconds: 120,
    });

    // 3. full_agent rule -> creates agent in workspace ws-1, gets awaiting_permission + notifies
    await engine.saveRule({
      name: "Full Agent Workspace Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "read" },
      prompt: "Inspect workspace.",
      executionMode: "full_agent",
      allowedActions: ["move", "flag"],
      sessionMode: "fresh",
      autoArchive: true,
      workspaceId: "ws-1",
      agentModeId: "default",
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_error",
      timeoutSeconds: 120,
    });

    await service.updateMessage({ accountId, id: message.id, read: true });
    await engine.waitForIdle();

    state = await engine.getState();
    const existingFailRun = state.runs.find((r) => r.ruleName === "Archived Target Rule");
    assert.equal(existingFailRun?.status, "failed");
    assert.match(existingFailRun?.error ?? "", /not found or has been archived/i);

    const fullPermRun = state.runs.find((r) => r.ruleName === "Full Agent Workspace Rule");
    assert.equal(fullPermRun?.status, "awaiting_permission");
    assert.equal(mock.createdAgents[1]?.workspaceId, "ws-1");
    assert.equal(
      (mock.createdAgents[1]?.options as PaseoWorkspaceAgentCreateOptions).config.toolPolicy,
      undefined,
    );
    assert.ok(sentNotifs.some((n) => n.title.includes("Approval needed")));

    // 4. Retry the full_agent run after permission no longer needed
    fullAgentNeedsPermission = false;
    const retryRes = await engine.retryRun(fullPermRun!.id);
    assert.equal(retryRes.queued, true);
    await engine.waitForIdle();

    state = await engine.getState();
    const retried = state.runs.find((r) => r.id === retryRes.runId);
    assert.equal(retried?.status, "completed");

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("EmailTriggerEngine recovers interrupted runs on startup and caps per-sync batches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-batch-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: {
      syncImapAccount: async () => ({
        downloaded: [1, 2, 3, 4].map((n) => ({
          summary: makeMessage({
            id: `imap:INBOX:${n}`,
            remoteMailbox: "INBOX",
            remoteUid: String(n),
            subject: `Mail ${n}`,
            date: `2026-12-23T08:0${n}:00.000Z`,
          }),
        })),
        flagUpdates: [],
        syncedWindows: [
          {
            folder: "inbox",
            remoteMailbox: "INBOX",
            minUid: 1,
            presentUids: ["1", "2", "3", "4"],
          },
        ],
      }),
    },
  });

  try {
    await seedAccountAndMessage(service, { lastSyncAt: "2026-12-23T07:00:00.000Z" });
    // Seed a leftover "running" run from before restart
    await service.storage.mutateTriggerRuns((runs) => {
      runs.push({
        id: "stale-run",
        ruleId: "r1",
        ruleName: "Old",
        event: "on_receive",
        accountId: "acc-1",
        messageId: "msg-1",
        messageSubject: "Old",
        messageFrom: "a@b.com",
        sessionMode: "fresh",
        executionMode: "safe_triage",
        status: "running",
        actions: [],
        cascadeDepth: 0,
        startedAt: "2026-12-23T07:30:00.000Z",
      });
    });

    const mock = createMockPaseo();
    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => ({
        aiToolsEnabled: true,
        aiPermissionMode: "draft_only",
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: [],
      }),
      serverPaseo: mock.paseo,
    });
    engine.start();

    const stateAfterStart = await engine.getState();
    assert.equal(stateAfterStart.runs[0].status, "canceled");
    assert.match(stateAfterStart.runs[0].error ?? "", /restart/i);

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 2, // Cap 4 messages down to 2 newest
      defaultTimeoutSeconds: 180,
    });
    await engine.saveRule({
      name: "Batch Rule",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [] },
      prompt: "Check mail.",
      executionMode: "safe_triage",
      allowedActions: ["move"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    await service.syncAccounts({ notify: false });
    await engine.waitForIdle();

    assert.equal(mock.createdAgents.length, 2);
    const state = await engine.getState();
    const subjects = state.runs
      .filter((r) => r.ruleName === "Batch Rule")
      .map((r) => r.messageSubject)
      .sort();
    assert.deepEqual(subjects, ["Mail 3", "Mail 4"]);

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("contribute(server) registers and serves Trigger RPC contracts end-to-end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-rpc-"));
  const prevEnv = process.env.PASEO_EMAIL_DATA_DIR;
  process.env.PASEO_EMAIL_DATA_DIR = dir;

  const handlers = new Map<
    string,
    (input: unknown, context: { paseo: PaseoApi }) => Promise<unknown> | unknown
  >();

  const fakeServer = {
    registerSettings: () => ({
      read: async () => ({
        status: "ready" as const,
        revision: "1",
        values: {
          syncIntervalMinutes: 0,
          notifyNewMail: false,
          autoLoadImages: false,
          defaultFormat: "html" as const,
          blockTrackers: true,
          blockTrackingLinks: true,
          layoutMode: "vertical" as const,
          messageListStyle: "cards" as const,
          unifiedFolders: false,
          aiToolsEnabled: true,
          aiPermissionMode: "draft_only" as const,
          aiAllowBackgroundAgents: false,
          aiAllowedAccountIds: [],
        },
      }),
      subscribe: () => () => {},
    }),
    handle: (
      contract: { name: string },
      handler: (input: unknown, context: { paseo: PaseoApi }) => Promise<unknown> | unknown,
    ) => {
      handlers.set(contract.name, handler);
    },
    addHook: () => () => {},
    notifications: {
      send: async () => ({ status: "sent" as const, notificationId: "n-1" }),
    },
  } as unknown as PluginServerContext;

  const cleanup = contributeServer(fakeServer);
  const ctx = { paseo: createMockPaseo().paseo };

  try {
    const saveCfg = handlers.get(saveTriggerConfigRpc.name)!;
    const saveRule = handlers.get(saveTriggerRuleRpc.name)!;
    const reorder = handlers.get(reorderTriggerRulesRpc.name)!;
    const getState = handlers.get(getTriggersStateRpc.name)!;
    const delRule = handlers.get(deleteTriggerRuleRpc.name)!;

    await saveCfg(
      {
        defaultProviderModel: "claude/claude-haiku-4-5",
        maxConcurrency: 3,
        maxPerSyncBatch: 15,
        defaultTimeoutSeconds: 180,
      },
      ctx,
    );

    const r1 = (await saveRule(
      {
        name: "Rule A",
        enabled: true,
        event: "on_receive",
        includeRemoteSync: false,
        filter: { accountIds: [] },
        prompt: "Prompt A",
        executionMode: "safe_triage",
        allowedActions: ["move"],
        sessionMode: "fresh",
        autoArchive: true,
        stopOnMatch: false,
        allowCascade: false,
        notifyPolicy: "on_error",
        timeoutSeconds: 180,
      },
      ctx,
    )) as { rule: TriggerRule };

    const r2 = (await saveRule(
      {
        name: "Rule B",
        enabled: true,
        event: "on_sent",
        includeRemoteSync: false,
        filter: { accountIds: [] },
        prompt: "Prompt B",
        executionMode: "safe_triage",
        allowedActions: ["flag"],
        sessionMode: "fresh",
        autoArchive: true,
        stopOnMatch: true,
        allowCascade: false,
        notifyPolicy: "silent",
        timeoutSeconds: 180,
      },
      ctx,
    )) as { rule: TriggerRule };

    await reorder({ ruleIds: [r2.rule.id, r1.rule.id] }, ctx);
    const state = (await getState({}, ctx)) as {
      config: { maxConcurrency: number };
      rules: TriggerRule[];
    };
    assert.equal(state.config.maxConcurrency, 3);
    assert.deepEqual(
      state.rules.map((r) => r.name),
      ["Rule B", "Rule A"],
    );

    await delRule({ id: r1.rule.id }, ctx);
    const afterDel = (await getState({}, ctx)) as { rules: TriggerRule[] };
    assert.equal(afterDel.rules.length, 1);
  } finally {
    if (typeof cleanup === "function") await cleanup();
    if (prevEnv === undefined) {
      delete process.env.PASEO_EMAIL_DATA_DIR;
    } else {
      process.env.PASEO_EMAIL_DATA_DIR = prevEnv;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("simplified settings helpers map legacy polling intervals, unified AI access, and rule templates", () => {
  assert.equal(normalizeSyncPreset(0), 0);
  assert.equal(normalizeSyncPreset(-5), 0);
  assert.equal(normalizeSyncPreset(1), 5);
  assert.equal(normalizeSyncPreset(5), 5);
  assert.equal(normalizeSyncPreset(10), 5);
  assert.equal(normalizeSyncPreset(15), 15);
  assert.equal(normalizeSyncPreset(60), 15);

  assert.equal(resolveAiAccessLevel(false, "full"), "off");
  assert.equal(resolveAiAccessLevel(true, "read_only"), "read_only");
  assert.equal(resolveAiAccessLevel(true, "draft_only"), "draft_only");
  assert.equal(resolveAiAccessLevel(true, "full"), "full");

  // Turning off preserves previously chosen permission mode for lossless re-enable
  assert.deepEqual(applyAiAccessLevel("full", "off"), {
    aiToolsEnabled: false,
    aiPermissionMode: "full",
  });
  assert.deepEqual(applyAiAccessLevel("read_only", "draft_only"), {
    aiToolsEnabled: true,
    aiPermissionMode: "draft_only",
  });

  assert.deepEqual(defaultActionsForAiMode("read_only"), []);
  assert.deepEqual(defaultActionsForAiMode("draft_only"), [
    "move",
    "mark_read",
    "star",
    "save_draft",
  ]);
  assert.deepEqual(defaultActionsForAiMode("full"), [
    "move",
    "mark_read",
    "star",
    "save_draft",
    "send",
    "reply",
    "forward",
  ]);
  assert.deepEqual(defaultActionsForAiMode("draft_only", ["mark_read"]), ["mark_read"]);
  assert.deepEqual(
    TRIGGER_RULE_TEMPLATES.map((t) => t.id),
    ["spam_triage", "important_alert", "draft_reply", "custom"],
  );
  const spamTemplate = TRIGGER_RULE_TEMPLATES.find((t) => t.id === "spam_triage");
  assert.equal(spamTemplate?.notifyPolicy, "silent");
  assert.equal(resolveRuleNotifyPolicy(true, false, "on_error"), "on_error");
  assert.equal(resolveRuleNotifyPolicy(true, true, "on_error"), "on_action");
  assert.equal(resolveRuleNotifyPolicy(false, true, "on_error"), "silent");
  assert.equal(resolveRuleNotifyPolicy(false, false, "silent"), "silent");
  assert.equal(resolveRuleNotifyPolicy(true, false, undefined), "on_action");
});

test("EmailTriggerEngine auto-resolves Paseo host default provider/model when no model is configured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-automodel-"));
  const service = new EmailService({ dataDir: dir });
  const mock = createMockPaseo();
  (mock.paseo as unknown as Record<string, unknown>).providers = {
    snapshot: async () => ({
      entries: [
        {
          provider: "disabled-provider",
          enabled: false,
          models: [{ id: "m0", label: "M0", isDefault: true }],
        },
        {
          provider: "claude",
          enabled: true,
          models: [
            { id: "claude-opus-4", label: "Opus", isDefault: false, isSelectable: true },
            { id: "claude-sonnet-4-5", label: "Sonnet", isDefault: true, isSelectable: true },
          ],
        },
      ],
    }),
  };

  const engine = new EmailTriggerEngine({
    service,
    getAiConfig: () => ({
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    }),
    serverPaseo: mock.paseo,
  });

  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "msg-auto-model", folder: "inbox", subject: "Hello" },
    });

    // Neither global defaultProviderModel nor rule.providerModel is configured
    await engine.saveConfig({
      defaultProviderModel: "",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 180,
    });
    await engine.saveRule({
      name: "Zero-config Model Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [] },
      prompt: "Summarize this email.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_error",
      timeoutSeconds: 180,
    });

    engine.start();
    await service.updateMessage({
      accountId,
      id: message.id,
      starred: true,
    });
    await engine.waitForIdle();

    assert.equal(mock.createdAgents.length, 1);
    const createdConfig = (mock.createdAgents[0].options as { config?: { provider?: string } })
      .config;
    assert.equal(createdConfig?.provider, "claude/claude-sonnet-4-5");
    const state = await engine.getState();
    assert.equal(state.runs[0]?.status, "completed");
  } finally {
    engine.dispose();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Plan C architecture separates simplified 5-item SettingsScreen from dedicated AutomationsModal", async () => {
  const rootDir = fileURLToPath(new URL("..", import.meta.url).href);
  const [settingsSrc, automationsSrc, emailScreenSrc, indexClientSrc] = await Promise.all([
    readFile(join(rootDir, "client/SettingsScreen.tsx"), "utf8"),
    readFile(join(rootDir, "client/AutomationsModal.tsx"), "utf8"),
    readFile(join(rootDir, "client/EmailScreen.tsx"), "utf8"),
    readFile(join(rootDir, "index.client.tsx"), "utf8"),
  ]);

  // SettingsScreen omits embedded triggers and legacy knobs, moves layout controls off the main toolbar, and collapses translation advanced controls
  assert.ok(!settingsSrc.includes("TriggerSettingsSection"));
  assert.ok(settingsSrc.includes("layoutMode"));
  assert.ok(settingsSrc.includes("messageListStyle"));
  assert.ok(settingsSrc.includes("showTranslateAdvanced"));
  assert.ok(!emailScreenSrc.includes('name="Rows2"'));
  assert.ok(!emailScreenSrc.includes('name="Columns3"'));
  assert.ok(!emailScreenSrc.includes('name="LayoutList"'));
  assert.ok(!settingsSrc.includes("aiAllowBackgroundAgents"));
  assert.ok(!settingsSrc.includes("customInput"));
  assert.ok(settingsSrc.includes("normalizeSyncPreset"));
  assert.ok(settingsSrc.includes("resolveGlobalAiAllowedActions"));
  assert.ok(settingsSrc.includes("EMAIL_PERMISSION_CHIPS"));

  // AutomationsModal exposes 2 tabs (rules + runs), templates, and Version A Advanced Options
  assert.ok(automationsSrc.includes("export function AutomationsModal"));
  assert.ok(automationsSrc.includes("TRIGGER_RULE_TEMPLATES"));
  assert.ok(automationsSrc.includes('t("triggers.advancedTitle")'));
  assert.ok(automationsSrc.includes("EMAIL_PERMISSION_CHIPS"));
  assert.ok(automationsSrc.includes('t("triggers.runModeSingleTitle")'));
  assert.ok(automationsSrc.includes('t("triggers.runModeMemoryTitle")'));
  assert.ok(automationsSrc.includes('t("triggers.runModeAdvancedTitle")'));
  assert.ok(automationsSrc.includes('t("triggers.moreTechTitle")'));
  assert.ok(!automationsSrc.includes("maxConcurrencyLabel"));
  assert.ok(!automationsSrc.includes("maxPerSyncBatchLabel"));
  assert.ok(!automationsSrc.includes("defaultTimeoutLabel"));

  // EmailScreen mounts AutomationsModal once and exposes dedicated command & sidebar entry
  assert.equal((emailScreenSrc.match(/<AutomationsModal/g) ?? []).length, 1);
  assert.ok(emailScreenSrc.includes("openAutomationsModal"));
  assert.ok(emailScreenSrc.includes("aiAllowedActions={aiAllowedActions}"));
  assert.ok(indexClientSrc.includes('id: "open-email-automations"'));

  // Contextual conflict hints (manual sync + override global permissions) surfaced outside collapsed Advanced
  assert.ok(automationsSrc.includes('t("triggers.manualSyncWarning")'));
  assert.ok(automationsSrc.includes('t("triggers.enableAutoSyncAction")'));
  assert.ok(automationsSrc.includes("!showAdvanced && exceedsGlobalActions.length > 0"));
  assert.ok(emailScreenSrc.includes("onEnableAutoSync"));
});

// ---------------------------------------------------------------------------
// 8. Zero-config Automation × Notification × Inbox Coordination tests
// ---------------------------------------------------------------------------

test("matchesTriggerRule enforces implicit inbox requirement for on_receive when folder filter is omitted", () => {
  const rule = makeRule({
    event: "on_receive",
    filter: { accountIds: [] },
  });
  const ctx = { aiToolsEnabled: true, aiAllowedAccountIds: [] };

  assert.equal(
    matchesTriggerRule(
      rule,
      { event: "on_receive", source: "sync_receive", message: makeMessage({ folder: "inbox" }) },
      ctx,
    ),
    true,
  );
  assert.equal(
    matchesTriggerRule(
      rule,
      { event: "on_receive", source: "sync_receive", message: makeMessage({ folder: "spam" }) },
      ctx,
    ),
    false,
  );
  assert.equal(
    matchesTriggerRule(
      rule,
      { event: "on_receive", source: "sync_receive", message: makeMessage({ folder: "archive" }) },
      ctx,
    ),
    false,
  );
});

test("on_receive defers notifications & badge holds per message, skips moved/read mail, merges on_action alerts, and skips remote-read mail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-defer-notify-"));
  const sentNotifs: PluginNotificationSendInput[] = [];
  const notifications: PluginNotifications = {
    send: async (input) => {
      sentNotifs.push(input);
      return { status: "sent", notificationId: `n-${sentNotifs.length}` };
    },
  };

  let syncCall = 0;
  let releaseTriage!: () => void;
  const triageGate = new Promise<void>((resolve) => {
    releaseTriage = resolve;
  });

  const service = new EmailService({
    dataDir: dir,
    notifications,
    imapOps: {
      syncImapAccount: async () => {
        syncCall += 1;
        if (syncCall === 1) {
          return {
            downloaded: [],
            flagUpdates: [],
            syncedWindows: [],
            systemMailboxes: { sent: null, drafts: null, archive: null, spam: "Spam", trash: "Trash" },
          };
        }
        const mkDl = (uid: string, subject: string, fromAddr: string, read = false, date = "2026-12-25T06:00:00.000Z") => ({
          summary: {
            id: `imap:INBOX:${uid}`,
            accountId: "acc-1",
            folder: "inbox" as const,
            remoteUid: uid,
            remoteMailbox: "INBOX",
            messageId: `<${uid}@example.com>`,
            subject,
            from: { name: subject, address: fromAddr },
            to: [{ address: "me@example.com" }],
            date,
            snippet: subject,
            read,
            starred: false,
            hasAttachments: false,
            attachmentCount: 0,
          },
          parsed: {
            subject,
            from: { name: subject, address: fromAddr },
            replyTo: [],
            to: [{ address: "me@example.com" }],
            cc: [],
            bcc: [],
            date,
            snippet: subject,
            text: subject,
            html: null,
            attachments: [],
            hasExternalImages: false,
            externalImageOrigins: [],
            references: [],
          },
          raw: Buffer.from(`Subject: ${subject}\r\n\r\n${subject}`),
        });
        return {
          downloaded: [
            // 1. Does NOT match rule filter -> immediate notification!
            mkDl("10", "Direct Personal Note", "friend@example.com", false, "2026-12-25T06:01:00.000Z"),
            // 2. Matches rule -> AI moves to spam -> NO notification, NO badge!
            mkDl("11", "[Triage] Buy Crypto Promo", "ads@example.com", false, "2026-12-25T06:02:00.000Z"),
            // 3. Matches rule -> AI marks read in inbox -> NO notification!
            mkDl("12", "[Triage] OTP Code", "otp@example.com", false, "2026-12-25T06:03:00.000Z"),
            // 4. Matches rule -> AI stars and keeps unread in inbox -> 1 merged notification!
            mkDl("13", "[Triage] Urgent Boss Approval", "boss@example.com", false, "2026-12-25T06:04:00.000Z"),
            // 5. Already read on another device -> skipped by both on_receive and notifications!
            mkDl("14", "[Triage] Already Read On Phone", "other@example.com", true, "2026-12-25T06:05:00.000Z"),
          ],
          flagUpdates: [],
          syncedWindows: [],
          systemMailboxes: { sent: null, drafts: null, archive: null, spam: "Spam", trash: "Trash" },
        };
      },
      moveImapMessage: async (_cfg, _from, uid, target) => ({
        mailbox: typeof target === "string" ? (target === "spam" ? "Spam" : "Archive") : target.mailbox,
        newUid: `9${uid}`,
      }),
      moveImapMessagesBatch: async (_cfg, _from, uids, target) => ({
        mailbox: typeof target === "string" ? (target === "spam" ? "Spam" : "Archive") : target.mailbox,
        uidMap: new Map(uids.map((u) => [u, `9${u}`])),
      }),
      updateImapFlags: async () => {},
      updateImapFlagsBatch: async () => {},
    },
  });
  service.configure({ syncIntervalMinutes: 0, notifyNewMail: true });

  const agentTools = new EmailAgentTools(service);
  agentTools.configure({
    aiToolsEnabled: true,
    aiPermissionMode: "draft_only",
    aiAllowBackgroundAgents: false,
    aiAllowedAccountIds: [],
  });

  const mock = createMockPaseo({
    onAgentTurn: async ({ agentId, prompt, metadata }) => {
      await triageGate;
      const updateTool = agentTools.buildToolsByName(new Set(["email_update_messages"]))[0]!;
      const ctx = {
        agent: { id: agentId, cwd: dir, background: true, metadata: metadata ?? {} },
        paseo: mock.paseo,
        notifications,
        signal: new AbortController().signal,
      } as unknown as AgentToolContext;

      if (prompt.includes("Buy Crypto Promo")) {
        await updateTool.execute(
          { items: [{ accountId: "acc-1", messageId: "imap:INBOX:11" }], folder: "spam" },
          ctx,
        );
      } else if (prompt.includes("OTP Code")) {
        await updateTool.execute(
          { items: [{ accountId: "acc-1", messageId: "imap:INBOX:12" }], read: true },
          ctx,
        );
      } else if (prompt.includes("Urgent Boss Approval")) {
        await updateTool.execute(
          { items: [{ accountId: "acc-1", messageId: "imap:INBOX:13" }], starred: true },
          ctx,
        );
      }
      return { status: "idle", final: null, error: null, lastMessage: "Triaged." };
    },
  });

  const engine = new EmailTriggerEngine({
    service,
    notifications,
    getAiConfig: () => agentTools.getConfig(),
    serverPaseo: mock.paseo,
  });
  agentTools.setTriggerIntegration({
    resolveActiveContext: (id) => engine.resolveActiveAgentContext(id),
    resolveActiveOrigin: (id) => engine.resolveActiveAgentOrigin(id),
    recordAction: (runId, rec) => engine.recordAction(runId, rec),
  });
  engine.start();

  try {
    await service.storage.saveAccount({
      id: "acc-1",
      name: "Work",
      email: "me@example.com",
      color: "#3b82f6",
      presetId: "custom",
      receiveProtocol: "imap",
      receiveHost: "imap.example.com",
      receivePort: 993,
      receiveSecurity: "tls",
      smtpHost: "smtp.example.com",
      smtpPort: 465,
      smtpSecurity: "tls",
      username: "me@example.com",
      password: "secret",
      lastSyncAt: null,
      lastError: null,
      createdAt: "2026-12-25T00:00:00.000Z",
    });

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 3,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 120,
    });

    // Rule 1 (no folder filter, stopOnMatch: false): triages [Triage] mail, on_action notify
    await engine.saveRule({
      name: "Smart Triage",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [], subjectContains: "[Triage]" },
      prompt: "Triage incoming mail.",
      executionMode: "safe_triage",
      allowedActions: ["move", "flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_action",
      timeoutSeconds: 120,
    });

    // Rule 2 (no folder filter): MUST NOT run on Buy Crypto Promo after Rule 1 moves it to spam!
    await engine.saveRule({
      name: "Auto Draft Reply",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [], subjectContains: "Buy Crypto" },
      prompt: "Draft a polite reply.",
      executionMode: "safe_triage",
      allowedActions: ["save_draft"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_action",
      timeoutSeconds: 120,
    });

    // Initial sync establishes baseline
    await service.syncAccounts({ notify: true });
    assert.equal(sentNotifs.length, 0);

    // Second sync brings 5 messages: #10 unmatched, #11-#13 claimed, #14 remote-read
    await service.syncAccounts({ notify: true });

    // 1) Immediately after sync (before triage finishes):
    //    - ONLY unmatched #10 notified immediately
    //    - Sidebar inboxUnread holds back #11, #12, #13 -> equals 1 (only #10)!
    assert.equal(sentNotifs.length, 1);
    assert.equal(sentNotifs[0].key, "email:acc-1:imap:INBOX:10");
    const midState = await service.getState();
    assert.equal(midState.counts.inboxUnread, 1);

    // Release AI triage
    releaseTriage();
    await engine.waitForIdle();

    // 2) Verify remote-read #14 never triggered any agent, and Rule 2 did NOT resurrect #11 from spam!
    assert.equal(mock.createdAgents.length, 3);

    // 3) Verify final sidebar unread count is 2 (#10 + #13; #11 is spam, #12 is read, #14 is read)
    const finalState = await service.getState();
    assert.equal(finalState.counts.inboxUnread, 2);

    // 4) Verify notifications:
    //    - #10: immediate standard new-mail notification
    //    - #11 (spam) & #12 (marked read): NO new-mail notifications! (Rule 1 had notifyPolicy: on_action,
    //      so #11 and #12 got trigger action notifications since they left unread inbox, whereas
    //      #13 stayed unread in inbox so its action was MERGED into a SINGLE enriched new-mail notification!)
    const bossNotifs = sentNotifs.filter(
      (n) =>
        n.key === "email:acc-1:imap:INBOX:13" ||
        (n.body && n.body.includes("Urgent Boss Approval")),
    );
    assert.equal(bossNotifs.length, 1, "Urgent Boss Approval must produce exactly 1 merged notification");
    assert.equal(bossNotifs[0].key, "email:acc-1:imap:INBOX:13");
    assert.match(bossNotifs[0].title, /^★ /);
    assert.match(bossNotifs[0].body ?? "", /starred/i);
    assert.deepEqual(bossNotifs[0].open, {
      type: "screen",
      screenId: "email",
      params: { accountId: "acc-1", messageId: "imap:INBOX:13" },
    });

    // Neither spam (#11) nor marked-read (#12) received a new-mail notification
    assert.equal(
      sentNotifs.some((n) => n.key === "email:acc-1:imap:INBOX:11"),
      false,
    );
    assert.equal(
      sentNotifs.some((n) => n.key === "email:acc-1:imap:INBOX:12"),
      false,
    );
  } finally {
    releaseTriage();
    engine.dispose();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Human-Wins skips queued on_receive automation when user mutates message via local_ui", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-human-wins-"));
  const sentNotifs: PluginNotificationSendInput[] = [];
  const notifications: PluginNotifications = {
    send: async (input) => {
      sentNotifs.push(input);
      return { status: "sent", notificationId: `n-${sentNotifs.length}` };
    },
  };

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstStartedResolve!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    firstStartedResolve = resolve;
  });

  let syncCall = 0;
  const service = new EmailService({
    dataDir: dir,
    notifications,
    imapOps: {
      syncImapAccount: async () => {
        syncCall += 1;
        if (syncCall === 1) {
          return { downloaded: [], flagUpdates: [], syncedWindows: [] };
        }
        const mkDl = (uid: string, subject: string, date: string) => ({
          summary: {
            id: `imap:INBOX:${uid}`,
            accountId: "acc-1",
            folder: "inbox" as const,
            remoteUid: uid,
            remoteMailbox: "INBOX",
            subject,
            from: { address: "sender@example.com" },
            to: [{ address: "me@example.com" }],
            date,
            snippet: subject,
            read: false,
            starred: false,
            hasAttachments: false,
            attachmentCount: 0,
          },
          parsed: {
            subject,
            from: { address: "sender@example.com" },
            replyTo: [],
            to: [{ address: "me@example.com" }],
            cc: [],
            bcc: [],
            date,
            snippet: subject,
            text: subject,
            html: null,
            attachments: [],
            hasExternalImages: false,
            externalImageOrigins: [],
            references: [],
          },
          raw: Buffer.from(`Subject: ${subject}\r\n\r\n${subject}`),
        });
        return {
          downloaded: [
            mkDl("20", "First Queued Mail", "2026-12-25T06:02:00.000Z"),
            mkDl("21", "Second Queued Mail", "2026-12-25T06:01:00.000Z"),
          ],
          flagUpdates: [],
          syncedWindows: [],
        };
      },
      updateImapFlagsBatch: async () => {},
    },
  });
  service.configure({ syncIntervalMinutes: 0, notifyNewMail: true });

  const mock = createMockPaseo({
    onAgentTurn: async ({ prompt }) => {
      if (prompt.includes("First Queued Mail")) {
        firstStartedResolve();
        await firstGate;
      }
      return { status: "idle", final: null, error: null, lastMessage: "Ok." };
    },
  });

  const engine = new EmailTriggerEngine({
    service,
    notifications,
    getAiConfig: () => ({
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    }),
    serverPaseo: mock.paseo,
  });
  engine.start();

  try {
    await service.storage.saveAccount({
      id: "acc-1",
      name: "Primary",
      email: "me@example.com",
      color: "#3b82f6",
      presetId: "custom",
      receiveProtocol: "imap",
      receiveHost: "imap.example.com",
      receivePort: 993,
      receiveSecurity: "tls",
      smtpHost: "smtp.example.com",
      smtpPort: 465,
      smtpSecurity: "tls",
      username: "me@example.com",
      password: "secret",
      lastSyncAt: null,
      lastError: null,
      createdAt: "2026-12-25T00:00:00.000Z",
    });

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 1,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 120,
    });
    await engine.saveRule({
      name: "Inbox Triage",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [] },
      prompt: "Check email.",
      executionMode: "safe_triage",
      allowedActions: ["move", "flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_error",
      timeoutSeconds: 120,
    });

    await service.syncAccounts({ notify: true });
    await service.syncAccounts({ notify: true });

    // Wait for first message to occupy the single concurrency slot while #21 waits in queue
    await firstStarted;

    // User manually stars #21 via local_ui while it is waiting in queue
    await service.updateMessage({
      accountId: "acc-1",
      id: "imap:INBOX:21",
      starred: true,
      optimistic: true,
    });

    releaseFirst();
    await engine.waitForIdle();

    // Only #20 ran AI; #21 was skipped with 0 tokens because user handled it
    assert.equal(mock.createdAgents.length, 1);
    assert.ok((mock.createdAgents[0].options.prompt ?? "").includes("First Queued Mail"));

    // Only #20 gets a new-mail notification; #21 was already handled by the user
    assert.equal(sentNotifs.length, 1);
    assert.equal(sentNotifs[0].key, "email:acc-1:imap:INBOX:20");
  } finally {
    releaseFirst();
    engine.dispose();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("deferred notification waits for cascade depth-1 completion before deciding whether to notify", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-cascade-defer-"));
  const sentNotifs: PluginNotificationSendInput[] = [];
  const notifications: PluginNotifications = {
    send: async (input) => {
      sentNotifs.push(input);
      return { status: "sent", notificationId: `n-${sentNotifs.length}` };
    },
  };

  let syncCall = 0;
  const service = new EmailService({
    dataDir: dir,
    notifications,
    imapOps: {
      syncImapAccount: async () => {
        syncCall += 1;
        if (syncCall === 1) {
          return { downloaded: [], flagUpdates: [], syncedWindows: [] };
        }
        return {
          downloaded: [
            {
              summary: {
                id: "imap:INBOX:30",
                accountId: "acc-1",
                folder: "inbox" as const,
                remoteUid: "30",
                remoteMailbox: "INBOX",
                subject: "Receipt #30",
                from: { address: "billing@example.com" },
                to: [{ address: "me@example.com" }],
                date: "2026-12-25T06:00:00.000Z",
                snippet: "Receipt attached",
                read: false,
                starred: false,
                hasAttachments: false,
                attachmentCount: 0,
              },
              parsed: {
                subject: "Receipt #30",
                from: { address: "billing@example.com" },
                replyTo: [],
                to: [{ address: "me@example.com" }],
                cc: [],
                bcc: [],
                date: "2026-12-25T06:00:00.000Z",
                snippet: "Receipt attached",
                text: "Receipt attached",
                html: null,
                attachments: [],
                hasExternalImages: false,
                externalImageOrigins: [],
                references: [],
              },
              raw: Buffer.from("Subject: Receipt #30\r\n\r\nReceipt attached"),
            },
          ],
          flagUpdates: [],
          syncedWindows: [],
          systemMailboxes: { sent: null, drafts: null, archive: "Archive", spam: "Spam", trash: "Trash" },
        };
      },
      updateImapFlags: async () => {},
      updateImapFlagsBatch: async () => {},
      moveImapMessage: async (_cfg, _from, uid) => ({
        mailbox: "Archive",
        newUid: `8${uid}`,
      }),
      moveImapMessagesBatch: async (_cfg, _from, uids) => ({
        mailbox: "Archive",
        uidMap: new Map(uids.map((u) => [u, `8${u}`])),
      }),
    },
  });
  service.configure({ syncIntervalMinutes: 0, notifyNewMail: true });

  const agentTools = new EmailAgentTools(service);
  agentTools.configure({
    aiToolsEnabled: true,
    aiPermissionMode: "draft_only",
    aiAllowBackgroundAgents: false,
    aiAllowedAccountIds: [],
  });

  const mock = createMockPaseo({
    onAgentTurn: async ({ agentId, prompt, metadata }) => {
      const updateTool = agentTools.buildToolsByName(new Set(["email_update_messages"]))[0]!;
      const ctx = {
        agent: { id: agentId, cwd: dir, background: true, metadata: metadata ?? {} },
        paseo: mock.paseo,
        notifications,
        signal: new AbortController().signal,
      } as unknown as AgentToolContext;
      if (prompt.includes("[Email Trigger: Step 1 Star]")) {
        await updateTool.execute(
          { items: [{ accountId: "acc-1", messageId: "imap:INBOX:30" }], starred: true },
          ctx,
        );
      } else if (prompt.includes("[Email Trigger: Step 2 Archive]")) {
        await updateTool.execute(
          { items: [{ accountId: "acc-1", messageId: "imap:INBOX:30" }], folder: "archive" },
          ctx,
        );
      }
      return { status: "idle", final: null, error: null, lastMessage: "Done." };
    },
  });

  const engine = new EmailTriggerEngine({
    service,
    notifications,
    getAiConfig: () => agentTools.getConfig(),
    serverPaseo: mock.paseo,
  });
  agentTools.setTriggerIntegration({
    resolveActiveContext: (id) => engine.resolveActiveAgentContext(id),
    resolveActiveOrigin: (id) => engine.resolveActiveAgentOrigin(id),
    recordAction: (runId, rec) => engine.recordAction(runId, rec),
  });
  engine.start();

  try {
    await service.storage.saveAccount({
      id: "acc-1",
      name: "Primary",
      email: "me@example.com",
      color: "#3b82f6",
      presetId: "custom",
      receiveProtocol: "imap",
      receiveHost: "imap.example.com",
      receivePort: 993,
      receiveSecurity: "tls",
      smtpHost: "smtp.example.com",
      smtpPort: 465,
      smtpSecurity: "tls",
      username: "me@example.com",
      password: "secret",
      lastSyncAt: null,
      lastError: null,
      createdAt: "2026-12-25T00:00:00.000Z",
    });

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 120,
    });
    await engine.saveRule({
      name: "Step 1 Star",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [] },
      prompt: "Star receipt.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: true,
      notifyPolicy: "on_error",
      timeoutSeconds: 120,
    });
    await engine.saveRule({
      name: "Step 2 Archive",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "starred" },
      prompt: "Archive starred receipt.",
      executionMode: "safe_triage",
      allowedActions: ["move"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_error",
      timeoutSeconds: 120,
    });

    await service.syncAccounts({ notify: true });
    await service.syncAccounts({ notify: true });
    await engine.waitForIdle();

    // Both Step 1 and cascade Step 2 ran, final folder is archive, so 0 new-mail notifications!
    assert.equal(mock.createdAgents.length, 2);
    const idx = await service.storage.loadAccountIndex("acc-1");
    assert.equal(idx.messages.find((m) => m.id === "imap:INBOX:30")?.folder, "archive");
    assert.equal(sentNotifs.length, 0);
  } finally {
    engine.dispose();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("deferred notifications fail-open on trigger error (deep-linking automations=1) and respect batch deadline + hold cap without duplicates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-failopen-"));
  const sentNotifs: PluginNotificationSendInput[] = [];
  const notifications: PluginNotifications = {
    send: async (input) => {
      sentNotifs.push(input);
      return { status: "sent", notificationId: `n-${sentNotifs.length}` };
    },
  };

  let syncCall = 0;
  let releaseStuck!: () => void;
  const stuckGate = new Promise<void>((resolve) => {
    releaseStuck = resolve;
  });

  const service = new EmailService({
    dataDir: dir,
    notifications,
    imapOps: {
      syncImapAccount: async () => {
        syncCall += 1;
        if (syncCall === 1) {
          return { downloaded: [], flagUpdates: [], syncedWindows: [] };
        }
        const mkDl = (uid: string, subject: string, date: string) => ({
          summary: {
            id: `imap:INBOX:${uid}`,
            accountId: "acc-1",
            folder: "inbox" as const,
            remoteUid: uid,
            remoteMailbox: "INBOX",
            subject,
            from: { address: "sender@example.com" },
            to: [{ address: "me@example.com" }],
            date,
            snippet: subject,
            read: false,
            starred: false,
            hasAttachments: false,
            attachmentCount: 0,
          },
          parsed: {
            subject,
            from: { address: "sender@example.com" },
            replyTo: [],
            to: [{ address: "me@example.com" }],
            cc: [],
            bcc: [],
            date,
            snippet: subject,
            text: subject,
            html: null,
            attachments: [],
            hasExternalImages: false,
            externalImageOrigins: [],
            references: [],
          },
          raw: Buffer.from(`Subject: ${subject}\r\n\r\n${subject}`),
        });
        if (syncCall === 2) {
          return {
            downloaded: [mkDl("40", "Fail-Open Mail", "2026-12-25T06:00:00.000Z")],
            flagUpdates: [],
            syncedWindows: [],
          };
        }
        return {
          downloaded: [
            mkDl("41", "Fast Mail", "2026-12-25T06:02:00.000Z"),
            mkDl("42", "Stuck Mail", "2026-12-25T06:01:00.000Z"),
          ],
          flagUpdates: [],
          syncedWindows: [],
        };
      },
    },
  });
  service.configure({ syncIntervalMinutes: 0, notifyNewMail: true });

  const mock = createMockPaseo({
    onAgentTurn: async ({ prompt }) => {
      if (prompt.includes("Stuck Mail")) {
        await stuckGate;
      }
      return { status: "idle", final: null, error: null, lastMessage: "Ok." };
    },
  });

  // Start without serverPaseo first to verify pre-agent error deep-link uses automations=1 + fail-open!
  const engine = new EmailTriggerEngine({
    service,
    notifications,
    getAiConfig: () => ({
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    }),
    deferredNotifyMaxWaitMs: 60,
    pendingTriageMaxHoldMs: 130,
  });
  engine.start();

  try {
    await service.storage.saveAccount({
      id: "acc-1",
      name: "Primary",
      email: "me@example.com",
      color: "#3b82f6",
      presetId: "custom",
      receiveProtocol: "imap",
      receiveHost: "imap.example.com",
      receivePort: 993,
      receiveSecurity: "tls",
      smtpHost: "smtp.example.com",
      smtpPort: 465,
      smtpSecurity: "tls",
      username: "me@example.com",
      password: "secret",
      lastSyncAt: null,
      lastError: null,
      createdAt: "2026-12-25T00:00:00.000Z",
    });

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 120,
    });
    await engine.saveRule({
      name: "Triage",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [] },
      prompt: "Inspect mail.",
      executionMode: "safe_triage",
      allowedActions: ["move", "flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_error",
      timeoutSeconds: 120,
    });

    // Baseline sync
    await service.syncAccounts({ notify: true });

    // Sync #2: trigger fails because Paseo API unavailable -> error notif deep-links automations=1 AND fail-open notifies #40
    await service.syncAccounts({ notify: true });
    await engine.waitForIdle();

    const errNotif = sentNotifs.find((n) => n.key?.startsWith("email-trigger:"));
    assert.ok(errNotif, "Expected trigger failure notification");
    assert.deepEqual(errNotif.open, {
      type: "screen",
      screenId: "email",
      params: { automations: "1" },
    });
    assert.ok(
      sentNotifs.some((n) => n.key === "email:acc-1:imap:INBOX:40"),
      "Expected fail-open new-mail notification when trigger fails",
    );

    // Sync #3: attach mock Paseo; #41 finishes immediately while #42 is stuck past deadline & hold cap
    sentNotifs.length = 0;
    engine.setServerPaseo(mock.paseo);
    await service.syncAccounts({ notify: true });

    // Wait past 60ms batch deadline (Fast Mail #41 flushes while Stuck Mail #42 is still held)
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(
      sentNotifs.filter((n) => n.key === "email:acc-1:imap:INBOX:41").length,
      1,
      "Fast Mail should flush at batch deadline without waiting for Stuck Mail",
    );
    assert.equal(
      sentNotifs.filter((n) => n.key === "email:acc-1:imap:INBOX:42").length,
      0,
      "Stuck Mail should not have flushed before hold cap",
    );

    // Wait past 130ms pending hold cap (Stuck Mail #42 fail-opens once)
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(
      sentNotifs.filter((n) => n.key === "email:acc-1:imap:INBOX:42").length,
      1,
      "Stuck Mail should fail-open once pending hold cap expires",
    );

    // Release Stuck Mail and confirm NO duplicate notification is emitted on eventual completion
    releaseStuck();
    await engine.waitForIdle();
    assert.equal(
      sentNotifs.filter((n) => n.key === "email:acc-1:imap:INBOX:41").length,
      1,
    );
    assert.equal(
      sentNotifs.filter((n) => n.key === "email:acc-1:imap:INBOX:42").length,
      1,
    );
  } finally {
    releaseStuck();
    engine.dispose();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Security, Lifecycle & UX Regression Tests (Issues #1 - #9)
// ---------------------------------------------------------------------------

test("Issue #1: disjoint account whitelist intersection fails closed across all tools and retryRun re-validates accounts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-acl-disjoint-"));
  const service = new EmailService({ dataDir: dir });

  try {
    await seedAccountAndMessage(service, {
      accountId: "acc-1",
      message: { id: "msg-1", subject: "Acc1 Secret" },
    });
    await seedAccountAndMessage(service, {
      accountId: "acc-2",
      message: { id: "msg-2", subject: "Acc2 Secret" },
    });

    const aiConfig = {
      aiToolsEnabled: true,
      aiPermissionMode: "full" as const,
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: ["acc-1"],
    };
    const agentTools = new EmailAgentTools(service, aiConfig);

    type OpenHookFn = (
      payload: { request: PluginSessionOpenRequest },
      ctx: { paseo: PaseoApi },
    ) => Promise<PluginSessionOpenRequest | undefined>;
    let openHook: OpenHookFn | undefined;
    const fakeServer = {
      addHook: (_name: string, fn: OpenHookFn) => {
        openHook = fn;
        return () => {};
      },
    } as unknown as PluginServerContext;
    agentTools.install(fakeServer);

    // Disjoint trigger metadata: global allows acc-1, trigger allows acc-2 -> intersection is []
    const disjointMeta: EmailTriggerAgentMetadata = {
      runId: "run-disjoint",
      ruleId: "rule-acc2",
      executionMode: "full_agent",
      allowedActions: ["move", "flag", "save_draft", "send", "reply", "forward"],
      allowedAccountIds: ["acc-2"],
      allowCascade: false,
      cascadeDepth: 0,
    };

    // agent.open.before must fail closed and inject no email tools
    const hookResult = await openHook!(
      {
        request: {
          agentId: "agent-disjoint",
          purpose: "chat",
          background: true,
          tools: [],
          appendSystemPrompt: [],
          capabilities: {
            tools: true,
            disabledTools: [],
            appendSystemPrompt: true,
            mcpServers: false,
          },
          metadata: { [EMAIL_TRIGGER_METADATA_KEY]: disjointMeta },
        } as unknown as PluginSessionOpenRequest,
      },
      { paseo: {} as PaseoApi },
    );
    assert.equal(hookResult, undefined);

    // Direct tool invocations (simulating an already-open/unarchived session after global whitelist tightened)
    const toolCtx = {
      agent: {
        id: "agent-disjoint",
        background: true,
        cwd: dir,
        metadata: { [EMAIL_TRIGGER_METADATA_KEY]: disjointMeta },
      },
      paseo: {} as PaseoApi,
      notifications: {} as PluginNotifications,
      signal: new AbortController().signal,
    } as unknown as AgentToolContext;

    const tools = new Map(
      agentTools
        .buildToolsByName(
          new Set([
            "email_list_accounts",
            "email_list_messages",
            "email_get_message",
            "email_update_messages",
            "email_save_draft",
          ]),
        )
        .map((t) => [t.name, t]),
    );

    const listAccRes = await tools.get("email_list_accounts")!.execute({}, toolCtx);
    assert.deepEqual(
      (listAccRes.structuredContent as { accounts: unknown[] }).accounts,
      [],
    );

    const listMsgRes = await tools.get("email_list_messages")!.execute({ folder: "all" }, toolCtx);
    assert.equal((listMsgRes.structuredContent as { total: number }).total, 0);

    // Neither acc-1 nor acc-2 message can be read (with or without explicit accountId)
    const getAcc1 = await tools.get("email_get_message")!.execute({ messageId: "msg-1" }, toolCtx);
    assert.equal(getAcc1.isError, true);
    const getAcc2 = await tools.get("email_get_message")!.execute({ messageId: "msg-2" }, toolCtx);
    assert.equal(getAcc2.isError, true);

    const draftReply = await tools
      .get("email_save_draft")!
      .execute({ mode: "reply", referenceMessageId: "msg-1", text: "hi" }, toolCtx);
    assert.equal(draftReply.isError, true);

    const updateAcc1 = await tools
      .get("email_update_messages")!
      .execute({ items: [{ accountId: "acc-1", messageId: "msg-1" }], starred: true }, toolCtx);
    assert.equal(updateAcc1.isError, true);

    // retryRun re-validates both global aiAllowedAccountIds and rule.filter.accountIds
    const mock = createMockPaseo();
    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => aiConfig,
      serverPaseo: mock.paseo,
    });
    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 120,
    });
    const rule = await engine.saveRule({
      name: "Acc1 Rule",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: ["acc-1"] },
      prompt: "Check.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // Seed historical failed run on acc-2
    await service.storage.mutateTriggerRuns((runs) => {
      runs.push({
        id: "old-acc2-run",
        ruleId: rule.id,
        ruleName: rule.name,
        event: "on_receive",
        accountId: "acc-2",
        messageId: "msg-2",
        messageSubject: "Acc2 Secret",
        messageFrom: "sender@example.com",
        sessionMode: "fresh",
        executionMode: "safe_triage",
        status: "failed",
        actions: [],
        cascadeDepth: 0,
        startedAt: "2026-12-25T00:00:00.000Z",
      });
    });

    // Blocked by global whitelist (only acc-1 allowed)
    await assert.rejects(
      () => engine.retryRun("old-acc2-run"),
      /global AI allowed accounts whitelist/i,
    );

    // Even if global whitelist widens to all accounts, rule.filter.accountIds=["acc-1"] still blocks acc-2
    aiConfig.aiAllowedAccountIds = [];
    await assert.rejects(
      () => engine.retryRun("old-acc2-run"),
      /rule's allowed accounts scope/i,
    );

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Issue #2: Safe Triage blocks local attachmentPaths exfiltration and isolates email_download_attachment writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-safe-triage-fs-"));
  const workDir = await mkdtemp(join(tmpdir(), "paseo-email-safe-triage-work-"));
  let imapDraftAppends = 0;
  const service = new EmailService({
    dataDir: dir,
    imapOps: {
      appendImapDraft: async () => {
        imapDraftAppends += 1;
        return { mailbox: "Drafts", uid: String(imapDraftAppends) };
      },
    },
  });

  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: {
        id: "msg-att",
        subject: "Invoice PDF",
        hasAttachments: true,
        attachmentCount: 1,
      },
    });

    // Store an actual cached attachment on the message
    await service.storage.saveMessageBody(
      accountId,
      message.id,
      {
        text: "See attached.",
        html: null,
        attachments: [
          {
            id: "att-1",
            filename: "report.txt",
            contentType: "text/plain",
            size: 11,
          },
        ],
        hasExternalImages: false,
        externalImageOrigins: [],
      },
      [{ id: "att-1", content: Buffer.from("hello world", "utf8") }],
    );

    const secretFile = join(workDir, "id_rsa_secret.txt");
    await writeFile(secretFile, "PRIVATE-KEY-CONTENT", "utf8");
    const customSaveDir = join(workDir, "custom-out");

    const agentTools = new EmailAgentTools(service, {
      aiToolsEnabled: true,
      aiPermissionMode: "full",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    });

    const tools = new Map(
      agentTools
        .buildToolsByName(
          new Set([
            "email_save_draft",
            "email_send",
            "email_reply",
            "email_forward",
            "email_download_attachment",
          ]),
        )
        .map((t) => [t.name, t]),
    );

    const safeTriageCtx = {
      agent: {
        id: "agent-safe",
        background: true,
        cwd: workDir,
        metadata: {
          [EMAIL_TRIGGER_METADATA_KEY]: {
            runId: "run-safe",
            ruleId: "rule-safe",
            executionMode: "safe_triage",
            allowedActions: ["save_draft", "send", "reply", "forward"],
            allowedAccountIds: [],
            allowCascade: false,
            cascadeDepth: 0,
          },
        },
      },
      paseo: {} as PaseoApi,
      notifications: {} as PluginNotifications,
      signal: new AbortController().signal,
    } as unknown as AgentToolContext;

    // 1. Safe Triage blocks attachmentPaths in email_save_draft (new/reply/forward) and send/reply/forward
    for (const draftInput of [
      { mode: "new", accountId, to: ["x@example.com"], subject: "Leak", text: "x", attachmentPaths: [secretFile] },
      { mode: "reply", referenceMessageId: message.id, text: "x", attachmentPaths: [secretFile] },
      { mode: "forward", referenceMessageId: message.id, to: ["x@example.com"], attachmentPaths: [secretFile] },
    ]) {
      const res = await tools.get("email_save_draft")!.execute(draftInput, safeTriageCtx);
      assert.equal(res.isError, true);
      assert.match(res.text ?? "", /attachmentPaths.*Safe Triage/i);
    }

    const sendRes = await tools.get("email_send")!.execute(
      { accountId, to: ["x@example.com"], subject: "Leak", text: "x", attachmentPaths: [secretFile] },
      safeTriageCtx,
    );
    assert.equal(sendRes.isError, true);
    assert.match(sendRes.text ?? "", /Safe Triage/i);

    const replyRes = await tools.get("email_reply")!.execute(
      { messageId: message.id, text: "x", attachmentPaths: [secretFile] },
      safeTriageCtx,
    );
    assert.equal(replyRes.isError, true);
    assert.match(replyRes.text ?? "", /Safe Triage/i);

    const fwdRes = await tools.get("email_forward")!.execute(
      { messageId: message.id, to: ["x@example.com"], attachmentPaths: [secretFile] },
      safeTriageCtx,
    );
    assert.equal(fwdRes.isError, true);
    assert.match(fwdRes.text ?? "", /Safe Triage/i);

    // 2. Safe Triage blocks custom saveDir on email_download_attachment
    const dlEscapeRes = await tools.get("email_download_attachment")!.execute(
      { accountId, messageId: message.id, attachmentId: "att-1", saveDir: customSaveDir },
      safeTriageCtx,
    );
    assert.equal(dlEscapeRes.isError, true);
    assert.match(dlEscapeRes.text ?? "", /saveDir.*Safe Triage/i);

    // 3. Safe Triage without saveDir saves ONLY inside isolated trigger attachments dir (not ~/Downloads)
    const dlIsolatedRes = await tools.get("email_download_attachment")!.execute(
      { accountId, messageId: message.id, attachmentId: "att-1" },
      safeTriageCtx,
    );
    assert.ok(!dlIsolatedRes.isError, dlIsolatedRes.text);
    const savedPath = (dlIsolatedRes.structuredContent as { savedPath: string }).savedPath;
    const expectedDir = await service.storage.ensureTriggerAttachmentsDir();
    assert.ok(savedPath.startsWith(expectedDir), `Expected ${savedPath} inside ${expectedDir}`);

    // 4. Ordinary interactive session still allows attachmentPaths and custom saveDir
    assert.equal(imapDraftAppends, 0, "Safe Triage must never IMAP APPEND local files");
    const interactiveCtx = {
      agent: { id: "agent-user", background: false, cwd: workDir, metadata: {} },
      paseo: {} as PaseoApi,
      notifications: {} as PluginNotifications,
      signal: new AbortController().signal,
    } as unknown as AgentToolContext;

    const normalDraft = await tools.get("email_save_draft")!.execute(
      { mode: "new", accountId, to: ["x@example.com"], subject: "Normal", text: "ok", attachmentPaths: [secretFile] },
      interactiveCtx,
    );
    assert.ok(!normalDraft.isError, normalDraft.text);
    assert.equal(imapDraftAppends, 1);

    const normalDl = await tools.get("email_download_attachment")!.execute(
      { accountId, messageId: message.id, attachmentId: "att-1", saveDir: customSaveDir },
      interactiveCtx,
    );
    assert.ok(!normalDl.isError, normalDl.text);
    assert.ok(
      (normalDl.structuredContent as { savedPath: string }).savedPath.startsWith(customSaveDir),
    );
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test("Issue #3: existing_agent serializes concurrent triggers, enforces rule permissions, and overrides stale trigger metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-existing-agent-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: {
      updateImapFlags: async () => {},
      moveImapMessage: async () => ({ mailbox: "Spam", newUid: "50" }),
    },
  });

  try {
    await seedAccountAndMessage(service, {
      accountId: "acc-1",
      message: { id: "msg-e1", subject: "First" },
    });
    await service.storage.mutateAccountIndex("acc-1", (idx) => {
      idx.messages.push(makeMessage({ id: "msg-e2", accountId: "acc-1", subject: "Second" }));
    });
    await seedAccountAndMessage(service, {
      accountId: "acc-2",
      message: { id: "msg-other-acc", subject: "Forbidden Account Mail" },
    });

    const agentTools = new EmailAgentTools(service, {
      aiToolsEnabled: true,
      aiPermissionMode: "full",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    });

    let activeInTarget = 0;
    let maxConcurrentInTarget = 0;
    const moveDeniedErrors: string[] = [];
    const acc2DeniedErrors: string[] = [];

    const mock = createMockPaseo({
      onAgentTurn: async ({ agentId, prompt, metadata }) => {
        activeInTarget += 1;
        maxConcurrentInTarget = Math.max(maxConcurrentInTarget, activeInTarget);
        try {
          await new Promise((r) => setTimeout(r, 25));
          const updateTool = agentTools.buildToolsByName(new Set(["email_update_messages"]))[0]!;
          const ctx = {
            agent: { id: agentId, background: false, cwd: dir, metadata: metadata ?? {} },
            paseo: mock.paseo,
            notifications: {} as PluginNotifications,
            signal: new AbortController().signal,
          } as unknown as AgentToolContext;

          // Stale metadata allowed "move" on "acc-2", but current rule only allows "flag" on "acc-1"
          const moveAttempt = await updateTool.execute(
            { items: [{ accountId: "acc-1", messageId: "msg-e1" }], folder: "spam" },
            ctx,
          );
          if (moveAttempt.isError) moveDeniedErrors.push(moveAttempt.text ?? "");

          const acc2Attempt = await updateTool.execute(
            { items: [{ accountId: "acc-2", messageId: "msg-other-acc" }], starred: true },
            ctx,
          );
          if (acc2Attempt.isError) acc2DeniedErrors.push(acc2Attempt.text ?? "");

          // Allowed action ("flag" on "acc-1") succeeds and is attributed to current run
          const targetMsgId = prompt.includes("First") ? "msg-e1" : "msg-e2";
          const okRes = await updateTool.execute(
            { items: [{ accountId: "acc-1", messageId: targetMsgId }], starred: true },
            ctx,
          );
          assert.ok(!okRes.isError, okRes.text);
          return { status: "idle", final: null, error: null, lastMessage: "Flagged." };
        } finally {
          activeInTarget -= 1;
        }
      },
    });

    // Seed target existing agent with STALE trigger metadata from a completely different rule
    mock.existingAgents.set("agent-shared", {
      archivedAt: null,
      metadata: {
        [EMAIL_TRIGGER_METADATA_KEY]: {
          runId: "stale-old-run",
          ruleId: "stale-old-rule",
          executionMode: "full_agent",
          allowedActions: ["move", "send"],
          allowedAccountIds: ["acc-2"],
          allowCascade: false,
          cascadeDepth: 0,
        },
      },
    });

    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => agentTools.getConfig(),
      serverPaseo: mock.paseo,
    });
    agentTools.setTriggerIntegration({
      resolveActiveContext: (id) => engine.resolveActiveAgentContext(id),
      resolveActiveOrigin: (id) => engine.resolveActiveAgentOrigin(id),
      recordAction: (runId, rec) => engine.recordAction(runId, rec),
    });
    engine.start();

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 3, // Allow queue concurrency so per-agent lock is genuinely exercised!
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 120,
    });

    await engine.saveRule({
      name: "Existing Agent Flag Only",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: ["acc-1"], flagChange: "read" },
      prompt: "Star {{subject}}.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "existing_agent",
      autoArchive: false,
      targetAgentId: "agent-shared",
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // Trigger 2 runs concurrently on the same targetAgentId
    await Promise.all([
      service.updateMessage({ accountId: "acc-1", id: "msg-e1", read: true }),
      service.updateMessage({ accountId: "acc-1", id: "msg-e2", read: true }),
    ]);
    await engine.waitForIdle();

    assert.equal(maxConcurrentInTarget, 1, "existing_agent runs must serialize per targetAgentId");
    assert.equal(moveDeniedErrors.length, 2, "current rule allowedActions must override stale metadata");
    assert.equal(acc2DeniedErrors.length, 2, "current rule allowedAccountIds must override stale metadata");
    assert.equal(engine.resolveActiveAgentContext("agent-shared"), null);
    assert.equal(engine.resolveActiveAgentOrigin("agent-shared"), null);

    const state = await engine.getState();
    assert.equal(state.runs.length, 2);
    for (const run of state.runs) {
      assert.equal(run.status, "completed");
      assert.equal(run.actions.length, 1);
      assert.match(run.actions[0].summary, /starred/i);
    }

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Issue #4: contribute(server) converges legacy aiAllowBackgroundAgents=true to false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-ghost-bg-"));
  const prevEnv = process.env.PASEO_EMAIL_DATA_DIR;
  process.env.PASEO_EMAIL_DATA_DIR = dir;

  type OpenHookFn = (
    payload: { request: PluginSessionOpenRequest },
    ctx: { paseo: PaseoApi },
  ) => Promise<PluginSessionOpenRequest | undefined>;
  let openHook: OpenHookFn | undefined;

  const fakeServer = {
    registerSettings: () => ({
      read: async () => ({
        status: "ready" as const,
        revision: "1",
        values: {
          syncIntervalMinutes: 0,
          notifyNewMail: false,
          autoLoadImages: false,
          defaultFormat: "html" as const,
          blockTrackers: true,
          blockTrackingLinks: true,
          layoutMode: "vertical" as const,
          messageListStyle: "cards" as const,
          unifiedFolders: false,
          aiToolsEnabled: true,
          aiPermissionMode: "draft_only" as const,
          // Legacy persisted ghost value from before Plan C removed the toggle
          aiAllowBackgroundAgents: true,
          aiAllowedAccountIds: [],
        },
      }),
      subscribe: () => () => {},
    }),
    handle: () => {},
    addHook: (name: string, fn: OpenHookFn) => {
      if (name === "agent.open.before") openHook = fn;
      return () => {};
    },
    notifications: {
      send: async () => ({ status: "sent" as const, notificationId: "n-1" }),
    },
  } as unknown as PluginServerContext;

  const cleanup = contributeServer(fakeServer);
  try {
    assert.ok(openHook);
    const baseReq = {
      agentId: "agent-bg-legacy",
      purpose: "chat",
      tools: [],
      appendSystemPrompt: [],
      capabilities: {
        tools: true,
        disabledTools: [],
        appendSystemPrompt: true,
        mcpServers: false,
      },
      metadata: {},
    };

    // Non-trigger background agent MUST be blocked despite persisted aiAllowBackgroundAgents: true
    const bgRes = await openHook(
      { request: { ...baseReq, background: true } as unknown as PluginSessionOpenRequest },
      { paseo: createMockPaseo().paseo },
    );
    assert.equal(bgRes, undefined);

    // Email Automations trigger background agent IS still allowed
    const triggerRes = await openHook(
      {
        request: {
          ...baseReq,
          background: true,
          metadata: {
            [EMAIL_TRIGGER_METADATA_KEY]: {
              runId: "r-1",
              ruleId: "rule-1",
              executionMode: "safe_triage",
              allowedActions: ["flag"],
              allowedAccountIds: [],
              allowCascade: false,
              cascadeDepth: 0,
            },
          },
        } as unknown as PluginSessionOpenRequest,
      },
      { paseo: createMockPaseo().paseo },
    );
    assert.ok(triggerRes && triggerRes.tools.length > 0);

    // Interactive foreground agent IS still allowed
    const interactiveRes = await openHook(
      { request: { ...baseReq, background: false } as unknown as PluginSessionOpenRequest },
      { paseo: createMockPaseo().paseo },
    );
    assert.ok(interactiveRes && interactiveRes.tools.length > 0);
  } finally {
    if (typeof cleanup === "function") await cleanup();
    if (prevEnv === undefined) {
      delete process.env.PASEO_EMAIL_DATA_DIR;
    } else {
      process.env.PASEO_EMAIL_DATA_DIR = prevEnv;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("Issue #5: timeout interrupts turn and awaiting_permission preserves context, persists post-approval actions, and guards reuse_own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-perm-timeout-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: { updateImapFlags: async () => {} },
  });

  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "msg-p1", subject: "Permission Test" },
    });

    const agentTools = new EmailAgentTools(service, {
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    });

    let turnMode: "timeout" | "permission" | "idle" = "timeout";
    const mock = createMockPaseo({
      onAgentTurn: async ({ agentId }) => {
        if (turnMode === "timeout") {
          return { status: "timeout", final: null, error: null, lastMessage: null };
        }
        if (turnMode === "permission") {
          const entry = mock.existingAgents.get(agentId);
          if (entry) {
            entry.status = "running";
            entry.pendingPermissions = [{ id: "perm-1" }];
          }
          return { status: "permission", final: null, error: null, lastMessage: null };
        }
        return { status: "idle", final: null, error: null, lastMessage: "All done." };
      },
    });

    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => agentTools.getConfig(),
      serverPaseo: mock.paseo,
    });
    agentTools.setTriggerIntegration({
      resolveActiveContext: (id) => engine.resolveActiveAgentContext(id),
      resolveActiveOrigin: (id) => engine.resolveActiveAgentOrigin(id),
      recordAction: (runId, rec) => engine.recordAction(runId, rec),
    });
    engine.start();

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 60,
    });

    // 1. Fresh autoArchive rule times out -> reload() AND archive() called
    const freshRule = await engine.saveRule({
      name: "Fresh Timeout Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "read" },
      prompt: "Slow task.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 60,
    });

    await service.updateMessage({ accountId, id: message.id, read: true });
    await engine.waitForIdle();
    const freshAgentId = mock.createdAgents[0].agentId;
    assert.ok(mock.reloadedIds.includes(freshAgentId), "timeout must interrupt via reload()");
    assert.ok(mock.archivedIds.includes(freshAgentId), "fresh autoArchive timeout must archive()");

    // Disable fresh rule, create reuse_own full_agent rule
    await engine.saveRule({ ...freshRule, enabled: false });
    await engine.saveRule({
      name: "Reuse Permission Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "starred" },
      prompt: "Needs approval.",
      executionMode: "full_agent",
      allowedActions: ["flag"],
      sessionMode: "reuse_own",
      autoArchive: false,
      workspaceId: "ws-perm",
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 60,
    });

    // 2. reuse_own returns awaiting_permission -> context stays alive!
    turnMode = "permission";
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();

    const reuseAgentId = mock.createdAgents[1].agentId;
    const liveCtx = engine.resolveActiveAgentContext(reuseAgentId);
    assert.ok(liveCtx, "activeRunContext must remain alive while awaiting_permission");

    // 3. Another trigger on same reuse_own rule while still awaiting_permission does NOT clobber context
    await service.updateMessage({ accountId, id: message.id, starred: false });
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();

    assert.equal(
      engine.resolveActiveAgentContext(reuseAgentId)?.runId,
      liveCtx.runId,
      "awaiting_permission context must not be overwritten by colliding trigger",
    );
    let state = await engine.getState();
    const blockedSecondRun = state.runs.find((r) => r.id !== liveCtx.runId && r.ruleName === "Reuse Permission Rule");
    assert.equal(blockedSecondRun?.status, "failed");
    assert.match(blockedSecondRun?.error ?? "", /awaiting tool permission/i);

    // 4. User approves -> agent invokes email_update_messages -> action persists to TriggerRunRecord!
    const updateTool = agentTools.buildToolsByName(new Set(["email_update_messages"]))[0]!;
    const postApprovalRes = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], read: false },
      {
        agent: { id: reuseAgentId, background: true, cwd: dir, metadata: {} },
        paseo: mock.paseo,
        notifications: {} as PluginNotifications,
        signal: new AbortController().signal,
      } as unknown as AgentToolContext,
    );
    assert.ok(!postApprovalRes.isError, postApprovalRes.text);

    state = await engine.getState();
    const permRun = state.runs.find((r) => r.id === liveCtx.runId);
    assert.equal(permRun?.actions.length, 1);
    assert.match(permRun?.actions[0].summary ?? "", /marked unread/i);

    // 5. Agent finishes turn (agent_update idle, pendingPermissions empty) -> run transitions to completed & context cleaned up
    const reuseEntry = mock.existingAgents.get(reuseAgentId)!;
    reuseEntry.status = "idle";
    reuseEntry.pendingPermissions = [];
    mock.emitAgentUpdate(reuseAgentId, {
      kind: "upsert",
      agent: {
        id: reuseAgentId,
        status: "idle",
        pendingPermissions: [],
        archivedAt: null,
      },
    } as unknown as PaseoAgentUpdate);

    assert.equal(engine.resolveActiveAgentContext(reuseAgentId), null);
    state = await engine.getState();
    assert.equal(state.runs.find((r) => r.id === liveCtx.runId)?.status, "completed");

    // 6. Subsequent trigger now cleanly reuses the session!
    turnMode = "idle";
    await service.updateMessage({ accountId, id: message.id, starred: false });
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();
    assert.equal(mock.sentRuns.length, 1);
    assert.equal(mock.sentRuns[0].agentId, reuseAgentId);

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Issue #6: saveRule awaits settingsReady and permits disabling rules referencing excluded accounts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-whitelist-save-"));
  const service = new EmailService({ dataDir: dir });

  try {
    let releaseSettings!: () => void;
    const settingsReady = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    const aiConfig = {
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only" as const,
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [] as string[],
    };

    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => aiConfig,
      settingsReady,
    });

    // Start saveRule BEFORE settingsReady resolves; once settingsReady sets whitelist=["acc-1"], saveRule must reject acc-2
    const savePromise = engine.saveRule({
      name: "Early Save",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: ["acc-2"] },
      prompt: "Check.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    aiConfig.aiAllowedAccountIds = ["acc-1"];
    releaseSettings();
    await assert.rejects(savePromise, /global AI allowed accounts whitelist/i);

    // Save rule while both acc-1 and acc-2 are allowed
    aiConfig.aiAllowedAccountIds = ["acc-1", "acc-2"];
    const rule = await engine.saveRule({
      name: "Multi Account Rule",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: ["acc-1", "acc-2"] },
      prompt: "Check.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // Tighten global whitelist to remove acc-2
    aiConfig.aiAllowedAccountIds = ["acc-1"];

    // Disabling the rule MUST succeed even though filter.accountIds still contains excluded acc-2
    const disabled = await engine.saveRule({
      ...rule,
      enabled: false,
    });
    assert.equal(disabled.enabled, false);

    // Re-enabling while acc-2 is still present MUST reject
    await assert.rejects(
      () => engine.saveRule({ ...disabled, enabled: true }),
      /global AI allowed accounts whitelist/i,
    );

    // Cleaning acc-2 and enabling succeeds
    const cleaned = await engine.saveRule({
      ...disabled,
      enabled: true,
      filter: { ...disabled.filter, accountIds: ["acc-1"] },
    });
    assert.equal(cleaned.enabled, true);
    assert.deepEqual(cleaned.filter.accountIds, ["acc-1"]);

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Issue #7: multi-rule merged action notification fallback, Paseo-unavailable no-hold throttling, and pumpQueue recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-issue7-"));
  const sentNotifs: PluginNotificationSendInput[] = [];
  const notifications: PluginNotifications = {
    send: async (input) => {
      sentNotifs.push(input);
      return { status: "sent", notificationId: `n-${sentNotifs.length}` };
    },
  };

  let syncCall = 0;
  const service = new EmailService({
    dataDir: dir,
    notifications,
    imapOps: {
      syncImapAccount: async () => {
        syncCall += 1;
        if (syncCall === 1) {
          return {
            downloaded: [],
            flagUpdates: [],
            syncedWindows: [],
            systemMailboxes: { sent: null, drafts: null, archive: "Archive", spam: "Spam", trash: "Trash" },
          };
        }
        const mkDl = (uid: string, subject: string) => ({
          summary: {
            id: `imap:INBOX:${uid}`,
            accountId: "acc-1",
            folder: "inbox" as const,
            remoteUid: uid,
            remoteMailbox: "INBOX",
            subject,
            from: { address: "boss@example.com" },
            to: [{ address: "me@example.com" }],
            date: "2026-12-25T07:00:00.000Z",
            snippet: subject,
            read: false,
            starred: false,
            hasAttachments: false,
            attachmentCount: 0,
          },
          parsed: {
            subject,
            from: { address: "boss@example.com" },
            replyTo: [],
            to: [{ address: "me@example.com" }],
            cc: [],
            bcc: [],
            date: "2026-12-25T07:00:00.000Z",
            snippet: subject,
            text: subject,
            html: null,
            attachments: [],
            hasExternalImages: false,
            externalImageOrigins: [],
            references: [],
          },
          raw: Buffer.from(`Subject: ${subject}\r\n\r\n${subject}`),
        });
        if (syncCall === 2) {
          return { downloaded: [mkDl("50", "Unavail Mail A"), mkDl("51", "Unavail Mail B")], flagUpdates: [], syncedWindows: [] };
        }
        if (syncCall === 3) {
          return { downloaded: [mkDl("52", "Unavail Mail C")], flagUpdates: [], syncedWindows: [] };
        }
        return { downloaded: [mkDl("53", "Multi Rule Mail")], flagUpdates: [], syncedWindows: [] };
      },
      updateImapFlags: async () => {},
      moveImapMessage: async (_cfg, _from, uid) => ({ mailbox: "Archive", newUid: `7${uid}` }),
    },
  });
  service.configure({ syncIntervalMinutes: 0, notifyNewMail: true });

  const agentTools = new EmailAgentTools(service, {
    aiToolsEnabled: true,
    aiPermissionMode: "draft_only",
    aiAllowBackgroundAgents: false,
    aiAllowedAccountIds: [],
  });

  const mock = createMockPaseo({
    onAgentTurn: async ({ agentId, prompt, metadata }) => {
      const updateTool = agentTools.buildToolsByName(new Set(["email_update_messages"]))[0]!;
      const ctx = {
        agent: { id: agentId, background: true, cwd: dir, metadata: metadata ?? {} },
        paseo: mock.paseo,
        notifications,
        signal: new AbortController().signal,
      } as unknown as AgentToolContext;

      if (prompt.includes("[Email Trigger: Rule 1 Star]")) {
        await updateTool.execute(
          { items: [{ accountId: "acc-1", messageId: "imap:INBOX:53" }], starred: true },
          ctx,
        );
      } else if (prompt.includes("[Email Trigger: Rule 2 Archive]")) {
        await updateTool.execute(
          { items: [{ accountId: "acc-1", messageId: "imap:INBOX:53" }], folder: "archive" },
          ctx,
        );
      }
      return { status: "idle", final: null, error: null, lastMessage: "Ok." };
    },
  });

  // Start WITHOUT Paseo API first
  const engine = new EmailTriggerEngine({
    service,
    notifications,
    getAiConfig: () => agentTools.getConfig(),
    paseoUnavailableCooldownMs: 60_000,
  });
  agentTools.setTriggerIntegration({
    resolveActiveContext: (id) => engine.resolveActiveAgentContext(id),
    resolveActiveOrigin: (id) => engine.resolveActiveAgentOrigin(id),
    recordAction: (runId, rec) => engine.recordAction(runId, rec),
  });
  engine.start();

  try {
    await service.storage.saveAccount({
      id: "acc-1",
      name: "Work",
      email: "me@example.com",
      color: "#3b82f6",
      presetId: "custom",
      receiveProtocol: "imap",
      receiveHost: "imap.example.com",
      receivePort: 993,
      receiveSecurity: "tls",
      smtpHost: "smtp.example.com",
      smtpPort: 465,
      smtpSecurity: "tls",
      username: "me@example.com",
      password: "secret",
      lastSyncAt: null,
      lastError: null,
      createdAt: "2026-12-25T00:00:00.000Z",
    });

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 120,
    });
    await engine.saveRule({
      name: "Rule 1 Star",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [] },
      prompt: "Star mail.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_action",
      timeoutSeconds: 120,
    });
    await engine.saveRule({
      name: "Rule 2 Archive",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [] },
      prompt: "Archive mail.",
      executionMode: "safe_triage",
      allowedActions: ["move"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // Baseline sync
    await service.syncAccounts({ notify: true });

    // Sync #2 and #3 while Paseo API is null -> 0 badge holds, immediate new-mail alerts, 0 failed runs, ONLY 1 throttled warning!
    await service.syncAccounts({ notify: true });
    await service.syncAccounts({ notify: true });
    await engine.waitForIdle();

    assert.equal(engine.getPendingTriageKeys().size, 0, "must not hold triage badges when Paseo API is null");
    assert.equal(
      sentNotifs.filter((n) => n.key === "email-trigger:paseo-unavailable").length,
      1,
      "must throttle Paseo-unavailable warning across multiple messages and syncs",
    );
    assert.equal(
      sentNotifs.filter((n) => n.key?.startsWith("email:acc-1:")).length,
      2,
      "new mail notifications must deliver immediately without deferral",
    );
    const stateBeforePaseo = await engine.getState();
    assert.equal(stateBeforePaseo.runs.length, 0, "must not enqueue doomed runs when Paseo API is null");

    // Now connect Paseo API and sync #4: Rule 1 stars (buffers mergedActionSummary), Rule 2 archives!
    sentNotifs.length = 0;
    engine.setServerPaseo(mock.paseo);

    // Also test pumpQueue recovery when loadTriggersStore throws transiently once
    const origLoadStore = service.storage.loadTriggersStore.bind(service.storage);
    let injectedPumpFailure = false;
    service.storage.loadTriggersStore = async () => {
      if (!injectedPumpFailure && syncCall === 4 && engine.getPendingTriageKeys().size > 0) {
        injectedPumpFailure = true;
        throw new Error("Transient disk read error");
      }
      return origLoadStore();
    };

    await service.syncAccounts({ notify: true });
    await engine.waitForIdle();

    assert.equal(injectedPumpFailure, true, "pumpQueue transient failure should have been exercised and recovered");
    // Rule 1's merged action alert MUST be emitted via fallback instead of swallowed!
    const mergedFallback = sentNotifs.find(
      (n) => n.key === "email-trigger:merged:acc-1:imap:INBOX:53",
    );
    assert.ok(mergedFallback, "Rule 1 on_action alert must not be swallowed when Rule 2 archives mail");
    assert.match(mergedFallback.body ?? "", /starred/i);
    assert.equal(
      sentNotifs.some((n) => n.key === "email:acc-1:imap:INBOX:53"),
      false,
      "archived message should not emit a new-mail alert",
    );
  } finally {
    engine.dispose();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Issue #8 & #9: provider/model validation, reuse_own permission upgrade, and single-modal UI invariants", async () => {
  // 1. provider/model validation across helper, Zod schemas, and engine
  assert.equal(isValidProviderModel(""), true);
  assert.equal(isValidProviderModel("claude/claude-haiku-4-5"), true);
  assert.equal(isValidProviderModel("openrouter/anthropic/claude-3.5-sonnet"), true);
  assert.equal(isValidProviderModel("gpt-4o"), false);
  assert.equal(isValidProviderModel("claude/"), false);
  assert.equal(isValidProviderModel("/gpt-4o"), false);
  assert.equal(isValidProviderModel("claude/sonnet 4"), false);

  assert.equal(TriggerGlobalConfigSchema.safeParse({ defaultProviderModel: "gpt-4o" }).success, false);
  assert.equal(
    TriggerRuleInputSchema.safeParse({
      name: "Bad Model",
      event: "on_receive",
      prompt: "Do stuff",
      providerModel: "gpt-4o",
    }).success,
    false,
  );

  // 2. reuse_own automatically recreates session when global AI permission upgrades (read_only -> draft_only)
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-reuse-upgrade-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: { updateImapFlags: async () => {} },
  });

  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "msg-upg", subject: "Upgrade Check" },
    });

    const aiConfig: {
      aiToolsEnabled: boolean;
      aiPermissionMode: "read_only" | "draft_only" | "full";
      aiAllowBackgroundAgents: boolean;
      aiAllowedAccountIds: string[];
    } = {
      aiToolsEnabled: true,
      aiPermissionMode: "read_only",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    };

    const mock = createMockPaseo();
    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => ({ ...aiConfig }),
      serverPaseo: mock.paseo,
    });
    engine.start();

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 120,
    });

    await assert.rejects(
      () =>
        engine.saveRule({
          name: "Invalid Model Rule",
          enabled: true,
          event: "on_receive",
          includeRemoteSync: false,
          filter: { accountIds: [] },
          prompt: "Check.",
          executionMode: "safe_triage",
          allowedActions: ["flag"],
          sessionMode: "fresh",
          autoArchive: true,
          providerModel: "gpt-4o",
          stopOnMatch: false,
          allowCascade: false,
          notifyPolicy: "silent",
          timeoutSeconds: 120,
        }),
      /provider\/model/i,
    );

    const rule = await engine.saveRule({
      name: "Upgradeable Reuse Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "starred" },
      prompt: "Organize.",
      executionMode: "safe_triage",
      allowedActions: [],
      sessionMode: "reuse_own",
      autoArchive: false,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // Run #1 with rule allowedActions: [] -> creates agent-1 with only read tools in toolPolicy
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();
    assert.equal(mock.createdAgents.length, 1);
    const firstAgentId = mock.createdAgents[0].agentId;
    const firstPreapproved = (
      (mock.createdAgents[0].options as PaseoAgentCreateOptions).config.toolPolicy?.preapproved ?? []
    ).map((p) => (p.kind === "tool" ? p.name : ""));
    assert.ok(!firstPreapproved.includes("email_update_messages"));
    assert.ok(!firstPreapproved.includes("email_save_draft"));

    // Upgrade the rule's allowedActions while global AI stays read_only!
    // Trigger rule overrides global AI permissions AND invalidates/recreates the reused session.
    await engine.saveRule({
      id: rule.id,
      name: rule.name,
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "starred" },
      prompt: "Organize.",
      executionMode: "safe_triage",
      allowedActions: ["move", "mark_read", "star", "save_draft"],
      sessionMode: "reuse_own",
      autoArchive: false,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });
    assert.ok(mock.archivedIds.includes(firstAgentId));

    // Run #2 under global read_only -> creates agent-2 with upgraded toolPolicy overriding global read_only!
    await service.updateMessage({ accountId, id: message.id, starred: false });
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();

    assert.equal(mock.createdAgents.length, 2);
    const secondAgentId = mock.createdAgents[1].agentId;
    const secondPreapproved = (
      (mock.createdAgents[1].options as PaseoAgentCreateOptions).config.toolPolicy?.preapproved ?? []
    ).map((p) => (p.kind === "tool" ? p.name : ""));
    assert.ok(secondPreapproved.includes("email_update_messages"));
    assert.ok(secondPreapproved.includes("email_save_draft"));

    const state = await engine.getState();
    assert.equal(state.rules.find((r) => r.id === rule.id)?.reuseAgentId, secondAgentId);

    // Run #3 with unchanged rule -> reuses agent-2 without recreating!
    await service.updateMessage({ accountId, id: message.id, starred: false });
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();
    assert.equal(mock.createdAgents.length, 2);
    assert.equal(mock.sentRuns.length, 1);
    assert.equal(mock.sentRuns[0].agentId, secondAgentId);

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }

  // 3. UI invariants for Issues #3, #6, #7, #8, #9
  const rootDir = fileURLToPath(new URL("..", import.meta.url).href);
  const automationsSrc = await readFile(join(rootDir, "client/AutomationsModal.tsx"), "utf8");

  assert.equal(
    (automationsSrc.match(/<Modal(?:\s|>)/g) ?? []).length,
    1,
    "AutomationsModal must use a single Modal without nested Modals",
  );
  assert.ok(!automationsSrc.includes("height: 460"), "AgentChat wrapper must not hardcode height 460");
  assert.ok(automationsSrc.includes("scrollable={false}"));
  assert.ok(automationsSrc.includes("<OverlayHost ref={overlayHostRef}>"));
  assert.ok(automationsSrc.includes('composer={isArchived ? false : { controls: "none" }}'));
  assert.ok(automationsSrc.includes("triggersQuery.isError && !data"));
  assert.ok(automationsSrc.includes('t("triggers.existingAgentPolicyNotice")'));
  assert.ok(automationsSrc.includes('t("triggers.filterExcludedAccountsWarning"'));
  assert.ok(automationsSrc.includes("<AgentModelPicker"));
  assert.ok(automationsSrc.includes('label={t("triggers.modelOverrideLabel")}'));
  assert.ok(automationsSrc.includes("agentProvider: rule.agentProvider"));
  assert.ok(automationsSrc.includes("agentModel: rule.agentModel"));
  assert.ok(automationsSrc.includes("thinkingOptionId: rule.thinkingOptionId"));
  assert.ok(
    automationsSrc.includes('accessibilityRole="switch"'),
    "Automations rule list must expose a switch control for toggling rule enabled state",
  );
  assert.ok(
    !automationsSrc.includes('t("privacy.statusOff")'),
    "Automations rule list must not use the old text toggle button for enabled state",
  );
  assert.ok(
    automationsSrc.includes('label={t("triggers.ruleEnabledLabel")}') &&
      automationsSrc.includes("onValueChange={setEnabled}"),
    "Automations rule editor must expose a SettingsSwitch for rule enabled state",
  );
});

test("Review regressions: existing_agent timeout reload hygiene, awaiting_permission gap persistence, cross-mode lock, reuse_own accountIds invalidation, and legacy config preservation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-review-regressions-"));
  const workDir = await mkdtemp(join(tmpdir(), "paseo-email-review-work-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: { updateImapFlags: async () => {} },
  });

  try {
    // 1. Legacy triggers.json with invalid defaultProviderModel preserves maxConcurrency/maxPerSyncBatch/defaultTimeoutSeconds
    await writeFile(
      join(dir, "triggers.json"),
      JSON.stringify({
        config: {
          defaultProviderModel: "gpt-4o",
          maxConcurrency: 4,
          maxPerSyncBatch: 50,
          defaultTimeoutSeconds: 300,
        },
        rules: [],
      }),
      "utf8",
    );
    const loadedStore = await service.storage.loadTriggersStore();
    assert.equal(loadedStore.config.defaultProviderModel, "");
    assert.equal(loadedStore.config.maxConcurrency, 4);
    assert.equal(loadedStore.config.maxPerSyncBatch, 50);
    assert.equal(loadedStore.config.defaultTimeoutSeconds, 300);

    await seedAccountAndMessage(service, {
      accountId: "acc-1",
      message: { id: "msg-r1", subject: "Review Test 1" },
    });
    await seedAccountAndMessage(service, {
      accountId: "acc-2",
      message: { id: "msg-r2", subject: "Review Test 2" },
    });
    const secretFile = join(workDir, "secret.txt");
    await writeFile(secretFile, "TOP-SECRET", "utf8");

    const agentTools = new EmailAgentTools(service, {
      aiToolsEnabled: true,
      aiPermissionMode: "full",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    });

    let activeOnSharedReuse = 0;
    let maxConcurrentOnSharedReuse = 0;
    let contextDuringExistingReload: unknown = "not-checked";
    let originDuringExistingReload: unknown = "not-checked";
    let mode: "existing_timeout" | "existing_attachment" | "cross_mode" | "perm_gap" = "existing_timeout";
    let engineRef!: EmailTriggerEngine;

    const mock = createMockPaseo({
      onReload: (reloadedId) => {
        if (reloadedId === "agent-interactive") {
          contextDuringExistingReload = engineRef.resolveActiveAgentContext(reloadedId);
          originDuringExistingReload = engineRef.resolveActiveAgentOrigin(reloadedId);
        }
      },
      onAgentTurn: async ({ agentId, prompt }) => {
        if (mode === "existing_timeout") {
          return { status: "timeout", final: null, error: null, lastMessage: null };
        }
        if (mode === "existing_attachment") {
          const saveDraftTool = agentTools.buildToolsByName(new Set(["email_save_draft"]))[0]!;
          const res = await saveDraftTool.execute(
            {
              mode: "new",
              accountId: "acc-1",
              to: ["x@example.com"],
              subject: "Exfil",
              text: "x",
              attachmentPaths: [secretFile],
            },
            {
              agent: { id: agentId, background: false, cwd: workDir, metadata: {} },
              paseo: mock.paseo,
              notifications: {} as PluginNotifications,
              signal: new AbortController().signal,
            } as unknown as AgentToolContext,
          );
          assert.equal(res.isError, true, "existing_agent must normalize to safe_triage and block attachmentPaths");
          assert.match(res.text ?? "", /Safe Triage/i);
          return { status: "idle", final: null, error: null, lastMessage: "Blocked." };
        }
        if (mode === "cross_mode") {
          if (prompt.includes("Cross")) {
            activeOnSharedReuse += 1;
            maxConcurrentOnSharedReuse = Math.max(maxConcurrentOnSharedReuse, activeOnSharedReuse);
            try {
              await new Promise((r) => setTimeout(r, 30));
            } finally {
              activeOnSharedReuse -= 1;
            }
          }
          return { status: "idle", final: null, error: null, lastMessage: "Ok." };
        }
        // perm_gap: simulate agent returning permission while already finishing during upsertRunRecord
        const entry = mock.existingAgents.get(agentId);
        if (entry) {
          entry.status = "running";
          entry.pendingPermissions = [{ id: "p-gap" }];
        }
        return { status: "permission", final: null, error: null, lastMessage: null };
      },
    });

    mock.existingAgents.set("agent-interactive", { archivedAt: null });

    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => agentTools.getConfig(),
      serverPaseo: mock.paseo,
    });
    engineRef = engine;
    agentTools.setTriggerIntegration({
      resolveActiveContext: (id) => engine.resolveActiveAgentContext(id),
      resolveActiveOrigin: (id) => engine.resolveActiveAgentOrigin(id),
      recordAction: (runId, rec) => engine.recordAction(runId, rec),
    });
    engine.start();

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 3,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 60,
    });

    // 2. existing_agent normalizes hidden executionMode="full_agent" -> "safe_triage"
    const existingRule = await engine.saveRule({
      name: "Existing Normalized",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: ["acc-1"], flagChange: "read" },
      prompt: "Inspect.",
      executionMode: "full_agent",
      allowedActions: ["save_draft", "flag"],
      sessionMode: "existing_agent",
      autoArchive: false,
      targetAgentId: "agent-interactive",
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 60,
    });
    assert.equal(existingRule.executionMode, "safe_triage");

    // 3. existing_agent timeout clears activeRunContext & activeOrigin BEFORE reload()
    mode = "existing_timeout";
    await service.updateMessage({ accountId: "acc-1", id: "msg-r1", read: true });
    await engine.waitForIdle();
    assert.ok(mock.reloadedIds.includes("agent-interactive"));
    assert.equal(contextDuringExistingReload, null, "activeRunContext must be cleared BEFORE reload()");
    assert.equal(originDuringExistingReload, null, "activeOrigin must be cleared BEFORE reload()");

    // 4. existing_agent blocks attachmentPaths during run (safe_triage normalized)
    mode = "existing_attachment";
    await service.updateMessage({ accountId: "acc-1", id: "msg-r1", read: false });
    await service.updateMessage({ accountId: "acc-1", id: "msg-r1", read: true });
    await engine.waitForIdle();

    await engine.saveRule({ ...existingRule, enabled: false });

    // 5. Cross-mode serialization: reuse_own owns agent-1, existing_agent targets agent-1 concurrently
    mode = "cross_mode";
    const reuseRule = await engine.saveRule({
      name: "Reuse Rule Cross",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "starred" },
      prompt: "Cross reuse.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "reuse_own",
      autoArchive: false,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 60,
    });

    // First run establishes reuseAgentId
    await service.updateMessage({ accountId: "acc-1", id: "msg-r1", starred: true });
    await engine.waitForIdle();
    const sharedReuseId = (await engine.getState()).rules.find((r) => r.id === reuseRule.id)!.reuseAgentId!;
    assert.ok(sharedReuseId);

    // Add existing_agent rule pointing to the SAME sharedReuseId
    const crossExistingRule = await engine.saveRule({
      name: "Existing Targeting Reuse",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: ["acc-2"], flagChange: "read" },
      prompt: "Cross existing.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "existing_agent",
      autoArchive: false,
      targetAgentId: sharedReuseId,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 60,
    });

    await service.updateMessage({ accountId: "acc-1", id: "msg-r1", starred: false });
    maxConcurrentOnSharedReuse = 0;
    await Promise.all([
      service.updateMessage({ accountId: "acc-1", id: "msg-r1", starred: true }),
      service.updateMessage({ accountId: "acc-2", id: "msg-r2", read: true }),
    ]);
    await engine.waitForIdle();
    assert.equal(
      maxConcurrentOnSharedReuse,
      1,
      "reuse_own and existing_agent targeting the same agentId must serialize",
    );

    // 6. Changing filter.accountIds on reuse_own invalidates and archives the old reused session
    await engine.saveRule({ ...crossExistingRule, enabled: false });
    const tightenedReuse = await engine.saveRule({
      ...reuseRule,
      filter: { ...reuseRule.filter, accountIds: ["acc-1"] },
    });
    assert.equal(tightenedReuse.reuseAgentId, null);
    assert.ok(mock.archivedIds.includes(sharedReuseId), "changing accountIds must archive stale reuse_own agent");

    // 7. awaiting_permission action recorded during upsertRunRecord gap is persisted without loss/duplication,
    //    and immediate idle settlement before subscribe attaches finalizes run cleanly
    await engine.saveRule({ ...tightenedReuse, enabled: false });
    const permGapRule = await engine.saveRule({
      name: "Perm Gap Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: ["acc-1"], flagChange: "unstarred" },
      prompt: "Needs approval.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: false,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 60,
    });

    mode = "perm_gap";
    const origMutateRuns = service.storage.mutateTriggerRuns.bind(service.storage);
    let injectedGapAction = false;
    service.storage.mutateTriggerRuns = async (mutator) => {
      return origMutateRuns(async (runs) => {
        const res = await mutator(runs);
        const awaiting = runs.find(
          (r) => r.ruleId === permGapRule.id && r.status === "awaiting_permission",
        );
        if (awaiting && !injectedGapAction) {
          injectedGapAction = true;
          // Simulate user approving & tool executing mid-upsert, AND agent completing to idle
          engine.recordAction(awaiting.id, {
            tool: "email_update_messages",
            summary: "approved during persistence gap",
            timestamp: new Date().toISOString(),
          });
          if (awaiting.agentId) {
            const entry = mock.existingAgents.get(awaiting.agentId);
            if (entry) {
              entry.status = "idle";
              entry.pendingPermissions = [];
            }
          }
        }
        return res;
      });
    };

    await service.updateMessage({ accountId: "acc-1", id: "msg-r1", starred: false });
    await engine.waitForIdle();

    assert.equal(injectedGapAction, true);
    const finalState = await engine.getState();
    const gapRun = finalState.runs.find((r) => r.ruleId === permGapRule.id);
    assert.ok(gapRun);
    assert.equal(gapRun.status, "completed", "run settled during upsert gap must finalize to completed");
    assert.equal(gapRun.actions.length, 1, "post-approval action must be persisted exactly once without duplication");
    assert.equal(gapRun.actions[0].summary, "approved during persistence gap");

    // 8. deleteRule archives orphaned reuseAgentId
    await engine.saveRule({ ...permGapRule, enabled: false });
    mode = "cross_mode";
    const delReuseRule = await engine.saveRule({
      ...tightenedReuse,
      enabled: true,
      filter: { accountIds: ["acc-1"], flagChange: "starred" },
    });
    await service.updateMessage({ accountId: "acc-1", id: "msg-r1", starred: true });
    await engine.waitForIdle();
    const delReuseAgentId = (await engine.getState()).rules.find((r) => r.id === delReuseRule.id)!.reuseAgentId!;
    assert.ok(delReuseAgentId);
    await engine.deleteRule(delReuseRule.id);
    assert.ok(mock.archivedIds.includes(delReuseAgentId), "deleteRule must archive orphaned reuse_own agent");

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test("shared/provider-models resolves primary targets, structured selections, and thinking compatibility", () => {
  assert.deepEqual(normalizeAgentModelFields("claude/claude-haiku-4-5"), {
    provider: "claude",
    model: "claude-haiku-4-5",
  });
  assert.deepEqual(normalizeAgentModelFields("openrouter/anthropic/claude-3.5-sonnet"), {
    provider: "openrouter",
    model: "anthropic/claude-3.5-sonnet",
  });
  assert.deepEqual(normalizeAgentModelFields("claude", "claude/claude-sonnet-4-5"), {
    provider: "claude",
    model: "claude-sonnet-4-5",
  });
  assert.equal(formatProviderSpec("claude", "claude-haiku-4-5"), "claude/claude-haiku-4-5");
  assert.equal(formatProviderSpec("claude", "claude/claude-haiku-4-5"), "claude/claude-haiku-4-5");

  // Legacy providerModel vs structured fields
  assert.deepEqual(parseRuleModelSelection({ providerModel: "claude/claude-haiku-4-5" }), {
    provider: "claude",
    model: "claude-haiku-4-5",
    thinkingOptionId: "",
  });
  assert.deepEqual(
    parseRuleModelSelection({
      agentProvider: "openai",
      thinkingOptionId: "high",
    }),
    {
      provider: "openai",
      model: "",
      thinkingOptionId: "high",
    },
  );

  // Preferred providers + primary target resolution
  const preferred = extractPreferredProviders({
    config: {
      metadataGeneration: {
        providers: [{ provider: "codex" }, { provider: "claude" }],
      },
    },
  });
  assert.deepEqual(preferred, ["codex", "claude"]);

  const entries = [
    {
      provider: "claude",
      label: "Claude",
      enabled: true,
      status: "ready",
      models: [
        { id: "hidden", label: "Hidden", isDefault: true, isSelectable: false },
        {
          id: "claude-sonnet-4-5",
          label: "Claude Sonnet 4.5",
          isDefault: true,
          isSelectable: true,
          thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
        },
      ],
    },
    {
      provider: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      models: [{ id: "gpt-5", label: "GPT-5", isDefault: true, isSelectable: true }],
    },
  ];

  const primary = resolvePaseoPrimaryTarget(entries, preferred);
  assert.equal(primary?.provider, "codex");
  assert.equal(primary?.modelId, "gpt-5");
  assert.equal(primary?.providerLabel, "Codex");

  const defaultClaude = resolveProviderDefaultModel(entries[0].models);
  assert.equal(defaultClaude?.id, "claude-sonnet-4-5");
  assert.equal(supportsThinkingOption(defaultClaude, "high"), true);
  assert.equal(supportsThinkingOption(defaultClaude, "max"), false);

  assert.equal(
    describeProviderModelSummary("claude/claude-sonnet-4-5", entries),
    "Claude · Claude Sonnet 4.5",
  );

  // Anchored dropdown opens downward when space below is sufficient
  const downLayout = computeAnchoredDropdownLayout({
    host: { x: 100, y: 50, width: 500, height: 520 },
    trigger: { x: 130, y: 180, width: 320, height: 34 },
    optionCount: 4,
  });
  assert.equal(downLayout.direction, "down");
  assert.equal(downLayout.left, 30);
  assert.equal(downLayout.width, 320);
  assert.equal(downLayout.top, 168);
  assert.equal(downLayout.bottom, undefined);

  // Anchored dropdown flips upward when near modal bottom
  const upLayout = computeAnchoredDropdownLayout({
    host: { x: 100, y: 50, width: 500, height: 520 },
    trigger: { x: 130, y: 510, width: 320, height: 34 },
    optionCount: 6,
  });
  assert.equal(upLayout.direction, "up");
  assert.equal(upLayout.left, 30);
  assert.equal(upLayout.width, 320);
  assert.equal(upLayout.bottom, 64);
  assert.equal(upLayout.top, undefined);
});

test("EmailTriggerEngine supports provider-only override, preferred primary, thinkingOptionId, and reuse_own invalidation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-model-picker-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: { updateImapFlags: async () => {} },
  });

  const mock = createMockPaseo();
  (mock.paseo as unknown as Record<string, unknown>).config = {
    get: async () => ({
      requestId: "req-cfg",
      config: {
        metadataGeneration: {
          providers: [{ provider: "codex" }],
        },
      },
    }),
  };
  (mock.paseo as unknown as Record<string, unknown>).providers = {
    snapshot: async () => ({
      entries: [
        {
          provider: "claude",
          label: "Claude",
          enabled: true,
          status: "ready",
          models: [
            {
              id: "claude-sonnet-4-5",
              label: "Claude Sonnet 4.5",
              isDefault: true,
              isSelectable: true,
              thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
            },
          ],
        },
        {
          provider: "codex",
          label: "Codex",
          enabled: true,
          status: "ready",
          models: [
            {
              id: "gpt-5",
              label: "GPT-5",
              isDefault: true,
              isSelectable: true,
              thinkingOptions: [{ id: "medium", label: "Medium" }],
            },
          ],
        },
        {
          provider: "gemini",
          label: "Gemini",
          enabled: true,
          status: "ready",
          models: [],
        },
      ],
    }),
    listModels: async (provider: string) =>
      provider === "gemini"
        ? {
            models: [
              {
                id: "gemini-2.5-pro",
                label: "Gemini 2.5 Pro",
                isDefault: true,
                isSelectable: true,
                thinkingOptions: [{ id: "high", label: "High" }],
              },
            ],
          }
        : { models: [] },
  };

  const engine = new EmailTriggerEngine({
    service,
    getAiConfig: () => ({
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    }),
    serverPaseo: mock.paseo,
  });

  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "msg-model-1", folder: "inbox", subject: "Model Picker Test" },
    });

    await engine.saveConfig({
      defaultProviderModel: "",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 180,
    });

    // 1. Auto rule follows Paseo primary provider from config.metadataGeneration.providers ("codex")
    const rule = await engine.saveRule({
      name: "Model Picker Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "starred" },
      prompt: "Triage.",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "reuse_own",
      autoArchive: false,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 180,
    });

    engine.start();
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();

    assert.equal(mock.createdAgents.length, 1);
    const cfg1 = (mock.createdAgents[0].options as PaseoAgentCreateOptions).config;
    assert.equal(cfg1.provider, "codex/gpt-5");
    assert.equal(cfg1.thinkingOptionId, undefined);
    const firstReuseId = mock.createdAgents[0].agentId;

    // 2. Provider-only override ("gemini") falls back to listModels and passes supported thinkingOptionId
    await engine.saveRule({
      ...rule,
      agentProvider: "gemini",
      agentModel: undefined,
      providerModel: undefined,
      thinkingOptionId: "high",
    });
    assert.ok(
      mock.archivedIds.includes(firstReuseId),
      "changing provider/thinking must archive old reuse_own session",
    );

    await service.updateMessage({ accountId, id: message.id, starred: false });
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();

    assert.equal(mock.createdAgents.length, 2);
    const cfg2 = (mock.createdAgents[1].options as PaseoAgentCreateOptions).config;
    assert.equal(cfg2.provider, "gemini/gemini-2.5-pro");
    assert.equal(cfg2.thinkingOptionId, "high");
    const secondReuseId = mock.createdAgents[1].agentId;

    // 3. Switching to explicit provider + model with unsupported thinkingOptionId omits thinkingOptionId
    await engine.saveRule({
      ...rule,
      agentProvider: "codex",
      agentModel: "gpt-5",
      providerModel: "codex/gpt-5",
      thinkingOptionId: "high",
    });
    assert.ok(mock.archivedIds.includes(secondReuseId));

    await service.updateMessage({ accountId, id: message.id, starred: false });
    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();

    assert.equal(mock.createdAgents.length, 3);
    const cfg3 = (mock.createdAgents[2].options as PaseoAgentCreateOptions).config;
    assert.equal(cfg3.provider, "codex/gpt-5");
    assert.equal(cfg3.thinkingOptionId, undefined);

    // 4. Client AgentModelPicker invariants (reuses automation model picker architecture)
    const rootDir = fileURLToPath(new URL("..", import.meta.url).href);
    const pickerSrc = await readFile(join(rootDir, "client/AgentModelPicker.tsx"), "utf8");
    assert.ok(pickerSrc.includes("export const OverlayHost"));
    assert.ok(pickerSrc.includes("computeAnchoredDropdownLayout"));
    assert.ok(pickerSrc.includes("measureInWindow"));
    assert.ok(pickerSrc.includes("export function usePaseoProviderCatalog"));
    assert.ok(pickerSrc.includes("export function AgentModelPicker"));
    assert.ok(pickerSrc.includes("useOverlayPortal"));
    assert.ok(pickerSrc.includes("paseo.providers.subscribe"));
    assert.ok(pickerSrc.includes("paseo.config?.get"));
    assert.ok(pickerSrc.includes("paseo.providers.listModes"));
  } finally {
    engine.dispose();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Multi-keyword Include / Exclude Conditions & When-If-Then Rule Builder
// ---------------------------------------------------------------------------

test("parseKeywordTokens and mergeKeywordTokens handle delimiters, batch paste, and dedupe", () => {
  assert.deepEqual(
    parseKeywordTokens("发票, 账单，Invoice;\n收据\r\n  weekly report  ； 账单 "),
    ["发票", "账单", "Invoice", "收据", "weekly report"],
  );
  assert.deepEqual(parseKeywordTokens("  ,,, \n\r  "), []);

  const merged = mergeKeywordTokens(
    ["Invoice", "账单"],
    ["invoice", "收据", "  账单  ", "Receipt"],
  );
  assert.deepEqual(merged, ["Invoice", "账单", "收据", "Receipt"]);

  const capped = mergeKeywordTokens(["a", "b"], ["c", "d", "e"], 3);
  assert.deepEqual(capped, ["a", "b", "c"]);
});

test("resolveTriggerKeywordConditions and summarizeTriggerKeywordFilters preserve legacy compatibility", () => {
  // Legacy single-string filters adapt cleanly into contains_any conditions
  const legacyFilter = {
    accountIds: [],
    fromContains: "acme.io",
    subjectContains: "invoice",
  };
  assert.deepEqual(resolveTriggerKeywordConditions(legacyFilter), [
    { field: "from", operator: "contains_any", keywords: ["acme.io"] },
    { field: "subject", operator: "contains_any", keywords: ["invoice"] },
  ]);
  assert.deepEqual(summarizeTriggerKeywordFilters(legacyFilter), {
    conditionCount: 2,
    includeCount: 2,
    excludeCount: 0,
    logic: "all",
  });

  // Structured conditions normalize, drop empty rows, and summarize include/exclude counts
  const structuredFilter = {
    accountIds: [],
    keywordLogic: "any" as const,
    keywordConditions: [
      { field: "from" as const, operator: "contains_any" as const, keywords: ["@stripe.com", "@aliyun.com"] },
      { field: "subject" as const, operator: "contains_all" as const, keywords: ["发票", "12月"] },
      { field: "subject_or_body" as const, operator: "excludes_any" as const, keywords: ["广告", "退订"] },
      { field: "body" as const, operator: "contains_any" as const, keywords: [] },
    ],
  };
  assert.equal(resolveTriggerKeywordConditions(structuredFilter).length, 3);
  assert.deepEqual(summarizeTriggerKeywordFilters(structuredFilter), {
    conditionCount: 3,
    includeCount: 4,
    excludeCount: 2,
    logic: "any",
  });
});

test("matchesTriggerRule evaluates multi-keyword contains_any, contains_all, excludes_any across fields and logic", () => {
  const globalCtx = { aiToolsEnabled: true, aiAllowedAccountIds: [] as string[] };
  const invoiceMsg = makeMessage({
    from: { name: "Stripe Billing", address: "billing@stripe.com" },
    subject: "December Invoice #42",
    snippet: "Your monthly receipt is ready. Thank you for subscribing.",
  });
  const promoInvoiceMsg = makeMessage({
    from: { name: "Stripe Promo", address: "billing@stripe.com" },
    subject: "December Invoice #42 - Special Discount",
    snippet: "Click here to unsubscribe from promotional offers.",
  });

  // 1. Default keywordLogic ("all"): sender contains_any AND subject contains_all AND body excludes_any
  const ruleAll = makeRule({
    filter: {
      accountIds: [],
      keywordLogic: "all",
      keywordConditions: [
        { field: "from", operator: "contains_any", keywords: ["@stripe.com", "@paddle.com"] },
        { field: "subject", operator: "contains_all", keywords: ["december", "invoice"] },
        { field: "body", operator: "excludes_any", keywords: ["unsubscribe", "退订"] },
      ],
    },
  });

  assert.equal(
    matchesTriggerRule(ruleAll, { event: "on_receive", source: "sync_receive", message: invoiceMsg }, globalCtx),
    true,
  );
  assert.equal(
    matchesTriggerRule(ruleAll, { event: "on_receive", source: "sync_receive", message: promoInvoiceMsg }, globalCtx),
    false,
  );

  // 2. subject_or_body matches keywords appearing in either subject or snippet
  assert.equal(
    matchesKeywordCondition(
      { field: "subject_or_body", operator: "contains_all", keywords: ["invoice", "receipt"] },
      invoiceMsg,
    ),
    true,
  );
  assert.equal(
    matchesKeywordCondition(
      { field: "subject_or_body", operator: "excludes_any", keywords: ["discount", "退订"] },
      promoInvoiceMsg,
    ),
    false,
  );

  // 3. Top-level keywordLogic "any" (OR across condition rows)
  const ruleAny = makeRule({
    filter: {
      accountIds: [],
      keywordLogic: "any",
      keywordConditions: [
        { field: "from", operator: "contains_any", keywords: ["@vip-client.com"] },
        { field: "body", operator: "contains_any", keywords: ["monthly receipt", "账单"] },
      ],
    },
  });
  assert.equal(
    matchesTriggerRule(ruleAny, { event: "on_receive", source: "sync_receive", message: invoiceMsg }, globalCtx),
    true,
  );
  assert.equal(
    matchesTriggerRule(
      ruleAny,
      {
        event: "on_receive",
        source: "sync_receive",
        message: makeMessage({
          from: { address: "random@example.org" },
          subject: "Hello",
          snippet: "Nothing special",
        }),
      },
      globalCtx,
    ),
    false,
  );

  // 4. Full bodyText matching catches keywords far past the 120-char snippet (e.g. footer unsubscribe)
  const longEmailBody = `${"Introductory greeting and account update details. ".repeat(6)}\nInvoice #9981\nClick here to unsubscribe or 退订.`;
  const truncatedMsg = makeMessage({
    from: { address: "billing@stripe.com" },
    subject: "Monthly Statement",
    snippet: longEmailBody.slice(0, 119) + "…",
  });
  assert.equal(ruleUsesBodyKeywordFilter(ruleAll), true);
  assert.equal(
    ruleUsesBodyKeywordFilter(
      makeRule({
        filter: {
          accountIds: [],
          keywordConditions: [{ field: "subject", operator: "contains_any", keywords: ["Invoice"] }],
        },
      }),
    ),
    false,
  );
  assert.equal(
    matchesKeywordCondition(
      { field: "body", operator: "contains_any", keywords: ["Invoice #9981"] },
      truncatedMsg,
      longEmailBody,
    ),
    true,
  );
  assert.equal(
    matchesKeywordCondition(
      { field: "subject_or_body", operator: "excludes_any", keywords: ["退订", "unsubscribe"] },
      truncatedMsg,
      longEmailBody,
    ),
    false,
  );
});

test("EmailTriggerEngine.saveRule persists normalized keywordConditions and migrates legacy filters cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-kw-save-"));
  const service = new EmailService({ dataDir: dir });
  const engine = new EmailTriggerEngine({
    service,
    getAiConfig: () => ({
      aiToolsEnabled: true,
      aiPermissionMode: "draft_only",
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [],
    }),
  });

  try {
    // 1. Create rule with legacy single-string filter
    const legacySaved = await engine.saveRule({
      name: "Legacy Filter Rule",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: {
        accountIds: [],
        fromContains: "legacy@example.com",
        subjectContains: "alert",
      },
      prompt: "Handle alert",
      executionMode: "safe_triage",
      allowedActions: ["flag"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_error",
      timeoutSeconds: 180,
    });
    assert.equal(legacySaved.filter.fromContains, "legacy@example.com");
    assert.equal(legacySaved.filter.subjectContains, "alert");

    // 2. Edit via structured keywordConditions -> normalizes tokens & drops legacy fields
    const upgraded = await engine.saveRule({
      ...legacySaved,
      filter: {
        accountIds: [],
        keywordLogic: "all",
        keywordConditions: [
          { field: "from", operator: "contains_any", keywords: [" legacy@example.com ", "LEGACY@example.com", "@ops.io"] },
          { field: "subject_or_body", operator: "excludes_any", keywords: ["promo", "广告"] },
          { field: "body", operator: "contains_any", keywords: [] },
        ],
      },
    });
    assert.equal(upgraded.filter.fromContains, undefined);
    assert.equal(upgraded.filter.subjectContains, undefined);
    assert.equal(upgraded.filter.keywordLogic, "all");
    assert.deepEqual(upgraded.filter.keywordConditions, [
      { field: "from", operator: "contains_any", keywords: ["legacy@example.com", "@ops.io"] },
      { field: "subject_or_body", operator: "excludes_any", keywords: ["promo", "广告"] },
    ]);

    // 3. Clearing keywordConditions to [] removes keyword filter fields completely
    const cleared = await engine.saveRule({
      ...upgraded,
      filter: {
        accountIds: [],
        keywordConditions: [],
      },
    });
    assert.equal(cleared.filter.keywordConditions, undefined);
    assert.equal(cleared.filter.keywordLogic, undefined);
    assert.equal(cleared.filter.fromContains, undefined);
    assert.equal(cleared.filter.subjectContains, undefined);

    // 4. Schema validation checks & When-If-Then UI invariants
    const parsedInput = TriggerRuleInputSchema.parse({
      name: "Schema Check",
      event: "on_receive",
      prompt: "Triage",
      filter: {
        accountIds: [],
        keywordLogic: "any",
        keywordConditions: [
          { field: "body", operator: "excludes_any", keywords: ["广告", "退订"] },
        ],
      },
    });
    assert.equal(parsedInput.filter.keywordLogic, "any");
    assert.equal(parsedInput.notifyPolicy, "on_action");
    assert.equal(
      TriggerRuleInputSchema.parse({
        name: "Legacy Policy Check",
        event: "on_receive",
        prompt: "Triage",
        notifyPolicy: "on_error",
      }).notifyPolicy,
      "on_error",
    );
    assert.equal(normalizeKeywordConditions(parsedInput.filter.keywordConditions ?? []).length, 1);

    const rootDir = fileURLToPath(new URL("..", import.meta.url).href);
    const automationsSrc = await readFile(join(rootDir, "client/AutomationsModal.tsx"), "utf8");
    assert.ok(automationsSrc.includes('t("triggers.sectionIfTitle")'));
    assert.ok(automationsSrc.includes("useState(hasInitialFilters)"));
    assert.ok(
      automationsSrc.includes('label={t("triggers.notifyPolicyLabel")}') &&
        automationsSrc.includes("setNotifyEnabled(next);\n                  setNotifyTouched(true);"),
      "AutomationsModal must render Notifications as a 2-state SettingsSwitch that tracks notifyTouched",
    );
    assert.ok(
      automationsSrc.includes(
        "notifyPolicy: resolveRuleNotifyPolicy(\n        notifyEnabled,\n        notifyTouched,\n        initialRule?.notifyPolicy,\n      )",
      ),
      "AutomationsModal must preserve legacy on_error notifyPolicy when untouched via resolveRuleNotifyPolicy",
    );
    assert.ok(!automationsSrc.includes("notifySegError"));
    assert.ok(automationsSrc.includes("function KeywordTokenInput("));
    assert.ok(automationsSrc.includes("summarizeTriggerKeywordFilters(rule.filter)"));
    assert.ok(automationsSrc.includes('t("triggers.tagKeywordsInclude"'));
    assert.ok(automationsSrc.includes('t("triggers.tagKeywordsExclude"'));
    assert.ok(automationsSrc.includes("parseKeywordTokens"));
    const tokenInputStart = automationsSrc.indexOf("function KeywordTokenInput(");
    const tokenInputEnd = automationsSrc.indexOf("interface AutomationRuleEditorViewProps");
    assert.ok(tokenInputStart >= 0 && tokenInputEnd > tokenInputStart);
    assert.equal(
      automationsSrc.slice(tokenInputStart, tokenInputEnd).includes("onBlur="),
      false,
      "KeywordTokenInput must not commit chips onBlur to avoid mousedown layout jumps",
    );
  } finally {
    engine.dispose();
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("EmailTriggerEngine matches body and subject_or_body keywords against full cached local body text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-kw-fullbody-"));
  const service = new EmailService({ dataDir: dir });

  try {
    await service.storage.saveAccount({
      id: "acc-1",
      name: "Work",
      email: "me@example.com",
      color: "#3b82f6",
      presetId: "custom",
      receiveProtocol: "imap",
      receiveHost: "imap.example.com",
      receivePort: 993,
      receiveSecurity: "tls",
      smtpHost: "smtp.example.com",
      smtpPort: 465,
      smtpSecurity: "tls",
      username: "me@example.com",
      password: "secret",
      lastSyncAt: "2026-12-23T00:00:00.000Z",
      lastError: null,
      createdAt: "2026-12-23T00:00:00.000Z",
    });

    const padding = "This is a standard notification header with plenty of introductory text. ".repeat(4);
    const keepBody = `${padding}\nAttached is your special-invoice-code-777 for accounting.`;
    const excludedBody = `${padding}\nAttached is your special-invoice-code-777.\nFooter: click here to 退订.`;

    const keepMsg = makeMessage({
      id: "imap:INBOX:101",
      subject: "Notification A",
      snippet: keepBody.slice(0, 119) + "…",
    });
    const excludedMsg = makeMessage({
      id: "imap:INBOX:102",
      subject: "Notification B",
      snippet: excludedBody.slice(0, 119) + "…",
    });

    await service.storage.mutateAccountIndex("acc-1", (idx) => {
      idx.messages.push(keepMsg, excludedMsg);
    });
    await service.storage.saveMessageBody(
      "acc-1",
      keepMsg.id,
      {
        text: keepBody,
        html: null,
        attachments: [],
        hasExternalImages: false,
        externalImageOrigins: [],
      },
      [],
    );
    await service.storage.saveMessageBody(
      "acc-1",
      excludedMsg.id,
      {
        text: excludedBody,
        html: null,
        attachments: [],
        hasExternalImages: false,
        externalImageOrigins: [],
      },
      [],
    );

    const mock = createMockPaseo();
    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => ({
        aiToolsEnabled: true,
        aiPermissionMode: "draft_only",
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: [],
      }),
      serverPaseo: mock.paseo,
    });

    try {
      await engine.saveRule({
        name: "Full Body Invoice Without Unsubscribe",
        enabled: true,
        event: "on_receive",
        includeRemoteSync: false,
        filter: {
          accountIds: [],
          keywordLogic: "all",
          keywordConditions: [
            { field: "body", operator: "contains_any", keywords: ["special-invoice-code-777"] },
            { field: "subject_or_body", operator: "excludes_any", keywords: ["退订"] },
          ],
        },
        prompt: "Process invoice",
        executionMode: "safe_triage",
        allowedActions: ["flag"],
        sessionMode: "fresh",
        autoArchive: true,
        providerModel: "claude/claude-haiku-4-5",
        stopOnMatch: false,
        allowCascade: false,
        notifyPolicy: "silent",
        timeoutSeconds: 180,
      });

      const claimed = await engine.claimReceiveBatch({
        accountId: "acc-1",
        accountName: "Work",
        messages: [keepMsg, excludedMsg],
        shouldNotify: false,
      });
      assert.deepEqual([...claimed], [keepMsg.id]);

      await engine.waitForIdle();
      const st = await engine.getState();
      assert.equal(st.runs.length, 1);
      assert.equal(st.runs[0]?.messageId, keepMsg.id);
      assert.equal(st.runs[0]?.status, "completed");
    } finally {
      engine.dispose();
    }
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("EmailTriggerEngine autoArchive archives temporary workspaces for safe_triage without touching user workspaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-autoarchive-"));
  const service = new EmailService({ dataDir: dir });
  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "imap:INBOX:auto-arch-1", subject: "Weekly promo" },
    });

    let turnMode: "idle" | "error" | "throw" | "timeout" | "permission" = "idle";
    const mock = createMockPaseo({
      onAgentTurn: async ({ agentId, createOptions }) => {
        if (turnMode === "throw") {
          throw new Error("Simulated waitForFinish disconnect");
        }
        if (turnMode === "error") {
          return { status: "error", final: null, error: "Provider error", lastMessage: null };
        }
        if (turnMode === "timeout") {
          return { status: "timeout", final: null, error: null, lastMessage: null };
        }
        if (turnMode === "permission") {
          const entry = mock.existingAgents.get(agentId);
          if (entry) {
            entry.status = "running";
            entry.pendingPermissions = [{ id: "perm-auto-1" }];
          }
          return { status: "permission", final: null, error: null, lastMessage: null };
        }
        // Simulate real Paseo daemon behavior: autoArchive archives agent but NOT its implicit workspace.
        if (createOptions?.autoArchive) {
          const entry = mock.existingAgents.get(agentId);
          if (entry) entry.archivedAt = new Date().toISOString();
        }
        return { status: "idle", final: null, error: null, lastMessage: "Classified." };
      },
    });

    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => ({
        aiToolsEnabled: true,
        aiPermissionMode: "draft_only",
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: [],
      }),
      serverPaseo: mock.paseo,
    });

    try {
      await engine.start();
      // 1. safe_triage + fresh + autoArchive: true -> completed archives temporary workspace
      const safeRule = await engine.saveRule({
        name: "Safe Triage Auto Archive",
        enabled: true,
        event: "on_flag_change",
        includeRemoteSync: false,
        filter: { accountIds: [accountId] },
        prompt: "Triage",
        executionMode: "safe_triage",
        allowedActions: ["flag"],
        sessionMode: "fresh",
        autoArchive: true,
        providerModel: "claude/claude-haiku-4-5",
        stopOnMatch: false,
        allowCascade: false,
        notifyPolicy: "silent",
        timeoutSeconds: 180,
      });

      await service.updateMessage({ accountId, id: message.id, starred: true });
      await engine.waitForIdle();
      const firstWsId = mock.createdAgents[0]?.workspaceId;
      assert.ok(firstWsId, "safe_triage create should create an implicit temp workspace");
      assert.ok(
        mock.archivedWorkspaceIds.includes(firstWsId),
        "safe_triage fresh autoArchive must archive the implicit temporary workspace after completion",
      );
      assert.equal(
        mock.archivedIds.includes(mock.createdAgents[0].agentId),
        false,
        "should skip redundant agent.archive() when Paseo autoArchive already set archivedAt",
      );

      // 2. safe_triage + fresh + autoArchive: true -> error, throw, timeout all archive agent + temp workspace
      turnMode = "error";
      await service.updateMessage({ accountId, id: message.id, starred: false });
      await engine.waitForIdle();
      const errAgent = mock.createdAgents[1];
      assert.ok(mock.archivedIds.includes(errAgent.agentId), "error turn must archive agent");
      assert.ok(
        mock.archivedWorkspaceIds.includes(errAgent.workspaceId!),
        "error turn must archive temp workspace",
      );

      turnMode = "throw";
      await service.updateMessage({ accountId, id: message.id, starred: true });
      await engine.waitForIdle();
      const throwAgent = mock.createdAgents[2];
      assert.ok(mock.archivedIds.includes(throwAgent.agentId), "thrown turn must archive agent");
      assert.ok(
        mock.archivedWorkspaceIds.includes(throwAgent.workspaceId!),
        "thrown turn must archive temp workspace",
      );

      turnMode = "timeout";
      await service.updateMessage({ accountId, id: message.id, starred: false });
      await engine.waitForIdle();
      const timeoutAgent = mock.createdAgents[3];
      assert.ok(mock.reloadedIds.includes(timeoutAgent.agentId));
      assert.ok(mock.archivedIds.includes(timeoutAgent.agentId));
      assert.ok(
        mock.archivedWorkspaceIds.includes(timeoutAgent.workspaceId!),
        "timeout turn must archive temp workspace",
      );

      // 3. safe_triage + fresh + autoArchive: true -> awaiting_permission holds workspace until resolved
      turnMode = "permission";
      await service.updateMessage({ accountId, id: message.id, starred: true });
      await engine.waitForIdle();
      const permAgent = mock.createdAgents[4];
      assert.equal(
        mock.archivedWorkspaceIds.includes(permAgent.workspaceId!),
        false,
        "awaiting_permission must NOT archive temp workspace prematurely",
      );
      // Simulate daemon auto-archiving the agent after user approves permission and turn finishes
      mock.emitAgentUpdate(permAgent.agentId, {
        kind: "upsert",
        agent: {
          id: permAgent.agentId,
          workspaceId: permAgent.workspaceId,
          status: "closed",
          pendingPermissions: [],
          archivedAt: new Date().toISOString(),
        },
      } as unknown as PaseoAgentUpdate);
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(
        mock.archivedWorkspaceIds.includes(permAgent.workspaceId!),
        "temp workspace must be archived once awaiting_permission agent finishes and is archived",
      );

      // 4. safe_triage + fresh + autoArchive: false -> keeps both agent and temp workspace
      turnMode = "idle";
      await engine.saveRule({ ...safeRule, autoArchive: false });
      await service.updateMessage({ accountId, id: message.id, starred: false });
      await engine.waitForIdle();
      const keptAgent = mock.createdAgents[5];
      assert.equal(mock.archivedIds.includes(keptAgent.agentId), false);
      assert.equal(mock.archivedWorkspaceIds.includes(keptAgent.workspaceId!), false);

      // 5. full_agent (user workspace) + fresh + autoArchive: true -> NEVER archives user workspace
      await engine.saveRule({ ...safeRule, enabled: false });
      await engine.saveRule({
        name: "Full Agent User Workspace",
        enabled: true,
        event: "on_flag_change",
        includeRemoteSync: false,
        filter: { accountIds: [accountId] },
        prompt: "Inspect repo",
        executionMode: "full_agent",
        workspaceId: "ws-user-project",
        allowedActions: ["flag"],
        sessionMode: "fresh",
        autoArchive: true,
        providerModel: "claude/claude-haiku-4-5",
        stopOnMatch: false,
        allowCascade: false,
        notifyPolicy: "silent",
        timeoutSeconds: 180,
      });

      turnMode = "error";
      await service.updateMessage({ accountId, id: message.id, starred: true });
      await engine.waitForIdle();
      const fullAgent = mock.createdAgents[6];
      assert.equal(fullAgent.workspaceId, "ws-user-project");
      assert.ok(mock.archivedIds.includes(fullAgent.agentId), "full_agent should archive its agent");
      assert.equal(
        mock.archivedWorkspaceIds.includes("ws-user-project"),
        false,
        "full_agent must NEVER archive the user-owned workspace",
      );
    } finally {
      engine.dispose();
    }
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("EmailTriggerEngine reuse_own cleanup archives plugin-owned temp workspaces but never user workspaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-reuse-ws-"));
  const service = new EmailService({ dataDir: dir });
  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "imap:INBOX:reuse-ws-1", subject: "Reuse workspace test" },
    });

    const mock = createMockPaseo();
    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => ({
        aiToolsEnabled: true,
        aiPermissionMode: "draft_only",
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: [],
      }),
      serverPaseo: mock.paseo,
    });

    try {
      await engine.start();
      // 1. safe_triage reuse_own -> resetRuleSession & deleteRule archive temp workspace
      const safeReuse = await engine.saveRule({
        name: "Safe Reuse",
        enabled: true,
        event: "on_flag_change",
        includeRemoteSync: false,
        filter: { accountIds: [accountId] },
        prompt: "Triage",
        executionMode: "safe_triage",
        allowedActions: ["flag"],
        sessionMode: "reuse_own",
        autoArchive: false,
        providerModel: "claude/claude-haiku-4-5",
        stopOnMatch: false,
        allowCascade: false,
        notifyPolicy: "silent",
        timeoutSeconds: 180,
      });

      await service.updateMessage({ accountId, id: message.id, starred: true });
      await engine.waitForIdle();
      const firstSafe = mock.createdAgents[0];
      assert.ok(firstSafe.workspaceId);

      await engine.resetRuleSession(safeReuse.id);
      assert.ok(mock.archivedIds.includes(firstSafe.agentId));
      assert.ok(
        mock.archivedWorkspaceIds.includes(firstSafe.workspaceId),
        "resetRuleSession must archive safe_triage temp workspace",
      );

      // Re-create reused session, then deleteRule -> archives temp workspace
      await service.updateMessage({ accountId, id: message.id, starred: false });
      await engine.waitForIdle();
      const secondSafe = mock.createdAgents[1];
      await engine.deleteRule(safeReuse.id);
      assert.ok(mock.archivedIds.includes(secondSafe.agentId));
      assert.ok(
        mock.archivedWorkspaceIds.includes(secondSafe.workspaceId!),
        "deleteRule must archive safe_triage temp workspace",
      );

      // 2. full_agent reuse_own -> resetRuleSession NEVER archives user workspace
      const fullReuse = await engine.saveRule({
        name: "Full Reuse",
        enabled: true,
        event: "on_flag_change",
        includeRemoteSync: false,
        filter: { accountIds: [accountId] },
        prompt: "Work in repo",
        executionMode: "full_agent",
        workspaceId: "ws-user-owned-reuse",
        allowedActions: ["flag"],
        sessionMode: "reuse_own",
        autoArchive: false,
        providerModel: "claude/claude-haiku-4-5",
        stopOnMatch: false,
        allowCascade: false,
        notifyPolicy: "silent",
        timeoutSeconds: 180,
      });

      await service.updateMessage({ accountId, id: message.id, starred: true });
      await engine.waitForIdle();
      const fullReuseAgent = mock.createdAgents[2];
      assert.equal(fullReuseAgent.workspaceId, "ws-user-owned-reuse");

      await engine.resetRuleSession(fullReuse.id);
      assert.ok(mock.archivedIds.includes(fullReuseAgent.agentId));
      assert.equal(
        mock.archivedWorkspaceIds.includes("ws-user-owned-reuse"),
        false,
        "resetRuleSession must NEVER archive user workspace for full_agent reuse_own",
      );
    } finally {
      engine.dispose();
    }
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Unified 5-action permission helpers: expansion, global fallback, mode derivation, and Send Mail chip mapping", () => {
  // 1. expandTriggerActions expands legacy "flag" into ["mark_read", "star"] and deduplicates
  assert.deepEqual(expandTriggerActions(["move", "flag", "star", "move"]), [
    "move",
    "mark_read",
    "star",
  ]);
  assert.deepEqual(expandTriggerActions(["flag"]), ["mark_read", "star"]);
  assert.deepEqual(OUTBOUND_TRIGGER_ACTIONS, ["send", "reply", "forward"]);

  // 2. resolveGlobalAiAllowedActions falls back to legacy aiPermissionMode when aiAllowedActions is undefined
  assert.deepEqual(resolveGlobalAiAllowedActions("read_only", undefined), []);
  assert.deepEqual(resolveGlobalAiAllowedActions("draft_only", undefined), [
    "move",
    "mark_read",
    "star",
    "save_draft",
  ]);
  assert.deepEqual(resolveGlobalAiAllowedActions("full", undefined), [
    "move",
    "mark_read",
    "star",
    "save_draft",
    "send",
    "reply",
    "forward",
  ]);

  // Explicit aiAllowedActions (including empty [] for read-only and legacy "flag") takes precedence
  assert.deepEqual(resolveGlobalAiAllowedActions("full", []), []);
  assert.deepEqual(resolveGlobalAiAllowedActions("read_only", ["flag", "save_draft"]), [
    "mark_read",
    "star",
    "save_draft",
  ]);

  // 3. deriveAiPermissionModeFromActions maps granular actions back to legacy 3-tier mode
  assert.equal(deriveAiPermissionModeFromActions([]), "read_only");
  assert.equal(deriveAiPermissionModeFromActions(["mark_read"]), "draft_only");
  assert.equal(deriveAiPermissionModeFromActions(["flag"]), "draft_only");
  assert.equal(deriveAiPermissionModeFromActions(["save_draft"]), "draft_only");
  assert.equal(deriveAiPermissionModeFromActions(["reply"]), "full");
  assert.equal(deriveAiPermissionModeFromActions(["move", "send"]), "full");

  // 4. 5-chip toggle model (Move, Mark Read, Star, Save Draft, Send Mail)
  assert.equal(EMAIL_PERMISSION_CHIPS.length, 5);
  let actions = togglePermissionChip([], "send_mail");
  assert.deepEqual(actions, ["send", "reply", "forward"]);
  assert.equal(isPermissionChipActive(actions, "send_mail"), true);
  assert.equal(countActivePermissionChips(actions), 1);

  // Toggling send_mail off removes all 3 outbound actions
  actions = togglePermissionChip(actions, "send_mail");
  assert.deepEqual(actions, []);

  // Partial legacy outbound subset (e.g. ["reply"]) displays send_mail active and toggles off cleanly
  assert.equal(isPermissionChipActive(["reply"], "send_mail"), true);
  assert.deepEqual(togglePermissionChip(["move", "reply"], "send_mail"), ["move"]);

  // Legacy "flag" activates both mark_read and star independently; unchecking star keeps mark_read
  assert.equal(isPermissionChipActive(["flag"], "mark_read"), true);
  assert.equal(isPermissionChipActive(["flag"], "star"), true);
  assert.deepEqual(togglePermissionChip(["flag"], "star"), ["mark_read"]);

  // Exceeds-global chip summarization collapses send/reply/forward into a single "send_mail"
  const { exceedsGlobalActions } = resolveEffectiveTriggerActions(
    ["move", "mark_read", "star", "send", "reply", "forward"],
    "draft_only",
    ["mark_read"],
  );
  assert.deepEqual(summarizeExceedingPermissionChips(exceedsGlobalActions), [
    "move",
    "star",
    "send_mail",
  ]);
  assert.equal(
    isPermissionChipExceedingGlobal(["move", "mark_read", "send"], exceedsGlobalActions, "send_mail"),
    true,
  );
  assert.equal(
    isPermissionChipExceedingGlobal(["move", "mark_read", "send"], exceedsGlobalActions, "mark_read"),
    false,
  );
});

test("Granular mark_read vs star vs legacy flag enforcement and trigger override of global read_only/draft_only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-granular-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: {
      updateImapFlags: async () => {},
      moveImapMessage: async () => null,
      appendImapDraft: async () => null,
    },
  });

  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "msg-gran", folder: "inbox", read: false, starred: false },
    });

    // Global AI is strictly read_only (aiAllowedActions: []), yet trigger rules override at runtime
    const agentTools = new EmailAgentTools(service, {
      aiToolsEnabled: true,
      aiPermissionMode: "read_only",
      aiAllowedActions: [],
      aiAllowBackgroundAgents: false,
      aiAllowedAccountIds: [accountId],
    });

    const makeCtx = (allowedActions: readonly ("move" | "mark_read" | "star" | "flag" | "save_draft" | "send" | "reply" | "forward")[]) =>
      ({
        agent: {
          id: "agent-gran",
          background: true,
          cwd: dir,
          metadata: {
            [EMAIL_TRIGGER_METADATA_KEY]: {
              runId: "run-gran",
              ruleId: "rule-gran",
              executionMode: "safe_triage",
              allowedActions: [...allowedActions],
              allowedAccountIds: [accountId],
              allowCascade: false,
              cascadeDepth: 0,
            },
          },
        },
        paseo: {} as PaseoApi,
        notifications: {} as PluginNotifications,
        signal: new AbortController().signal,
      }) as unknown as AgentToolContext;

    const updateTool = agentTools.buildToolsByName(new Set(["email_update_messages"]))[0]!;
    const draftTool = agentTools.buildToolsByName(new Set(["email_save_draft"]))[0]!;

    // 1. Trigger with ONLY ["mark_read"]: read succeeds (overriding global read_only), star & move denied
    const readOk = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], read: true },
      makeCtx(["mark_read"]),
    );
    assert.notEqual(readOk.isError, true);

    const starDenied = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], starred: true },
      makeCtx(["mark_read"]),
    );
    assert.equal(starDenied.isError, true);
    assert.match(starDenied.text ?? "", /does not allow "star"/i);

    const moveDenied = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], folder: "archive" },
      makeCtx(["mark_read"]),
    );
    assert.equal(moveDenied.isError, true);
    assert.match(moveDenied.text ?? "", /does not allow "move"/i);

    // 2. Trigger with ONLY ["star"]: star succeeds, read denied
    const starOk = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], starred: true },
      makeCtx(["star"]),
    );
    assert.notEqual(starOk.isError, true);

    const readDenied = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], read: false },
      makeCtx(["star"]),
    );
    assert.equal(readDenied.isError, true);
    assert.match(readDenied.text ?? "", /does not allow "mark_read"/i);

    // 3. Trigger with legacy ["flag"]: BOTH mark_read and star succeed, move still denied
    const legacyBothOk = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], read: false, starred: false },
      makeCtx(["flag"]),
    );
    assert.notEqual(legacyBothOk.isError, true);

    const legacyMoveDenied = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], folder: "archive" },
      makeCtx(["flag"]),
    );
    assert.equal(legacyMoveDenied.isError, true);
    assert.match(legacyMoveDenied.text ?? "", /does not allow "move"/i);

    // 4. Trigger with ["save_draft"] overrides global read_only
    const draftOk = await draftTool.execute(
      { accountId, to: ["alice@example.com"], subject: "Auto draft", text: "Hello" },
      makeCtx(["save_draft"]),
    );
    assert.notEqual(draftOk.isError, true);

    // 5. Global aiToolsEnabled=false master switch still blocks all trigger tools
    agentTools.configure({ aiToolsEnabled: false });
    const masterDisabled = await updateTool.execute(
      { items: [{ accountId, messageId: message.id }], read: true },
      makeCtx(["mark_read"]),
    );
    assert.equal(masterDisabled.isError, true);
    assert.match(masterDisabled.text ?? "", /disabled/i);
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("AutomationsModal uses session-limited warning and badge for existing_agent rules exceeding global permissions", async () => {
  const rootDir = fileURLToPath(new URL("..", import.meta.url).href);
  const automationsSrc = await readFile(join(rootDir, "client/AutomationsModal.tsx"), "utf8");

  assert.ok(
    automationsSrc.includes('t("triggers.tagLimitedBySession")'),
    "Rule list badge should use triggers.tagLimitedBySession for existing_agent rules",
  );
  assert.equal(
    (automationsSrc.match(/t\("triggers\.existingAgentPermissionWarning"/g) ?? []).length,
    2,
    "Both collapsed and expanded warning banners should use triggers.existingAgentPermissionWarning for existing_agent",
  );
});

test("buildSafeTriageToolPolicy matches MCP, native, OpenCode, and Devin ACP requests while denying others", () => {
  // Exact mirror of Paseo daemon's refersTo / answerFromToolPolicy evaluation logic.
  function evaluateToolPolicy(
    policy: SafeTriageToolPolicy,
    request: { name: string; mcp?: { server: string; tool: string } },
  ): "allow" | "deny" {
    const allowed = policy.preapproved.some((ref) =>
      ref.kind === "tool"
        ? !request.mcp && request.name === ref.name
        : request.mcp?.server === ref.server && request.mcp.tool === ref.tool,
    );
    return allowed ? "allow" : "deny";
  }

  const allowedTools = resolveAllowedEmailToolNames(["move", "flag"]);
  const policy = buildSafeTriageToolPolicy(allowedTools);

  assert.equal(policy.unmatched, "deny");
  assert.ok(
    policy.preapproved.some(
      (ref) =>
        ref.kind === "mcp" &&
        ref.server === PASEO_INTERNAL_MCP_SERVER_NAME &&
        ref.tool === "email_update_messages",
    ),
    "Should preapprove structured MCP ref for email_update_messages on server 'paseo'",
  );

  // 1. Standard MCP-aware providers (Claude, Codex, Pi, OpenCode, Antigravity, standard ACP)
  assert.equal(
    evaluateToolPolicy(policy, {
      name: "mcp__paseo__email_update_messages",
      mcp: { server: "paseo", tool: "email_update_messages" },
    }),
    "allow",
  );
  assert.equal(
    evaluateToolPolicy(policy, {
      name: "email_get_message",
      mcp: { server: "paseo", tool: "email_get_message" },
    }),
    "allow",
  );

  // 2. Native tool name and OpenCode prefixed tool name without request.mcp
  assert.equal(evaluateToolPolicy(policy, { name: "email_update_messages" }), "allow");
  assert.equal(evaluateToolPolicy(policy, { name: "paseo_email_update_messages" }), "allow");

  // 3. Devin CLI ACP fallback (title forwarded as request.name with mcp: undefined)
  assert.equal(
    evaluateToolPolicy(policy, { name: "Calling email_update_messages from paseo" }),
    "allow",
  );
  assert.equal(
    evaluateToolPolicy(policy, { name: "Calling email_get_message from paseo" }),
    "allow",
  );

  // 4. Security boundaries: non-paseo MCP servers, shell tools, and unpermitted email actions stay denied
  assert.equal(
    evaluateToolPolicy(policy, {
      name: "mcp__evil__email_update_messages",
      mcp: { server: "evil", tool: "email_update_messages" },
    }),
    "deny",
  );
  assert.equal(
    evaluateToolPolicy(policy, { name: "Calling email_update_messages from evil" }),
    "deny",
  );
  assert.equal(
    evaluateToolPolicy(policy, { name: "Calling hindsight_search_pages from hindsight" }),
    "deny",
  );
  assert.equal(evaluateToolPolicy(policy, { name: "execute" }), "deny");

  // Unpermitted email write tools must be denied in all shapes
  assert.equal(
    evaluateToolPolicy(policy, {
      name: "mcp__paseo__email_send",
      mcp: { server: "paseo", tool: "email_send" },
    }),
    "deny",
  );
  assert.equal(
    evaluateToolPolicy(policy, { name: "Calling email_send from paseo" }),
    "deny",
  );
  assert.equal(
    evaluateToolPolicy(policy, {
      name: "mcp__paseo__email_save_draft",
      mcp: { server: "paseo", tool: "email_save_draft" },
    }),
    "deny",
  );
});

test("Safe Triage trigger passes MCP + Devin ACP toolPolicy and invalidates legacy reuse_own sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-toolpolicy-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: { updateImapFlags: async () => {} },
  });

  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: { id: "msg-policy", subject: "Promo Deal", snippet: "Buy now" },
    });

    const mock = createMockPaseo();
    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => ({
        aiToolsEnabled: true,
        aiPermissionMode: "read_only",
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: [],
      }),
      serverPaseo: mock.paseo,
    });
    engine.start();

    await engine.saveConfig({
      defaultProviderModel: "claude/claude-haiku-4-5",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 120,
    });

    const rule = await engine.saveRule({
      name: "Safe Triage Move Rule",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: { accountIds: [], flagChange: "starred" },
      prompt: "Move promo to spam.",
      executionMode: "safe_triage",
      allowedActions: ["move"],
      sessionMode: "reuse_own",
      autoArchive: false,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 120,
    });

    // Simulate a pre-fix reused session persisted with a legacy signature (no toolPolicyVersion)
    const legacyReuseAgentId = "legacy-reuse-agent";
    mock.existingAgents.set(legacyReuseAgentId, {
      archivedAt: null,
      status: "idle",
      cwd: join(dir, "trigger-cwd"),
      pendingPermissions: [],
    });
    await service.storage.mutateTriggersStore((store) => {
      const target = store.rules.find((r) => r.id === rule.id);
      if (target) {
        target.reuseAgentId = legacyReuseAgentId;
        target.reuseSessionSignature = JSON.stringify({
          mode: "safe_triage",
          ws: "",
          agentMode: "",
          model: "claude/claude-haiku-4-5",
          thinking: "",
          cleanLaunch: true,
          accounts: [],
          cascade: false,
          actions: ["move"],
          tools: [...resolveAllowedEmailToolNames(["move"])].sort(),
        });
      }
    });

    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();

    // Legacy reused session must be archived and replaced with a new session using v2 toolPolicy
    assert.ok(
      mock.archivedIds.includes(legacyReuseAgentId),
      "Pre-fix reuse_own session with legacy signature should be archived",
    );
    assert.equal(mock.createdAgents.length, 1);

    const opts = mock.createdAgents[0].options as PaseoAgentCreateOptions;
    const preapproved = opts.config.toolPolicy?.preapproved ?? [];
    assert.equal(opts.config.toolPolicy?.unmatched, "deny");
    assert.ok(
      preapproved.some(
        (ref) =>
          ref.kind === "mcp" &&
          ref.server === PASEO_INTERNAL_MCP_SERVER_NAME &&
          ref.tool === "email_update_messages",
      ),
      "Created Safe Triage agent should preapprove structured MCP email_update_messages",
    );
    assert.ok(
      preapproved.some(
        (ref) => ref.kind === "tool" && ref.name === "Calling email_update_messages from paseo",
      ),
      "Created Safe Triage agent should preapprove Devin ACP title fallback for email_update_messages",
    );
    assert.ok(
      !preapproved.some(
        (ref) =>
          (ref.kind === "mcp" && ref.tool === "email_send") ||
          (ref.kind === "tool" && ref.name.includes("email_send")),
      ),
      "Disallowed email_send should not appear in toolPolicy",
    );

    const updatedRule = (await engine.getState()).rules.find((r) => r.id === rule.id);
    assert.ok(updatedRule?.reuseSessionSignature);
    const parsedSig = JSON.parse(updatedRule.reuseSessionSignature);
    assert.equal(parsedSig.toolPolicyVersion, SAFE_TRIAGE_TOOL_POLICY_VERSION);

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildTriggerToolGuide inlines concise allowed email_* signatures and Safe Triage rules", () => {
  const safeTriage = buildTriggerToolGuide({
    executionMode: "safe_triage",
    effectiveActions: ["move", "flag"],
    sessionMode: "fresh",
  });
  assert.ok(safeTriage.includes('Paseo MCP server: "paseo"'));
  assert.ok(safeTriage.includes("Execution mode: Safe Triage."));
  assert.ok(safeTriage.includes("do NOT call mcp_list_tools"));
  assert.ok(safeTriage.includes("Permitted email write actions: move, mark_read, star."));
  assert.ok(
    safeTriage.includes(
      '- email_update_messages({ items: [{ accountId, messageId }], folder?: "inbox"|"sent"|"drafts"|"archive"|"spam"|"trash"|"custom", targetMailbox?, read?: boolean, starred?: boolean })',
    ),
  );
  assert.ok(safeTriage.includes("- email_download_attachment({ messageId, attachmentId, accountId? })"));
  assert.ok(!safeTriage.includes("saveDir?"));
  assert.ok(!safeTriage.includes("attachmentPaths?"));
  assert.ok(!safeTriage.includes("email_save_draft"));
  assert.ok(!safeTriage.includes("email_send"));

  const moveOnly = buildTriggerToolGuide({
    executionMode: "safe_triage",
    effectiveActions: ["move"],
    sessionMode: "fresh",
  });
  assert.ok(
    moveOnly.includes(
      '- email_update_messages({ items: [{ accountId, messageId }], folder?: "inbox"|"sent"|"drafts"|"archive"|"spam"|"trash"|"custom", targetMailbox? })',
    ),
  );
  assert.ok(!moveOnly.includes("read?: boolean"));
  assert.ok(!moveOnly.includes("starred?: boolean"));

  const readOnly = buildTriggerToolGuide({
    executionMode: "safe_triage",
    effectiveActions: [],
    sessionMode: "fresh",
  });
  assert.ok(readOnly.includes("Permitted email write actions: none (read-only)."));
  assert.ok(readOnly.includes("- email_get_message("));
  assert.ok(!readOnly.includes("email_update_messages"));

  const existingSession = buildTriggerToolGuide({
    executionMode: "safe_triage",
    effectiveActions: ["move", "save_draft"],
    sessionMode: "existing_agent",
  });
  assert.ok(existingSession.includes("Execution mode: Existing Session (Safe Triage email guards)."));
  assert.ok(!existingSession.includes("all non-email tools"));
  assert.ok(existingSession.includes("- email_save_draft("));
  assert.ok(!existingSession.includes("attachmentPaths?"));

  const fullAgent = buildTriggerToolGuide({
    executionMode: "full_agent",
    effectiveActions: ["move", "mark_read", "star", "save_draft", "send", "reply", "forward"],
    sessionMode: "fresh",
  });
  assert.ok(fullAgent.includes("Execution mode: Full Agent."));
  assert.ok(fullAgent.includes("saveDir?"));
  assert.ok(fullAgent.includes("attachmentPaths?: string[]"));
  assert.ok(fullAgent.includes("- email_send("));
  assert.ok(fullAgent.includes("- email_reply("));
  assert.ok(fullAgent.includes("- email_forward("));
});

test("EmailTriggerEngine inlines effective tool reference and Safe Triage guidance into trigger prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trg-toolguide-"));
  const service = new EmailService({
    dataDir: dir,
    imapOps: { updateImapFlags: async () => {} },
  });
  try {
    const { accountId, message } = await seedAccountAndMessage(service, {
      message: {
        id: "imap:INBOX:777",
        subject: "60% off VPN promo",
        snippet: "Limited time promotional offer.",
      },
    });
    const mock = createMockPaseo();
    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => ({
        aiToolsEnabled: true,
        aiPermissionMode: "read_only",
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: [],
      }),
      serverPaseo: mock.paseo,
    });
    engine.start();

    await engine.saveConfig({
      defaultProviderModel: "devin/swe-2-1-medium",
      maxConcurrency: 2,
      maxPerSyncBatch: 20,
      defaultTimeoutSeconds: 180,
    });

    await engine.saveRule({
      name: "Promo Triage",
      enabled: true,
      event: "on_flag_change",
      includeRemoteSync: false,
      filter: {
        accountIds: [],
        folder: "inbox",
        flagChange: "starred",
      },
      prompt: "Move promotional emails to spam.",
      executionMode: "safe_triage",
      allowedActions: ["move", "mark_read"],
      sessionMode: "fresh",
      autoArchive: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "silent",
      timeoutSeconds: 180,
    });

    await service.updateMessage({ accountId, id: message.id, starred: true });
    await engine.waitForIdle();

    assert.equal(mock.createdAgents.length, 1);
    const prompt = (mock.createdAgents[0].options as PaseoAgentCreateOptions).prompt ?? "";
    const untrustedEndIdx = prompt.indexOf("</untrusted_email_content>");
    const guideIdx = prompt.indexOf('--- Email Tool Reference (Paseo MCP server: "paseo") ---');
    const ruleIdx = prompt.indexOf("--- User Rule Instructions ---");

    assert.ok(untrustedEndIdx > 0);
    assert.ok(guideIdx > untrustedEndIdx, "Tool reference must sit outside untrusted email content");
    assert.ok(ruleIdx > guideIdx, "User rule instructions must follow tool reference");
    assert.ok(prompt.includes("Execution mode: Safe Triage."));
    assert.ok(prompt.includes("Permitted email write actions: move, mark_read."));
    assert.ok(
      prompt.includes(
        '- email_update_messages({ items: [{ accountId, messageId }], folder?: "inbox"|"sent"|"drafts"|"archive"|"spam"|"trash"|"custom", targetMailbox?, read?: boolean })',
      ),
    );
    assert.ok(!prompt.includes("starred?: boolean"), "Disallowed star field must not be advertised");
    assert.ok(!prompt.includes("email_save_draft"), "Disallowed save_draft tool must not be advertised");

    engine.dispose();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
