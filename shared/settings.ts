import type {
  AiPermissionMode,
  TriggerAction,
  TriggerEventType,
  TriggerNotifyPolicy,
} from "./contracts";
import { resolveGlobalAiAllowedActions } from "./triggers";

export type SyncPresetMinutes = 5 | 15 | 0;

export const SYNC_PRESET_MINUTES: readonly SyncPresetMinutes[] = [5, 15, 0];

/**
 * Maps any persisted polling interval (including legacy custom values like 1, 3, 10, 30, 60)
 * onto the 3 simplified sync presets: Auto (5m), Power Saver (15m), or Manual (0).
 */
export function normalizeSyncPreset(minutes: number): SyncPresetMinutes {
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  if (minutes >= 15) return 15;
  return 5;
}

export type AiAccessLevel = "off" | AiPermissionMode;

export const AI_ACCESS_LEVELS: readonly AiAccessLevel[] = [
  "off",
  "read_only",
  "draft_only",
  "full",
];

/**
 * Combines the persisted `aiToolsEnabled` boolean and `aiPermissionMode` enum
 * into a single 4-state UI selection (eliminating redundant master-switch + mode rows).
 */
export function resolveAiAccessLevel(
  aiToolsEnabled: boolean,
  aiPermissionMode: AiPermissionMode,
): AiAccessLevel {
  if (!aiToolsEnabled) return "off";
  return aiPermissionMode;
}

/**
 * Applies a 4-state AI access selection back onto the v1 backward-compatible
 * `{ aiToolsEnabled, aiPermissionMode }` pair without losing the previously
 * configured mode when temporarily turning AI off.
 */
export function applyAiAccessLevel(
  currentPermissionMode: AiPermissionMode,
  nextLevel: AiAccessLevel,
): { aiToolsEnabled: boolean; aiPermissionMode: AiPermissionMode } {
  if (nextLevel === "off") {
    return {
      aiToolsEnabled: false,
      aiPermissionMode: currentPermissionMode,
    };
  }
  return {
    aiToolsEnabled: true,
    aiPermissionMode: nextLevel,
  };
}

export type TriggerTemplateId = "spam_triage" | "important_alert" | "draft_reply" | "custom";

export interface TriggerTemplateSpec {
  readonly id: TriggerTemplateId;
  readonly event: TriggerEventType;
  readonly allowedActions: readonly TriggerAction[];
  readonly notifyPolicy: TriggerNotifyPolicy;
}

export const TRIGGER_RULE_TEMPLATES: readonly TriggerTemplateSpec[] = [
  {
    id: "spam_triage",
    event: "on_receive",
    allowedActions: ["move", "mark_read"],
    notifyPolicy: "silent",
  },
  {
    id: "important_alert",
    event: "on_receive",
    allowedActions: ["star"],
    notifyPolicy: "on_action",
  },
  {
    id: "draft_reply",
    event: "on_receive",
    allowedActions: ["save_draft", "mark_read"],
    notifyPolicy: "on_action",
  },
  {
    id: "custom",
    event: "on_receive",
    allowedActions: ["move", "mark_read", "star", "save_draft"],
    notifyPolicy: "on_action",
  },
];

export function defaultActionsForAiMode(
  mode: AiPermissionMode,
  aiAllowedActions?: readonly TriggerAction[],
): TriggerAction[] {
  return resolveGlobalAiAllowedActions(mode, aiAllowedActions);
}

/**
 * Maps the 2-state Notifications switch in AutomationsModal back to `TriggerNotifyPolicy`,
 * preserving legacy `"on_error"` rules when the user edits other fields without touching the switch.
 */
export function resolveRuleNotifyPolicy(
  notifyEnabled: boolean,
  notifyTouched: boolean,
  initialNotifyPolicy?: TriggerNotifyPolicy,
): TriggerNotifyPolicy {
  if (!notifyEnabled) return "silent";
  if (!notifyTouched && initialNotifyPolicy === "on_error") {
    return "on_error";
  }
  return "on_action";
}

/**
 * Checks whether AI access (including tools, automations, and email translation)
 * is permitted for the given account under the current Email AI access settings.
 * An empty `aiAllowedAccountIds` array permits all accounts when `aiToolsEnabled` is true.
 */
export function isAccountAllowedForAi(
  accountId: string | null | undefined,
  aiConfig: {
    aiToolsEnabled: boolean;
    aiAllowedAccountIds: readonly string[];
  },
): boolean {
  if (!aiConfig.aiToolsEnabled) return false;
  if (!accountId) return false;
  if (aiConfig.aiAllowedAccountIds.length === 0) return true;
  return aiConfig.aiAllowedAccountIds.includes(accountId);
}
