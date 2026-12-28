import type {
  AiPermissionMode,
  MessageSummary,
  StoredFolder,
  TriggerAction,
  TriggerEventType,
  TriggerExecutionMode,
  TriggerFilter,
  TriggerFlagChange,
  TriggerKeywordCondition,
  TriggerKeywordLogic,
  TriggerRule,
  TriggerRunRecord,
  TriggerSessionMode,
} from "./contracts";

export const TRIGGER_HISTORY_MAX_AGE_DAYS = 30;
export const TRIGGER_HISTORY_MAX_ENTRIES = 500;
export const TRIGGER_MAX_CASCADE_DEPTH = 1;
export const TRIGGER_MAX_KEYWORD_CONDITIONS = 20;
export const TRIGGER_MAX_KEYWORDS_PER_CONDITION = 50;
export const TRIGGER_MAX_KEYWORD_LENGTH = 200;

/**
 * Splits a raw keyword string (supports single entry or batch paste separated
 * by commas, Chinese commas, semicolons, or newlines) into trimmed tokens.
 */
export function parseKeywordTokens(raw: string): string[] {
  if (!raw) return [];
  const parts = raw.split(/[,，;；\r\n]+/);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const trimmed = part.trim().slice(0, TRIGGER_MAX_KEYWORD_LENGTH);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

/**
 * Appends incoming keywords onto an existing list with case-insensitive
 * deduplication and per-condition capacity enforcement.
 */
export function mergeKeywordTokens(
  existing: readonly string[],
  incoming: readonly string[],
  maxCount: number = TRIGGER_MAX_KEYWORDS_PER_CONDITION,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const trimmed = value.trim().slice(0, TRIGGER_MAX_KEYWORD_LENGTH);
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key) || result.length >= maxCount) return;
    seen.add(key);
    result.push(trimmed);
  };
  for (const item of existing) add(item);
  for (const item of incoming) add(item);
  return result;
}

/**
 * Normalizes structured keyword conditions by trimming/deduplicating tokens,
 * dropping empty condition rows, and capping the total number of rows.
 */
export function normalizeKeywordConditions(
  conditions: readonly TriggerKeywordCondition[],
): TriggerKeywordCondition[] {
  const normalized: TriggerKeywordCondition[] = [];
  for (const cond of conditions) {
    if (normalized.length >= TRIGGER_MAX_KEYWORD_CONDITIONS) break;
    const keywords = mergeKeywordTokens([], cond.keywords);
    if (keywords.length === 0) continue;
    normalized.push({
      field: cond.field,
      operator: cond.operator ?? "contains_any",
      keywords,
    });
  }
  return normalized;
}

/**
 * Resolves effective keyword conditions from a rule filter, seamlessly
 * adapting legacy `fromContains` / `subjectContains` fields when structured
 * `keywordConditions` is absent.
 */
export function resolveTriggerKeywordConditions(
  filter: TriggerFilter,
): TriggerKeywordCondition[] {
  if (filter.keywordConditions !== undefined) {
    return normalizeKeywordConditions(filter.keywordConditions);
  }
  const legacy: TriggerKeywordCondition[] = [];
  const fromFilter = filter.fromContains?.trim();
  if (fromFilter) {
    legacy.push({
      field: "from",
      operator: "contains_any",
      keywords: [fromFilter],
    });
  }
  const subjectFilter = filter.subjectContains?.trim();
  if (subjectFilter) {
    legacy.push({
      field: "subject",
      operator: "contains_any",
      keywords: [subjectFilter],
    });
  }
  return legacy;
}

export interface TriggerKeywordFilterSummary {
  conditionCount: number;
  includeCount: number;
  excludeCount: number;
  logic: TriggerKeywordLogic;
}

/**
 * Computes compact counts for rule cards and editor headers.
 */
export function summarizeTriggerKeywordFilters(
  filter: TriggerFilter,
): TriggerKeywordFilterSummary {
  const conditions = resolveTriggerKeywordConditions(filter);
  let includeCount = 0;
  let excludeCount = 0;
  for (const cond of conditions) {
    if (cond.operator === "excludes_any") {
      excludeCount += cond.keywords.length;
    } else {
      includeCount += cond.keywords.length;
    }
  }
  return {
    conditionCount: conditions.length,
    includeCount,
    excludeCount,
    logic: filter.keywordLogic ?? "all",
  };
}

