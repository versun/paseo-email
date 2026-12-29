import {
  defineAttachmentSource,
  defineRpc,
  defineSettings,
  defineSubscription,
  PluginAttachmentSearchPayloadSchema,
} from "@getpaseo/plugin";
import { z } from "zod";

export const ReceiveProtocolSchema = z.enum(["imap", "pop3", "none"]);
export const SecurityModeSchema = z.enum(["tls", "starttls", "none"]);
export const FolderIdSchema = z.enum([
  "inbox",
  "starred",
  "sent",
  "drafts",
  "archive",
  "spam",
  "trash",
  "custom",
]);
export const StoredFolderSchema = z.enum([
  "inbox",
  "sent",
  "drafts",
  "archive",
  "spam",
  "trash",
  "custom",
]);
export const LayoutModeSchema = z.enum(["classic", "vertical"]);
export const MessageListStyleSchema = z.enum(["table", "cards"]);
export const MailFormatSchema = z.enum(["html", "txt", "eml"]);
export const ExportFormatSchema = z.enum(["eml"]);
export const AiPermissionModeSchema = z.enum(["read_only", "draft_only", "full"]);
export const TriggerActionSchema = z.enum([
  "move",
  "mark_read",
  "star",
  "flag",
  "save_draft",
  "send",
  "reply",
  "forward",
]);
export const SafeAccountIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);

export type ReceiveProtocol = z.infer<typeof ReceiveProtocolSchema>;
export type SecurityMode = z.infer<typeof SecurityModeSchema>;
export type FolderId = z.infer<typeof FolderIdSchema>;
export type StoredFolder = z.infer<typeof StoredFolderSchema>;
export type LayoutMode = z.infer<typeof LayoutModeSchema>;
export type MessageListStyle = z.infer<typeof MessageListStyleSchema>;
export type MailFormat = z.infer<typeof MailFormatSchema>;
export type ExportFormat = z.infer<typeof ExportFormatSchema>;
export type AiPermissionMode = z.infer<typeof AiPermissionModeSchema>;
export type TriggerAction = z.infer<typeof TriggerActionSchema>;

export const DEFAULT_SAFE_TRIGGER_ACTIONS: readonly TriggerAction[] = [
  "move",
  "mark_read",
  "star",
  "save_draft",
];

export const FolderCountsSchema = z.object({
  inboxUnread: z.number().int().nonnegative(),
  inboxTotal: z.number().int().nonnegative(),
  starred: z.number().int().nonnegative(),
  sent: z.number().int().nonnegative(),
  drafts: z.number().int().nonnegative(),
  archive: z.number().int().nonnegative(),
  spam: z.number().int().nonnegative(),
  trash: z.number().int().nonnegative(),
});
export type FolderCounts = z.infer<typeof FolderCountsSchema>;

export const SubscribedMailboxSchema = z.object({
  path: z.string().trim().min(1),
  name: z.string().trim().min(1),
  delimiter: z.string().optional(),
});
export type SubscribedMailbox = z.infer<typeof SubscribedMailboxSchema>;

export const CustomFolderCountSchema = z.object({
  total: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
});
export type CustomFolderCount = z.infer<typeof CustomFolderCountSchema>;

export const RemoteMailboxInfoSchema = z.object({
  path: z.string(),
  name: z.string(),
  delimiter: z.string().optional(),
  specialUse: z.string().optional(),
  selectable: z.boolean(),
  mappedSystemFolder: StoredFolderSchema.optional(),
  messages: z.number().int().nonnegative().optional(),
  unseen: z.number().int().nonnegative().optional(),
});
export type RemoteMailboxInfo = z.infer<typeof RemoteMailboxInfoSchema>;

export const EmailAddressSchema = z.object({
  name: z.string().optional(),
  address: z.string(),
});
export type EmailAddress = z.infer<typeof EmailAddressSchema>;

