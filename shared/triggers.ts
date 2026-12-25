import type {
  AiPermissionMode,
  MessageSummary,
  StoredFolder,
  TriggerAction,
  TriggerEventType,
  TriggerFilter,
  TriggerFlagChange,
  TriggerKeywordCondition,
  TriggerKeywordLogic,
  TriggerRule,
  TriggerRunRecord,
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

const MODE_RANK: Record<AiPermissionMode, number> = {
  read_only: 0,
  draft_only: 1,
  full: 2,
};

const ACTION_REQUIRED_MODE: Record<TriggerAction, AiPermissionMode> = {
  move: "draft_only",
  flag: "draft_only",
  save_draft: "draft_only",
  send: "full",
  reply: "full",
  forward: "full",
};

export interface EffectiveTriggerActionsResult {
  effectiveActions: TriggerAction[];
  cappedActions: TriggerAction[];
}

/**
 * Intersects a rule's requested actions with the global AI permission ceiling.
 * Returns both the actions that will actually be granted and any actions blocked
 * by `globalPermissionMode`.
 */
export function resolveEffectiveTriggerActions(
  requestedActions: readonly TriggerAction[],
  globalPermissionMode: AiPermissionMode,
): EffectiveTriggerActionsResult {
  const globalRank = MODE_RANK[globalPermissionMode];
  const seen = new Set<TriggerAction>();
  const effectiveActions: TriggerAction[] = [];
  const cappedActions: TriggerAction[] = [];

  for (const action of requestedActions) {
    if (seen.has(action)) continue;
    seen.add(action);
    const reqRank = MODE_RANK[ACTION_REQUIRED_MODE[action]];
    if (globalRank >= reqRank) {
      effectiveActions.push(action);
    } else {
      cappedActions.push(action);
    }
  }

  return { effectiveActions, cappedActions };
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
  const actionSet = new Set(effectiveActions);
  const tools: string[] = [...TRIGGER_READ_TOOL_NAMES];

  if (actionSet.has("move") || actionSet.has("flag")) {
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