/**
 * Returns true when a rule's effective keyword conditions inspect the email body
 * (`body` or `subject_or_body`), signaling the engine to load cached local body text.
 */
export function ruleUsesBodyKeywordFilter(rule: TriggerRule): boolean {
  return resolveTriggerKeywordConditions(rule.filter).some(
    (cond) => cond.field === "body" || cond.field === "subject_or_body",
  );
}

/**
 * Evaluates a single zero-token keyword condition against a MessageSummary and
 * optional full local body text (falling back to `message.snippet` when absent).
 */
export function matchesKeywordCondition(
  condition: TriggerKeywordCondition,
  message: MessageSummary,
  bodyText?: string,
): boolean {
  const tokens = condition.keywords
    .map((kw) => kw.trim().toLowerCase())
    .filter((kw) => kw.length > 0);
  if (tokens.length === 0) return true;

  const effectiveBody =
    bodyText && bodyText.trim().length > 0 ? bodyText : (message.snippet ?? "");

  let haystack = "";
  switch (condition.field) {
    case "from":
      haystack = `${message.from.name ?? ""} ${message.from.address}`.toLowerCase();
      break;
    case "subject":
      haystack = (message.subject ?? "").toLowerCase();
      break;
    case "body":
      haystack = effectiveBody.toLowerCase();
      break;
    case "subject_or_body":
      haystack = `${message.subject ?? ""}\n${effectiveBody}`.toLowerCase();
      break;
  }

  switch (condition.operator) {
    case "contains_all":
      return tokens.every((kw) => haystack.includes(kw));
    case "excludes_any":
      return !tokens.some((kw) => haystack.includes(kw));
    case "contains_any":
    default:
      return tokens.some((kw) => haystack.includes(kw));
  }
}

export const OUTBOUND_TRIGGER_ACTIONS = ["send", "reply", "forward"] as const;

export type CanonicalTriggerAction = Exclude<TriggerAction, "flag">;

const CANONICAL_ACTION_ORDER: readonly CanonicalTriggerAction[] = [
  "move",
  "mark_read",
  "star",
  "save_draft",
  "send",
  "reply",
  "forward",
];

const OUTBOUND_ACTION_SET: ReadonlySet<string> = new Set(OUTBOUND_TRIGGER_ACTIONS);

/**
 * Expands legacy `"flag"` into granular `["mark_read", "star"]` and deduplicates cleanly
 * while preserving a stable canonical order for newly added/expanded actions.
 */
export function expandTriggerActions(actions: readonly TriggerAction[]): TriggerAction[] {
  const result: TriggerAction[] = [];
  const seen = new Set<TriggerAction>();
  const add = (action: TriggerAction) => {
    if (seen.has(action)) return;
    seen.add(action);
    result.push(action);
  };
  for (const action of actions) {
    if (action === "flag") {
      add("mark_read");
      add("star");
    } else {
      add(action);
    }
  }
  return result;
}

/**
 * Resolves the effective global AI allowed email actions.
 * When `aiAllowedActions` is explicitly saved (including `[]` for read-only), uses its
 * expanded value; when `undefined` (legacy stored settings), derives from `aiPermissionMode`.
 */
export function resolveGlobalAiAllowedActions(
  aiPermissionMode: AiPermissionMode,
  aiAllowedActions?: readonly TriggerAction[],
): TriggerAction[] {
  if (aiAllowedActions !== undefined) {
    return expandTriggerActions(aiAllowedActions);
  }
  if (aiPermissionMode === "read_only") return [];
  if (aiPermissionMode === "full") {
    return ["move", "mark_read", "star", "save_draft", "send", "reply", "forward"];
  }
  return ["move", "mark_read", "star", "save_draft"];
}

/**
 * Derives the legacy 3-tier `AiPermissionMode` from a granular action list so older
 * summaries and backward-compatible persisted settings remain in sync.
 */
export function deriveAiPermissionModeFromActions(
  actions: readonly TriggerAction[],
): AiPermissionMode {
  const expanded = expandTriggerActions(actions);
  if (expanded.some((action) => OUTBOUND_ACTION_SET.has(action))) {
    return "full";
  }
  if (expanded.length > 0) {
    return "draft_only";
  }
  return "read_only";
}

export type PermissionChipId = "move" | "mark_read" | "star" | "save_draft" | "send_mail";