export const AccountPublicSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  color: z.string(),
  presetId: z.string(),
  receiveProtocol: ReceiveProtocolSchema,
  receiveHost: z.string(),
  receivePort: z.number().int().nonnegative(),
  receiveSecurity: SecurityModeSchema,
  smtpHost: z.string(),
  smtpPort: z.number().int().positive(),
  smtpSecurity: SecurityModeSchema,
  username: z.string(),
  smtpUsername: z.string().optional(),
  allowCustomFromPrefix: z.boolean().default(false),
  recentFromPrefixes: z.array(z.string()).default([]),
  subscribedMailboxes: z.array(SubscribedMailboxSchema).default([]),
  lastSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  unreadCount: z.number().int().nonnegative(),
  folderCounts: FolderCountsSchema.optional(),
  customFolderCounts: z.record(z.string(), CustomFolderCountSchema).optional(),
  createdAt: z.string(),
});
export type AccountPublic = z.infer<typeof AccountPublicSchema>;

export const AccountInputSchema = z
  .object({
    id: SafeAccountIdSchema.optional(),
    name: z.string().optional(),
    email: z.string().trim().min(3),
    password: z.string().optional(),
    color: z.string().optional(),
    presetId: z.string().optional(),
    receiveProtocol: ReceiveProtocolSchema.default("imap"),
    receiveHost: z.string().trim().default(""),
    receivePort: z.number().int().min(0).max(65535).default(0),
    receiveSecurity: SecurityModeSchema.default("tls"),
    smtpHost: z.string().trim().min(1),
    smtpPort: z.number().int().min(1).max(65535),
    smtpSecurity: SecurityModeSchema.default("tls"),
    username: z.string().trim().optional(),
    smtpUsername: z.string().trim().optional(),
    allowCustomFromPrefix: z.boolean().optional(),
    subscribedMailboxes: z.array(SubscribedMailboxSchema).optional(),
    skipVerify: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.receiveProtocol !== "none") {
      if (val.receiveHost.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["receiveHost"],
          message: "Incoming server host is required",
        });
      }
      if (val.receivePort < 1 || val.receivePort > 65535) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["receivePort"],
          message: "Incoming server port must be between 1 and 65535",
        });
      }
    }
  });
export type AccountInput = z.infer<typeof AccountInputSchema>;

export const AttachmentMetaSchema = z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string(),
  size: z.number().int().nonnegative(),
  contentId: z.string().optional(),
  inline: z.boolean().optional(),
});
export type AttachmentMeta = z.infer<typeof AttachmentMetaSchema>;

export const MessageSummarySchema = z.object({
  id: z.string(),
  accountId: z.string(),
  folder: StoredFolderSchema,
  remoteUid: z.string().optional(),
  remoteMailbox: z.string().optional(),
  messageId: z.string().optional(),
  subject: z.string(),
  from: EmailAddressSchema,
  replyTo: z.array(EmailAddressSchema).optional(),
  to: z.array(EmailAddressSchema),
  cc: z.array(EmailAddressSchema).optional(),
  date: z.string(),
  snippet: z.string(),
  read: z.boolean(),
  starred: z.boolean(),
  hasAttachments: z.boolean(),
  attachmentCount: z.number().int().nonnegative(),
  size: z.number().int().nonnegative().optional(),
});
export type MessageSummary = z.infer<typeof MessageSummarySchema>;

export const MessageDetailSchema = MessageSummarySchema.extend({
  bcc: z.array(EmailAddressSchema).optional(),
  text: z.string(),
  html: z.string().nullable(),
  attachments: z.array(AttachmentMetaSchema),
  hasExternalImages: z.boolean(),
  externalImageOrigins: z.array(z.string()),
  inReplyTo: z.string().optional(),
  references: z.array(z.string()).optional(),
});
export type MessageDetail = z.infer<typeof MessageDetailSchema>;

