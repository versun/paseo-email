import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import type {
  AccountInput,
  AccountPublic,
  AttachmentMeta,
  BatchMessageAction,
  BatchMessageItem,
  EmailAddress,
  ExportFormat,
  FolderId,
  MessageDetail,
  MessageSummary,
  OutgoingAttachment,
  RemoteMailboxInfo,
  RemoteOpKind,
  SecurityMode,
  StoredFolder,
  TriggerFlagChange,
} from "../shared/contracts";
import {
  buildExportFilename,
  buildForwardSubject,
  buildQuotedBody,
  buildReplySubject,
  formatAddressFull,
  formatAddressShort,
  isValidEmailDomain,
  isValidEmailLocalPart,
  makeSnippet,
  normalizeAccountEmailInput,
  resolveReplyRecipients,
  resolveSmartReplyFrom,
  splitEmailAddress,
} from "../shared/format";
import {
  ACCOUNT_COLORS,
  classifyMailError,
  detectConfigForEmail,
  extractEmailDomain,
} from "../shared/presets";
import { synthesizeEmlBuffer, type ExportAttachmentInput } from "./export";
import {
  appendImapDraft,
  deleteImapMessagePermanently,
  deleteImapMessagesBatch,
  emptyImapSpamMailbox,
  emptyImapTrashMailbox,
  fetchImapRawMessage,
  listImapMailboxes,
  moveImapMessage,
  moveImapMessagesBatch,
  syncImapAccount,
  testImapConnection,
  updateImapFlags,
  updateImapFlagsBatch,
  type ImapBatchMoveResult,
  type ImapConfig,
  type ImapMoveTarget,
  type ImapSystemMailboxMap,
} from "./imap";
import { parseRawEmail } from "./mime";
import { Pop3Client, testPop3Connection } from "./pop3";
import { sendSmtpMail, testSmtpConnection } from "./smtp";
import {
  EmailStorage,
  type DecryptedAccount,
  type SearchMessagesParams,
  type StoredAccountRecord,
} from "./storage";

export interface ResolvedOutgoingFrom {
  fromEmail: string;
  fromName: string;
  localPart: string;
  domain: string;
  isCustomPrefix: boolean;
}

export function resolveOutgoingFrom(
  account: Pick<
    StoredAccountRecord,
    "name" | "email" | "receiveProtocol" | "allowCustomFromPrefix"
  >,
  rawFromAddress?: string,
): ResolvedOutgoingFrom {
  const accountEmail = account.email.trim();
  const accountDomain = extractEmailDomain(accountEmail);
  if (!isValidEmailDomain(accountDomain)) {
    throw new Error("Account email domain is invalid");
  }

  const candidate = rawFromAddress?.trim() || accountEmail;
  if (/[\r\n]/.test(candidate)) {
    throw new Error("Invalid sender address");
  }

  const parts = splitEmailAddress(candidate);
  if (!parts || !parts.localPart) {
    throw new Error("Sender prefix is required");
  }

  const isSameAsAccount = candidate.toLowerCase() === accountEmail.toLowerCase();
  if (!isSameAsAccount) {
    if (!account.allowCustomFromPrefix) {
      throw new Error("Custom sender prefix is not enabled for this account");
    }
    if (parts.domain !== accountDomain) {
      throw new Error(`Sender domain must match ${accountDomain}`);
    }
    if (!isValidEmailLocalPart(parts.localPart) || candidate.length > 254) {
      throw new Error("Invalid sender prefix");
    }
  } else if (!isValidEmailLocalPart(parts.localPart) || candidate.length > 254) {
    throw new Error("Invalid sender address");
  }

  const fromEmail = `${parts.localPart}@${parts.domain}`;
  // Send bare email address (e.g. a@mail-1.com) without display name for custom prefixes
  // and SMTP-only accounts.
  const sendBare = !isSameAsAccount || account.receiveProtocol === "none";
  return {
    fromEmail,
    fromName: sendBare ? "" : account.name,
    localPart: parts.localPart,
    domain: parts.domain,
    isCustomPrefix: !isSameAsAccount,
  };
}

export type EmailEvent = {
  type: "updated" | "syncStart" | "syncEnd" | "newMail" | "remoteOpFailed" | "triggersUpdated";
  accountId?: string;
  unreadCount?: number;
  op?: RemoteOpKind;
  subject?: string;
  affectedCount?: number;
  targetFolder?: StoredFolder;
  targetMailbox?: string;
  error?: string;
};

export interface EmailEventOrigin {
  source: "sync_receive" | "local_ui" | "agent_tool" | "remote_sync";
  triggerRunId?: string;
  triggerRuleId?: string;
  cascadeDepth?: number;
}

export type EmailDomainEvent =
  | {
      type: "on_receive_batch";
      accountId: string;
      messages: MessageSummary[];
      origin: EmailEventOrigin;
    }
  | {
      type: "on_sent";
      message: MessageSummary;
      origin: EmailEventOrigin;
    }
  | {
      type: "on_move";
      before: MessageSummary;
      after: MessageSummary;
      origin: EmailEventOrigin;
    }
  | {
      type: "on_flag_change";
      before: MessageSummary;
      after: MessageSummary;
      flagChanges: Exclude<TriggerFlagChange, "any">[];
      origin: EmailEventOrigin;
    };

type EventListener = (event: EmailEvent) => void;
type DomainEventListener = (event: EmailDomainEvent) => void;

export interface ReceiveAutomationCoordinator {
  claimReceiveBatch(input: {
    accountId: string;
    accountName: string;
    messages: MessageSummary[];
    shouldNotify: boolean;
  }): Promise<ReadonlySet<string>>;
  getPendingTriageKeys(): ReadonlySet<string>;
  observeLocalUiMutation(accountId: string, messageId: string): void;
}

function computeFlagChanges(
  before: Pick<MessageSummary, "read" | "starred">,
  after: Pick<MessageSummary, "read" | "starred">,
): Exclude<TriggerFlagChange, "any">[] {
  const changes: Exclude<TriggerFlagChange, "any">[] = [];
  if (before.read !== after.read) {
    changes.push(after.read ? "read" : "unread");
  }
  if (before.starred !== after.starred) {
    changes.push(after.starred ? "starred" : "unstarred");
  }
  return changes;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  return String(err);
}