export interface PermissionChipSpec {
  readonly id: PermissionChipId;
  readonly actions: readonly TriggerAction[];
}

export const EMAIL_PERMISSION_CHIPS: readonly PermissionChipSpec[] = [
  { id: "move", actions: ["move"] },
  { id: "mark_read", actions: ["mark_read"] },
  { id: "star", actions: ["star"] },
  { id: "save_draft", actions: ["save_draft"] },
  { id: "send_mail", actions: OUTBOUND_TRIGGER_ACTIONS },
];

export function isPermissionChipActive(
  actions: readonly TriggerAction[],
  chipId: PermissionChipId,
): boolean {
  const spec = EMAIL_PERMISSION_CHIPS.find((c) => c.id === chipId);
  if (!spec) return false;
  const expanded = new Set(expandTriggerActions(actions));
  return spec.actions.some((a) => expanded.has(a));
}

export function togglePermissionChip(
  actions: readonly TriggerAction[],
  chipId: PermissionChipId,
): TriggerAction[] {
  const spec = EMAIL_PERMISSION_CHIPS.find((c) => c.id === chipId);
  if (!spec) return expandTriggerActions(actions);
  const expanded = new Set(expandTriggerActions(actions));
  const active = spec.actions.some((a) => expanded.has(a));
  if (active) {
    for (const a of spec.actions) expanded.delete(a);
  } else {
    for (const a of spec.actions) expanded.add(a);
  }
  return CANONICAL_ACTION_ORDER.filter((a) => expanded.has(a));
}

export function isPermissionChipExceedingGlobal(
  actions: readonly TriggerAction[],
  exceedsGlobalActions: readonly TriggerAction[],
  chipId: PermissionChipId,
): boolean {
  const spec = EMAIL_PERMISSION_CHIPS.find((c) => c.id === chipId);
  if (!spec) return false;
  if (!isPermissionChipActive(actions, chipId)) return false;
  const exceedSet = new Set(expandTriggerActions(exceedsGlobalActions));
  return spec.actions.some((a) => exceedSet.has(a));
}

export function summarizeExceedingPermissionChips(
  exceedsGlobalActions: readonly TriggerAction[],
): PermissionChipId[] {
  const exceedSet = new Set(expandTriggerActions(exceedsGlobalActions));
  const chips: PermissionChipId[] = [];
  for (const spec of EMAIL_PERMISSION_CHIPS) {
    if (spec.actions.some((a) => exceedSet.has(a))) {
      chips.push(spec.id);
    }
  }
  return chips;
}

export function countActivePermissionChips(actions: readonly TriggerAction[]): number {
  let count = 0;
  for (const spec of EMAIL_PERMISSION_CHIPS) {
    if (isPermissionChipActive(actions, spec.id)) count += 1;
  }
  return count;
}

export interface EffectiveTriggerActionsResult {
  effectiveActions: TriggerAction[];
  exceedsGlobalActions: TriggerAction[];
}

/**
 * Resolves a trigger rule's effective allowed actions.
 * Trigger rules automatically override global AI permissions at runtime (`effectiveActions`
 * contains all expanded `requestedActions`), while `exceedsGlobalActions` reports any
 * actions not currently permitted by global AI settings so the UI can warn clearly.
 */
export function resolveEffectiveTriggerActions(
  requestedActions: readonly TriggerAction[],
  globalPermissionMode: AiPermissionMode,
  globalAllowedActions?: readonly TriggerAction[],
): EffectiveTriggerActionsResult {
  const effectiveActions = expandTriggerActions(requestedActions);
  const globalSet = new Set(
    resolveGlobalAiAllowedActions(globalPermissionMode, globalAllowedActions),
  );
  const exceedsGlobalActions = effectiveActions.filter((action) => !globalSet.has(action));

  return { effectiveActions, exceedsGlobalActions };
}

export const TRIGGER_READ_TOOL_NAMES = [
  "email_list_accounts",
  "email_list_messages",
  "email_get_message",
  "email_download_attachment",
] as const;

/**
 * Computes the exact `email_*` tool names exposed to a triggered agent based on
 * its effective allowed actions. Read tools are always included so the agent can
 * inspect full content, attachments, or context; permanent delete is never exposed.
 */