export const OutgoingAttachmentSchema = z.object({
  filename: z.string().min(1),
  contentType: z.string().optional(),
  contentBase64: z.string(),
});
export type OutgoingAttachment = z.infer<typeof OutgoingAttachmentSchema>;

export const MAX_TRANSLATE_CUSTOM_PROMPT_CHARS = 500;

export const TranslateTargetLanguageSchema = z.enum([
  "zh-CN",
  "en",
  "ja",
  "ko",
  "es",
  "fr",
  "de",
]);
export type TranslateTargetLanguage = z.infer<typeof TranslateTargetLanguageSchema>;

export const TranslateTargetLanguageSettingSchema = z.union([
  z.literal("auto"),
  TranslateTargetLanguageSchema,
]);
export type TranslateTargetLanguageSetting = z.infer<typeof TranslateTargetLanguageSettingSchema>;

export interface TranslateTargetLanguageOption {
  readonly code: TranslateTargetLanguage;
  readonly label: string;
  readonly promptName: string;
}

export const TRANSLATE_TARGET_LANGUAGES: readonly TranslateTargetLanguageOption[] = [
  { code: "zh-CN", label: "简体中文", promptName: "Simplified Chinese (简体中文)" },
  { code: "en", label: "English", promptName: "English" },
  { code: "ja", label: "日本語", promptName: "Japanese (日本語)" },
  { code: "ko", label: "한국어", promptName: "Korean (한국어)" },
  { code: "es", label: "Español", promptName: "Spanish (Español)" },
  { code: "fr", label: "Français", promptName: "French (Français)" },
  { code: "de", label: "Deutsch", promptName: "German (Deutsch)" },
];

export function resolveDefaultTranslateLanguage(
  locale: string,
  preferred?: TranslateTargetLanguageSetting | null,
): TranslateTargetLanguage {
  if (preferred && preferred !== "auto") {
    return preferred;
  }
  const lower = locale.trim().toLowerCase();
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("ja")) return "ja";
  if (lower.startsWith("ko")) return "ko";
  if (lower.startsWith("es")) return "es";
  if (lower.startsWith("fr")) return "fr";
  if (lower.startsWith("de")) return "de";
  return "en";
}

export const EmailSettings = defineSettings({
  id: "email",
  scope: "host",
  version: 1,
  schema: z.object({
    syncIntervalMinutes: z.number().int().min(0).max(120).default(5),
    notifyNewMail: z.boolean().default(true),
    autoLoadImages: z.boolean().default(false),
    defaultFormat: MailFormatSchema.default("html"),
    blockTrackers: z.boolean().default(true),
    blockTrackingLinks: z.boolean().default(true),
    layoutMode: LayoutModeSchema.default("vertical"),
    messageListStyle: MessageListStyleSchema.default("cards"),
    unifiedFolders: z.boolean().default(false),
    aiToolsEnabled: z.boolean().default(true),
    aiPermissionMode: AiPermissionModeSchema.default("draft_only"),
    aiAllowedActions: z.array(TriggerActionSchema).optional(),
    aiAllowBackgroundAgents: z.boolean().default(false),
    aiAllowedAccountIds: z.array(SafeAccountIdSchema).default([]),
    translateTargetLang: TranslateTargetLanguageSettingSchema.default("auto"),
    translateProvider: z.string().trim().max(128).default(""),
    translateModel: z.string().trim().max(256).default(""),
    translateThinking: z.string().trim().max(64).default(""),
    translateCustomPrompt: z.string().max(MAX_TRANSLATE_CUSTOM_PROMPT_CHARS).default(""),
  }),
});

export const listStateRpc = defineRpc({
  name: "email.state",
  input: z.object({}),
  output: z.object({
    accounts: z.array(AccountPublicSchema),
    counts: FolderCountsSchema,
    syncingAccountIds: z.array(z.string()),
    lastSyncAt: z.string().nullable(),
  }),
});