function parseSimpleAddress(raw: string): EmailAddress {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(.*?)\s*<([^<>]+)>$/);
  if (match) {
    const name = match[1].replace(/^["']|["']$/g, "").trim();
    return { name: name || undefined, address: match[2].trim() };
  }
  return { address: trimmed };
}

function normalizeMessageSize(size: number | undefined): number | undefined {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return undefined;
  return Math.floor(size);
}

function estimateMessageSize(
  text: string,
  html: string | null,
  attachments: readonly AttachmentMeta[],
): number {
  const attachmentBytes = attachments.reduce((sum, att) => {
    return sum + (Number.isFinite(att.size) && att.size > 0 ? Math.floor(att.size) : 0);
  }, 0);
  return (
    Buffer.byteLength(text, "utf8") +
    (html ? Buffer.byteLength(html, "utf8") : 0) +
    attachmentBytes
  );
}

function ensureMessageDetailSize(detail: MessageDetail): MessageDetail {
  return {
    ...detail,
    size:
      normalizeMessageSize(detail.size) ??
      estimateMessageSize(detail.text, detail.html, detail.attachments),
  };
}

const MAX_DELETED_REMOTE_UIDS = 2000;
const MAX_EML_PREVIEW_BYTES = 512 * 1024;
const MAX_EML_FULL_BYTES = 8 * 1024 * 1024;

export function sliceUtf8Buffer(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (buf.length <= maxBytes) return buf;
  if ((buf[maxBytes] & 0xc0) !== 0x80) {
    return buf.subarray(0, maxBytes);
  }
  let end = maxBytes;
  let steps = 0;
  while (end > 0 && steps < 3 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
    steps += 1;
  }
  if ((buf[end] & 0xc0) === 0x80) {
    return buf.subarray(0, maxBytes);
  }
  return buf.subarray(0, end);
}

function encodeScopedUid(mailbox: string, uid: string): string {
  return `${mailbox}:${uid}`;
}

function parseScopedUid(entry: string): { mailbox: string; uid: string } | null {
  const sepIdx = entry.lastIndexOf(":");
  if (sepIdx <= 0 || sepIdx === entry.length - 1) return null;
  return {
    mailbox: entry.slice(0, sepIdx),
    uid: entry.slice(sepIdx + 1),
  };
}

function appendDeletedRemoteUid(list: string[], key: string): string[] {
  if (!list.includes(key)) {
    list.push(key);
    if (list.length > MAX_DELETED_REMOTE_UIDS) {
      return list.slice(-MAX_DELETED_REMOTE_UIDS);
    }
  }
  return list;
}

async function writeUniqueDownloadFile(
  filename: string,
  buffer: Buffer,
  targetDir: string = join(homedir(), "Downloads"),
): Promise<string> {
  const rawName = basename(filename).replace(/[/\\:*?"<>|]/g, "_").trim();
  const safeName = !rawName || rawName === "." || rawName === ".." ? "attachment" : rawName;
  await mkdir(targetDir, { recursive: true });
  const ext = extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;

  for (let i = 0; i < 100; i++) {
    const candidate = join(targetDir, i === 0 ? safeName : `${stem} (${i})${ext}`);
    try {
      await writeFile(candidate, buffer, { flag: "wx" });
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const fallback = join(targetDir, `${stem}-${Date.now()}-${randomUUID().slice(0, 6)}${ext}`);
    try {
      await writeFile(fallback, buffer, { flag: "wx" });
      return fallback;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }

  throw new Error("Failed to save attachment to a unique path");
}

export interface ImapOperations {
  testImapConnection: typeof testImapConnection;
  listImapMailboxes: typeof listImapMailboxes;
  syncImapAccount: typeof syncImapAccount;
  fetchImapRawMessage: typeof fetchImapRawMessage;
  updateImapFlags: typeof updateImapFlags;
  updateImapFlagsBatch: typeof updateImapFlagsBatch;
  moveImapMessage: typeof moveImapMessage;
  moveImapMessagesBatch: typeof moveImapMessagesBatch;
  appendImapDraft: typeof appendImapDraft;
  deleteImapMessagesBatch: typeof deleteImapMessagesBatch;
  deleteImapMessagePermanently: typeof deleteImapMessagePermanently;
  emptyImapTrashMailbox: typeof emptyImapTrashMailbox;
  emptyImapSpamMailbox: typeof emptyImapSpamMailbox;
}

const DEFAULT_IMAP_OPERATIONS: ImapOperations = {
  testImapConnection,
  listImapMailboxes,
  syncImapAccount,
  fetchImapRawMessage,
  updateImapFlags,
  updateImapFlagsBatch,
  moveImapMessage,
  moveImapMessagesBatch,
  appendImapDraft,
  deleteImapMessagesBatch,
  deleteImapMessagePermanently,
  emptyImapTrashMailbox,
  emptyImapSpamMailbox,
};

interface ConfirmedMessageState {
  folder: StoredFolder;
  remoteMailbox?: string;
  remoteUid?: string;
  read: boolean;
  starred: boolean;
}

interface PendingMessageTracker {
  confirmed: ConfirmedMessageState;
  pendingOps: number;
  readRev: number;
  starredRev: number;
  folderRev: number;
  stagedDeleteSummary?: MessageSummary;
  touchedScopedUids: Set<string>;
}

interface QueuedFlagOp {
  kind: "flag";
  items: Array<{
    messageId: string;
    subject: string;
    readRev?: number;
    starredRev?: number;
  }>;
  read?: boolean;
  starred?: boolean;
}

interface QueuedMoveOp {
  kind: "move";
  items: Array<{
    messageId: string;
    subject: string;
    folderRev: number;
    readRev?: number;
    starredRev?: number;
  }>;
  targetFolder: StoredFolder;
  targetMailbox?: string;
  target: ImapMoveTarget;
  read?: boolean;
  starred?: boolean;
}

interface QueuedDeleteOp {
  kind: "delete";
  items: Array<{
    messageId: string;
    subject: string;
    folderRev: number;
  }>;
}

interface QueuedEmptyFolderOp {
  kind: "emptyFolder";
  folder: "trash" | "spam";
  stagedIds: string[];
}

type QueuedRemoteOp = QueuedFlagOp | QueuedMoveOp | QueuedDeleteOp | QueuedEmptyFolderOp;

interface AccountRemoteQueue {
  queue: QueuedRemoteOp[];
  running: boolean;
  cancelled: boolean;
  idleWaiters: Set<() => void>;
  trackers: Map<string, PendingMessageTracker>;
  systemMailboxes?: ImapSystemMailboxMap;
  activeSyncRuns: number;
  activeSyncDirtyIds: Set<string>;
  activeSyncDirtyScopedUids: Set<string>;
}

function toImapConfig(account: DecryptedAccount): ImapConfig {
  return {
    host: account.receiveHost,
    port: account.receivePort,
    security: account.receiveSecurity,
    username: account.username,
    password: account.password,
  };
}

function emptySystemMailboxes(): ImapSystemMailboxMap {
  return {
    sent: null,
    drafts: null,
    archive: null,
    spam: null,
    trash: null,
  };
}

export class EmailService {
  readonly storage: EmailStorage;
  private readonly notifications?: PluginNotifications;
  private readonly imapOps: ImapOperations;
  private readonly customImapOps: Partial<ImapOperations>;
  private readonly listeners = new Set<EventListener>();
  private readonly domainListeners = new Set<DomainEventListener>();
  private readonly syncingPromises = new Map<
    string,
    Promise<{ newCount: number; immediateNewCount: number; error?: string; deleted?: boolean }>
  >();
  private receiveAutomationCoordinator: ReceiveAutomationCoordinator | null = null;
  private readonly pendingImapMovesByAccount = new Map<string, Set<Promise<void>>>();
  private readonly pendingImapMovesByMessage = new Map<string, Set<Promise<void>>>();
  private readonly pendingMessageUpdates = new Map<string, Promise<void>>();
  private readonly accountQueues = new Map<string, AccountRemoteQueue>();
  private readonly pollIntervalUnitMs: number;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private syncIntervalMinutes = 5;
  private notifyNewMail = true;
  private disposed = false;

  constructor(options?: {
    dataDir?: string;
    notifications?: PluginNotifications;
    pollIntervalUnitMs?: number;
    imapOps?: Partial<ImapOperations>;
  }) {
    this.storage = new EmailStorage(options?.dataDir);
    this.notifications = options?.notifications;
    this.customImapOps = options?.imapOps ?? {};
    this.imapOps = {
      ...DEFAULT_IMAP_OPERATIONS,
      ...options?.imapOps,
    };
    this.pollIntervalUnitMs =
      typeof options?.pollIntervalUnitMs === "number" &&
      Number.isFinite(options.pollIntervalUnitMs) &&
      options.pollIntervalUnitMs > 0
        ? options.pollIntervalUnitMs
        : 60_000;
  }

  private getOrCreateAccountQueue(accountId: string): AccountRemoteQueue {
    let q = this.accountQueues.get(accountId);
    if (!q) {
      q = {
        queue: [],
        running: false,
        cancelled: false,
        idleWaiters: new Set(),
        trackers: new Map(),
        activeSyncRuns: 0,
        activeSyncDirtyIds: new Set(),
        activeSyncDirtyScopedUids: new Set(),
      };
      this.accountQueues.set(accountId, q);
    }
    return q;
  }

  private isQueueCancelled(accountId: string, q: AccountRemoteQueue): boolean {
    return this.disposed || q.cancelled || this.accountQueues.get(accountId) !== q;
  }

  private ensureMessageTracker(
    q: AccountRemoteQueue,
    msg: Pick<MessageSummary, "id" | "folder" | "remoteMailbox" | "remoteUid" | "read" | "starred">,
  ): PendingMessageTracker {
    let tracker = q.trackers.get(msg.id);
    if (!tracker) {
      const touched = new Set<string>();
      if (msg.remoteMailbox && msg.remoteUid) {
        touched.add(encodeScopedUid(msg.remoteMailbox, msg.remoteUid));
      }
      tracker = {
        confirmed: {
          folder: msg.folder,
          remoteMailbox: msg.remoteMailbox,
          remoteUid: msg.remoteUid,
          read: msg.read,
          starred: msg.starred,
        },
        pendingOps: 0,
        readRev: 0,
        starredRev: 0,
        folderRev: 0,
        touchedScopedUids: touched,
      };
      q.trackers.set(msg.id, tracker);
    }
    return tracker;
  }

  private markActiveSyncDirty(
    q: AccountRemoteQueue,
    messageId: string,
    tracker: PendingMessageTracker,
  ): void {
    if (q.activeSyncRuns <= 0) return;
    q.activeSyncDirtyIds.add(messageId);
    for (const scoped of tracker.touchedScopedUids) {
      q.activeSyncDirtyScopedUids.add(scoped);
    }
    if (tracker.confirmed.remoteMailbox && tracker.confirmed.remoteUid) {
      q.activeSyncDirtyScopedUids.add(
        encodeScopedUid(tracker.confirmed.remoteMailbox, tracker.confirmed.remoteUid),
      );
    }
  }

  private releaseTrackerOp(q: AccountRemoteQueue, messageId: string): void {
    const tracker = q.trackers.get(messageId);
    if (!tracker) return;
    tracker.pendingOps = Math.max(0, tracker.pendingOps - 1);
    if (tracker.pendingOps === 0 && !tracker.stagedDeleteSummary) {
      q.trackers.delete(messageId);
    }
  }

  private resolveIdleWaiters(q: AccountRemoteQueue, force = false): void {
    if (!force && !q.cancelled && (q.running || q.queue.length > 0)) return;
    const waiters = Array.from(q.idleWaiters);
    q.idleWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  async waitForPendingRemoteOps(accountId?: string): Promise<void> {
    if (accountId !== undefined) {
      await this.waitForPendingImapMoves(accountId);
      return;
    }
    while (true) {
      const activeAccountIds = new Set<string>([
        ...this.pendingImapMovesByAccount.keys(),
        ...Array.from(this.accountQueues.entries())
          .filter(([, q]) => !q.cancelled && (q.running || q.queue.length > 0))
          .map(([id]) => id),
      ]);
      if (activeAccountIds.size === 0) return;
      await Promise.all(Array.from(activeAccountIds).map((id) => this.waitForPendingImapMoves(id)));
    }
  }

  private async runImapFlagsBatch(
    config: ImapConfig,
    mailbox: string,
    uids: readonly string[],
    patch: { read?: boolean; starred?: boolean },
  ): Promise<void> {
    if (uids.length === 0) return;
    if (this.customImapOps.updateImapFlagsBatch) {
      await this.customImapOps.updateImapFlagsBatch(config, mailbox, uids, patch);
      return;
    }
    if (this.customImapOps.updateImapFlags) {
      for (const uid of uids) {
        await this.customImapOps.updateImapFlags(config, mailbox, uid, patch);
      }
      return;
    }
    await this.imapOps.updateImapFlagsBatch(config, mailbox, uids, patch);
  }

  private async runImapMoveBatch(
    config: ImapConfig,
    fromMailbox: string,
    uids: readonly string[],
    target: ImapMoveTarget,
    options?: { cachedTargetPath?: string },
  ): Promise<ImapBatchMoveResult | null> {
    if (uids.length === 0) return null;
    if (this.customImapOps.moveImapMessagesBatch) {
      return this.customImapOps.moveImapMessagesBatch(config, fromMailbox, uids, target, options);
    }
    if (this.customImapOps.moveImapMessage) {
      let resolvedMailbox: string | null = null;
      const uidMap = new Map<string, string>();
      for (const uid of uids) {
        const res = await this.customImapOps.moveImapMessage(
          config,
          fromMailbox,
          uid,
          target,
          options,
        );
        if (!res) {
          return null;
        }
        resolvedMailbox = res.mailbox;
        if (res.newUid) {
          uidMap.set(uid, res.newUid);
        }
      }
      return resolvedMailbox ? { mailbox: resolvedMailbox, uidMap } : null;
    }
    return this.imapOps.moveImapMessagesBatch(config, fromMailbox, uids, target, options);
  }

  private async runImapDeleteBatch(
    config: ImapConfig,
    mailbox: string,
    uids: readonly string[],
  ): Promise<void> {
    if (uids.length === 0) return;
    if (
      uids.length === 1 &&
      !this.customImapOps.deleteImapMessagesBatch &&
      this.customImapOps.deleteImapMessagePermanently
    ) {
      await this.customImapOps.deleteImapMessagePermanently(config, mailbox, uids[0]);
      return;
    }
    await this.imapOps.deleteImapMessagesBatch(config, mailbox, uids);
  }

  private enqueueAccountRemoteOp(accountId: string, op: QueuedRemoteOp): void {
    const q = this.getOrCreateAccountQueue(accountId);
    q.queue.push(op);
    if (!q.running && !q.cancelled && !this.disposed) {
      void this.processAccountQueue(accountId);
    }
  }

  private dequeueCoalescedOp(q: AccountRemoteQueue): QueuedRemoteOp | undefined {
    const head = q.queue.shift();
    if (!head || head.kind === "emptyFolder") {
      return head;
    }

    if (head.kind === "flag") {
      const seenIds = new Set(head.items.map((item) => item.messageId));
      while (q.queue.length > 0) {
        const next = q.queue[0];
        if (
          next.kind !== "flag" ||
          next.read !== head.read ||
          next.starred !== head.starred ||
          next.items.some((item) => seenIds.has(item.messageId))
        ) {
          break;
        }
        q.queue.shift();
        for (const item of next.items) {
          seenIds.add(item.messageId);
          head.items.push(item);
        }
      }
      return head;
    }

    if (head.kind === "move") {
      const seenIds = new Set(head.items.map((item) => item.messageId));
      while (q.queue.length > 0) {
        const next = q.queue[0];
        if (
          next.kind !== "move" ||
          next.targetFolder !== head.targetFolder ||
          next.targetMailbox !== head.targetMailbox ||
          next.read !== head.read ||
          next.starred !== head.starred ||
          next.items.some((item) => seenIds.has(item.messageId))
        ) {
          break;
        }
        q.queue.shift();
        for (const item of next.items) {
          seenIds.add(item.messageId);
          head.items.push(item);
        }
      }
      return head;
    }

    // head.kind === "delete"
    const seenIds = new Set(head.items.map((item) => item.messageId));
    while (q.queue.length > 0) {
      const next = q.queue[0];
      if (next.kind !== "delete" || next.items.some((item) => seenIds.has(item.messageId))) {
        break;
      }
      q.queue.shift();
      for (const item of next.items) {
        seenIds.add(item.messageId);
        head.items.push(item);
      }
    }
    return head;
  }

  private async emitRemoteOpFailed(input: {
    accountId: string;
    op: RemoteOpKind;
    subject?: string;
    affectedCount?: number;
    targetFolder?: StoredFolder;
    targetMailbox?: string;
    error: string;
  }): Promise<void> {
    if (this.disposed) return;
    const accountExists = (await this.storage.listStoredAccounts()).some(
      (a) => a.id === input.accountId,
    );
    if (!accountExists || this.disposed) return;
    const { counts } = await this.computeEffectiveCountsAndAccounts();
    if (this.disposed) return;
    this.emit({
      type: "remoteOpFailed",
      accountId: input.accountId,
      unreadCount: counts.inboxUnread,
      op: input.op,
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.affectedCount !== undefined ? { affectedCount: input.affectedCount } : {}),
      ...(input.targetFolder !== undefined ? { targetFolder: input.targetFolder } : {}),
      ...(input.targetMailbox !== undefined ? { targetMailbox: input.targetMailbox } : {}),
      error: input.error,
    });
    this.emit({
      type: "updated",
      accountId: input.accountId,
      unreadCount: counts.inboxUnread,
    });
  }

  private async processAccountQueue(accountId: string): Promise<void> {
    const q = this.accountQueues.get(accountId);
    if (!q || q.running || q.cancelled) return;
    q.running = true;
    try {
      while (!this.disposed && !q.cancelled && q.queue.length > 0) {
        const op = this.dequeueCoalescedOp(q);
        if (!op) break;
        const account = await this.storage.getDecryptedAccount(accountId);
        if (this.isQueueCancelled(accountId, q)) {
          break;
        }
        if (!account || account.receiveProtocol !== "imap") {
          this.discardQueuedOpTrackers(q, op);
          continue;
        }
        try {
          if (op.kind === "flag") {
            await this.executeQueuedFlagOp(account, q, op);
          } else if (op.kind === "move") {
            await this.executeQueuedMoveOp(account, q, op);
          } else if (op.kind === "delete") {
            await this.executeQueuedDeleteOp(account, q, op);
          } else {
            await this.executeQueuedEmptyFolderOp(account, q, op);
          }
        } catch {
          // Individual op handlers already perform rollback and emit remoteOpFailed.
        }
      }
    } finally {
      q.running = false;
      this.resolveIdleWaiters(q);
    }
  }

  private discardQueuedOpTrackers(q: AccountRemoteQueue, op: QueuedRemoteOp): void {
    if (op.kind === "emptyFolder") {
      for (const id of op.stagedIds) {
        const tracker = q.trackers.get(id);
        if (tracker) {
          tracker.stagedDeleteSummary = undefined;
          this.releaseTrackerOp(q, id);
        }
      }
      return;
    }
    for (const item of op.items) {
      const tracker = q.trackers.get(item.messageId);
      if (tracker && op.kind === "delete") {
        tracker.stagedDeleteSummary = undefined;
      }
      this.releaseTrackerOp(q, item.messageId);
    }
  }

  private async executeQueuedFlagOp(
    account: DecryptedAccount,
    q: AccountRemoteQueue,
    op: QueuedFlagOp,
  ): Promise<void> {
    if (this.isQueueCancelled(account.id, q)) return;
    const imapConfig = toImapConfig(account);
    const byMailbox = new Map<
      string,
      Array<{
        item: QueuedFlagOp["items"][number];
        tracker: PendingMessageTracker;
        uid: string;
      }>
    >();
    const missingUidEntries: Array<{
      item: QueuedFlagOp["items"][number];
      tracker: PendingMessageTracker;
    }> = [];

    for (const item of op.items) {
      const tracker = q.trackers.get(item.messageId);
      if (!tracker) continue;
      if (item.messageId.startsWith("pop3:")) {
        this.releaseTrackerOp(q, item.messageId);
        continue;
      }
      const mailbox = tracker.confirmed.remoteMailbox;
      const uid = tracker.confirmed.remoteUid;
      if (!mailbox || !uid) {
        missingUidEntries.push({ item, tracker });
        continue;
      }
      let group = byMailbox.get(mailbox);
      if (!group) {
        group = [];
        byMailbox.set(mailbox, group);
      }
      group.push({ item, tracker, uid });
    }

    if (missingUidEntries.length > 0) {
      if (this.isQueueCancelled(account.id, q)) return;
      const missingErr = "Message remote UID is pending server sync; try again after syncing";
      await this.storage.mutateAccountIndex(account.id, (idx) => {
        for (const { item, tracker } of missingUidEntries) {
          const rollbackRead = op.read !== undefined && item.readRev === tracker.readRev;
          const rollbackStarred =
            op.starred !== undefined && item.starredRev === tracker.starredRev;
          if (!rollbackRead && !rollbackStarred) continue;

          const stored = idx.messages.find((m) => m.id === item.messageId);
          if (stored) {
            if (rollbackRead) stored.read = tracker.confirmed.read;
            if (rollbackStarred) stored.starred = tracker.confirmed.starred;
          }
          if (tracker.stagedDeleteSummary) {
            if (rollbackRead) tracker.stagedDeleteSummary.read = tracker.confirmed.read;
            if (rollbackStarred) tracker.stagedDeleteSummary.starred = tracker.confirmed.starred;
          }
        }
      });
      for (const { item } of missingUidEntries) {
        this.releaseTrackerOp(q, item.messageId);
      }
      if (this.isQueueCancelled(account.id, q)) return;
      await this.emitRemoteOpFailed({
        accountId: account.id,
        op: "flag",
        subject: missingUidEntries[0].item.subject,
        affectedCount: missingUidEntries.length,
        error: missingErr,
      });
    }

    for (const [mailbox, group] of byMailbox) {
      if (this.isQueueCancelled(account.id, q)) return;
      const uids = group.map((entry) => entry.uid);
      try {
        await this.runImapFlagsBatch(imapConfig, mailbox, uids, {
          read: op.read,
          starred: op.starred,
        });
        if (this.isQueueCancelled(account.id, q)) return;
        for (const entry of group) {
          if (op.read !== undefined) entry.tracker.confirmed.read = op.read;
          if (op.starred !== undefined) entry.tracker.confirmed.starred = op.starred;
          this.releaseTrackerOp(q, entry.item.messageId);
        }
      } catch (err) {
        if (this.isQueueCancelled(account.id, q)) return;
        const msg = errorMessage(err);
        await this.storage.mutateAccountIndex(account.id, (idx) => {
          for (const entry of group) {
            const { item, tracker } = entry;
            const rollbackRead = op.read !== undefined && item.readRev === tracker.readRev;
            const rollbackStarred =
              op.starred !== undefined && item.starredRev === tracker.starredRev;
            if (!rollbackRead && !rollbackStarred) continue;

            const stored = idx.messages.find((m) => m.id === item.messageId);
            if (stored) {
              if (rollbackRead) stored.read = tracker.confirmed.read;
              if (rollbackStarred) stored.starred = tracker.confirmed.starred;
            }
            if (tracker.stagedDeleteSummary) {
              if (rollbackRead) tracker.stagedDeleteSummary.read = tracker.confirmed.read;
              if (rollbackStarred) tracker.stagedDeleteSummary.starred = tracker.confirmed.starred;
            }
          }
        });
        for (const entry of group) {
          this.releaseTrackerOp(q, entry.item.messageId);
        }
        if (this.isQueueCancelled(account.id, q)) return;
        await this.emitRemoteOpFailed({
          accountId: account.id,
          op: "flag",
          subject: group[0].item.subject,
          affectedCount: group.length,
          error: msg,
        });
      }
    }
  }

  private async executeQueuedMoveOp(
    account: DecryptedAccount,
    q: AccountRemoteQueue,
    op: QueuedMoveOp,
  ): Promise<void> {
    if (this.isQueueCancelled(account.id, q)) return;
    const imapConfig = toImapConfig(account);
    const byMailbox = new Map<
      string,
      Array<{
        item: QueuedMoveOp["items"][number];
        tracker: PendingMessageTracker;
        uid: string;
      }>
    >();
    const missingUidEntries: Array<{
      item: QueuedMoveOp["items"][number];
      tracker: PendingMessageTracker;
    }> = [];

    for (const item of op.items) {
      const tracker = q.trackers.get(item.messageId);
      if (!tracker) continue;
      const mailbox = tracker.confirmed.remoteMailbox;
      const uid = tracker.confirmed.remoteUid;
      if (!mailbox || !uid || item.messageId.startsWith("pop3:")) {
        missingUidEntries.push({ item, tracker });
        continue;
      }
      let group = byMailbox.get(mailbox);
      if (!group) {
        group = [];
        byMailbox.set(mailbox, group);
      }
      group.push({ item, tracker, uid });
    }

    if (missingUidEntries.length > 0) {
      if (this.isQueueCancelled(account.id, q)) return;
      const missingErr = "Message remote UID is pending server sync; try again after syncing";
      await this.storage.mutateAccountIndex(account.id, (idx) => {
        for (const { item, tracker } of missingUidEntries) {
          const stored = idx.messages.find((m) => m.id === item.messageId);
          if (stored) {
            if (item.folderRev === tracker.folderRev) {
              stored.folder = tracker.confirmed.folder;
              stored.remoteMailbox = tracker.confirmed.remoteMailbox;
              stored.remoteUid = tracker.confirmed.remoteUid;
            }
            if (op.read !== undefined && item.readRev === tracker.readRev) {
              stored.read = tracker.confirmed.read;
            }
            if (op.starred !== undefined && item.starredRev === tracker.starredRev) {
              stored.starred = tracker.confirmed.starred;
            }
          }
        }
      });
      for (const { item } of missingUidEntries) {
        this.releaseTrackerOp(q, item.messageId);
      }
      if (this.isQueueCancelled(account.id, q)) return;
      await this.emitRemoteOpFailed({
        accountId: account.id,
        op: "move",
        subject: missingUidEntries[0].item.subject,
        affectedCount: missingUidEntries.length,
        targetFolder: op.targetFolder,
        targetMailbox: op.targetMailbox,
        error: missingErr,
      });
    }

    for (const [sourceMailbox, group] of byMailbox) {
      if (this.isQueueCancelled(account.id, q)) return;
      const uids = group.map((entry) => entry.uid);
      const cachedTargetPath =
        typeof op.target === "string" && op.target !== "inbox"
          ? (q.systemMailboxes?.[op.target] ?? undefined)
          : undefined;
      try {
        if (op.read !== undefined || op.starred !== undefined) {
          await this.runImapFlagsBatch(imapConfig, sourceMailbox, uids, {
            read: op.read,
            starred: op.starred,
          }).catch(() => {});
          if (this.isQueueCancelled(account.id, q)) return;
        }

        const res = await this.runImapMoveBatch(
          imapConfig,
          sourceMailbox,
          uids,
          op.target,
          cachedTargetPath ? { cachedTargetPath } : undefined,
        );
        if (this.isQueueCancelled(account.id, q)) return;
        if (!res) {
          if (op.targetFolder === "custom" && op.targetMailbox) {
            throw new Error(`Failed to move message to "${op.targetMailbox}" on IMAP server`);
          }
          if (op.targetFolder === "archive" || op.targetFolder === "spam" || op.targetFolder === "trash") {
            throw new Error(
              `Remote ${op.targetFolder} mailbox is not available on this IMAP server`,
            );
          }
          throw new Error(`Failed to move message to ${op.targetFolder} on IMAP server`);
        }

        if (typeof op.target === "string" && op.target !== "inbox" && res.mailbox) {
          q.systemMailboxes = {
            ...(q.systemMailboxes ?? emptySystemMailboxes()),
            [op.target]: res.mailbox,
          };
        }

        await this.storage.mutateAccountIndex(account.id, (idx) => {
          for (const { item, tracker, uid: oldUid } of group) {
            const newUid = res.uidMap.get(oldUid);
            tracker.confirmed.folder = op.targetFolder;
            if (op.read !== undefined) tracker.confirmed.read = op.read;
            if (op.starred !== undefined) tracker.confirmed.starred = op.starred;

            if (newUid) {
              tracker.confirmed.remoteMailbox = res.mailbox;
              tracker.confirmed.remoteUid = newUid;
              const newScoped = encodeScopedUid(res.mailbox, newUid);
              tracker.touchedScopedUids.add(newScoped);
              if (q.activeSyncRuns > 0) {
                q.activeSyncDirtyScopedUids.add(newScoped);
              }
            } else if (op.targetFolder === "custom") {
              tracker.confirmed.remoteMailbox = res.mailbox;
              tracker.confirmed.remoteUid = undefined;
            } else {
              tracker.confirmed.remoteMailbox = undefined;
              tracker.confirmed.remoteUid = undefined;
            }

            if (res.mailbox !== sourceMailbox || newUid !== oldUid) {
              idx.deletedRemoteUids = appendDeletedRemoteUid(
                idx.deletedRemoteUids,
                encodeScopedUid(sourceMailbox, oldUid),
              );
            }

            const stored = idx.messages.find((m) => m.id === item.messageId);
            if (stored) {
              if (tracker.folderRev === item.folderRev) {
                stored.remoteMailbox = tracker.confirmed.remoteMailbox;
                stored.remoteUid = tracker.confirmed.remoteUid;
              } else if (stored.folder !== "custom") {
                stored.remoteMailbox = tracker.confirmed.remoteMailbox;
                stored.remoteUid = tracker.confirmed.remoteUid;
              }
            }
            if (tracker.stagedDeleteSummary) {
              tracker.stagedDeleteSummary.folder = tracker.confirmed.folder;
              tracker.stagedDeleteSummary.remoteMailbox = tracker.confirmed.remoteMailbox;
              tracker.stagedDeleteSummary.remoteUid = tracker.confirmed.remoteUid;
            }
          }
        });

        for (const entry of group) {
          this.releaseTrackerOp(q, entry.item.messageId);
        }
      } catch (err) {
        if (this.isQueueCancelled(account.id, q)) return;
        if (cachedTargetPath && typeof op.target === "string" && op.target !== "inbox" && q.systemMailboxes) {
          q.systemMailboxes[op.target] = null;
        }
        const msg = errorMessage(err);
        await this.storage.mutateAccountIndex(account.id, (idx) => {
          for (const { item, tracker } of group) {
            const stored = idx.messages.find((m) => m.id === item.messageId);
            if (stored) {
              if (item.folderRev === tracker.folderRev) {
                stored.folder = tracker.confirmed.folder;
                stored.remoteMailbox = tracker.confirmed.remoteMailbox;
                stored.remoteUid = tracker.confirmed.remoteUid;
              }
              if (op.read !== undefined && item.readRev === tracker.readRev) {
                stored.read = tracker.confirmed.read;
              }
              if (op.starred !== undefined && item.starredRev === tracker.starredRev) {
                stored.starred = tracker.confirmed.starred;
              }
            }
          }
        });
        for (const entry of group) {
          this.releaseTrackerOp(q, entry.item.messageId);
        }
        if (this.isQueueCancelled(account.id, q)) return;
        await this.emitRemoteOpFailed({
          accountId: account.id,
          op: "move",
          subject: group[0].item.subject,
          affectedCount: group.length,
          targetFolder: op.targetFolder,
          targetMailbox: op.targetMailbox,
          error: msg,
        });
      }
    }
  }

  private async executeQueuedDeleteOp(
    account: DecryptedAccount,
    q: AccountRemoteQueue,
    op: QueuedDeleteOp,
  ): Promise<void> {
    if (this.isQueueCancelled(account.id, q)) return;
    const imapConfig = toImapConfig(account);
    const byMailbox = new Map<
      string,
      Array<{
        item: QueuedDeleteOp["items"][number];
        tracker: PendingMessageTracker;
        uid: string;
      }>
    >();
    const missingUidEntries: Array<{
      item: QueuedDeleteOp["items"][number];
      tracker: PendingMessageTracker;
    }> = [];
    const localOnly: Array<{
      item: QueuedDeleteOp["items"][number];
      tracker: PendingMessageTracker;
    }> = [];

    for (const item of op.items) {
      const tracker = q.trackers.get(item.messageId);
      if (!tracker) continue;
      if (item.messageId.startsWith("pop3:")) {
        localOnly.push({ item, tracker });
        continue;
      }
      const mailbox = tracker.confirmed.remoteMailbox;
      const uid = tracker.confirmed.remoteUid;
      if (!mailbox || !uid) {
        missingUidEntries.push({ item, tracker });
        continue;
      }
      let group = byMailbox.get(mailbox);
      if (!group) {
        group = [];
        byMailbox.set(mailbox, group);
      }
      group.push({ item, tracker, uid });
    }

    if (missingUidEntries.length > 0) {
      if (this.isQueueCancelled(account.id, q)) return;
      const missingErr = "Message remote UID is pending server sync; try again after syncing";
      await this.storage.mutateAccountIndex(account.id, (idx) => {
        const existingIds = new Set(idx.messages.map((m) => m.id));
        for (const { item, tracker } of missingUidEntries) {
          if (!tracker.stagedDeleteSummary || existingIds.has(item.messageId)) continue;
          idx.messages.push({
            ...tracker.stagedDeleteSummary,
            folder: tracker.confirmed.folder,
            remoteMailbox: tracker.confirmed.remoteMailbox,
            remoteUid: tracker.confirmed.remoteUid,
            read: tracker.confirmed.read,
            starred: tracker.confirmed.starred,
          });
          existingIds.add(item.messageId);
        }
      });
      for (const { item, tracker } of missingUidEntries) {
        tracker.stagedDeleteSummary = undefined;
        this.releaseTrackerOp(q, item.messageId);
      }
      if (this.isQueueCancelled(account.id, q)) return;
      await this.emitRemoteOpFailed({
        accountId: account.id,
        op: "delete",
        subject: missingUidEntries[0].item.subject,
        affectedCount: missingUidEntries.length,
        error: missingErr,
      });
    }

    for (const { item, tracker } of localOnly) {
      if (this.isQueueCancelled(account.id, q)) return;
      if (tracker.confirmed.remoteUid && item.messageId.startsWith("pop3:")) {
        const popUid = tracker.confirmed.remoteUid;
        await this.storage.mutateAccountIndex(account.id, (idx) => {
          idx.deletedRemoteUids = appendDeletedRemoteUid(idx.deletedRemoteUids, popUid);
        });
      }
      if (this.isQueueCancelled(account.id, q)) return;
      await this.storage.removeMessageArtifacts(account.id, item.messageId);
      tracker.stagedDeleteSummary = undefined;
      this.releaseTrackerOp(q, item.messageId);
    }

    for (const [mailbox, group] of byMailbox) {
      if (this.isQueueCancelled(account.id, q)) return;
      const uids = group.map((entry) => entry.uid);
      try {
        await this.runImapDeleteBatch(imapConfig, mailbox, uids);
        if (this.isQueueCancelled(account.id, q)) return;
        await this.storage.mutateAccountIndex(account.id, (idx) => {
          for (const { uid } of group) {
            idx.deletedRemoteUids = appendDeletedRemoteUid(
              idx.deletedRemoteUids,
              encodeScopedUid(mailbox, uid),
            );
          }
        });
        for (const { item, tracker } of group) {
          if (this.isQueueCancelled(account.id, q)) return;
          await this.storage.removeMessageArtifacts(account.id, item.messageId);
          tracker.stagedDeleteSummary = undefined;
          this.releaseTrackerOp(q, item.messageId);
        }
      } catch (err) {
        if (this.isQueueCancelled(account.id, q)) return;
        const msg = errorMessage(err);
        await this.storage.mutateAccountIndex(account.id, (idx) => {
          const existingIds = new Set(idx.messages.map((m) => m.id));
          for (const { item, tracker } of group) {
            if (!tracker.stagedDeleteSummary || existingIds.has(item.messageId)) continue;
            idx.messages.push({
              ...tracker.stagedDeleteSummary,
              folder: tracker.confirmed.folder,
              remoteMailbox: tracker.confirmed.remoteMailbox,
              remoteUid: tracker.confirmed.remoteUid,
              read: tracker.confirmed.read,
              starred: tracker.confirmed.starred,
            });
            existingIds.add(item.messageId);
          }
        });
        for (const { item, tracker } of group) {
          tracker.stagedDeleteSummary = undefined;
          this.releaseTrackerOp(q, item.messageId);
        }
        if (this.isQueueCancelled(account.id, q)) return;
        await this.emitRemoteOpFailed({
          accountId: account.id,
          op: "delete",
          subject: group[0].item.subject,
          affectedCount: group.length,
          error: msg,
        });
      }
    }
  }

  private async executeQueuedEmptyFolderOp(
    account: DecryptedAccount,
    q: AccountRemoteQueue,
    op: QueuedEmptyFolderOp,
  ): Promise<void> {
    if (this.isQueueCancelled(account.id, q)) return;
    const imapConfig = toImapConfig(account);
    const opKind: RemoteOpKind = op.folder === "trash" ? "emptyTrash" : "emptySpam";
    const cachedTargetPath = q.systemMailboxes?.[op.folder] ?? undefined;

    let remoteResult: { mailbox: string | null; deletedCount: number };
    try {
      remoteResult =
        op.folder === "trash"
          ? await this.imapOps.emptyImapTrashMailbox(
              imapConfig,
              cachedTargetPath ? { cachedTargetPath } : undefined,
            )
          : await this.imapOps.emptyImapSpamMailbox(
              imapConfig,
              cachedTargetPath ? { cachedTargetPath } : undefined,
            );
    } catch (err) {
      if (this.isQueueCancelled(account.id, q)) return;
      if (cachedTargetPath && q.systemMailboxes) {
        q.systemMailboxes[op.folder] = null;
      }
      const msg = errorMessage(err);
      await this.storage.mutateAccountIndex(account.id, (idx) => {
        const existingIds = new Set(idx.messages.map((m) => m.id));
        for (const id of op.stagedIds) {
          const tracker = q.trackers.get(id);
          if (!tracker?.stagedDeleteSummary || existingIds.has(id)) continue;
          idx.messages.push({
            ...tracker.stagedDeleteSummary,
            folder: tracker.confirmed.folder,
            remoteMailbox: tracker.confirmed.remoteMailbox,
            remoteUid: tracker.confirmed.remoteUid,
            read: tracker.confirmed.read,
            starred: tracker.confirmed.starred,
          });
          existingIds.add(id);
        }
      });
      for (const id of op.stagedIds) {
        const tracker = q.trackers.get(id);
        if (tracker) {
          tracker.stagedDeleteSummary = undefined;
          this.releaseTrackerOp(q, id);
        }
      }
      if (this.isQueueCancelled(account.id, q)) return;
      await this.emitRemoteOpFailed({
        accountId: account.id,
        op: opKind,
        affectedCount: op.stagedIds.length,
        error: msg,
      });
      return;
    }

    if (this.isQueueCancelled(account.id, q)) return;

    if (remoteResult.mailbox) {
      q.systemMailboxes = {
        ...(q.systemMailboxes ?? emptySystemMailboxes()),
        [op.folder]: remoteResult.mailbox,
      };
    }

    const inTargetIds: string[] = [];
    const unconfirmedWrongFolderIds: string[] = [];
    const nonTargetByMailbox = new Map<string, Array<{ id: string; uid: string }>>();
    for (const id of op.stagedIds) {
      const tracker = q.trackers.get(id);
      if (!tracker) continue;
      if (tracker.confirmed.folder !== op.folder) {
        unconfirmedWrongFolderIds.push(id);
        continue;
      }
      const mailbox = tracker.confirmed.remoteMailbox;
      const uid = tracker.confirmed.remoteUid;
      if (
        !mailbox ||
        !uid ||
        id.startsWith("pop3:") ||
        (remoteResult.mailbox && mailbox === remoteResult.mailbox)
      ) {
        inTargetIds.push(id);
      } else {
        let list = nonTargetByMailbox.get(mailbox);
        if (!list) {
          list = [];
          nonTargetByMailbox.set(mailbox, list);
        }
        list.push({ id, uid });
      }
    }

    const succeededOther: Array<{ id: string; mailbox: string; uid: string }> = [];
    const failedOtherIds: string[] = [];
    let firstOtherError: string | null = null;

    for (const [mailbox, entries] of nonTargetByMailbox) {
      if (this.isQueueCancelled(account.id, q)) return;
      try {
        await this.runImapDeleteBatch(
          imapConfig,
          mailbox,
          entries.map((e) => e.uid),
        );
        if (this.isQueueCancelled(account.id, q)) return;
        for (const e of entries) {
          succeededOther.push({ id: e.id, mailbox, uid: e.uid });
        }
      } catch (err) {
        if (this.isQueueCancelled(account.id, q)) return;
        if (!firstOtherError) firstOtherError = errorMessage(err);
        for (const e of entries) {
          failedOtherIds.push(e.id);
        }
      }
    }

    if (this.isQueueCancelled(account.id, q)) return;

    const finalizedIds = [...inTargetIds, ...succeededOther.map((e) => e.id)];
    const restoreIds = [...failedOtherIds, ...unconfirmedWrongFolderIds];

    await this.storage.mutateAccountIndex(account.id, (idx) => {
      if (remoteResult.mailbox) {
        const emptiedMailbox = remoteResult.mailbox;
        idx.deletedRemoteUids = idx.deletedRemoteUids.filter((entry) => {
          const parsed = parseScopedUid(entry);
          return !(parsed && parsed.mailbox === emptiedMailbox);
        });
      }
      for (const item of succeededOther) {
        idx.deletedRemoteUids = appendDeletedRemoteUid(
          idx.deletedRemoteUids,
          encodeScopedUid(item.mailbox, item.uid),
        );
      }
      for (const id of inTargetIds) {
        const tracker = q.trackers.get(id);
        if (tracker?.confirmed.remoteUid && id.startsWith("pop3:")) {
          idx.deletedRemoteUids = appendDeletedRemoteUid(
            idx.deletedRemoteUids,
            tracker.confirmed.remoteUid,
          );
        }
      }
      if (restoreIds.length > 0) {
        const existingIds = new Set(idx.messages.map((m) => m.id));
        for (const id of restoreIds) {
          const tracker = q.trackers.get(id);
          if (!tracker?.stagedDeleteSummary || existingIds.has(id)) continue;
          idx.messages.push({
            ...tracker.stagedDeleteSummary,
            folder: tracker.confirmed.folder,
            remoteMailbox: tracker.confirmed.remoteMailbox,
            remoteUid: tracker.confirmed.remoteUid,
            read: tracker.confirmed.read,
            starred: tracker.confirmed.starred,
          });
          existingIds.add(id);
        }
      }
    });

    for (const id of finalizedIds) {
      if (this.isQueueCancelled(account.id, q)) return;
      await this.storage.removeMessageArtifacts(account.id, id);
    }
    for (const id of op.stagedIds) {
      const tracker = q.trackers.get(id);
      if (tracker) {
        tracker.stagedDeleteSummary = undefined;
        this.releaseTrackerOp(q, id);
      }
    }

    if (this.isQueueCancelled(account.id, q)) return;

    if (failedOtherIds.length > 0 && firstOtherError) {
      await this.emitRemoteOpFailed({
        accountId: account.id,
        op: opKind,
        affectedCount: failedOtherIds.length,
        error: firstOtherError,
      });
    } else if (
      unconfirmedWrongFolderIds.length > 0 ||
      (remoteResult.deletedCount > 0 && op.stagedIds.length === 0)
    ) {
      const { counts } = await this.computeEffectiveCountsAndAccounts();
      if (this.isQueueCancelled(account.id, q)) return;
      this.emit({
        type: "updated",
        accountId: account.id,
        unreadCount: counts.inboxUnread,
      });
    }
  }

  private trackPendingImapMove(accountId: string, messageId: string, promise: Promise<void>): void {
    let accountSet = this.pendingImapMovesByAccount.get(accountId);
    if (!accountSet) {
      accountSet = new Set();
      this.pendingImapMovesByAccount.set(accountId, accountSet);
    }

    const msgKey = `${accountId}\0${messageId}`;
    let msgSet = this.pendingImapMovesByMessage.get(msgKey);
    if (!msgSet) {
      msgSet = new Set();
      this.pendingImapMovesByMessage.set(msgKey, msgSet);
    }

    let tracked!: Promise<void>;
    tracked = promise
      .catch(() => {})
      .then(() => {
        accountSet.delete(tracked);
        if (accountSet.size === 0 && this.pendingImapMovesByAccount.get(accountId) === accountSet) {
          this.pendingImapMovesByAccount.delete(accountId);
        }
        msgSet.delete(tracked);
        if (msgSet.size === 0 && this.pendingImapMovesByMessage.get(msgKey) === msgSet) {
          this.pendingImapMovesByMessage.delete(msgKey);
        }
      });

    accountSet.add(tracked);
    msgSet.add(tracked);
  }

  private async waitForPendingImapMoves(accountId: string, messageId?: string): Promise<void> {
    while (true) {
      const set =
        messageId !== undefined
          ? this.pendingImapMovesByMessage.get(`${accountId}\0${messageId}`)
          : this.pendingImapMovesByAccount.get(accountId);
      const q = this.accountQueues.get(accountId);
      const hasQueuedWork = Boolean(
        q &&
          !q.cancelled &&
          (q.running || q.queue.length > 0) &&
          (messageId === undefined || q.trackers.has(messageId)),
      );
      if ((!set || set.size === 0) && !hasQueuedWork) return;
      const waits: Promise<unknown>[] = [];
      if (set && set.size > 0) {
        waits.push(...Array.from(set));
      }
      if (hasQueuedWork && q) {
        waits.push(
          new Promise<void>((resolve) => {
            q.idleWaiters.add(resolve);
          }),
        );
      }
      await Promise.allSettled(waits);
    }
  }

  private async waitForNonOptimisticImapMoves(
    accountId: string,
    messageIds: readonly string[],
  ): Promise<void> {
    while (true) {
      const waits: Promise<unknown>[] = [];
      for (const messageId of messageIds) {
        const set = this.pendingImapMovesByMessage.get(`${accountId}\0${messageId}`);
        if (set && set.size > 0) {
          waits.push(...Array.from(set));
        }
      }
      if (waits.length === 0) return;
      await Promise.allSettled(waits);
    }
  }

  private async waitForAccountNonOptimisticUpdates(accountId: string): Promise<void> {
    const prefix = `${accountId}\0`;
    while (true) {
      const waits: Promise<unknown>[] = [];
      const moveSet = this.pendingImapMovesByAccount.get(accountId);
      if (moveSet && moveSet.size > 0) {
        waits.push(...Array.from(moveSet));
      }
      for (const [key, promise] of this.pendingMessageUpdates) {
        if (key.startsWith(prefix)) {
          waits.push(promise);
        }
      }
      if (waits.length === 0) return;
      await Promise.allSettled(waits);
    }
  }

  private async withMessageUpdateLock<T>(
    accountId: string,
    messageId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${accountId}\0${messageId}`;
    const prev = this.pendingMessageUpdates.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.pendingMessageUpdates.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.pendingMessageUpdates.get(key) === chained) {
        this.pendingMessageUpdates.delete(key);
      }
    }
  }

  private async withMessageUpdateLocks<T>(
    accountId: string,
    messageIds: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const sorted = Array.from(new Set(messageIds)).sort();
    if (sorted.length === 0) {
      return fn();
    }
    if (sorted.length === 1) {
      return this.withMessageUpdateLock(accountId, sorted[0], fn);
    }
    const acquired: Array<{ key: string; chained: Promise<void>; release: () => void }> = [];
    try {
      for (const messageId of sorted) {
        const key = `${accountId}\0${messageId}`;
        const prev = this.pendingMessageUpdates.get(key) ?? Promise.resolve();
        let release!: () => void;
        const next = new Promise<void>((resolve) => {
          release = resolve;
        });
        const chained = prev.then(() => next);
        this.pendingMessageUpdates.set(key, chained);
        acquired.push({ key, chained, release });
        await prev;
      }
      return await fn();
    } finally {
      for (let i = acquired.length - 1; i >= 0; i -= 1) {
        const { key, chained, release } = acquired[i];
        release();
        if (this.pendingMessageUpdates.get(key) === chained) {
          this.pendingMessageUpdates.delete(key);
        }
      }
    }
  }

  getConfig(): { syncIntervalMinutes: number; notifyNewMail: boolean; pollingActive: boolean } {
    return {
      syncIntervalMinutes: this.syncIntervalMinutes,
      notifyNewMail: this.notifyNewMail,
      pollingActive: this.syncTimer !== null,
    };
  }

  configure(settings: { syncIntervalMinutes: number; notifyNewMail: boolean }) {
    const nextInterval = Number.isFinite(settings.syncIntervalMinutes)
      ? Math.max(0, Math.min(120, Math.floor(settings.syncIntervalMinutes)))
      : 5;
    const intervalChanged = nextInterval !== this.syncIntervalMinutes;
    this.syncIntervalMinutes = nextInterval;
    this.notifyNewMail = Boolean(settings.notifyNewMail);
    if (intervalChanged || (this.syncIntervalMinutes > 0 && !this.syncTimer)) {
      this.scheduleBackgroundSync();
    }
  }

  private scheduleBackgroundSync() {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.disposed || this.syncIntervalMinutes <= 0) return;

    const intervalMs = Math.max(1, this.syncIntervalMinutes) * this.pollIntervalUnitMs;
    const timer = setInterval(() => {
      void this.syncAccounts({ notify: true }).catch(() => {});
    }, intervalMs);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as NodeJS.Timeout).unref();
    }
    this.syncTimer = timer;
  }

  dispose() {
    this.disposed = true;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    for (const q of this.accountQueues.values()) {
      q.cancelled = true;
      q.queue.length = 0;
      this.resolveIdleWaiters(q, true);
    }
    this.listeners.clear();
    this.domainListeners.clear();
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onDomainEvent(listener: DomainEventListener): () => void {
    this.domainListeners.add(listener);
    return () => {
      this.domainListeners.delete(listener);
    };
  }

  emitTriggersUpdated(): void {
    this.emit({ type: "triggersUpdated" });
  }

  private emit(event: EmailEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore individual subscriber failures
      }
    }
  }

  private emitDomainEvent(event: EmailDomainEvent) {
    if (this.disposed) return;
    for (const listener of this.domainListeners) {
      try {
        listener(event);
      } catch {
        // Ignore individual domain listener failures
      }
    }
  }

  setReceiveAutomationCoordinator(coordinator: ReceiveAutomationCoordinator | null): void {
    this.receiveAutomationCoordinator = coordinator;
  }

  private computeEffectiveCountsAndAccounts() {
    const excludedInboxUnreadKeys = this.receiveAutomationCoordinator?.getPendingTriageKeys();
    return this.storage.computeCountsAndAccounts(
      excludedInboxUnreadKeys && excludedInboxUnreadKeys.size > 0
        ? { excludedInboxUnreadKeys }
        : undefined,
    );
  }

  async emitInboxStateUpdated(options?: {
    accountId?: string;
    isNewMail?: boolean;
  }): Promise<void> {
    if (this.disposed) return;
    const { counts } = await this.computeEffectiveCountsAndAccounts();
    if (this.disposed) return;
    this.emit({
      type: options?.isNewMail ? "newMail" : "updated",
      ...(options?.accountId ? { accountId: options.accountId } : {}),
      unreadCount: counts.inboxUnread,
    });
  }

  async sendNewMailNotification(input: {
    accountId: string;
    accountName: string;
    messages: readonly MessageSummary[];
    actionHintsByMessageId?: ReadonlyMap<string, readonly string[]>;
  }): Promise<void> {
    if (this.disposed || !this.notifyNewMail || !this.notifications || input.messages.length === 0) {
      return;
    }
    const sorted = [...input.messages].sort(
      (a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0),
    );
    const newest = sorted[0];
    const newestHints = input.actionHintsByMessageId?.get(newest.id);
    const hintText = newestHints && newestHints.length > 0 ? newestHints.join("; ") : "";

    let title: string;
    let body: string;
    if (sorted.length === 1) {
      const baseTitle = formatAddressShort(newest.from);
      title = newest.starred && hintText ? `★ ${baseTitle}` : baseTitle;
      const baseSubject = newest.subject || newest.snippet || "(No subject)";
      body = hintText ? `${baseSubject} — ${hintText}` : baseSubject;
    } else {
      title = `${input.accountName} (${sorted.length})`;
      const baseSubject = newest.subject || newest.snippet || "";
      body = hintText ? (baseSubject ? `${baseSubject} — ${hintText}` : hintText) : baseSubject;
    }

    await this.notifications
      .send({
        title: title.slice(0, 160),
        body: body.slice(0, 500),
        key: `email:${input.accountId}:${newest.id}`,
        open: {
          type: "screen",
          screenId: "email",
          params: { accountId: input.accountId, messageId: newest.id },
        },
      })
      .catch(() => {});
  }

  async getState() {
    const { accounts, counts, lastSyncAt } = await this.computeEffectiveCountsAndAccounts();
    return {
      accounts,
      counts,
      syncingAccountIds: Array.from(this.syncingPromises.keys()),
      lastSyncAt,
    };
  }

  async listMessages(input: {
    folder: FolderId;
    remoteMailbox?: string;
    accountId?: string | null;
    query?: string;
    limit?: number;
    offset?: number;
  }) {
    return this.storage.queryMessages(input);
  }

  async searchMessages(params: SearchMessagesParams) {
    return this.storage.searchMessages(params);
  }

  async findMessageOwnerAccount(
    messageId: string,
    allowedAccountIds?: readonly string[],
  ): Promise<string> {
    const accounts = await this.storage.listStoredAccounts();
    const allowedSet = allowedAccountIds !== undefined ? new Set(allowedAccountIds) : null;
    const candidates = allowedSet ? accounts.filter((a) => allowedSet.has(a.id)) : accounts;

    const matches: string[] = [];
    for (const acc of candidates) {
      const idx = await this.storage.loadAccountIndex(acc.id);
      if (idx.messages.some((m) => m.id === messageId)) {
        matches.push(acc.id);
      }
    }

    if (matches.length === 0) {
      throw new Error("Message not found");
    }
    if (matches.length > 1) {
      throw new Error(
        `Message ID matches multiple accounts (${matches.join(", ")}); specify accountId`,
      );
    }
    return matches[0];
  }

  private async resolveMessageAndOutgoingAccount(input: {
    messageId: string;
    referenceAccountId?: string;
    accountId?: string;
    allowedAccountIds?: readonly string[];
    fromAddress?: string;
  }): Promise<{
    original: MessageDetail;
    sourceAccountId: string;
    targetAccount: StoredAccountRecord;
    fromAddress?: string;
    allowedAccounts: StoredAccountRecord[];
  }> {
    const allAccounts = await this.storage.listStoredAccounts();
    const allowedSet =
      input.allowedAccountIds !== undefined ? new Set(input.allowedAccountIds) : null;
    const allowedAccounts = allowedSet
      ? allAccounts.filter((a) => allowedSet.has(a.id))
      : allAccounts;

    const assertAllowed = (accId: string) => {
      if (allowedSet && !allowedSet.has(accId)) {
        throw new Error(`Access denied: account "${accId}" is not allowed`);
      }
    };

    let sourceAccountId: string;
    let explicitOutgoingAccountId: string | undefined;

    if (input.referenceAccountId) {
      assertAllowed(input.referenceAccountId);
      sourceAccountId = input.referenceAccountId;
      if (input.accountId) {
        assertAllowed(input.accountId);
        explicitOutgoingAccountId = input.accountId;
      }
    } else if (input.accountId) {
      assertAllowed(input.accountId);
      const idx = await this.storage.loadAccountIndex(input.accountId);
      if (idx.messages.some((m) => m.id === input.messageId)) {
        sourceAccountId = input.accountId;
      } else {
        sourceAccountId = await this.findMessageOwnerAccount(
          input.messageId,
          input.allowedAccountIds,
        );
        explicitOutgoingAccountId = input.accountId;
      }
    } else {
      sourceAccountId = await this.findMessageOwnerAccount(
        input.messageId,
        input.allowedAccountIds,
      );
    }

    const original = await this.getMessage(sourceAccountId, input.messageId);
    const smartFrom = resolveSmartReplyFrom(original, allowedAccounts);

    let targetAccountId = explicitOutgoingAccountId ?? smartFrom.accountId;
    let resolvedFromAddress =
      input.fromAddress?.trim() ||
      (targetAccountId === smartFrom.accountId ? smartFrom.fromAddress : undefined);

    let targetAccount = allowedAccounts.find((a) => a.id === targetAccountId);
    if (!targetAccount) {
      throw new Error("Account not found");
    }

    if (resolvedFromAddress) {
      try {
        resolveOutgoingFrom(targetAccount, resolvedFromAddress);
      } catch (err) {
        if (!explicitOutgoingAccountId) {
          const matchedAccounts = allowedAccounts.filter((acc) => {
            try {
              resolveOutgoingFrom(acc, resolvedFromAddress);
              return true;
            } catch {
              return false;
            }
          });
          if (matchedAccounts.length === 1) {
            targetAccount = matchedAccounts[0];
            targetAccountId = targetAccount.id;
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
    }

    return {
      original,
      sourceAccountId,
      targetAccount,
      fromAddress: resolvedFromAddress,
      allowedAccounts,
    };
  }

  async composeReply(input: {
    messageId: string;
    referenceAccountId?: string;
    accountId?: string;
    allowedAccountIds?: readonly string[];
    replyAll?: boolean;
    fromAddress?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    text?: string;
    html?: string;
    includeQuote?: boolean;
    attachments?: OutgoingAttachment[];
    locale?: string;
  }): Promise<{
    accountId: string;
    fromAddress?: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    text: string;
    html?: string;
    inReplyTo?: string;
    references?: string[];
    attachments?: OutgoingAttachment[];
  }> {
    const { original, sourceAccountId, targetAccount, fromAddress, allowedAccounts } =
      await this.resolveMessageAndOutgoingAccount(input);

    const owningAccount = allowedAccounts.find((a) => a.id === sourceAccountId);
    const selfAddresses = [owningAccount?.email, targetAccount.email, fromAddress].filter(
      (addr): addr is string => Boolean(addr && !addr.startsWith("@")),
    );

    const resolvedRecipients = resolveReplyRecipients(original, {
      selfAddresses,
      all: Boolean(input.replyAll),
    });

    const to = input.to && input.to.length > 0 ? input.to : resolvedRecipients.to;
    const toLowerSet = new Set(to.map((addr) => addr.trim().toLowerCase()));

    const ccSeen = new Set<string>(toLowerSet);
    const mergedCc: string[] = [];
    for (const addr of [...resolvedRecipients.cc, ...(input.cc ?? [])]) {
      const trimmed = addr.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (!ccSeen.has(lower)) {
        ccSeen.add(lower);
        mergedCc.push(trimmed);
      }
    }

    const refs = [...(original.references ?? [])];
    if (original.messageId && !refs.includes(original.messageId)) {
      refs.push(original.messageId);
    }

    const bodyText = input.text ?? "";
    const includeQuote = input.includeQuote ?? true;
    const finalText = includeQuote
      ? `${bodyText}${buildQuotedBody(original.text || original.snippet, original.from, original.date, input.locale ?? "en")}`
      : bodyText;

    return {
      accountId: targetAccount.id,
      ...(fromAddress ? { fromAddress } : {}),
      to,
      ...(mergedCc.length > 0 ? { cc: mergedCc } : {}),
      ...(input.bcc && input.bcc.length > 0 ? { bcc: input.bcc } : {}),
      subject: input.subject !== undefined ? input.subject : buildReplySubject(original.subject),
      text: finalText,
      ...(input.html !== undefined ? { html: input.html } : {}),
      ...(original.messageId ? { inReplyTo: original.messageId } : {}),
      ...(refs.length > 0 ? { references: refs } : {}),
      ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
    };
  }

  async composeForward(input: {
    messageId: string;
    referenceAccountId?: string;
    accountId?: string;
    allowedAccountIds?: readonly string[];
    fromAddress?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    note?: string;
    includeOriginalAttachments?: boolean;
    attachments?: OutgoingAttachment[];
  }): Promise<{
    accountId: string;
    fromAddress?: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    text: string;
    attachments?: OutgoingAttachment[];
  }> {
    const { original, sourceAccountId, targetAccount, fromAddress } =
      await this.resolveMessageAndOutgoingAccount(input);

    const headerLines = [
      "---------- Forwarded message ----------",
      `From: ${formatAddressFull(original.from)}`,
    ];
    if (original.replyTo && original.replyTo.length > 0) {
      headerLines.push(`Reply-To: ${original.replyTo.map(formatAddressFull).join(", ")}`);
    }
    headerLines.push(
      `Date: ${original.date}`,
      `Subject: ${original.subject}`,
      `To: ${original.to.map(formatAddressFull).join(", ")}`,
      "",
      original.text || original.snippet,
    );
    const forwardedBlock = headerLines.join("\n");
    const noteText = input.note?.trim() ?? "";
    const finalText = noteText ? `${noteText}\n\n${forwardedBlock}` : `\n\n${forwardedBlock}`;

    const includeOriginalAttachments = input.includeOriginalAttachments ?? true;
    const originalAttachments: OutgoingAttachment[] = [];
    if (includeOriginalAttachments && original.attachments.length > 0) {
      for (const meta of original.attachments) {
        const content = await this.storage.loadAttachmentBuffer(
          sourceAccountId,
          original.id,
          meta.id,
        );
        if (content) {
          originalAttachments.push({
            filename: meta.filename,
            contentType: meta.contentType,
            contentBase64: content.toString("base64"),
          });
        }
      }
    }

    const mergedAttachments = [...originalAttachments, ...(input.attachments ?? [])];

    return {
      accountId: targetAccount.id,
      ...(fromAddress ? { fromAddress } : {}),
      to: input.to ?? [],
      ...(input.cc && input.cc.length > 0 ? { cc: input.cc } : {}),
      ...(input.bcc && input.bcc.length > 0 ? { bcc: input.bcc } : {}),
      subject: input.subject !== undefined ? input.subject : buildForwardSubject(original.subject),
      text: finalText,
      ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
    };
  }

  async listAccountMailboxes(input: {
    accountId?: string;
    receiveHost?: string;
    receivePort?: number;
    receiveSecurity?: SecurityMode;
    username?: string;
    password?: string;
    email?: string;
  }): Promise<{ mailboxes: RemoteMailboxInfo[] }> {
    const existing = input.accountId
      ? await this.storage.getDecryptedAccount(input.accountId)
      : null;
    if (input.accountId && !existing) {
      throw new Error("Account not found");
    }
    if (existing && existing.receiveProtocol !== "imap" && !input.receiveHost) {
      throw new Error("Remote mailboxes are only available for IMAP accounts");
    }

    const host = input.receiveHost?.trim() || existing?.receiveHost || "";
    const port = input.receivePort ?? existing?.receivePort ?? 993;
    const security = input.receiveSecurity ?? existing?.receiveSecurity ?? "tls";
    const fallbackEmail = input.email?.trim() || existing?.email || "";
    const username = input.username?.trim() || existing?.username || fallbackEmail;
    const password =
      input.password && input.password.length > 0 ? input.password : (existing?.password ?? "");

    if (!host || !port || !username || !password) {
      throw new Error("IMAP connection details and password are required");
    }

    const mailboxes = await this.imapOps.listImapMailboxes({
      host,
      port,
      security,
      username,
      password,
    });
    if (input.accountId && existing?.receiveProtocol === "imap" && !input.receiveHost) {
      const q = this.getOrCreateAccountQueue(input.accountId);
      const mapped = emptySystemMailboxes();
      for (const m of mailboxes) {
        if (m.mappedSystemFolder === "sent") mapped.sent = m.path;
        else if (m.mappedSystemFolder === "drafts") mapped.drafts = m.path;
        else if (m.mappedSystemFolder === "archive") mapped.archive = m.path;
        else if (m.mappedSystemFolder === "spam") mapped.spam = m.path;
        else if (m.mappedSystemFolder === "trash") mapped.trash = m.path;
      }
      q.systemMailboxes = mapped;
    }
    return { mailboxes };
  }

  async getMessage(accountId: string, id: string): Promise<MessageDetail> {
    const cached = await this.storage.getMessageDetailFromCache(accountId, id);
    if (cached) {
      return ensureMessageDetailSize(cached);
    }

    // If summary exists without cached body (e.g. large IMAP email), download on demand.
    let idx = await this.storage.loadAccountIndex(accountId);
    let summary = idx.messages.find((m) => m.id === id);
    if (!summary) {
      throw new Error("Message not found");
    }

    if (summary.remoteMailbox && summary.remoteUid) {
      await this.waitForPendingImapMoves(accountId, id);
      idx = await this.storage.loadAccountIndex(accountId);
      summary = idx.messages.find((m) => m.id === id);
      if (!summary) {
        throw new Error("Message not found");
      }
      const cachedAfterWait = await this.storage.getMessageDetailFromCache(accountId, id);
      if (cachedAfterWait) {
        return ensureMessageDetailSize(cachedAfterWait);
      }
    }

    if (summary.remoteMailbox && summary.remoteUid) {
      const account = await this.storage.getDecryptedAccount(accountId);
      if (account && account.receiveProtocol === "imap") {
        const raw = await this.imapOps.fetchImapRawMessage(
          {
            host: account.receiveHost,
            port: account.receivePort,
            security: account.receiveSecurity,
            username: account.username,
            password: account.password,
          },
          summary.remoteMailbox,
          summary.remoteUid,
        );
        if (raw) {
          const parsed = await parseRawEmail(raw);
          const nonInline = parsed.attachments.filter((a) => !a.meta.inline);
          await this.storage.saveMessageBody(
            accountId,
            id,
            {
              bcc: parsed.bcc.length > 0 ? parsed.bcc : undefined,
              text: parsed.text,
              html: parsed.html,
              attachments: nonInline.map((a) => a.meta),
              hasExternalImages: parsed.hasExternalImages,
              externalImageOrigins: parsed.externalImageOrigins,
              inReplyTo: parsed.inReplyTo,
              references: parsed.references.length > 0 ? parsed.references : undefined,
            },
            nonInline.map((a) => ({ id: a.meta.id, content: a.content })),
            raw,
          );

          await this.storage.mutateAccountIndex(accountId, (index) => {
            const target = index.messages.find((m) => m.id === id);
            if (target) {
              target.snippet = parsed.snippet;
              target.hasAttachments = nonInline.length > 0;
              target.attachmentCount = nonInline.length;
              target.size = raw.length;
              target.replyTo = parsed.replyTo.length > 0 ? parsed.replyTo : undefined;
            }
          });

          return ensureMessageDetailSize({
            ...summary,
            replyTo: parsed.replyTo.length > 0 ? parsed.replyTo : undefined,
            size: raw.length,
            snippet: parsed.snippet,
            hasAttachments: nonInline.length > 0,
            attachmentCount: nonInline.length,
            bcc: parsed.bcc.length > 0 ? parsed.bcc : undefined,
            text: parsed.text,
            html: parsed.html,
            attachments: nonInline.map((a) => a.meta),
            hasExternalImages: parsed.hasExternalImages,
            externalImageOrigins: parsed.externalImageOrigins,
            inReplyTo: parsed.inReplyTo,
            references: parsed.references.length > 0 ? parsed.references : undefined,
          });
        }
      }
    }

    return ensureMessageDetailSize({
      ...summary,
      text: summary.snippet,
      html: null,
      attachments: [],
      hasExternalImages: false,
      externalImageOrigins: [],
    });
  }

  private async loadOrFetchRawMessage(
    accountId: string,
    id: string,
  ): Promise<{ summary: MessageSummary; rawBuf: Buffer | null }> {
    let idx = await this.storage.loadAccountIndex(accountId);
    let summary = idx.messages.find((m) => m.id === id);
    if (!summary) {
      throw new Error("Message not found");
    }

    let rawBuf = await this.storage.loadMessageRaw(accountId, id);

    if (!rawBuf) {
      await this.waitForPendingImapMoves(accountId, id);
      idx = await this.storage.loadAccountIndex(accountId);
      summary = idx.messages.find((m) => m.id === id);
      if (!summary) {
        throw new Error("Message not found");
      }
      rawBuf = await this.storage.loadMessageRaw(accountId, id);
    }

    if (!rawBuf && summary.remoteUid) {
      const account = await this.storage.getDecryptedAccount(accountId);
      if (account?.receiveProtocol === "imap" && summary.remoteMailbox) {
        const fetched = await this.imapOps.fetchImapRawMessage(
          {
            host: account.receiveHost,
            port: account.receivePort,
            security: account.receiveSecurity,
            username: account.username,
            password: account.password,
          },
          summary.remoteMailbox,
          summary.remoteUid,
        );
        if (fetched) {
          await this.storage.saveMessageRaw(accountId, id, fetched);
          rawBuf = fetched;
        }
      } else if (account?.receiveProtocol === "pop3") {
        const client = new Pop3Client({
          host: account.receiveHost,
          port: account.receivePort,
          security: account.receiveSecurity,
          username: account.username,
          password: account.password,
        });
        try {
          await client.connect();
          const entries = await client.uidl();
          const match = entries.find((entry) => entry.uid === summary.remoteUid);
          if (match) {
            const fetched = await client.retr(match.msgNum);
            await this.storage.saveMessageRaw(accountId, id, fetched);
            rawBuf = fetched;
          }
        } finally {
          await client.quit();
        }
      }
    }

    return { summary, rawBuf };
  }

  async getMessageRaw(
    accountId: string,
    id: string,
    options?: { full?: boolean; maxBytes?: number },
  ): Promise<{ raw: string; size: number; truncated: boolean; available: boolean }> {
    const { rawBuf } = await this.loadOrFetchRawMessage(accountId, id);

    if (!rawBuf) {
      return { raw: "", size: 0, truncated: false, available: false };
    }

    const defaultLimit = options?.full ? MAX_EML_FULL_BYTES : MAX_EML_PREVIEW_BYTES;
    const limit =
      typeof options?.maxBytes === "number" &&
      Number.isFinite(options.maxBytes) &&
      options.maxBytes > 0
        ? Math.min(Math.floor(options.maxBytes), MAX_EML_FULL_BYTES)
        : defaultLimit;
    const truncated = rawBuf.length > limit;
    const slice = truncated ? sliceUtf8Buffer(rawBuf, limit) : rawBuf;

    return {
      raw: slice.toString("utf8"),
      size: rawBuf.length,
      truncated,
      available: true,
    };
  }

  private async resolvePasswordForInput(input: AccountInput): Promise<string> {
    if (input.password && input.password.length > 0) {
      return input.password;
    }
    if (input.id) {
      const existing = await this.storage.getDecryptedAccount(input.id);
      if (existing?.password) return existing.password;
    }
    throw new Error("Password is required");
  }

  async testAccount(input: AccountInput): Promise<{
    ok: boolean;
    receiveOk: boolean;
    smtpOk: boolean;
    errorCode?: string;
    error?: string;
  }> {
    let password: string;
    try {
      password = await this.resolvePasswordForInput(input);
    } catch (err) {
      return {
        ok: false,
        receiveOk: false,
        smtpOk: false,
        errorCode: "auth_failed",
        error: errorMessage(err),
      };
    }

    const existing = input.id
      ? (await this.storage.listStoredAccounts()).find((a) => a.id === input.id)
      : undefined;
    const isSmtpOnly = input.receiveProtocol === "none";
    const normalizedEmail = normalizeAccountEmailInput(input.email, input.receiveProtocol);
    const emailParts = splitEmailAddress(normalizedEmail);
    const hasValidDomain = Boolean(
      emailParts && isValidEmailDomain(emailParts.domain) && normalizedEmail.length <= 254,
    );
    if (isSmtpOnly) {
      if (!hasValidDomain) {
        return {
          ok: false,
          receiveOk: true,
          smtpOk: false,
          errorCode: "unknown",
          error: "Invalid sender domain or email address",
        };
      }
      if (emailParts?.localPart && !isValidEmailLocalPart(emailParts.localPart)) {
        return {
          ok: false,
          receiveOk: true,
          smtpOk: false,
          errorCode: "unknown",
          error: "Invalid sender prefix",
        };
      }
      const effectiveAllowCustomFromPrefix =
        input.allowCustomFromPrefix ?? existing?.allowCustomFromPrefix ?? true;
      if (!emailParts?.localPart && !effectiveAllowCustomFromPrefix) {
        return {
          ok: false,
          receiveOk: true,
          smtpOk: false,
          errorCode: "unknown",
          error: "Custom sender prefix is required for domain-only SMTP accounts",
        };
      }
    } else if (
      !hasValidDomain ||
      !emailParts?.localPart ||
      !isValidEmailLocalPart(emailParts.localPart)
    ) {
      return {
        ok: false,
        receiveOk: false,
        smtpOk: false,
        errorCode: "unknown",
        error: "Invalid email address",
      };
    }

    const fallbackUser = emailParts?.localPart ? normalizedEmail : "";
    const receiveUsername = input.username?.trim() || fallbackUser;
    const smtpUsername =
      input.smtpUsername !== undefined
        ? input.smtpUsername.trim() || fallbackUser
        : input.username?.trim() || fallbackUser;
    if (!smtpUsername || (!isSmtpOnly && !receiveUsername)) {
      return {
        ok: false,
        receiveOk: input.receiveProtocol === "none",
        smtpOk: false,
        errorCode: "auth_failed",
        error: "SMTP username is required",
      };
    }

    let receiveOk = input.receiveProtocol === "none";
    let smtpOk = false;
    let firstError = "";

    if (input.receiveProtocol !== "none") {
      try {
        if (input.receiveProtocol === "pop3") {
          await testPop3Connection({
            host: input.receiveHost,
            port: input.receivePort,
            security: input.receiveSecurity,
            username: receiveUsername,
            password,
          });
        } else {
          await this.imapOps.testImapConnection({
            host: input.receiveHost,
            port: input.receivePort,
            security: input.receiveSecurity,
            username: receiveUsername,
            password,
          });
        }
        receiveOk = true;
      } catch (err) {
        firstError = errorMessage(err);
      }
    }

    try {
      await testSmtpConnection({
        host: input.smtpHost,
        port: input.smtpPort,
        security: input.smtpSecurity,
        username: smtpUsername,
        password,
      });
      smtpOk = true;
    } catch (err) {
      if (!firstError) {
        firstError = errorMessage(err);
      }
    }

    if (receiveOk && smtpOk) {
      return { ok: true, receiveOk: true, smtpOk: true };
    }

    const presetId = input.presetId || detectConfigForEmail(normalizedEmail)?.presetId;
    return {
      ok: false,
      receiveOk,
      smtpOk,
      errorCode: classifyMailError(firstError, presetId),
      error: firstError,
    };
  }

  async saveAccount(input: AccountInput): Promise<AccountPublic> {
    if (!input.skipVerify) {
      const check = await this.testAccount(input);
      if (!check.ok) {
        throw new Error(check.error || "Connection test failed");
      }
    }

    const existingList = await this.storage.listStoredAccounts();
    const existing = input.id ? existingList.find((a) => a.id === input.id) : undefined;
    if (!existing && (!input.password || input.password.length === 0)) {
      throw new Error("Password is required");
    }
    const id = existing?.id ?? randomUUID();
    const isSmtpOnly = input.receiveProtocol === "none";
    const email = normalizeAccountEmailInput(input.email, input.receiveProtocol);
    const emailParts = splitEmailAddress(email);
    const hasValidDomain = Boolean(
      emailParts && isValidEmailDomain(emailParts.domain) && email.length <= 254,
    );
    if (isSmtpOnly) {
      if (!hasValidDomain) {
        throw new Error("Invalid sender domain or email address");
      }
      if (emailParts?.localPart && !isValidEmailLocalPart(emailParts.localPart)) {
        throw new Error("Invalid sender prefix");
      }
    } else if (
      !hasValidDomain ||
      !emailParts?.localPart ||
      !isValidEmailLocalPart(emailParts.localPart)
    ) {
      throw new Error("Invalid email address");
    }
    const fallbackUser = emailParts?.localPart ? email : "";
    const receiveUsername = input.username?.trim() || fallbackUser;
    const smtpUsername =
      input.smtpUsername !== undefined
        ? input.smtpUsername.trim() || fallbackUser
        : input.username?.trim() || fallbackUser;
    if (!smtpUsername || (!isSmtpOnly && !receiveUsername)) {
      throw new Error("SMTP username is required");
    }
    const storedUsername = isSmtpOnly ? smtpUsername : receiveUsername;
    const detected = isSmtpOnly ? null : detectConfigForEmail(email, input.receiveProtocol);
    const defaultName = isSmtpOnly
      ? emailParts?.domain || email
      : email.split("@")[0] || email;
    const color =
      input.color ||
      existing?.color ||
      detected?.color ||
      ACCOUNT_COLORS[existingList.length % ACCOUNT_COLORS.length];

    const allowCustomFromPrefix =
      input.allowCustomFromPrefix ??
      existing?.allowCustomFromPrefix ??
      (isSmtpOnly ? true : false);
    if (isSmtpOnly && !emailParts?.localPart && !allowCustomFromPrefix) {
      throw new Error("Custom sender prefix is required for domain-only SMTP accounts");
    }
    const domainChanged =
      Boolean(existing) && extractEmailDomain(existing!.email) !== extractEmailDomain(email);

    const previousSubscribedPaths = new Set(
      (existing?.subscribedMailboxes ?? []).map((m) => m.path),
    );

    const savedRecord = await this.storage.saveAccount({
      id,
      name: input.name?.trim() || existing?.name || defaultName,
      email,
      color,
      presetId: isSmtpOnly ? "custom" : input.presetId || detected?.presetId || "custom",
      receiveProtocol: input.receiveProtocol,
      receiveHost: isSmtpOnly ? "" : input.receiveHost.trim(),
      receivePort: isSmtpOnly ? 0 : input.receivePort,
      receiveSecurity: isSmtpOnly ? "none" : input.receiveSecurity,
      smtpHost: input.smtpHost.trim(),
      smtpPort: input.smtpPort,
      smtpSecurity: input.smtpSecurity,
      username: storedUsername,
      smtpUsername,
      password: input.password,
      allowCustomFromPrefix,
      recentFromPrefixes: domainChanged ? [] : existing?.recentFromPrefixes,
      subscribedMailboxes: input.receiveProtocol === "imap" ? input.subscribedMailboxes : [],
      lastSyncAt: isSmtpOnly ? null : (existing?.lastSyncAt ?? null),
      lastError: null,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    });

    // Clean up local cache only (never touch server) for unsubscribed remote folders.
    const nextSubscribedPaths = new Set(
      (savedRecord.subscribedMailboxes ?? []).map((m) => m.path),
    );
    const removedSubscribedPaths = new Set<string>();
    for (const prevPath of previousSubscribedPaths) {
      if (!nextSubscribedPaths.has(prevPath)) {
        removedSubscribedPaths.add(prevPath);
      }
    }
    if (existing && (removedSubscribedPaths.size > 0 || savedRecord.receiveProtocol !== "imap")) {
      await this.waitForPendingImapMoves(id);
      const removedArtifactIds: string[] = [];
      const removedByMessageId = new Map<string, MessageSummary>();
      await this.storage.mutateAccountIndex(id, (idx) => {
        const remaining: MessageSummary[] = [];
        for (const msg of idx.messages) {
          const isOrphanCustom =
            msg.folder === "custom" &&
            (savedRecord.receiveProtocol !== "imap" ||
              !msg.remoteMailbox ||
              !nextSubscribedPaths.has(msg.remoteMailbox));
          if (isOrphanCustom) {
            removedArtifactIds.push(msg.id);
          } else {
            remaining.push(msg);
          }
        }
        idx.messages = remaining;

        if (removedSubscribedPaths.size > 0) {
          idx.deletedRemoteUids = idx.deletedRemoteUids.filter((entry) => {
            const parsed = parseScopedUid(entry);
            return !(parsed && removedSubscribedPaths.has(parsed.mailbox));
          });
        }
      });

      for (const removedId of removedArtifactIds) {
        await this.storage.removeMessageArtifacts(id, removedId);
      }
    }

    const existingQueue = this.accountQueues.get(id);
    if (existingQueue) {
      existingQueue.systemMailboxes = undefined;
    }

    this.emit({ type: "updated", accountId: id });

    // Kick off initial sync in the background for accounts with an incoming server.
    if (!isSmtpOnly) {
      void this.syncAccounts({ accountId: id, notify: false }).catch(() => {});
    }

    const state = await this.computeEffectiveCountsAndAccounts();
    const saved = state.accounts.find((a) => a.id === id);
    if (!saved) {
      throw new Error("Failed to read saved account");
    }
    return saved;
  }

  async deleteAccount(accountId: string): Promise<void> {
    const q = this.accountQueues.get(accountId);
    if (q) {
      q.cancelled = true;
      q.queue.length = 0;
      q.trackers.clear();
      q.systemMailboxes = undefined;
      this.accountQueues.delete(accountId);
      this.resolveIdleWaiters(q, true);
    }
    await this.storage.deleteAccount(accountId);
    this.emit({ type: "updated", accountId });
  }

  async syncAccounts(options?: {
    accountId?: string;
    notify?: boolean;
  }): Promise<{
    synced: number;
    newCount: number;
    errors: Array<{ accountId: string; error: string }>;
  }> {
    const accounts = await this.storage.listDecryptedAccounts();
    const targets = (
      options?.accountId ? accounts.filter((a) => a.id === options.accountId) : accounts
    ).filter((a) => a.receiveProtocol !== "none");

    let synced = 0;
    let totalNew = 0;
    let immediateNewTotal = 0;
    const errors: Array<{ accountId: string; error: string }> = [];

    for (const account of targets) {
      let inFlight = this.syncingPromises.get(account.id);
      if (!inFlight) {
        this.emit({ type: "syncStart", accountId: account.id });
        inFlight = (async () => {
          try {
            const {
              newInboxMessages,
              newReceivedInboxMessages,
              remoteMoveEvents,
              remoteFlagEvents,
            } = await this.syncSingleAccount(account);
            if (!(await this.storage.accountExists(account.id))) {
              return { newCount: 0, immediateNewCount: 0, deleted: true };
            }
            const now = new Date().toISOString();
            await this.storage.updateAccountSyncStatus(account.id, {
              lastSyncAt: now,
              lastError: null,
            });

            const shouldNotifyAccount = Boolean(
              options?.notify && this.notifyNewMail && this.notifications,
            );
            let claimedIds: ReadonlySet<string> = new Set();
            if (newReceivedInboxMessages.length > 0) {
              if (this.receiveAutomationCoordinator) {
                try {
                  claimedIds = await this.receiveAutomationCoordinator.claimReceiveBatch({
                    accountId: account.id,
                    accountName: account.name,
                    messages: newReceivedInboxMessages,
                    shouldNotify: shouldNotifyAccount,
                  });
                } catch (err) {
                  console.error(
                    "[email-triggers] Failed to claim receive batch:",
                    errorMessage(err),
                  );
                }
              } else {
                this.emitDomainEvent({
                  type: "on_receive_batch",
                  accountId: account.id,
                  messages: newReceivedInboxMessages,
                  origin: { source: "sync_receive" },
                });
              }
            }
            for (const moveEv of remoteMoveEvents) {
              this.emitDomainEvent({
                type: "on_move",
                before: moveEv.before,
                after: moveEv.after,
                origin: { source: "remote_sync" },
              });
            }
            for (const flagEv of remoteFlagEvents) {
              this.emitDomainEvent({
                type: "on_flag_change",
                before: flagEv.before,
                after: flagEv.after,
                flagChanges: flagEv.flagChanges,
                origin: { source: "remote_sync" },
              });
            }

            const immediateNotifyMessages =
              claimedIds.size > 0
                ? newInboxMessages.filter((m) => !claimedIds.has(m.id))
                : newInboxMessages;

            if (shouldNotifyAccount && immediateNotifyMessages.length > 0) {
              void this.sendNewMailNotification({
                accountId: account.id,
                accountName: account.name,
                messages: immediateNotifyMessages,
              });
            }

            return {
              newCount: newInboxMessages.length,
              immediateNewCount: immediateNotifyMessages.length,
            };
          } catch (err) {
            if (!(await this.storage.accountExists(account.id))) {
              return { newCount: 0, immediateNewCount: 0, deleted: true };
            }
            const msg = errorMessage(err);
            await this.storage.updateAccountSyncStatus(account.id, { lastError: msg });
            return { newCount: 0, immediateNewCount: 0, error: msg };
          } finally {
            this.syncingPromises.delete(account.id);
            this.emit({ type: "syncEnd", accountId: account.id });
          }
        })();
        this.syncingPromises.set(account.id, inFlight);
      }

      const outcome = await inFlight;
      if (outcome.deleted) {
        continue;
      }
      if (outcome.error) {
        errors.push({ accountId: account.id, error: outcome.error });
      } else {
        synced += 1;
        totalNew += outcome.newCount;
        immediateNewTotal += outcome.immediateNewCount;
      }
    }

    const { counts } = await this.computeEffectiveCountsAndAccounts();
    this.emit({
      type: immediateNewTotal > 0 ? "newMail" : "updated",
      unreadCount: counts.inboxUnread,
    });

    return { synced, newCount: totalNew, errors };
  }

  private async syncSingleAccount(account: DecryptedAccount): Promise<{
    newInboxMessages: MessageSummary[];
    newReceivedInboxMessages: MessageSummary[];
    remoteMoveEvents: Array<{ before: MessageSummary; after: MessageSummary }>;
    remoteFlagEvents: Array<{
      before: MessageSummary;
      after: MessageSummary;
      flagChanges: Exclude<TriggerFlagChange, "any">[];
    }>;
  }> {
    if (!(await this.storage.accountExists(account.id))) {
      return {
        newInboxMessages: [],
        newReceivedInboxMessages: [],
        remoteMoveEvents: [],
        remoteFlagEvents: [],
      };
    }
    const existingIndex = await this.storage.loadAccountIndex(account.id);
    const isFirstSync = account.lastSyncAt === null;
    const newInboxMessages: MessageSummary[] = [];
    const newReceivedInboxMessages: MessageSummary[] = [];
    const remoteMoveEvents: Array<{ before: MessageSummary; after: MessageSummary }> = [];
    const remoteFlagEvents: Array<{
      before: MessageSummary;
      after: MessageSummary;
      flagChanges: Exclude<TriggerFlagChange, "any">[];
    }> = [];

    if (account.receiveProtocol === "pop3") {
      const knownUids = new Set<string>([
        ...existingIndex.deletedRemoteUids,
        ...existingIndex.messages
          .map((m) => m.remoteUid)
          .filter((u): u is string => Boolean(u)),
      ]);

      const client = new Pop3Client({
        host: account.receiveHost,
        port: account.receivePort,
        security: account.receiveSecurity,
        username: account.username,
        password: account.password,
      });

      const downloaded: Array<{
        summary: MessageSummary;
        parsed: Awaited<ReturnType<typeof parseRawEmail>>;
        raw: Buffer;
      }> = [];

      try {
        await client.connect();
        const entries = await client.uidl();
        // Download newest unseen messages first (capped to 40 per sync).
        const unseen = entries.filter((e) => !knownUids.has(e.uid)).slice(-40).reverse();

        for (const entry of unseen) {
          const raw = await client.retr(entry.msgNum);
          const parsed = await parseRawEmail(raw);
          const nonInline = parsed.attachments.filter((a) => !a.meta.inline);
          const summary: MessageSummary = {
            id: `pop3:${entry.uid}`,
            accountId: account.id,
            folder: "inbox",
            remoteUid: entry.uid,
            remoteMailbox: "INBOX",
            messageId: parsed.messageId,
            subject: parsed.subject,
            from: parsed.from,
            replyTo: parsed.replyTo.length > 0 ? parsed.replyTo : undefined,
            to: parsed.to,
            cc: parsed.cc.length > 0 ? parsed.cc : undefined,
            date: parsed.date,
            snippet: parsed.snippet,
            read: false,
            starred: false,
            hasAttachments: nonInline.length > 0,
            attachmentCount: nonInline.length,
            size: raw.length,
          };
          downloaded.push({ summary, parsed, raw });
        }
      } finally {
        await client.quit();
      }

      if (!(await this.storage.accountExists(account.id))) {
        return {
          newInboxMessages: [],
          newReceivedInboxMessages: [],
          remoteMoveEvents: [],
          remoteFlagEvents: [],
        };
      }

      for (const item of downloaded) {
        const nonInline = item.parsed.attachments.filter((a) => !a.meta.inline);
        await this.storage.saveMessageBody(
          account.id,
          item.summary.id,
          {
            bcc: item.parsed.bcc.length > 0 ? item.parsed.bcc : undefined,
            text: item.parsed.text,
            html: item.parsed.html,
            attachments: nonInline.map((a) => a.meta),
            hasExternalImages: item.parsed.hasExternalImages,
            externalImageOrigins: item.parsed.externalImageOrigins,
            inReplyTo: item.parsed.inReplyTo,
            references: item.parsed.references.length > 0 ? item.parsed.references : undefined,
          },
          nonInline.map((a) => ({ id: a.meta.id, content: a.content })),
          item.raw,
        );
      }

      if (downloaded.length > 0) {
        await this.storage.mutateAccountIndex(account.id, (idx) => {
          const existingIds = new Set(idx.messages.map((m) => m.id));
          for (const item of downloaded) {
            if (!existingIds.has(item.summary.id)) {
              idx.messages.push(item.summary);
              existingIds.add(item.summary.id);
              if (!isFirstSync) {
                newInboxMessages.push(item.summary);
                newReceivedInboxMessages.push(item.summary);
              }
            }
          }
        });
      }

      return {
        newInboxMessages,
        newReceivedInboxMessages,
        remoteMoveEvents,
        remoteFlagEvents,
      };
    }

    // IMAP sync
    await this.waitForPendingImapMoves(account.id);
    const accountQueue = this.getOrCreateAccountQueue(account.id);
    accountQueue.activeSyncRuns += 1;
    try {
      const imapIndex = await this.storage.loadAccountIndex(account.id);
      const knownUidsByMailbox = new Map<string, Set<string>>();
      const preSyncRemoteScopedUids = new Set<string>();
      const addKnownUid = (mailbox: string, uid: string) => {
        let set = knownUidsByMailbox.get(mailbox);
        if (!set) {
          set = new Set<string>();
          knownUidsByMailbox.set(mailbox, set);
        }
        set.add(uid);
      };

      for (const msg of imapIndex.messages) {
        if (!msg.remoteMailbox || !msg.remoteUid) continue;
        addKnownUid(msg.remoteMailbox, msg.remoteUid);
        preSyncRemoteScopedUids.add(encodeScopedUid(msg.remoteMailbox, msg.remoteUid));
      }
      for (const entry of imapIndex.deletedRemoteUids) {
        const parsed = parseScopedUid(entry);
        if (parsed) {
          addKnownUid(parsed.mailbox, parsed.uid);
        }
      }

      const subscribedPaths = (account.subscribedMailboxes ?? []).map((m) => m.path);
      const { downloaded, flagUpdates, syncedWindows, systemMailboxes } =
        await this.imapOps.syncImapAccount(
          account.id,
          {
            host: account.receiveHost,
            port: account.receivePort,
            security: account.receiveSecurity,
            username: account.username,
            password: account.password,
          },
          knownUidsByMailbox,
          undefined,
          subscribedPaths,
        );

      if (systemMailboxes) {
        accountQueue.systemMailboxes = { ...systemMailboxes };
      }

      const latestAccounts = await this.storage.listStoredAccounts();
      const latestAccount = latestAccounts.find((a) => a.id === account.id);
      if (!latestAccount) {
        return {
          newInboxMessages: [],
          newReceivedInboxMessages: [],
          remoteMoveEvents: [],
          remoteFlagEvents: [],
        };
      }
      const activeSubscribedPaths = new Set(
        latestAccount.receiveProtocol === "imap"
          ? (latestAccount.subscribedMailboxes ?? []).map((m) => m.path)
          : [],
      );
      const filteredDownloaded = downloaded.filter(
        (item) =>
          item.summary.folder !== "custom" ||
          (Boolean(item.summary.remoteMailbox) &&
            activeSubscribedPaths.has(item.summary.remoteMailbox!)),
      );

      for (const item of filteredDownloaded) {
        if (!item.parsed) continue;
        const nonInline = item.parsed.attachments.filter((a) => !a.meta.inline);
        await this.storage.saveMessageBody(
          account.id,
          item.summary.id,
          {
            bcc: item.parsed.bcc.length > 0 ? item.parsed.bcc : undefined,
            text: item.parsed.text,
            html: item.parsed.html,
            attachments: nonInline.map((a) => a.meta),
            hasExternalImages: item.parsed.hasExternalImages,
            externalImageOrigins: item.parsed.externalImageOrigins,
            inReplyTo: item.parsed.inReplyTo,
            references: item.parsed.references.length > 0 ? item.parsed.references : undefined,
          },
          nonInline.map((a) => ({ id: a.meta.id, content: a.content })),
          item.raw,
        );
      }

      const removedArtifactIds: string[] = [];
      const removedByMessageId = new Map<string, MessageSummary>();

      const isMessageProtected = (msgId: string): boolean =>
        accountQueue.trackers.has(msgId) || accountQueue.activeSyncDirtyIds.has(msgId);

      const isScopedUidProtected = (remoteMailbox?: string, remoteUid?: string): boolean => {
        if (!remoteMailbox || !remoteUid) return false;
        const scoped = encodeScopedUid(remoteMailbox, remoteUid);
        if (accountQueue.activeSyncDirtyScopedUids.has(scoped)) return true;
        for (const tracker of accountQueue.trackers.values()) {
          if (tracker.touchedScopedUids.has(scoped)) return true;
        }
        return false;
      };

      await this.storage.mutateAccountIndex(account.id, (idx) => {
        // Reconcile remotely deleted/moved messages within synced windows
        if (syncedWindows.length > 0) {
          const windowByMailbox = new Map(
            syncedWindows.map((w) => [
              w.remoteMailbox,
              { folder: w.folder, minUid: w.minUid, presentSet: new Set(w.presentUids) },
            ]),
          );
          const remaining: MessageSummary[] = [];
          for (const msg of idx.messages) {
            if (isMessageProtected(msg.id)) {
              remaining.push(msg);
              continue;
            }
            const win = msg.remoteMailbox ? windowByMailbox.get(msg.remoteMailbox) : undefined;
            if (
              win &&
              msg.remoteMailbox &&
              msg.remoteUid &&
              preSyncRemoteScopedUids.has(encodeScopedUid(msg.remoteMailbox, msg.remoteUid)) &&
              (win.minUid === null || Number.parseInt(msg.remoteUid, 10) >= win.minUid) &&
              !win.presentSet.has(msg.remoteUid)
            ) {
              removedArtifactIds.push(msg.id);
              if (!isFirstSync && msg.messageId) {
                removedByMessageId.set(msg.messageId, { ...msg });
              }
              continue;
            }
            // If a previously custom-subscribed mailbox (e.g. Drafts) is now mapped to a
            // built-in system folder, migrate its cached messages to the built-in folder.
            if (win && win.folder !== "custom" && msg.folder === "custom") {
              msg.folder = win.folder;
              if (win.folder === "drafts") {
                msg.read = true;
              }
            }
            remaining.push(msg);
          }
          idx.messages = remaining;
        }

        // Apply flag updates from server
        if (flagUpdates.length > 0) {
          const updateMap = new Map(
            flagUpdates.map((u) => [encodeScopedUid(u.remoteMailbox, u.remoteUid), u]),
          );
          for (const msg of idx.messages) {
            if (!msg.remoteMailbox || !msg.remoteUid) continue;
            const upd = updateMap.get(encodeScopedUid(msg.remoteMailbox, msg.remoteUid));
            if (upd) {
              if (!isMessageProtected(msg.id)) {
                const beforeSnap: MessageSummary = { ...msg };
                msg.read = upd.read;
                msg.starred = upd.starred;
                if (!isFirstSync) {
                  const flagChanges = computeFlagChanges(beforeSnap, msg);
                  if (flagChanges.length > 0) {
                    remoteFlagEvents.push({
                      before: beforeSnap,
                      after: { ...msg },
                      flagChanges,
                    });
                  }
                }
              }
              if (upd.size !== undefined) {
                msg.size = upd.size;
              }
              if (msg.replyTo === undefined && upd.replyTo !== undefined) {
                msg.replyTo = upd.replyTo;
              }
            }
          }
        }

        const deletedRemoteUidSet = new Set(idx.deletedRemoteUids);
        const existingIds = new Set(idx.messages.map((m) => m.id));
        for (const item of filteredDownloaded) {
          if (existingIds.has(item.summary.id)) continue;
          if (
            isMessageProtected(item.summary.id) ||
            isScopedUidProtected(item.summary.remoteMailbox, item.summary.remoteUid)
          ) {
            if (item.parsed) {
              removedArtifactIds.push(item.summary.id);
            }
            continue;
          }
          if (
            item.summary.remoteMailbox &&
            item.summary.remoteUid &&
            deletedRemoteUidSet.has(
              encodeScopedUid(item.summary.remoteMailbox, item.summary.remoteUid),
            )
          ) {
            if (item.parsed) {
              removedArtifactIds.push(item.summary.id);
            }
            continue;
          }

          // Deduplicate UID-less local copies across all folders (e.g. locally sent messages or
          // messages moved on non-UIDPLUS servers) when the remote copy arrives in the same folder.
          let replacedLocalCopy = false;
          if (item.summary.messageId) {
            const localCopyIdx = idx.messages.findIndex(
              (m) =>
                m.folder === item.summary.folder &&
                (m.folder !== "custom" ||
                  (Boolean(item.summary.remoteMailbox) &&
                    m.remoteMailbox === item.summary.remoteMailbox)) &&
                !m.remoteUid &&
                m.messageId &&
                m.messageId === item.summary.messageId,
            );
            if (localCopyIdx >= 0) {
              const [removedLocal] = idx.messages.splice(localCopyIdx, 1);
              if (removedLocal) {
                removedArtifactIds.push(removedLocal.id);
                existingIds.delete(removedLocal.id);
                replacedLocalCopy = true;
              }
            }
          }

          idx.messages.push(item.summary);
          existingIds.add(item.summary.id);

          const remotelyMovedFrom =
            !isFirstSync && !replacedLocalCopy && item.summary.messageId
              ? removedByMessageId.get(item.summary.messageId)
              : undefined;
          const isRemoteMove = Boolean(
            remotelyMovedFrom &&
              (remotelyMovedFrom.folder !== item.summary.folder ||
                (item.summary.folder === "custom" &&
                  remotelyMovedFrom.remoteMailbox !== item.summary.remoteMailbox)),
          );
          if (isRemoteMove && remotelyMovedFrom) {
            remoteMoveEvents.push({
              before: remotelyMovedFrom,
              after: { ...item.summary },
            });
          } else if (
            !isFirstSync &&
            !replacedLocalCopy &&
            item.summary.folder === "inbox" &&
            !item.summary.read
          ) {
            newReceivedInboxMessages.push(item.summary);
            newInboxMessages.push(item.summary);
          }
        }
      });

      for (const removedId of removedArtifactIds) {
        await this.storage.removeMessageArtifacts(account.id, removedId);
      }

      const mappedSystemPathsToPrune = new Set<string>();
      for (const win of syncedWindows) {
        if (win.folder !== "custom" && activeSubscribedPaths.has(win.remoteMailbox)) {
          mappedSystemPathsToPrune.add(win.remoteMailbox);
        }
      }
      if (mappedSystemPathsToPrune.size > 0) {
        await this.storage.pruneSubscribedMailboxes(account.id, mappedSystemPathsToPrune);
      }

      return {
        newInboxMessages,
        newReceivedInboxMessages,
        remoteMoveEvents,
        remoteFlagEvents,
      };
    } finally {
      accountQueue.activeSyncRuns = Math.max(0, accountQueue.activeSyncRuns - 1);
      if (accountQueue.activeSyncRuns === 0) {
        accountQueue.activeSyncDirtyIds.clear();
        accountQueue.activeSyncDirtyScopedUids.clear();
      }
    }
  }

  private validateFolderTransition(
    storedAccount: StoredAccountRecord,
    folder: StoredFolder,
    normalizedTargetMailbox?: string,
  ): void {
    if (
      storedAccount.receiveProtocol === "none" &&
      (folder === "inbox" || folder === "archive" || folder === "spam" || folder === "custom")
    ) {
      throw new Error("SMTP-only accounts do not support incoming folders");
    }
    if (folder === "custom") {
      if (!normalizedTargetMailbox) {
        throw new Error("Target mailbox is required when moving to a custom folder");
      }
      if (storedAccount.receiveProtocol !== "imap") {
        throw new Error("Custom folders are only supported for IMAP accounts");
      }
      if (normalizedTargetMailbox.toUpperCase() === "INBOX") {
        throw new Error("INBOX cannot be used as a custom target mailbox");
      }
      const isSubscribed = (storedAccount.subscribedMailboxes ?? []).some(
        (m) => m.path === normalizedTargetMailbox,
      );
      if (!isSubscribed) {
        throw new Error("Target mailbox is not subscribed");
      }
    }
  }

  private resolveMoveTarget(
    folder: StoredFolder,
    normalizedTargetMailbox?: string,
  ): ImapMoveTarget | null {
    if (folder === "trash" || folder === "inbox" || folder === "archive" || folder === "spam") {
      return folder;
    }
    if (folder === "custom" && normalizedTargetMailbox) {
      return { mailbox: normalizedTargetMailbox };
    }
    return null;
  }

  async updateMessage(input: {
    accountId: string;
    id: string;
    read?: boolean;
    starred?: boolean;
    folder?: StoredFolder;
    targetMailbox?: string;
    optimistic?: boolean;
    origin?: EmailEventOrigin;
  }): Promise<MessageSummary> {
    if (input.optimistic) {
      return this.updateMessageOptimistic(input);
    }

    const origin: EmailEventOrigin = input.origin ?? { source: "local_ui" };
    let beforeForEvent: MessageSummary | null = null;
    let folderDidChange = false;

    const targetSummary = await this.withMessageUpdateLock(
      input.accountId,
      input.id,
      async () => {
        await this.waitForPendingImapMoves(input.accountId, input.id);

        const normalizedTargetMailbox = input.targetMailbox?.trim() || undefined;
        let decryptedAccount: DecryptedAccount | null | undefined;

        if (input.folder !== undefined) {
          const storedAccount = (await this.storage.listStoredAccounts()).find(
            (a) => a.id === input.accountId,
          );
          if (!storedAccount) {
            throw new Error("Account not found");
          }
          this.validateFolderTransition(storedAccount, input.folder, normalizedTargetMailbox);
          if (storedAccount.receiveProtocol === "imap") {
            decryptedAccount = await this.storage.getDecryptedAccount(input.accountId);
            if (!decryptedAccount) {
              throw new Error("Account not found");
            }
          } else {
            decryptedAccount = null;
          }
        }

        const existingIdx = await this.storage.loadAccountIndex(input.accountId);
        const existingMsg = existingIdx.messages.find((m) => m.id === input.id);
        if (!existingMsg) {
          throw new Error("Message not found");
        }

        beforeForEvent = { ...existingMsg };
        const previousMailbox = existingMsg.remoteMailbox;
        const remoteUid = existingMsg.remoteUid;
        const folderChanged =
          input.folder !== undefined &&
          !(
            existingMsg.folder === input.folder &&
            (input.folder !== "custom" || existingMsg.remoteMailbox === normalizedTargetMailbox)
          );
        folderDidChange = folderChanged;

        const needsImapAccount = Boolean(
          previousMailbox &&
            remoteUid &&
            (folderChanged || input.read !== undefined || input.starred !== undefined),
        );
        const imapAccount = needsImapAccount
          ? decryptedAccount !== undefined
            ? decryptedAccount
            : await this.storage.getDecryptedAccount(input.accountId)
          : null;
        const activeImapAccount =
          imapAccount && imapAccount.receiveProtocol === "imap" ? imapAccount : null;

        let moveTarget: ImapMoveTarget | null = null;
        if (activeImapAccount && previousMailbox && remoteUid && folderChanged) {
          if (
            input.folder === "trash" ||
            input.folder === "inbox" ||
            input.folder === "archive" ||
            input.folder === "spam"
          ) {
            moveTarget = input.folder;
          } else if (input.folder === "custom" && normalizedTargetMailbox) {
            moveTarget = { mailbox: normalizedTargetMailbox };
          }
        }

        // Non-trash IMAP moves (archive, spam, inbox, custom) require remote confirmation
        // before mutating local state so local and server never silently diverge.
        if (
          moveTarget &&
          activeImapAccount &&
          previousMailbox &&
          remoteUid &&
          input.folder !== undefined &&
          input.folder !== "trash"
        ) {
          const imapConfig: ImapConfig = {
            host: activeImapAccount.receiveHost,
            port: activeImapAccount.receivePort,
            security: activeImapAccount.receiveSecurity,
            username: activeImapAccount.username,
            password: activeImapAccount.password,
          };
          const oldMailbox = previousMailbox;
          const oldUid = remoteUid;
          const targetFolder = input.folder;
          const target = moveTarget;

          let finishTrackedMove!: () => void;
          const trackedMove = new Promise<void>((resolve) => {
            finishTrackedMove = resolve;
          });
          this.trackPendingImapMove(input.accountId, input.id, trackedMove);

          try {
            if (input.read !== undefined || input.starred !== undefined) {
              await this.imapOps
                .updateImapFlags(imapConfig, oldMailbox, oldUid, {
                  read: input.read,
                  starred: input.starred,
                })
                .catch(() => {});
            }

            const res = await this.imapOps.moveImapMessage(imapConfig, oldMailbox, oldUid, target);
            if (!res) {
              if (targetFolder === "custom" && normalizedTargetMailbox) {
                throw new Error(
                  `Failed to move message to "${normalizedTargetMailbox}" on IMAP server`,
                );
              }
              if (targetFolder === "archive" || targetFolder === "spam") {
                throw new Error(
                  `Remote ${targetFolder} mailbox is not available on this IMAP server`,
                );
              }
              throw new Error(`Failed to move message to ${targetFolder} on IMAP server`);
            }

            let summary: MessageSummary | undefined;
            await this.storage.mutateAccountIndex(input.accountId, (idx) => {
              const msg = idx.messages.find((m) => m.id === input.id);
              if (!msg) throw new Error("Message not found");
              if (input.read !== undefined) msg.read = input.read;
              if (input.starred !== undefined) msg.starred = input.starred;
              msg.folder = targetFolder;
              if (res.newUid) {
                msg.remoteMailbox = res.mailbox;
                msg.remoteUid = res.newUid;
              } else if (targetFolder === "custom") {
                msg.remoteMailbox = res.mailbox;
                msg.remoteUid = undefined;
              } else {
                msg.remoteMailbox = undefined;
                msg.remoteUid = undefined;
              }
              if (res.mailbox !== oldMailbox || res.newUid !== oldUid) {
                idx.deletedRemoteUids = appendDeletedRemoteUid(
                  idx.deletedRemoteUids,
                  encodeScopedUid(oldMailbox, oldUid),
                );
              }
              summary = { ...msg };
            });

            if (!summary) {
              throw new Error("Message not found");
            }
            return summary;
          } finally {
            finishTrackedMove();
          }
        }

        let summary: MessageSummary | undefined;
        await this.storage.mutateAccountIndex(input.accountId, (idx) => {
          const msg = idx.messages.find((m) => m.id === input.id);
          if (!msg) throw new Error("Message not found");

          if (input.read !== undefined) msg.read = input.read;
          if (input.starred !== undefined) msg.starred = input.starred;
          if (input.folder !== undefined && folderChanged) {
            msg.folder = input.folder;
            if (input.folder === "custom" && normalizedTargetMailbox) {
              msg.remoteMailbox = normalizedTargetMailbox;
              msg.remoteUid = undefined;
            }
          }
          summary = { ...msg };
        });

        if (!summary) {
          throw new Error("Message not found");
        }

        // Best-effort remote IMAP sync for flag updates and optimistic move-to-trash.
        if (activeImapAccount && previousMailbox && remoteUid) {
          const imapConfig: ImapConfig = {
            host: activeImapAccount.receiveHost,
            port: activeImapAccount.receivePort,
            security: activeImapAccount.receiveSecurity,
            username: activeImapAccount.username,
            password: activeImapAccount.password,
          };
          const flagPromise =
            input.read !== undefined || input.starred !== undefined
              ? this.imapOps
                  .updateImapFlags(imapConfig, previousMailbox, remoteUid, {
                    read: input.read,
                    starred: input.starred,
                  })
                  .catch(() => {})
              : Promise.resolve();

          if (moveTarget === "trash") {
            const oldMailbox = previousMailbox;
            const oldUid = remoteUid;
            const moveTask = flagPromise
              .then(() => this.imapOps.moveImapMessage(imapConfig, oldMailbox, oldUid, "trash"))
              .then(async (res) => {
                if (!res) return;
                await this.storage.mutateAccountIndex(input.accountId, (idx) => {
                  const msg = idx.messages.find((m) => m.id === input.id);
                  if (msg && msg.folder === "trash") {
                    if (res.newUid) {
                      msg.remoteMailbox = res.mailbox;
                      msg.remoteUid = res.newUid;
                    } else {
                      msg.remoteMailbox = undefined;
                      msg.remoteUid = undefined;
                    }
                  }
                  if (res.mailbox !== oldMailbox || res.newUid !== oldUid) {
                    idx.deletedRemoteUids = appendDeletedRemoteUid(
                      idx.deletedRemoteUids,
                      encodeScopedUid(oldMailbox, oldUid),
                    );
                  }
                });
              })
              .catch(() => {});
            this.trackPendingImapMove(input.accountId, input.id, moveTask);
          }
        }

        return summary;
      },
    );

    if (origin.source === "local_ui") {
      this.receiveAutomationCoordinator?.observeLocalUiMutation(input.accountId, input.id);
    }

    const { counts } = await this.computeEffectiveCountsAndAccounts();
    this.emit({ type: "updated", accountId: input.accountId, unreadCount: counts.inboxUnread });
    if (beforeForEvent) {
      const beforeSnap: MessageSummary = beforeForEvent;
      if (folderDidChange) {
        this.emitDomainEvent({
          type: "on_move",
          before: beforeSnap,
          after: targetSummary,
          origin,
        });
      }
      const flagChanges = computeFlagChanges(beforeSnap, targetSummary);
      if (flagChanges.length > 0) {
        this.emitDomainEvent({
          type: "on_flag_change",
          before: beforeSnap,
          after: targetSummary,
          flagChanges,
          origin,
        });
      }
    }
    return targetSummary;
  }

  private async updateMessageOptimistic(input: {
    accountId: string;
    id: string;
    read?: boolean;
    starred?: boolean;
    folder?: StoredFolder;
    targetMailbox?: string;
    origin?: EmailEventOrigin;
  }): Promise<MessageSummary> {
    const origin: EmailEventOrigin = input.origin ?? { source: "local_ui" };
    const normalizedTargetMailbox = input.targetMailbox?.trim() || undefined;
    const storedAccount = (await this.storage.listStoredAccounts()).find(
      (a) => a.id === input.accountId,
    );
    if (!storedAccount) {
      throw new Error("Account not found");
    }
    if (input.folder !== undefined) {
      this.validateFolderTransition(storedAccount, input.folder, normalizedTargetMailbox);
    }

    const { summary, changed, beforeForEvent, folderDidChange } = await this.withMessageUpdateLock(
      input.accountId,
      input.id,
      async () => {
        await this.waitForNonOptimisticImapMoves(input.accountId, [input.id]);
        const isImapAccount = storedAccount.receiveProtocol === "imap";
        let resultSummary: MessageSummary | undefined;
        let beforeSnap: MessageSummary | null = null;
        let didChange = false;
        let didMove = false;
        let opToEnqueue: QueuedRemoteOp | null = null;

        await this.storage.mutateAccountIndex(input.accountId, (idx) => {
          const msg = idx.messages.find((m) => m.id === input.id);
          if (!msg) {
            throw new Error("Message not found");
          }

          const folderChanged =
            input.folder !== undefined &&
            !(
              msg.folder === input.folder &&
              (input.folder !== "custom" || msg.remoteMailbox === normalizedTargetMailbox)
            );
          const readChanged = input.read !== undefined && input.read !== msg.read;
          const starredChanged = input.starred !== undefined && input.starred !== msg.starred;

          if (!folderChanged && !readChanged && !starredChanged) {
            resultSummary = { ...msg };
            return;
          }

          const beforeSnapshot: MessageSummary = { ...msg };
          beforeSnap = beforeSnapshot;
          didChange = true;
          didMove = folderChanged;

          if (readChanged && input.read !== undefined) {
            msg.read = input.read;
          }
          if (starredChanged && input.starred !== undefined) {
            msg.starred = input.starred;
          }
          if (folderChanged && input.folder !== undefined) {
            msg.folder = input.folder;
            if (input.folder === "custom" && normalizedTargetMailbox) {
              msg.remoteMailbox = normalizedTargetMailbox;
            }
          }

          resultSummary = { ...msg };

          if (!isImapAccount || beforeSnapshot.id.startsWith("pop3:")) {
            return;
          }

          const q = this.getOrCreateAccountQueue(input.accountId);
          const existingTracker = q.trackers.get(beforeSnapshot.id);
          const hasRemoteIdentity = Boolean(
            existingTracker || (beforeSnapshot.remoteMailbox && beforeSnapshot.remoteUid),
          );
          if (!hasRemoteIdentity) {
            return;
          }

          const moveTarget =
            folderChanged && input.folder !== undefined
              ? this.resolveMoveTarget(input.folder, normalizedTargetMailbox)
              : null;

          if (moveTarget && input.folder !== undefined) {
            const tracker = this.ensureMessageTracker(q, beforeSnapshot);
            tracker.pendingOps += 1;
            tracker.folderRev += 1;
            let readRev: number | undefined;
            let starredRev: number | undefined;
            if (readChanged) {
              tracker.readRev += 1;
              readRev = tracker.readRev;
            }
            if (starredChanged) {
              tracker.starredRev += 1;
              starredRev = tracker.starredRev;
            }
            this.markActiveSyncDirty(q, beforeSnapshot.id, tracker);
            opToEnqueue = {
              kind: "move",
              items: [
                {
                  messageId: beforeSnapshot.id,
                  subject: beforeSnapshot.subject,
                  folderRev: tracker.folderRev,
                  ...(readRev !== undefined ? { readRev } : {}),
                  ...(starredRev !== undefined ? { starredRev } : {}),
                },
              ],
              targetFolder: input.folder,
              ...(input.folder === "custom" && normalizedTargetMailbox
                ? { targetMailbox: normalizedTargetMailbox }
                : {}),
              target: moveTarget,
              ...(readChanged ? { read: input.read } : {}),
              ...(starredChanged ? { starred: input.starred } : {}),
            };
          } else if (readChanged || starredChanged) {
            const tracker = this.ensureMessageTracker(q, beforeSnapshot);
            tracker.pendingOps += 1;
            let readRev: number | undefined;
            let starredRev: number | undefined;
            if (readChanged) {
              tracker.readRev += 1;
              readRev = tracker.readRev;
            }
            if (starredChanged) {
              tracker.starredRev += 1;
              starredRev = tracker.starredRev;
            }
            this.markActiveSyncDirty(q, beforeSnapshot.id, tracker);
            opToEnqueue = {
              kind: "flag",
              items: [
                {
                  messageId: beforeSnapshot.id,
                  subject: beforeSnapshot.subject,
                  ...(readRev !== undefined ? { readRev } : {}),
                  ...(starredRev !== undefined ? { starredRev } : {}),
                },
              ],
              ...(readChanged ? { read: input.read } : {}),
              ...(starredChanged ? { starred: input.starred } : {}),
            };
          }
        });

        if (!resultSummary) {
          throw new Error("Message not found");
        }
        if (opToEnqueue) {
          this.enqueueAccountRemoteOp(input.accountId, opToEnqueue);
        }
        return {
          summary: resultSummary,
          changed: didChange,
          beforeForEvent: beforeSnap as MessageSummary | null,
          folderDidChange: didMove,
        };
      },
    );

    if (changed) {
      if (origin.source === "local_ui") {
        this.receiveAutomationCoordinator?.observeLocalUiMutation(input.accountId, input.id);
      }
      const { counts } = await this.computeEffectiveCountsAndAccounts();
      this.emit({ type: "updated", accountId: input.accountId, unreadCount: counts.inboxUnread });
      if (beforeForEvent) {
        if (folderDidChange) {
          this.emitDomainEvent({
            type: "on_move",
            before: beforeForEvent,
            after: summary,
            origin,
          });
        }
        const flagChanges = computeFlagChanges(beforeForEvent, summary);
        if (flagChanges.length > 0) {
          this.emitDomainEvent({
            type: "on_flag_change",
            before: beforeForEvent,
            after: summary,
            flagChanges,
            origin,
          });
        }
      }
    }
    return summary;
  }

  async deleteMessagePermanently(
    accountId: string,
    id: string,
    options?: { optimistic?: boolean },
  ): Promise<void> {
    if (options?.optimistic) {
      await this.deleteMessagePermanentlyOptimistic(accountId, id);
      return;
    }

    await this.waitForPendingImapMoves(accountId, id);

    const account = await this.storage.getDecryptedAccount(accountId);
    const idx = await this.storage.loadAccountIndex(accountId);
    const target = idx.messages.find((m) => m.id === id);

    if (
      target?.remoteUid &&
      target.remoteMailbox &&
      account &&
      account.receiveProtocol === "imap" &&
      !target.id.startsWith("pop3:")
    ) {
      await this.imapOps.deleteImapMessagePermanently(
        {
          host: account.receiveHost,
          port: account.receivePort,
          security: account.receiveSecurity,
          username: account.username,
          password: account.password,
        },
        target.remoteMailbox,
        target.remoteUid,
      );
    }

    await this.storage.mutateAccountIndex(accountId, (currentIdx) => {
      const pos = currentIdx.messages.findIndex((m) => m.id === id);
      if (pos >= 0) {
        const removed = currentIdx.messages[pos];
        currentIdx.messages.splice(pos, 1);
        if (removed.remoteUid) {
          const isImap = account?.receiveProtocol === "imap" && !removed.id.startsWith("pop3:");
          const key =
            isImap && removed.remoteMailbox
              ? encodeScopedUid(removed.remoteMailbox, removed.remoteUid)
              : removed.remoteUid;
          currentIdx.deletedRemoteUids = appendDeletedRemoteUid(currentIdx.deletedRemoteUids, key);
        }
      }
    });

    await this.storage.removeMessageArtifacts(accountId, id);
    this.receiveAutomationCoordinator?.observeLocalUiMutation(accountId, id);

    const { counts } = await this.computeEffectiveCountsAndAccounts();
    this.emit({ type: "updated", accountId, unreadCount: counts.inboxUnread });
  }

  private async deleteMessagePermanentlyOptimistic(accountId: string, id: string): Promise<void> {
    const storedAccount = (await this.storage.listStoredAccounts()).find((a) => a.id === accountId);
    const isImapAccount = storedAccount?.receiveProtocol === "imap";

    await this.withMessageUpdateLock(accountId, id, async () => {
      await this.waitForNonOptimisticImapMoves(accountId, [id]);
      let stagedForRemote = false;
      let removedLocal = false;
      let opToEnqueue: QueuedDeleteOp | null = null;

      await this.storage.mutateAccountIndex(accountId, (currentIdx) => {
        const pos = currentIdx.messages.findIndex((m) => m.id === id);
        if (pos < 0) return;
        const removed = currentIdx.messages[pos];
        currentIdx.messages.splice(pos, 1);
        removedLocal = true;

        const q = isImapAccount ? this.getOrCreateAccountQueue(accountId) : null;
        const existingTracker = q?.trackers.get(removed.id);
        const needsRemoteDelete = Boolean(
          isImapAccount &&
            !removed.id.startsWith("pop3:") &&
            (existingTracker || (removed.remoteMailbox && removed.remoteUid)),
        );

        if (needsRemoteDelete && q) {
          stagedForRemote = true;
          const tracker = this.ensureMessageTracker(q, removed);
          tracker.pendingOps += 1;
          tracker.folderRev += 1;
          tracker.stagedDeleteSummary = { ...removed };
          this.markActiveSyncDirty(q, removed.id, tracker);
          opToEnqueue = {
            kind: "delete",
            items: [
              {
                messageId: removed.id,
                subject: removed.subject,
                folderRev: tracker.folderRev,
              },
            ],
          };
        } else if (removed.remoteUid) {
          const isImap = isImapAccount && !removed.id.startsWith("pop3:");
          const key =
            isImap && removed.remoteMailbox
              ? encodeScopedUid(removed.remoteMailbox, removed.remoteUid)
              : removed.remoteUid;
          currentIdx.deletedRemoteUids = appendDeletedRemoteUid(currentIdx.deletedRemoteUids, key);
        }
      });

      if (removedLocal && !stagedForRemote) {
        await this.storage.removeMessageArtifacts(accountId, id);
      }
      if (opToEnqueue) {
        this.enqueueAccountRemoteOp(accountId, opToEnqueue);
      }
    });

    this.receiveAutomationCoordinator?.observeLocalUiMutation(accountId, id);
    const { counts } = await this.computeEffectiveCountsAndAccounts();
    this.emit({ type: "updated", accountId, unreadCount: counts.inboxUnread });
  }

  async emptyTrash(
    accountId?: string | null,
    options?: { optimistic?: boolean },
  ): Promise<number> {
    return this.emptySpecialFolder("trash", accountId, options);
  }

  async emptySpam(
    accountId?: string | null,
    options?: { optimistic?: boolean },
  ): Promise<number> {
    return this.emptySpecialFolder("spam", accountId, options);
  }

  private async emptySpecialFolder(
    folder: "trash" | "spam",
    accountId?: string | null,
    options?: { optimistic?: boolean },
  ): Promise<number> {
    if (options?.optimistic) {
      return this.emptySpecialFolderOptimistic(folder, accountId);
    }

    const accounts = await this.storage.listStoredAccounts();
    const targets = accountId ? accounts.filter((a) => a.id === accountId) : accounts;
    let deleted = 0;

    for (const acc of targets) {
      await this.waitForPendingImapMoves(acc.id);

      if (acc.receiveProtocol === "imap") {
        const decrypted = await this.storage.getDecryptedAccount(acc.id);
        if (!decrypted) continue;

        const idx = await this.storage.loadAccountIndex(acc.id);
        const localFolderMessages = idx.messages.filter((m) => m.folder === folder);
        const targetMessageIds = new Set(localFolderMessages.map((m) => m.id));

        const imapConfig: ImapConfig = {
          host: decrypted.receiveHost,
          port: decrypted.receivePort,
          security: decrypted.receiveSecurity,
          username: decrypted.username,
          password: decrypted.password,
        };

        const q = this.accountQueues.get(acc.id);
        const cachedTargetPath = q?.systemMailboxes?.[folder] ?? undefined;
        const remoteResult =
          folder === "trash"
            ? await this.imapOps.emptyImapTrashMailbox(
                imapConfig,
                cachedTargetPath ? { cachedTargetPath } : undefined,
              )
            : await this.imapOps.emptyImapSpamMailbox(
                imapConfig,
                cachedTargetPath ? { cachedTargetPath } : undefined,
              );

        const nonTargetUidsByMailbox = new Map<string, string[]>();
        for (const msg of localFolderMessages) {
          if (!msg.remoteMailbox || !msg.remoteUid || msg.id.startsWith("pop3:")) continue;
          if (remoteResult.mailbox && msg.remoteMailbox === remoteResult.mailbox) {
            continue;
          }
          let uids = nonTargetUidsByMailbox.get(msg.remoteMailbox);
          if (!uids) {
            uids = [];
            nonTargetUidsByMailbox.set(msg.remoteMailbox, uids);
          }
          uids.push(msg.remoteUid);
        }

        for (const [mailbox, uids] of nonTargetUidsByMailbox) {
          await this.imapOps.deleteImapMessagesBatch(imapConfig, mailbox, uids);
        }

        const hasStaleDeletedUids =
          remoteResult.mailbox !== null &&
          idx.deletedRemoteUids.some((entry) => {
            const parsed = parseScopedUid(entry);
            return parsed !== null && parsed.mailbox === remoteResult.mailbox;
          });

        const removed: MessageSummary[] = [];
        if (localFolderMessages.length > 0 || hasStaleDeletedUids) {
          await this.storage.mutateAccountIndex(acc.id, (currentIdx) => {
            if (remoteResult.mailbox) {
              const emptiedMailbox = remoteResult.mailbox;
              currentIdx.deletedRemoteUids = currentIdx.deletedRemoteUids.filter((entry) => {
                const parsed = parseScopedUid(entry);
                return !(parsed && parsed.mailbox === emptiedMailbox);
              });
            }

            const remaining: MessageSummary[] = [];
            for (const msg of currentIdx.messages) {
              if (msg.folder === folder && targetMessageIds.has(msg.id)) {
                removed.push(msg);
                if (msg.remoteUid) {
                  const isImap = !msg.id.startsWith("pop3:");
                  if (
                    isImap &&
                    msg.remoteMailbox &&
                    remoteResult.mailbox &&
                    msg.remoteMailbox === remoteResult.mailbox
                  ) {
                    continue;
                  }
                  const key =
                    isImap && msg.remoteMailbox
                      ? encodeScopedUid(msg.remoteMailbox, msg.remoteUid)
                      : msg.remoteUid;
                  currentIdx.deletedRemoteUids = appendDeletedRemoteUid(
                    currentIdx.deletedRemoteUids,
                    key,
                  );
                }
              } else {
                remaining.push(msg);
              }
            }
            currentIdx.messages = remaining;
          });
        }

        for (const msg of removed) {
          await this.storage.removeMessageArtifacts(acc.id, msg.id);
        }

        const localInMailboxCount = removed.filter(
          (msg) =>
            remoteResult.mailbox !== null &&
            (msg.remoteMailbox === remoteResult.mailbox ||
              (!msg.remoteMailbox && msg.id.startsWith("imap:"))),
        ).length;
        const localOtherMailboxCount = removed.length - localInMailboxCount;
        deleted +=
          localOtherMailboxCount +
          Math.max(localInMailboxCount, remoteResult.deletedCount);
        continue;
      }

      const removed: MessageSummary[] = [];

      await this.storage.mutateAccountIndex(acc.id, (idx) => {
        const remaining: MessageSummary[] = [];
        for (const msg of idx.messages) {
          if (msg.folder === folder) {
            removed.push(msg);
            if (msg.remoteUid) {
              idx.deletedRemoteUids = appendDeletedRemoteUid(idx.deletedRemoteUids, msg.remoteUid);
            }
          } else {
            remaining.push(msg);
          }
        }
        idx.messages = remaining;
      });

      if (removed.length === 0) continue;
      deleted += removed.length;

      for (const msg of removed) {
        await this.storage.removeMessageArtifacts(acc.id, msg.id);
      }
    }

    if (deleted > 0) {
      const { counts } = await this.computeEffectiveCountsAndAccounts();
      this.emit({
        type: "updated",
        accountId: accountId ?? undefined,
        unreadCount: counts.inboxUnread,
      });
    }

    return deleted;
  }

  private async emptySpecialFolderOptimistic(
    folder: "trash" | "spam",
    accountId?: string | null,
  ): Promise<number> {
    const accounts = await this.storage.listStoredAccounts();
    const targets = accountId ? accounts.filter((a) => a.id === accountId) : accounts;
    let deleted = 0;

    for (const acc of targets) {
      await this.waitForAccountNonOptimisticUpdates(acc.id);
      const currentAcc = (await this.storage.listStoredAccounts()).find((a) => a.id === acc.id);
      if (!currentAcc) continue;

      if (currentAcc.receiveProtocol === "imap") {
        const q = this.getOrCreateAccountQueue(acc.id);
        const stagedIds: string[] = [];

        await this.storage.mutateAccountIndex(acc.id, (idx) => {
          const remaining: MessageSummary[] = [];
          for (const msg of idx.messages) {
            if (msg.folder === folder) {
              const tracker = this.ensureMessageTracker(q, msg);
              tracker.pendingOps += 1;
              tracker.folderRev += 1;
              tracker.stagedDeleteSummary = { ...msg };
              this.markActiveSyncDirty(q, msg.id, tracker);
              stagedIds.push(msg.id);
            } else {
              remaining.push(msg);
            }
          }
          idx.messages = remaining;
        });

        deleted += stagedIds.length;
        this.enqueueAccountRemoteOp(acc.id, {
          kind: "emptyFolder",
          folder,
          stagedIds,
        });
        continue;
      }

      const removed: MessageSummary[] = [];
      await this.storage.mutateAccountIndex(acc.id, (idx) => {
        const remaining: MessageSummary[] = [];
        for (const msg of idx.messages) {
          if (msg.folder === folder) {
            removed.push(msg);
            if (msg.remoteUid) {
              idx.deletedRemoteUids = appendDeletedRemoteUid(idx.deletedRemoteUids, msg.remoteUid);
            }
          } else {
            remaining.push(msg);
          }
        }
        idx.messages = remaining;
      });

      if (removed.length === 0) continue;
      deleted += removed.length;
      for (const msg of removed) {
        await this.storage.removeMessageArtifacts(acc.id, msg.id);
      }
    }

    if (deleted > 0) {
      const { counts } = await this.computeEffectiveCountsAndAccounts();
      this.emit({
        type: "updated",
        accountId: accountId ?? undefined,
        unreadCount: counts.inboxUnread,
      });
    }

    return deleted;
  }

  async batchMessages(
    action: BatchMessageAction,
    options?: { optimistic?: boolean; origin?: EmailEventOrigin },
  ): Promise<{
    succeededCount: number;
    failedCount: number;
    succeededItems: BatchMessageItem[];
    firstError?: string;
  }> {
    const optimistic = options?.optimistic ?? true;
    const origin: EmailEventOrigin = options?.origin ?? { source: "local_ui" };
    if (!optimistic) {
      let succeededCount = 0;
      let failedCount = 0;
      const succeededItems: BatchMessageItem[] = [];
      let firstError: string | undefined;
      for (const item of action.items) {
        try {
          if (action.kind === "delete") {
            await this.deleteMessagePermanently(item.accountId, item.id, { optimistic: false });
          } else if (action.kind === "move") {
            await this.updateMessage({
              accountId: item.accountId,
              id: item.id,
              folder: action.folder,
              targetMailbox: action.targetMailbox,
              optimistic: false,
              origin,
            });
          } else {
            await this.updateMessage({
              accountId: item.accountId,
              id: item.id,
              read: action.read,
              starred: action.starred,
              optimistic: false,
              origin,
            });
          }
          succeededCount += 1;
          succeededItems.push(item);
        } catch (err) {
          failedCount += 1;
          if (!firstError) firstError = errorMessage(err);
        }
      }
      return {
        succeededCount,
        failedCount,
        succeededItems,
        ...(firstError ? { firstError } : {}),
      };
    }

    const itemsByAccount = new Map<string, string[]>();
    const dedupPerAccount = new Map<string, Set<string>>();
    for (const item of action.items) {
      let seen = dedupPerAccount.get(item.accountId);
      if (!seen) {
        seen = new Set();
        dedupPerAccount.set(item.accountId, seen);
      }
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      let list = itemsByAccount.get(item.accountId);
      if (!list) {
        list = [];
        itemsByAccount.set(item.accountId, list);
      }
      list.push(item.id);
    }

    let succeededCount = 0;
    let failedCount = 0;
    const succeededItems: BatchMessageItem[] = [];
    let firstError: string | undefined;
    const touchedAccountIds: string[] = [];
    const batchDomainEvents: EmailDomainEvent[] = [];
    const normalizedTargetMailbox =
      action.kind === "move" ? action.targetMailbox?.trim() || undefined : undefined;

    for (const [accountId, ids] of itemsByAccount) {
      await this.withMessageUpdateLocks(accountId, ids, async () => {
        await this.waitForNonOptimisticImapMoves(accountId, ids);
        const storedAccount = (await this.storage.listStoredAccounts()).find(
          (a) => a.id === accountId,
        );
        if (!storedAccount) {
          failedCount += ids.length;
          if (!firstError) firstError = "Account not found";
          return;
        }

        if (action.kind === "move") {
          try {
            this.validateFolderTransition(storedAccount, action.folder, normalizedTargetMailbox);
          } catch (err) {
            failedCount += ids.length;
            if (!firstError) firstError = errorMessage(err);
            return;
          }
        }

        const isImapAccount = storedAccount.receiveProtocol === "imap";
        const localArtifactsToRemove: string[] = [];
        const queuedFlagItems: QueuedFlagOp["items"] = [];
        const queuedMoveItems: QueuedMoveOp["items"] = [];
        const queuedDeleteItems: QueuedDeleteOp["items"] = [];
        let accountMutated = false;

        await this.storage.mutateAccountIndex(accountId, (idx) => {
          const msgById = new Map(idx.messages.map((m) => [m.id, m]));
          const idsToRemove = new Set<string>();

          for (const id of ids) {
            const msg = msgById.get(id);
            if (!msg) {
              failedCount += 1;
              if (!firstError) firstError = "Message not found";
              continue;
            }

            if (action.kind === "delete") {
              const snapshot: MessageSummary = { ...msg };
              idsToRemove.add(id);
              accountMutated = true;
              succeededCount += 1;
              succeededItems.push({ accountId, id });

              const q = isImapAccount ? this.getOrCreateAccountQueue(accountId) : null;
              const existingTracker = q?.trackers.get(id);
              const needsRemoteDelete = Boolean(
                isImapAccount &&
                  !id.startsWith("pop3:") &&
                  (existingTracker || (snapshot.remoteMailbox && snapshot.remoteUid)),
              );

              if (needsRemoteDelete && q) {
                const tracker = this.ensureMessageTracker(q, snapshot);
                tracker.pendingOps += 1;
                tracker.folderRev += 1;
                tracker.stagedDeleteSummary = snapshot;
                this.markActiveSyncDirty(q, id, tracker);
                queuedDeleteItems.push({
                  messageId: id,
                  subject: snapshot.subject,
                  folderRev: tracker.folderRev,
                });
              } else {
                if (snapshot.remoteUid) {
                  const isImap = isImapAccount && !id.startsWith("pop3:");
                  const key =
                    isImap && snapshot.remoteMailbox
                      ? encodeScopedUid(snapshot.remoteMailbox, snapshot.remoteUid)
                      : snapshot.remoteUid;
                  idx.deletedRemoteUids = appendDeletedRemoteUid(idx.deletedRemoteUids, key);
                }
                localArtifactsToRemove.push(id);
              }
              continue;
            }

            if (action.kind === "move") {
              const folderChanged = !(
                msg.folder === action.folder &&
                (action.folder !== "custom" || msg.remoteMailbox === normalizedTargetMailbox)
              );
              if (!folderChanged) {
                succeededCount += 1;
                succeededItems.push({ accountId, id });
                continue;
              }
              const beforeSnapshot: MessageSummary = { ...msg };
              msg.folder = action.folder;
              if (action.folder === "custom" && normalizedTargetMailbox) {
                msg.remoteMailbox = normalizedTargetMailbox;
              }
              accountMutated = true;
              succeededCount += 1;
              succeededItems.push({ accountId, id });
              batchDomainEvents.push({
                type: "on_move",
                before: beforeSnapshot,
                after: { ...msg },
                origin,
              });

              if (isImapAccount && !id.startsWith("pop3:")) {
                const q = this.getOrCreateAccountQueue(accountId);
                const existingTracker = q.trackers.get(id);
                const hasRemoteIdentity = Boolean(
                  existingTracker || (beforeSnapshot.remoteMailbox && beforeSnapshot.remoteUid),
                );
                const moveTarget = this.resolveMoveTarget(action.folder, normalizedTargetMailbox);
                if (hasRemoteIdentity && moveTarget) {
                  const tracker = this.ensureMessageTracker(q, beforeSnapshot);
                  tracker.pendingOps += 1;
                  tracker.folderRev += 1;
                  this.markActiveSyncDirty(q, id, tracker);
                  queuedMoveItems.push({
                    messageId: id,
                    subject: beforeSnapshot.subject,
                    folderRev: tracker.folderRev,
                  });
                }
              }
              continue;
            }

            // action.kind === "flag"
            const readChanged = action.read !== undefined && action.read !== msg.read;
            const starredChanged = action.starred !== undefined && action.starred !== msg.starred;
            if (!readChanged && !starredChanged) {
              succeededCount += 1;
              succeededItems.push({ accountId, id });
              continue;
            }
            const beforeSnapshot: MessageSummary = { ...msg };
            if (readChanged && action.read !== undefined) msg.read = action.read;
            if (starredChanged && action.starred !== undefined) msg.starred = action.starred;
            accountMutated = true;
            succeededCount += 1;
            succeededItems.push({ accountId, id });
            const flagChanges = computeFlagChanges(beforeSnapshot, msg);
            if (flagChanges.length > 0) {
              batchDomainEvents.push({
                type: "on_flag_change",
                before: beforeSnapshot,
                after: { ...msg },
                flagChanges,
                origin,
              });
            }

            if (isImapAccount && !id.startsWith("pop3:")) {
              const q = this.getOrCreateAccountQueue(accountId);
              const existingTracker = q.trackers.get(id);
              const hasRemoteIdentity = Boolean(
                existingTracker || (beforeSnapshot.remoteMailbox && beforeSnapshot.remoteUid),
              );
              if (hasRemoteIdentity) {
                const tracker = this.ensureMessageTracker(q, beforeSnapshot);
                tracker.pendingOps += 1;
                let readRev: number | undefined;
                let starredRev: number | undefined;
                if (readChanged) {
                  tracker.readRev += 1;
                  readRev = tracker.readRev;
                }
                if (starredChanged) {
                  tracker.starredRev += 1;
                  starredRev = tracker.starredRev;
                }
                this.markActiveSyncDirty(q, id, tracker);
                queuedFlagItems.push({
                  messageId: id,
                  subject: beforeSnapshot.subject,
                  ...(readRev !== undefined ? { readRev } : {}),
                  ...(starredRev !== undefined ? { starredRev } : {}),
                });
              }
            }
          }

          if (idsToRemove.size > 0) {
            idx.messages = idx.messages.filter((m) => !idsToRemove.has(m.id));
          }
        });

        for (const id of localArtifactsToRemove) {
          await this.storage.removeMessageArtifacts(accountId, id);
        }

        if (action.kind === "flag" && queuedFlagItems.length > 0) {
          this.enqueueAccountRemoteOp(accountId, {
            kind: "flag",
            items: queuedFlagItems,
            ...(action.read !== undefined ? { read: action.read } : {}),
            ...(action.starred !== undefined ? { starred: action.starred } : {}),
          });
        } else if (action.kind === "move" && queuedMoveItems.length > 0) {
          const moveTarget = this.resolveMoveTarget(action.folder, normalizedTargetMailbox);
          if (moveTarget) {
            this.enqueueAccountRemoteOp(accountId, {
              kind: "move",
              items: queuedMoveItems,
              targetFolder: action.folder,
              ...(action.folder === "custom" && normalizedTargetMailbox
                ? { targetMailbox: normalizedTargetMailbox }
                : {}),
              target: moveTarget,
            });
          }
        } else if (action.kind === "delete" && queuedDeleteItems.length > 0) {
          this.enqueueAccountRemoteOp(accountId, {
            kind: "delete",
            items: queuedDeleteItems,
          });
        }

        if (accountMutated) {
          touchedAccountIds.push(accountId);
        }
      });
    }

    if (touchedAccountIds.length > 0) {
      if (origin.source === "local_ui") {
        for (const item of succeededItems) {
          this.receiveAutomationCoordinator?.observeLocalUiMutation(item.accountId, item.id);
        }
      }
      const { counts } = await this.computeEffectiveCountsAndAccounts();
      this.emit({
        type: "updated",
        accountId: touchedAccountIds.length === 1 ? touchedAccountIds[0] : undefined,
        unreadCount: counts.inboxUnread,
      });
      for (const ev of batchDomainEvents) {
        this.emitDomainEvent(ev);
      }
    }

    return {
      succeededCount,
      failedCount,
      succeededItems,
      ...(firstError ? { firstError } : {}),
    };
  }

  async sendEmail(input: {
    accountId: string;
    fromAddress?: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    text: string;
    html?: string;
    inReplyTo?: string;
    references?: string[];
    draftId?: string;
    draftAccountId?: string;
    draftAttachmentIds?: string[];
    attachments?: OutgoingAttachment[];
    origin?: EmailEventOrigin;
  }): Promise<MessageSummary> {
    const account = await this.storage.getDecryptedAccount(input.accountId);
    if (!account) {
      throw new Error("Account not found");
    }

    const resolvedFrom = resolveOutgoingFrom(account, input.fromAddress);

    const draftOwnerId = input.draftAccountId ?? account.id;
    let draftSummary: MessageSummary | undefined;
    if (input.draftId) {
      await this.waitForPendingImapMoves(draftOwnerId, input.draftId);
      const draftIdx = await this.storage.loadAccountIndex(draftOwnerId);
      const candidate = draftIdx.messages.find((m) => m.id === input.draftId);
      if (candidate?.folder === "drafts") {
        draftSummary = candidate;
      }
    }
    const validDraftId = draftSummary?.id;
    const draftAttachments: OutgoingAttachment[] = [];
    if (validDraftId && input.draftAttachmentIds && input.draftAttachmentIds.length > 0) {
      const draftBody = await this.storage.loadMessageBody(draftOwnerId, validDraftId);
      if (draftBody) {
        const keepSet = new Set(input.draftAttachmentIds);
        for (const meta of draftBody.attachments) {
          if (!keepSet.has(meta.id)) continue;
          const content = await this.storage.loadAttachmentBuffer(
            draftOwnerId,
            validDraftId,
            meta.id,
          );
          if (content) {
            draftAttachments.push({
              filename: meta.filename,
              contentType: meta.contentType,
              contentBase64: content.toString("base64"),
            });
          }
        }
      }
    }

    const mergedAttachments = [...draftAttachments, ...(input.attachments ?? [])];

    const { messageId, raw: sentRaw } = await sendSmtpMail(
      {
        host: account.smtpHost,
        port: account.smtpPort,
        security: account.smtpSecurity,
        username: account.smtpUsername?.trim() || account.username,
        password: account.password,
      },
      {
        fromName: resolvedFrom.fromName,
        fromEmail: resolvedFrom.fromEmail,
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject: input.subject,
        text: input.text,
        html: input.html,
        inReplyTo: input.inReplyTo,
        references: input.references,
        attachments: mergedAttachments.length > 0 ? mergedAttachments : undefined,
      },
    );

    const id = `local:sent:${randomUUID()}`;
    const now = new Date().toISOString();
    const savedAttachments = mergedAttachments.map((att, index) => {
      const content = Buffer.from(att.contentBase64, "base64");
      return {
        meta: {
          id: `att-${index}-${randomUUID().slice(0, 8)}`,
          filename: att.filename,
          contentType: att.contentType || "application/octet-stream",
          size: content.length,
        },
        content,
      };
    });

    const summary: MessageSummary = {
      id,
      accountId: account.id,
      folder: "sent",
      messageId,
      subject: input.subject.trim(),
      from: resolvedFrom.fromName
        ? { name: resolvedFrom.fromName, address: resolvedFrom.fromEmail }
        : { address: resolvedFrom.fromEmail },
      to: input.to.map(parseSimpleAddress),
      cc: input.cc && input.cc.length > 0 ? input.cc.map(parseSimpleAddress) : undefined,
      date: now,
      snippet: makeSnippet(input.text || input.subject),
      read: true,
      starred: false,
      hasAttachments: savedAttachments.length > 0,
      attachmentCount: savedAttachments.length,
      size: estimateMessageSize(
        input.text,
        input.html ?? null,
        savedAttachments.map((a) => a.meta),
      ),
    };

    await this.storage.saveMessageBody(
      account.id,
      id,
      {
        bcc: input.bcc && input.bcc.length > 0 ? input.bcc.map(parseSimpleAddress) : undefined,
        text: input.text,
        html: input.html ?? null,
        attachments: savedAttachments.map((a) => a.meta),
        hasExternalImages: false,
        externalImageOrigins: [],
        inReplyTo: input.inReplyTo,
        references: input.references,
      },
      savedAttachments.map((a) => ({ id: a.meta.id, content: a.content })),
      sentRaw,
    );

    let draftOwnerAccount: DecryptedAccount | null = null;
    let finishTrackedDraftDelete: (() => void) | null = null;
    if (
      validDraftId &&
      draftSummary?.folder === "drafts" &&
      draftSummary.remoteMailbox &&
      draftSummary.remoteUid &&
      !draftSummary.id.startsWith("pop3:")
    ) {
      draftOwnerAccount =
        draftOwnerId === account.id
          ? account
          : await this.storage.getDecryptedAccount(draftOwnerId);
      if (draftOwnerAccount?.receiveProtocol === "imap") {
        const trackedDelete = new Promise<void>((resolve) => {
          finishTrackedDraftDelete = resolve;
        });
        this.trackPendingImapMove(draftOwnerId, validDraftId, trackedDelete);
      }
    }

    try {
      let remoteDraftDeleted = false;
      if (
        validDraftId &&
        draftSummary?.folder === "drafts" &&
        draftSummary.remoteMailbox &&
        draftSummary.remoteUid &&
        draftOwnerAccount?.receiveProtocol === "imap"
      ) {
        remoteDraftDeleted = await this.imapOps
          .deleteImapMessagePermanently(
            {
              host: draftOwnerAccount.receiveHost,
              port: draftOwnerAccount.receivePort,
              security: draftOwnerAccount.receiveSecurity,
              username: draftOwnerAccount.username,
              password: draftOwnerAccount.password,
            },
            draftSummary.remoteMailbox,
            draftSummary.remoteUid,
          )
          .then(
            () => true,
            () => false,
          );
      }

      let removedLocalDraft = false;
      await this.storage.mutateAccountIndex(account.id, (idx) => {
        idx.messages.unshift(summary);
        if (validDraftId && draftOwnerId === account.id) {
          const removedDraft = idx.messages.find((m) => m.id === validDraftId);
          if (removedDraft?.folder === "drafts") {
            removedLocalDraft = true;
            idx.messages = idx.messages.filter((m) => m.id !== validDraftId);
            if (
              remoteDraftDeleted &&
              removedDraft.remoteMailbox &&
              removedDraft.remoteUid &&
              account.receiveProtocol === "imap" &&
              !removedDraft.id.startsWith("pop3:")
            ) {
              idx.deletedRemoteUids = appendDeletedRemoteUid(
                idx.deletedRemoteUids,
                encodeScopedUid(removedDraft.remoteMailbox, removedDraft.remoteUid),
              );
            }
          }
        }
      });

      if (validDraftId) {
        if (draftOwnerId !== account.id) {
          const isImapDraftOwner = draftOwnerAccount?.receiveProtocol === "imap";
          await this.storage.mutateAccountIndex(draftOwnerId, (idx) => {
            const removedDraft = idx.messages.find((m) => m.id === validDraftId);
            if (removedDraft?.folder === "drafts") {
              removedLocalDraft = true;
              idx.messages = idx.messages.filter((m) => m.id !== validDraftId);
              if (
                remoteDraftDeleted &&
                removedDraft.remoteMailbox &&
                removedDraft.remoteUid &&
                isImapDraftOwner &&
                !removedDraft.id.startsWith("pop3:")
              ) {
                idx.deletedRemoteUids = appendDeletedRemoteUid(
                  idx.deletedRemoteUids,
                  encodeScopedUid(removedDraft.remoteMailbox, removedDraft.remoteUid),
                );
              }
            }
          });
        }
        if (removedLocalDraft) {
          await this.storage.removeMessageArtifacts(draftOwnerId, validDraftId);
        }
      }
    } finally {
      if (finishTrackedDraftDelete) {
        (finishTrackedDraftDelete as () => void)();
      }
    }

    if (account.allowCustomFromPrefix && resolvedFrom.localPart) {
      await this.storage.recordRecentFromPrefix(account.id, resolvedFrom.localPart).catch(() => {});
    }

    this.emit({ type: "updated", accountId: account.id });
    this.emitDomainEvent({
      type: "on_sent",
      message: summary,
      origin: input.origin ?? { source: "local_ui" },
    });
    return summary;
  }

  async saveDraft(input: {
    id?: string;
    accountId: string;
    previousAccountId?: string;
    fromAddress?: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    text: string;
    inReplyTo?: string;
    references?: string[];
    attachments?: OutgoingAttachment[];
    keepAttachmentIds?: string[];
  }): Promise<MessageSummary> {
    const account = await this.storage.getDecryptedAccount(input.accountId);
    if (!account) {
      throw new Error("Account not found");
    }

    let draftFrom: EmailAddress =
      account.receiveProtocol === "none"
        ? { address: account.email }
        : { name: account.name, address: account.email };
    if (input.fromAddress?.trim()) {
      const resolved = resolveOutgoingFrom(account, input.fromAddress);
      draftFrom = resolved.fromName
        ? { name: resolved.fromName, address: resolved.fromEmail }
        : { address: resolved.fromEmail };
    }

    const sourceAccountId = input.previousAccountId ?? account.id;
    let existingDraft: MessageSummary | undefined;
    if (input.id) {
      await this.waitForPendingImapMoves(sourceAccountId, input.id);
      const sourceIdx = await this.storage.loadAccountIndex(sourceAccountId);
      const candidate = sourceIdx.messages.find((m) => m.id === input.id);
      if (candidate?.folder === "drafts") {
        existingDraft = candidate;
      }
    }
    const existingDraftId = existingDraft?.id;

    const keptAttachments: Array<{ meta: AttachmentMeta; content: Buffer }> = [];
    if (existingDraftId && input.keepAttachmentIds && input.keepAttachmentIds.length > 0) {
      const existingBody = await this.storage.loadMessageBody(sourceAccountId, existingDraftId);
      if (existingBody) {
        const keepSet = new Set(input.keepAttachmentIds);
        for (const meta of existingBody.attachments) {
          if (!keepSet.has(meta.id)) continue;
          const content = await this.storage.loadAttachmentBuffer(
            sourceAccountId,
            existingDraftId,
            meta.id,
          );
          if (content) {
            keptAttachments.push({ meta, content });
          }
        }
      }
    }

    const newAttachments = (input.attachments ?? []).map((att, index) => {
      const content = Buffer.from(att.contentBase64, "base64");
      return {
        meta: {
          id: `att-${keptAttachments.length + index}-${randomUUID().slice(0, 8)}`,
          filename: att.filename,
          contentType: att.contentType || "application/octet-stream",
          size: content.length,
        } as AttachmentMeta,
        content,
      };
    });

    const allAttachments = [...keptAttachments, ...newAttachments];
    const now = new Date().toISOString();
    const toList = input.to.map(parseSimpleAddress);
    const ccList = input.cc && input.cc.length > 0 ? input.cc.map(parseSimpleAddress) : undefined;
    const bccList =
      input.bcc && input.bcc.length > 0 ? input.bcc.map(parseSimpleAddress) : undefined;
    const starred = existingDraft?.starred ?? false;

    const sameAccountReplace =
      account.receiveProtocol === "imap" &&
      sourceAccountId === account.id &&
      existingDraft?.folder === "drafts" &&
      existingDraft.remoteMailbox &&
      existingDraft.remoteUid &&
      !existingDraft.id.startsWith("pop3:")
        ? { mailbox: existingDraft.remoteMailbox, uid: existingDraft.remoteUid }
        : undefined;

    let id =
      sourceAccountId === account.id && existingDraftId?.startsWith("local:draft:")
        ? existingDraftId
        : `local:draft:${randomUUID()}`;
    let remoteMailbox: string | undefined;
    let remoteUid: string | undefined;
    let messageId: string | undefined;
    let rawDraftBuf: Buffer | undefined;

    let finishTrackedSave: (() => void) | null = null;
    if (account.receiveProtocol === "imap") {
      const trackedSave = new Promise<void>((resolve) => {
        finishTrackedSave = resolve;
      });
      this.trackPendingImapMove(account.id, existingDraftId ?? id, trackedSave);
    }

    let summary!: MessageSummary;
    try {
      let replacedRemoteDeleted = false;
      if (account.receiveProtocol === "imap") {
        const domain = extractEmailDomain(draftFrom.address) || "local.paseo";
        const draftMessageId = `<draft-${randomUUID()}@${domain}>`;
        const draftDetailForEml: MessageDetail = {
          id,
          accountId: account.id,
          folder: "drafts",
          messageId: draftMessageId,
          subject: input.subject.trim(),
          from: draftFrom,
          to: toList,
          cc: ccList,
          bcc: bccList,
          date: now,
          snippet: makeSnippet(input.text || input.subject),
          read: true,
          starred,
          hasAttachments: allAttachments.length > 0,
          attachmentCount: allAttachments.length,
          text: input.text,
          html: null,
          attachments: allAttachments.map((a) => a.meta),
          hasExternalImages: false,
          externalImageOrigins: [],
          inReplyTo: input.inReplyTo,
          references: input.references,
        };
        const synthesized = await synthesizeEmlBuffer(
          draftDetailForEml,
          allAttachments.map((a) => ({
            filename: a.meta.filename,
            contentType: a.meta.contentType,
            content: a.content,
          })),
        );

        const remoteResult = await this.imapOps.appendImapDraft(
          {
            host: account.receiveHost,
            port: account.receivePort,
            security: account.receiveSecurity,
            username: account.username,
            password: account.password,
          },
          synthesized,
          {
            replace: sameAccountReplace,
            date: new Date(now),
            starred,
          },
        );

        if (remoteResult) {
          replacedRemoteDeleted = remoteResult.replacedDeleted === true;
          messageId = draftMessageId;
          rawDraftBuf = synthesized;
          if (remoteResult.uid) {
            id = `imap:${remoteResult.mailbox}:${remoteResult.uid}`;
            remoteMailbox = remoteResult.mailbox;
            remoteUid = remoteResult.uid;
          } else {
            id = `local:draft:${randomUUID()}`;
            remoteMailbox = undefined;
            remoteUid = undefined;
          }
        }
      }

      summary = {
        id,
        accountId: account.id,
        folder: "drafts",
        ...(remoteUid ? { remoteUid } : {}),
        ...(remoteMailbox ? { remoteMailbox } : {}),
        ...(messageId ? { messageId } : {}),
        subject: input.subject.trim(),
        from: draftFrom,
        to: toList,
        cc: ccList,
        date: now,
        snippet: makeSnippet(input.text || input.subject),
        read: true,
        starred,
        hasAttachments: allAttachments.length > 0,
        attachmentCount: allAttachments.length,
        size: rawDraftBuf
          ? rawDraftBuf.length
          : estimateMessageSize(input.text, null, allAttachments.map((a) => a.meta)),
      };

      await this.storage.saveMessageBody(
        account.id,
        id,
        {
          bcc: bccList,
          text: input.text,
          html: null,
          attachments: allAttachments.map((a) => a.meta),
          hasExternalImages: false,
          externalImageOrigins: [],
          inReplyTo: input.inReplyTo,
          references: input.references,
        },
        allAttachments.map((a) => ({ id: a.meta.id, content: a.content })),
        rawDraftBuf,
      );

      let removedOldSameAccountDraft = false;
      await this.storage.mutateAccountIndex(account.id, (idx) => {
        if (sourceAccountId === account.id && existingDraftId && existingDraftId !== id) {
          const oldEntry = idx.messages.find((m) => m.id === existingDraftId);
          if (oldEntry?.folder === "drafts") {
            removedOldSameAccountDraft = true;
            idx.messages = idx.messages.filter((m) => m.id !== existingDraftId);
          }
        }
        if (
          replacedRemoteDeleted &&
          sameAccountReplace &&
          (remoteMailbox !== sameAccountReplace.mailbox || remoteUid !== sameAccountReplace.uid)
        ) {
          idx.deletedRemoteUids = appendDeletedRemoteUid(
            idx.deletedRemoteUids,
            encodeScopedUid(sameAccountReplace.mailbox, sameAccountReplace.uid),
          );
        }
        const existingIdx = idx.messages.findIndex((m) => m.id === id);
        if (existingIdx >= 0) {
          idx.messages[existingIdx] = summary;
        } else {
          idx.messages.unshift(summary);
        }
      });

      if (removedOldSameAccountDraft && existingDraftId) {
        await this.storage.removeMessageArtifacts(account.id, existingDraftId);
      }
    } finally {
      if (finishTrackedSave) {
        (finishTrackedSave as () => void)();
      }
    }

    if (
      input.previousAccountId &&
      input.previousAccountId !== account.id &&
      existingDraftId &&
      existingDraft?.folder === "drafts"
    ) {
      const oldId = existingDraftId;
      let prevRemoteDeleted = false;
      let finishTrackedPrevDelete: (() => void) | null = null;
      const prevAccount =
        existingDraft.remoteMailbox &&
        existingDraft.remoteUid &&
        !existingDraft.id.startsWith("pop3:")
          ? await this.storage.getDecryptedAccount(input.previousAccountId)
          : null;

      if (prevAccount?.receiveProtocol === "imap") {
        const trackedPrevDelete = new Promise<void>((resolve) => {
          finishTrackedPrevDelete = resolve;
        });
        this.trackPendingImapMove(input.previousAccountId, oldId, trackedPrevDelete);
      }

      try {
        if (
          prevAccount?.receiveProtocol === "imap" &&
          existingDraft.remoteMailbox &&
          existingDraft.remoteUid
        ) {
          prevRemoteDeleted = await this.imapOps
            .deleteImapMessagePermanently(
              {
                host: prevAccount.receiveHost,
                port: prevAccount.receivePort,
                security: prevAccount.receiveSecurity,
                username: prevAccount.username,
                password: prevAccount.password,
              },
              existingDraft.remoteMailbox,
              existingDraft.remoteUid,
            )
            .then(
              () => true,
              () => false,
            );
        }

        let removedPrevDraft = false;
        await this.storage.mutateAccountIndex(input.previousAccountId, (idx) => {
          const oldEntry = idx.messages.find((m) => m.id === oldId);
          if (oldEntry?.folder === "drafts") {
            removedPrevDraft = true;
            idx.messages = idx.messages.filter((m) => m.id !== oldId);
            if (
              prevRemoteDeleted &&
              oldEntry.remoteMailbox &&
              oldEntry.remoteUid
            ) {
              idx.deletedRemoteUids = appendDeletedRemoteUid(
                idx.deletedRemoteUids,
                encodeScopedUid(oldEntry.remoteMailbox, oldEntry.remoteUid),
              );
            }
          }
        });
        if (removedPrevDraft) {
          await this.storage.removeMessageArtifacts(input.previousAccountId, oldId);
        }
      } finally {
        if (finishTrackedPrevDelete) {
          (finishTrackedPrevDelete as () => void)();
        }
      }
    }

    this.emit({ type: "updated", accountId: account.id });
    return summary;
  }

  async getAttachment(input: {
    accountId: string;
    messageId: string;
    attachmentId: string;
    saveToDownloads?: boolean;
    saveDir?: string;
  }) {
    const detail = await this.getMessage(input.accountId, input.messageId);
    const meta = detail.attachments.find((a) => a.id === input.attachmentId);
    if (!meta) {
      throw new Error("Attachment not found");
    }

    const buffer = await this.storage.loadAttachmentBuffer(
      input.accountId,
      input.messageId,
      input.attachmentId,
    );
    if (!buffer) {
      throw new Error("Attachment data unavailable");
    }

    if (input.saveToDownloads || input.saveDir) {
      const targetPath = await writeUniqueDownloadFile(
        meta.filename,
        buffer,
        input.saveDir ?? join(homedir(), "Downloads"),
      );
      return {
        filename: meta.filename,
        contentType: meta.contentType,
        size: buffer.length,
        savedPath: targetPath,
      };
    }

    return {
      filename: meta.filename,
      contentType: meta.contentType,
      size: buffer.length,
      contentBase64: buffer.toString("base64"),
    };
  }

  async exportMessage(input: {
    accountId: string;
    id: string;
    format: ExportFormat;
    saveToDownloads?: boolean;
  }): Promise<{
    filename: string;
    contentType: string;
    size: number;
    savedPath?: string;
    contentBase64?: string;
  }> {
    const contentType = "message/rfc822";
    const idx = await this.storage.loadAccountIndex(input.accountId);
    const summary = idx.messages.find((m) => m.id === input.id);
    if (!summary) {
      throw new Error("Message not found");
    }
    const subject = summary.subject;
    const dateIso = summary.date;

    let rawBuf: Buffer | null = null;
    try {
      ({ rawBuf } = await this.loadOrFetchRawMessage(input.accountId, input.id));
    } catch (err) {
      if (err instanceof Error && err.message === "Message not found") {
        throw err;
      }
      // Offline or remote message gone: fall back to synthesizing RFC 5322 EML from cached body
      rawBuf = null;
    }

    let buffer: Buffer;
    if (rawBuf) {
      buffer = rawBuf;
    } else {
      const detail = await this.getMessage(input.accountId, input.id);
      const attachments: ExportAttachmentInput[] = [];
      for (const att of detail.attachments) {
        const content = await this.storage.loadAttachmentBuffer(
          input.accountId,
          input.id,
          att.id,
        );
        if (content) {
          attachments.push({
            filename: att.filename,
            contentType: att.contentType,
            content,
          });
        }
      }
      buffer = await synthesizeEmlBuffer(detail, attachments);
    }

    const filename = buildExportFilename(subject, dateIso, input.format);

    if (input.saveToDownloads) {
      const savedPath = await writeUniqueDownloadFile(filename, buffer);
      return {
        filename: basename(savedPath),
        contentType,
        size: buffer.length,
        savedPath,
      };
    }

    return {
      filename,
      contentType,
      size: buffer.length,
      contentBase64: buffer.toString("base64"),
    };
  }
}