export function resolveAllowedEmailToolNames(
  effectiveActions: readonly TriggerAction[],
): string[] {
  const actionSet = new Set(expandTriggerActions(effectiveActions));
  const tools: string[] = [...TRIGGER_READ_TOOL_NAMES];

  if (actionSet.has("move") || actionSet.has("mark_read") || actionSet.has("star")) {
    tools.push("email_update_messages");
  }
  if (actionSet.has("save_draft")) {
    tools.push("email_save_draft");
  }
  if (actionSet.has("send")) {
    tools.push("email_send");
  }
  if (actionSet.has("reply")) {
    tools.push("email_reply");
  }
  if (actionSet.has("forward")) {
    tools.push("email_forward");
  }

  return tools;
}

export const PASEO_INTERNAL_MCP_SERVER_NAME = "paseo";

export const SAFE_TRIAGE_TOOL_POLICY_VERSION = 2;

export const SAFE_TRIAGE_DENY_MESSAGE =
  "This email trigger runs in Safe Triage mode; only allowed email_* tools are permitted.";

export type SafeTriageToolRef =
  | { kind: "mcp"; server: string; tool: string }
  | { kind: "tool"; name: string };

export interface SafeTriageToolPolicy {
  preapproved: SafeTriageToolRef[];
  unmatched: "deny";
  denyMessage: string;
}

/**
 * Builds the Paseo daemon `toolPolicy` for Safe Triage trigger sessions.
 *
 * Mirrors Paseo's own multi-shape convention (`VOICE_SPEAK_TOOLS`) for internal `paseo` tools:
 * - `{ kind: "mcp", server: "paseo", tool }` for MCP-aware providers (Claude, Codex, OpenCode,
 *   Pi, Antigravity, standard ACP) and native Codex/OpenCode MCP preapproval hooks.
 * - `{ kind: "tool", name }` and `{ kind: "tool", name: "paseo_" + name }` for providers that
 *   emit native or prefixed tool names without `request.mcp`.
 * - COMPAT(devin-acp): `{ kind: "tool", name: "Calling <tool> from paseo" }` for Devin CLI ACP
 *   until Paseo's ACP adapter reads `_meta["cognition.ai/toolName"]` into structured MCP identity.
 */
export function buildSafeTriageToolPolicy(
  allowedToolNames: readonly string[],
): SafeTriageToolPolicy {
  const uniqueNames = [...new Set(allowedToolNames.map((n) => n.trim()).filter(Boolean))];
  const preapproved: SafeTriageToolRef[] = [];

  for (const name of uniqueNames) {
    preapproved.push(
      { kind: "mcp", server: PASEO_INTERNAL_MCP_SERVER_NAME, tool: name },
      { kind: "tool", name },
      { kind: "tool", name: `${PASEO_INTERNAL_MCP_SERVER_NAME}_${name}` },
      // COMPAT(devin-acp): Devin CLI sends tool name in `_meta["cognition.ai/toolName"]` and
      // title `"Calling <tool> from paseo"`; Paseo ACP currently leaves `request.mcp` undefined
      // and forwards `title` as `request.name`. Scoped strictly to daemon-reserved `"paseo"`.
      { kind: "tool", name: `Calling ${name} from ${PASEO_INTERNAL_MCP_SERVER_NAME}` },
    );
  }

  return {
    preapproved,
    unmatched: "deny",
    denyMessage: SAFE_TRIAGE_DENY_MESSAGE,
  };
}

/**
 * Builds a compact inline reference of allowed `email_*` tools, parameter shapes,
 * and execution-mode constraints for trigger prompts so agents (especially MCP/ACP
 * providers whose `appendSystemPrompt` is ignored or whose full `paseo` MCP tool
 * list overflows) can invoke allowed email tools on the first turn without calling
 * `mcp_list_tools` or shell commands.
 */