export const listMessagesRpc = defineRpc({
  name: "email.messages.list",
  input: z.object({
    folder: FolderIdSchema,
    remoteMailbox: z.string().trim().min(1).optional(),
    accountId: SafeAccountIdSchema.nullable().optional(),
    query: z.string().optional(),
    limit: z.number().int().min(1).max(2000).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  output: z.object({
    messages: z.array(MessageSummarySchema),
    total: z.number().int().nonnegative(),
    counts: FolderCountsSchema,
  }),
});

export const getMessageRpc = defineRpc({
  name: "email.messages.get",
  input: z.object({
    accountId: SafeAccountIdSchema,
    id: z.string(),
  }),
  output: z.object({
    message: MessageDetailSchema,
  }),
});

export const getMessageRawRpc = defineRpc({
  name: "email.messages.raw",
  input: z.object({
    accountId: SafeAccountIdSchema,
    id: z.string(),
    full: z.boolean().optional(),
  }),
  output: z.object({
    raw: z.string(),
    size: z.number().int().nonnegative(),
    truncated: z.boolean(),
    available: z.boolean(),
  }),
});

export const TranslateMessageOutputSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("done"),
    subject: z.string(),
    text: z.string(),
    html: z.string().optional(),
    targetLang: TranslateTargetLanguageSchema,
    truncated: z.boolean(),
    cached: z.boolean(),
  }),
  z.object({
    status: z.literal("pending"),
    targetLang: TranslateTargetLanguageSchema,
  }),
]);
export type TranslateMessageOutput = z.infer<typeof TranslateMessageOutputSchema>;

export const translateMessageRpc = defineRpc({
  name: "email.messages.translate",
  input: z.object({
    accountId: SafeAccountIdSchema,
    id: z.string().trim().min(1),
    targetLang: TranslateTargetLanguageSchema,
  }),
  output: TranslateMessageOutputSchema,
});

