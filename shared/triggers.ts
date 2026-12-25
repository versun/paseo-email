import type {
  AiPermissionMode,
  MessageSummary,
  StoredFolder,
  TriggerAction,
  TriggerEventType,
  TriggerFlagChange,
  TriggerRule,
  TriggerRunRecord,
} from "./contracts";

export const TRIGGER_HISTORY_MAX_AGE_DAYS = 30;
export const TRIGGER_HISTORY_MAX_ENTRIES = 500;
export const TRIGGER_MAX_CASCADE_DEPTH = 1;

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

  const fromFilter = rule.filter.fromContains?.trim().toLowerCase();
  if (fromFilter) {
    const hay = `${event.message.from.name ?? ""} ${event.message.from.address}`.toLowerCase();
    if (!hay.includes(fromFilter)) {
      return false;
    }
  }

  const subjectFilter = rule.filter.subjectContains?.trim().toLowerCase();
  if (subjectFilter) {
    const hay = (event.message.subject ?? "").toLowerCase();
    if (!hay.includes(subjectFilter)) {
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