export function buildTriggerToolGuide(params: {
  executionMode: TriggerExecutionMode;
  effectiveActions: readonly TriggerAction[];
  sessionMode?: TriggerSessionMode;
}): string {
  const { executionMode, effectiveActions, sessionMode } = params;
  const expanded = expandTriggerActions(effectiveActions);
  const actionSet = new Set(expanded);
  const allowedTools = resolveAllowedEmailToolNames(expanded);
  const isSafeTriage = executionMode === "safe_triage";
  const isExistingSession = sessionMode === "existing_agent";

  const modeLine =
    isSafeTriage && !isExistingSession
      ? `Execution mode: Safe Triage. ONLY the email_* tools below on MCP server "${PASEO_INTERNAL_MCP_SERVER_NAME}" are allowed and preapproved; all non-email tools (shell/execute, file read/write, search, browser, etc.), local file attachments, and custom saveDir are blocked. Call these email_* tools directly — do NOT call mcp_list_tools or shell commands to inspect tool schemas.`
      : isSafeTriage && isExistingSession
        ? `Execution mode: Existing Session (Safe Triage email guards). For email actions, call the allowed email_* tools below on MCP server "${PASEO_INTERNAL_MCP_SERVER_NAME}" directly without listing all MCP tools; local file attachments and custom saveDir are blocked for this trigger.`
        : `Execution mode: Full Agent. Workspace tools are available alongside the allowed email_* tools below on MCP server "${PASEO_INTERNAL_MCP_SERVER_NAME}". Call email_* tools directly using the signatures below instead of listing all MCP tools.`;

  const actionList = expanded.length > 0 ? expanded.join(", ") : "none (read-only)";
  const deleteNote = actionSet.has("move")
    ? ' Permanent deletion is disabled — move to folder "trash" to delete safely (use folder "spam" for spam/junk).'
    : " Permanent deletion is always disabled.";

  const attachmentParam = isSafeTriage ? "" : ", attachmentPaths?: string[]";
  const toolLines: string[] = [];

  for (const name of allowedTools) {
    switch (name) {
      case "email_list_accounts":
        toolLines.push(
          "- email_list_accounts({}) — list allowed accounts and subscribed IMAP folders.",
        );
        break;
      case "email_list_messages":
        toolLines.push(
          '- email_list_messages({ accountId?, folder?: "all"|"inbox"|"starred"|"sent"|"drafts"|"archive"|"spam"|"trash"|"custom", remoteMailbox?, query?, from?, unreadOnly?, starredOnly?, hasAttachments?, after?, before?, includeTrashSpam?, limit?, offset? })',
        );
        break;
      case "email_get_message":
        toolLines.push(
          "- email_get_message({ messageId, accountId?, maxChars?, includePrivacyReport? }) — read full body, headers, and attachment IDs.",
        );
        break;
      case "email_download_attachment":
        toolLines.push(
          isSafeTriage
            ? "- email_download_attachment({ messageId, attachmentId, accountId? }) — save attachment to trigger temp dir."
            : "- email_download_attachment({ messageId, attachmentId, accountId?, saveDir? }) — save attachment to disk.",
        );
        break;
      case "email_update_messages": {
        const updateFields: string[] = [];
        if (actionSet.has("move")) {
          updateFields.push(
            'folder?: "inbox"|"sent"|"drafts"|"archive"|"spam"|"trash"|"custom"',
            "targetMailbox?",
          );
        }
        if (actionSet.has("mark_read")) {
          updateFields.push("read?: boolean");
        }
        if (actionSet.has("star")) {
          updateFields.push("starred?: boolean");
        }
        toolLines.push(
          `- email_update_messages({ items: [{ accountId, messageId }], ${updateFields.join(", ")} })`,
        );
        break;
      }
      case "email_save_draft":
        toolLines.push(
          `- email_save_draft({ id?, accountId?, fromAddress?, mode?: "new"|"reply"|"reply_all"|"forward", referenceMessageId?, referenceAccountId?, to?: string[], cc?: string[], bcc?: string[], subject?, text?, includeQuote?, includeOriginalAttachments?${attachmentParam} })`,
        );
        break;
      case "email_send":
        toolLines.push(
          `- email_send({ accountId?, fromAddress?, draftId?, draftAccountId?, to?: string[], cc?: string[], bcc?: string[], subject?, text?, html?${attachmentParam} })`,
        );
        break;
      case "email_reply":
        toolLines.push(
          `- email_reply({ messageId, text, accountId?, referenceAccountId?, replyAll?, html?, fromAddress?, cc?: string[], bcc?: string[], includeQuote?${attachmentParam} })`,
        );
        break;
      case "email_forward":
        toolLines.push(
          `- email_forward({ messageId, to: string[], accountId?, referenceAccountId?, cc?: string[], bcc?: string[], note?, includeOriginalAttachments?, fromAddress?${attachmentParam} })`,
        );
        break;
    }
  }

  return [
    `--- Email Tool Reference (Paseo MCP server: "${PASEO_INTERNAL_MCP_SERVER_NAME}") ---`,
    modeLine,
    `Permitted email write actions: ${actionList}.${deleteNote}`,
    ...toolLines,
  ].join("\n");
}