export const testAccountRpc = defineRpc({
  name: "email.accounts.test",
  input: AccountInputSchema,
  output: z.object({
    ok: z.boolean(),
    receiveOk: z.boolean(),
    smtpOk: z.boolean(),
    errorCode: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const saveAccountRpc = defineRpc({
  name: "email.accounts.save",
  input: AccountInputSchema,
  output: z.object({
    account: AccountPublicSchema,
  }),
});

export const deleteAccountRpc = defineRpc({
  name: "email.accounts.delete",
  input: z.object({
    accountId: SafeAccountIdSchema,
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const listAccountMailboxesRpc = defineRpc({
  name: "email.accounts.mailboxes",
  input: z.object({
    accountId: SafeAccountIdSchema.optional(),
    receiveHost: z.string().trim().optional(),
    receivePort: z.number().int().min(1).max(65535).optional(),
    receiveSecurity: SecurityModeSchema.optional(),
    username: z.string().trim().optional(),
    password: z.string().optional(),
    email: z.string().trim().optional(),
  }),
  output: z.object({
    mailboxes: z.array(RemoteMailboxInfoSchema),
  }),
});

export const syncAccountsRpc = defineRpc({
  name: "email.sync",
  input: z.object({
    accountId: SafeAccountIdSchema.optional(),
  }),
  output: z.object({
    synced: z.number().int().nonnegative(),
    newCount: z.number().int().nonnegative(),
    errors: z.array(
      z.object({
        accountId: z.string(),
        error: z.string(),
      }),
    ),
  }),
});

export const updateMessageRpc = defineRpc({
  name: "email.messages.update",
  input: z.object({
    accountId: SafeAccountIdSchema,
    id: z.string(),
    read: z.boolean().optional(),
    starred: z.boolean().optional(),
    folder: StoredFolderSchema.optional(),
    targetMailbox: z.string().trim().min(1).optional(),
  }),
  output: z.object({
    message: MessageSummarySchema,
  }),
});

export const deleteMessageRpc = defineRpc({
  name: "email.messages.delete",
  input: z.object({
    accountId: SafeAccountIdSchema,
    id: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const BatchMessageItemSchema = z.object({
  accountId: SafeAccountIdSchema,
  id: z.string(),
});
export type BatchMessageItem = z.infer<typeof BatchMessageItemSchema>;

export const BatchMessageActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("flag"),
    items: z.array(BatchMessageItemSchema).min(1),
    read: z.boolean().optional(),
    starred: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("move"),
    items: z.array(BatchMessageItemSchema).min(1),
    folder: StoredFolderSchema,
    targetMailbox: z.string().trim().min(1).optional(),
  }),
  z.object({
    kind: z.literal("delete"),
    items: z.array(BatchMessageItemSchema).min(1),
  }),
]);
export type BatchMessageAction = z.infer<typeof BatchMessageActionSchema>;

export const batchMessagesRpc = defineRpc({
  name: "email.messages.batch",
  input: BatchMessageActionSchema,
  output: z.object({
    succeededCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    succeededItems: z.array(BatchMessageItemSchema),
    firstError: z.string().optional(),
  }),
});

export const emptyTrashRpc = defineRpc({
  name: "email.trash.empty",
  input: z.object({
    accountId: SafeAccountIdSchema.nullable().optional(),
  }),
  output: z.object({
    deleted: z.number().int().nonnegative(),
  }),
});

export const emptySpamRpc = defineRpc({
  name: "email.spam.empty",
  input: z.object({
    accountId: SafeAccountIdSchema.nullable().optional(),
  }),
  output: z.object({
    deleted: z.number().int().nonnegative(),
  }),
});

export const sendEmailRpc = defineRpc({
  name: "email.send",
  input: z.object({
    accountId: SafeAccountIdSchema,
    fromAddress: z.string().trim().optional(),
    to: z.array(z.string().trim().min(1)).min(1),
    cc: z.array(z.string().trim().min(1)).optional(),
    bcc: z.array(z.string().trim().min(1)).optional(),
    subject: z.string(),
    text: z.string(),
    html: z.string().optional(),
    inReplyTo: z.string().optional(),
    references: z.array(z.string()).optional(),
    draftId: z.string().optional(),
    draftAccountId: SafeAccountIdSchema.optional(),
    draftAttachmentIds: z.array(z.string()).optional(),
    attachments: z.array(OutgoingAttachmentSchema).optional(),
  }),
  output: z.object({
    message: MessageSummarySchema,
  }),
});

export const saveDraftRpc = defineRpc({
  name: "email.drafts.save",
  input: z.object({
    id: z.string().optional(),
    accountId: SafeAccountIdSchema,
    previousAccountId: SafeAccountIdSchema.optional(),
    fromAddress: z.string().trim().optional(),
    to: z.array(z.string()).default([]),
    cc: z.array(z.string()).optional(),
    bcc: z.array(z.string()).optional(),
    subject: z.string().default(""),
    text: z.string().default(""),
    inReplyTo: z.string().optional(),
    references: z.array(z.string()).optional(),
    attachments: z.array(OutgoingAttachmentSchema).optional(),
    keepAttachmentIds: z.array(z.string()).optional(),
  }),
  output: z.object({
    message: MessageSummarySchema,
  }),
});

export const getAttachmentRpc = defineRpc({
  name: "email.attachments.get",
  input: z.object({
    accountId: SafeAccountIdSchema,
    messageId: z.string(),
    attachmentId: z.string(),
    saveToDownloads: z.boolean().optional(),
  }),
  output: z.object({
    filename: z.string(),
    contentType: z.string(),
    size: z.number().int().nonnegative(),
    savedPath: z.string().optional(),
    contentBase64: z.string().optional(),
  }),
});

export const exportMessageRpc = defineRpc({
  name: "email.messages.export",
  input: z.object({
    accountId: SafeAccountIdSchema,
    id: z.string(),
    format: ExportFormatSchema,
    saveToDownloads: z.boolean().optional(),
  }),
  output: z.object({
    filename: z.string(),
    contentType: z.string(),
    size: z.number().int().nonnegative(),
    savedPath: z.string().optional(),
    contentBase64: z.string().optional(),
  }),
});

export const searchEmailAttachmentsRpc = defineRpc({
  name: "email.attachments.search",
  input: z.object({
    query: z.string(),
  }),
  output: PluginAttachmentSearchPayloadSchema,
});

export const emailAttachmentSource = defineAttachmentSource({
  id: "email-messages",
  title: "Email",
  icon: "Mail",
  pickerTitle: "Attach Email",
  searchPlaceholder: "Search emails by subject, sender, or content",
  search: searchEmailAttachmentsRpc,
});

export const RemoteOpKindSchema = z.enum([
  "flag",
  "move",
  "delete",
  "emptyTrash",
  "emptySpam",
]);
export type RemoteOpKind = z.infer<typeof RemoteOpKindSchema>;

export const EmailEventSchema = z.object({
  type: z.enum([
    "updated",
    "syncStart",
    "syncEnd",
    "newMail",
    "remoteOpFailed",
    "triggersUpdated",
  ]),
  accountId: z.string().optional(),
  unreadCount: z.number().int().nonnegative().optional(),
  op: RemoteOpKindSchema.optional(),
  subject: z.string().optional(),
  affectedCount: z.number().int().nonnegative().optional(),
  targetFolder: StoredFolderSchema.optional(),
  targetMailbox: z.string().optional(),
  error: z.string().optional(),
});
export type EmailSubscriptionEvent = z.infer<typeof EmailEventSchema>;

export const emailEventsSub = defineSubscription({
  name: "email.events",
  input: z.object({}),
  event: EmailEventSchema,
});

// ---------------------------------------------------------------------------
// Email Event Triggers
// ---------------------------------------------------------------------------

export const TriggerEventTypeSchema = z.enum([
  "on_receive",
  "on_sent",
  "on_move",
  "on_flag_change",
]);
export type TriggerEventType = z.infer<typeof TriggerEventTypeSchema>;

export const TriggerFlagChangeSchema = z.enum([
  "any",
  "read",
  "unread",
  "starred",
  "unstarred",
]);
export type TriggerFlagChange = z.infer<typeof TriggerFlagChangeSchema>;

export const TriggerExecutionModeSchema = z.enum(["safe_triage", "full_agent"]);
export type TriggerExecutionMode = z.infer<typeof TriggerExecutionModeSchema>;

export const TriggerSessionModeSchema = z.enum([
  "fresh",
  "reuse_own",
  "existing_agent",
]);
export type TriggerSessionMode = z.infer<typeof TriggerSessionModeSchema>;

export const TriggerNotifyPolicySchema = z.enum([
  "on_error",
  "on_action",
  "silent",
]);
export type TriggerNotifyPolicy = z.infer<typeof TriggerNotifyPolicySchema>;

export const TriggerKeywordFieldSchema = z.enum([
  "from",
  "subject",
  "body",
  "subject_or_body",
]);
export type TriggerKeywordField = z.infer<typeof TriggerKeywordFieldSchema>;

export const TriggerKeywordOperatorSchema = z.enum([
  "contains_any",
  "contains_all",
  "excludes_any",
]);
export type TriggerKeywordOperator = z.infer<typeof TriggerKeywordOperatorSchema>;

export const TriggerKeywordLogicSchema = z.enum(["all", "any"]);
export type TriggerKeywordLogic = z.infer<typeof TriggerKeywordLogicSchema>;

export const TriggerKeywordConditionSchema = z.object({
  field: TriggerKeywordFieldSchema,
  operator: TriggerKeywordOperatorSchema.default("contains_any"),
  keywords: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
});
export type TriggerKeywordCondition = z.infer<typeof TriggerKeywordConditionSchema>;

export const TriggerFilterSchema = z.object({
  accountIds: z.array(SafeAccountIdSchema).default([]),
  folder: StoredFolderSchema.optional(),
  targetMailbox: z.string().trim().min(1).max(256).optional(),
  flagChange: TriggerFlagChangeSchema.optional(),
  keywordLogic: TriggerKeywordLogicSchema.optional(),
  keywordConditions: z.array(TriggerKeywordConditionSchema).max(20).optional(),
  fromContains: z.string().trim().max(200).optional(),
  subjectContains: z.string().trim().max(200).optional(),
});
export type TriggerFilter = z.infer<typeof TriggerFilterSchema>;

export function isValidProviderModel(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/\s/.test(trimmed)) return false;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return false;
  return true;
}

export const OptionalProviderModelSchema = z
  .string()
  .trim()
  .max(256)
  .refine(isValidProviderModel, {
    message: 'Provider/model must be in "provider/model" format (e.g. claude/claude-haiku-4-5).',
  });

const OptionalModelTokenSchema = z
  .string()
  .trim()
  .max(256)
  .refine((v) => !v || !/\s/.test(v), {
    message: "Provider/model identifier must not contain whitespace.",
  });

export const TriggerRuleSchema = z.object({
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  event: TriggerEventTypeSchema,
  includeRemoteSync: z.boolean().default(false),
  filter: TriggerFilterSchema.default({ accountIds: [] }),
  prompt: z.string().trim().min(1).max(16_000),
  executionMode: TriggerExecutionModeSchema.default("safe_triage"),
  allowedActions: z
    .array(TriggerActionSchema)
    .default(["move", "mark_read", "star", "save_draft"]),
  sessionMode: TriggerSessionModeSchema.default("fresh"),
  autoArchive: z.boolean().default(true),
  cleanLaunch: z.boolean().default(true),
  reuseAgentId: z.string().trim().min(1).nullable().optional(),
  reuseSessionSignature: z.string().trim().min(1).nullable().optional(),
  targetAgentId: z.string().trim().max(256).optional(),
  providerModel: z.string().trim().max(256).optional(),
  agentProvider: z.string().trim().max(128).optional(),
  agentModel: z.string().trim().max(256).optional(),
  thinkingOptionId: z.string().trim().max(128).optional(),
  workspaceId: z.string().trim().max(256).optional(),
  agentModeId: z.string().trim().max(128).optional(),
  stopOnMatch: z.boolean().default(false),
  allowCascade: z.boolean().default(false),
  notifyPolicy: TriggerNotifyPolicySchema.default("on_action"),
  timeoutSeconds: z.number().int().min(30).max(900).default(180),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TriggerRule = z.infer<typeof TriggerRuleSchema>;

export const TriggerRuleInputSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  event: TriggerEventTypeSchema,
  includeRemoteSync: z.boolean().default(false),
  filter: TriggerFilterSchema.default({ accountIds: [] }),
  prompt: z.string().trim().min(1).max(16_000),
  executionMode: TriggerExecutionModeSchema.default("safe_triage"),
  allowedActions: z
    .array(TriggerActionSchema)
    .default(["move", "mark_read", "star", "save_draft"]),
  sessionMode: TriggerSessionModeSchema.default("fresh"),
  autoArchive: z.boolean().default(true),
  cleanLaunch: z.boolean().optional(),
  targetAgentId: z.string().trim().max(256).optional(),
  providerModel: OptionalProviderModelSchema.optional(),
  agentProvider: OptionalModelTokenSchema.max(128).optional(),
  agentModel: OptionalModelTokenSchema.optional(),
  thinkingOptionId: OptionalModelTokenSchema.max(128).optional(),
  workspaceId: z.string().trim().max(256).optional(),
  agentModeId: z.string().trim().max(128).optional(),
  stopOnMatch: z.boolean().default(false),
  allowCascade: z.boolean().default(false),
  notifyPolicy: TriggerNotifyPolicySchema.default("on_action"),
  timeoutSeconds: z.number().int().min(30).max(900).default(180),
});
export type TriggerRuleInput = z.infer<typeof TriggerRuleInputSchema>;

export const TriggerGlobalConfigSchema = z.object({
  defaultProviderModel: OptionalProviderModelSchema.default(""),
  maxConcurrency: z.number().int().min(1).max(5).default(2),
  maxPerSyncBatch: z.number().int().min(1).max(100).default(20),
  defaultTimeoutSeconds: z.number().int().min(30).max(900).default(180),
});
export type TriggerGlobalConfig = z.infer<typeof TriggerGlobalConfigSchema>;

export const TriggerRunStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "awaiting_permission",
  "failed",
  "timeout",
  "canceled",
]);
export type TriggerRunStatus = z.infer<typeof TriggerRunStatusSchema>;

export const TriggerActionRecordSchema = z.object({
  tool: z.string(),
  summary: z.string(),
  timestamp: z.string(),
});
export type TriggerActionRecord = z.infer<typeof TriggerActionRecordSchema>;

export const TriggerRunRecordSchema = z.object({
  id: z.string(),
  ruleId: z.string(),
  ruleName: z.string(),
  event: TriggerEventTypeSchema,
  eventDetail: z.string().optional(),
  accountId: z.string(),
  messageId: z.string(),
  messageSubject: z.string(),
  messageFrom: z.string(),
  sessionMode: TriggerSessionModeSchema,
  executionMode: TriggerExecutionModeSchema,
  agentId: z.string().optional(),
  status: TriggerRunStatusSchema,
  actions: z.array(TriggerActionRecordSchema).default([]),
  responseSummary: z.string().optional(),
  error: z.string().optional(),
  cascadeDepth: z.number().int().nonnegative().default(0),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type TriggerRunRecord = z.infer<typeof TriggerRunRecordSchema>;

export const getTriggersStateRpc = defineRpc({
  name: "email.triggers.state",
  input: z.object({}),
  output: z.object({
    config: TriggerGlobalConfigSchema,
    rules: z.array(TriggerRuleSchema),
    runs: z.array(TriggerRunRecordSchema),
    activeCount: z.number().int().nonnegative(),
    queuedCount: z.number().int().nonnegative(),
  }),
});

export const saveTriggerConfigRpc = defineRpc({
  name: "email.triggers.config.save",
  input: TriggerGlobalConfigSchema,
  output: z.object({
    config: TriggerGlobalConfigSchema,
  }),
});

export const saveTriggerRuleRpc = defineRpc({
  name: "email.triggers.rules.save",
  input: TriggerRuleInputSchema,
  output: z.object({
    rule: TriggerRuleSchema,
  }),
});

export const deleteTriggerRuleRpc = defineRpc({
  name: "email.triggers.rules.delete",
  input: z.object({
    id: z.string().trim().min(1).max(128),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const reorderTriggerRulesRpc = defineRpc({
  name: "email.triggers.rules.reorder",
  input: z.object({
    ruleIds: z.array(z.string().trim().min(1).max(128)),
  }),
  output: z.object({
    rules: z.array(TriggerRuleSchema),
  }),
});

export const resetTriggerRuleSessionRpc = defineRpc({
  name: "email.triggers.rules.reset_session",
  input: z.object({
    id: z.string().trim().min(1).max(128),
  }),
  output: z.object({
    rule: TriggerRuleSchema,
  }),
});

export const retryTriggerRunRpc = defineRpc({
  name: "email.triggers.runs.retry",
  input: z.object({
    runId: z.string().trim().min(1).max(128),
  }),
  output: z.object({
    queued: z.boolean(),
    runId: z.string(),
  }),
});

export const clearTriggerRunsRpc = defineRpc({
  name: "email.triggers.runs.clear",
  input: z.object({}),
  output: z.object({
    cleared: z.number().int().nonnegative(),
  }),
});
