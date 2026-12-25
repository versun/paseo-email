import {
  defineAttachmentSource,
  defineRpc,
  defineSettings,
  defineSubscription,
  PluginAttachmentItemSchema,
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
    aiAllowBackgroundAgents: z.boolean().default(false),
    aiAllowedAccountIds: z.array(SafeAccountIdSchema).default([]),
    /** `provider/model` for the hidden translation agent; empty means translation is not set up. */
    translationModel: z.string().max(200).default(""),
    /** Language to translate into, as the user names it; empty means the app language. */
    translationLanguage: z.string().max(64).default(""),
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

export const getEmailAttachmentItemRpc = defineRpc({
  name: "email.attachments.snapshot",
  input: z.object({
    accountId: SafeAccountIdSchema,
    id: z.string().min(1),
  }),
  output: z.object({ item: PluginAttachmentItemSchema }),
});

// A translation outlasts the 30 s a plugin RPC may take, so starting one returns at once and the
// outcome arrives as a "translation" event on `email.events`.
export const startTranslationRpc = defineRpc({
  name: "email.messages.translate.start",
  input: z.object({
    accountId: SafeAccountIdSchema,
    id: z.string().min(1),
    targetLanguage: z.string().min(1).max(64),
  }),
  output: z.object({ ok: z.boolean() }),
});

export const cancelTranslationRpc = defineRpc({
  name: "email.messages.translate.cancel",
  input: z.object({ accountId: SafeAccountIdSchema, id: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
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
  type: z.enum(["updated", "syncStart", "syncEnd", "newMail", "remoteOpFailed", "translation"]),
  accountId: z.string().optional(),
  messageId: z.string().optional(),
  targetLanguage: z.string().optional(),
  /**
   * Set on a "translation" event that carries a result; a failed one carries `error` instead.
   * `pending` marks a partial result: more events follow until one comes without it.
   */
  translation: z
    .object({
      subject: z.string().nullable(),
      html: z.string().nullable(),
      text: z.string().nullable(),
      truncated: z.boolean(),
      failed: z.boolean(),
      pending: z.boolean(),
    })
    .optional(),
  unreadCount: z.number().int().nonnegative().optional(),
  op: RemoteOpKindSchema.optional(),
  subject: z.string().optional(),
  affectedCount: z.number().int().nonnegative().optional(),
  targetFolder: StoredFolderSchema.optional(),
  targetMailbox: z.string().optional(),
  error: z.string().optional(),
  /** A "translation" event of a translation that was cancelled; it carries no result or error. */
  cancelled: z.boolean().optional(),
});
export type EmailSubscriptionEvent = z.infer<typeof EmailEventSchema>;

export const emailEventsSub = defineSubscription({
  name: "email.events",
  input: z.object({}),
  event: EmailEventSchema,
});