export interface TriggerMatchEvent {
  event: TriggerEventType;
  source: "sync_receive" | "local_ui" | "agent_tool" | "remote_sync";
  message: MessageSummary;
  bodyText?: string;
  previousFolder?: StoredFolder;
  previousMailbox?: string;
  flagChanges?: readonly Exclude<TriggerFlagChange, "any">[];
}

export interface TriggerGlobalMatchContext {
  aiToolsEnabled: boolean;
  aiAllowedAccountIds: readonly string[];
}

/**
 * Evaluates zero-token deterministic pre-filters for a rule against an email event.
 */
export function matchesTriggerRule(
  rule: TriggerRule,
  event: TriggerMatchEvent,
  globalCtx: TriggerGlobalMatchContext,
): boolean {
  if (!globalCtx.aiToolsEnabled) return false;
  if (!rule.enabled) return false;
  if (rule.event !== event.event) return false;

  if (
    (event.event === "on_move" || event.event === "on_flag_change") &&
    event.source === "remote_sync" &&
    !rule.includeRemoteSync
  ) {
    return false;
  }

  const accountId = event.message.accountId;
  if (
    globalCtx.aiAllowedAccountIds.length > 0 &&
    !globalCtx.aiAllowedAccountIds.includes(accountId)
  ) {
    return false;
  }
  if (
    rule.filter.accountIds.length > 0 &&
    !rule.filter.accountIds.includes(accountId)
  ) {
    return false;
  }

  if (rule.filter.folder !== undefined) {
    if (event.message.folder !== rule.filter.folder) {
      return false;
    }
    if (
      rule.filter.folder === "custom" &&
      rule.filter.targetMailbox &&
      event.message.remoteMailbox !== rule.filter.targetMailbox
    ) {
      return false;
    }
  } else if (rule.event === "on_receive" && event.message.folder !== "inbox") {
    return false;
  }

  if (
    event.event === "on_flag_change" &&
    rule.filter.flagChange &&
    rule.filter.flagChange !== "any"
  ) {
    const changes = event.flagChanges ?? [];
    if (!changes.includes(rule.filter.flagChange)) {
      return false;
    }
  }

  const keywordConditions = resolveTriggerKeywordConditions(rule.filter);
  if (keywordConditions.length > 0) {
    const logic = rule.filter.keywordLogic ?? "all";
    const matched =
      logic === "any"
        ? keywordConditions.some((cond) =>
            matchesKeywordCondition(cond, event.message, event.bodyText),
          )
        : keywordConditions.every((cond) =>
            matchesKeywordCondition(cond, event.message, event.bodyText),
          );
    if (!matched) {
      return false;
    }
  }

  return true;
}

export interface TriggerTemplateVars {
  event: string;
  accountId: string;
  messageId: string;
  folder: string;
  subject: string;
  from: string;
  to: string;
  date: string;
}

/**
 * Replaces simple `{{var}}` placeholders in a rule's prompt template using
 * pre-sanitized string values. Unknown placeholders are preserved literally.
 */
export function renderTriggerUserPrompt(
  template: string,
  vars: TriggerTemplateVars,
): string {
  const table: Record<string, string> = {
    event: vars.event,
    accountId: vars.accountId,
    messageId: vars.messageId,
    folder: vars.folder,
    subject: vars.subject,
    from: vars.from,
    to: vars.to,
    date: vars.date,
  };
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(table, key) ? table[key] : match,
  );
}

/**
 * Keeps the most recent trigger runs within the retention window (default 30 days / 500 records).
 */
export function pruneTriggerRuns(
  runs: readonly TriggerRunRecord[],
  nowMs: number = Date.now(),
  maxAgeDays: number = TRIGGER_HISTORY_MAX_AGE_DAYS,
  maxEntries: number = TRIGGER_HISTORY_MAX_ENTRIES,
): TriggerRunRecord[] {
  const cutoffMs = nowMs - maxAgeDays * 24 * 60 * 60 * 1000;
  const kept = runs.filter((run) => {
    const ts = Date.parse(run.startedAt);
    if (!Number.isFinite(ts)) return true;
    return ts >= cutoffMs;
  });
  kept.sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0));
  return kept.slice(0, maxEntries);
}
