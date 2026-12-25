import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  isValidProviderModel,
  TriggerGlobalConfigSchema,
  TriggerRuleSchema,
  TriggerRunRecordSchema,
  type AccountPublic,
  type AttachmentMeta,
  type CustomFolderCount,
  type EmailAddress,
  type FolderCounts,
  type FolderId,
  type MessageDetail,
  type MessageSummary,
  type ReceiveProtocol,
  type SecurityMode,
  type SubscribedMailbox,
  type TriggerGlobalConfig,
  type TriggerRule,
  type TriggerRunRecord,
} from "../shared/contracts";
import { pruneTriggerRuns } from "../shared/triggers";
import { SecretBox } from "./crypto";

export interface StoredAccountRecord {
  id: string;
  name: string;
  email: string;
  color: string;
  presetId: string;
  receiveProtocol: ReceiveProtocol;
  receiveHost: string;
  receivePort: number;
  receiveSecurity: SecurityMode;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: SecurityMode;
  username: string;
  smtpUsername?: string;
  encryptedPassword: string;
  allowCustomFromPrefix?: boolean;
  recentFromPrefixes?: string[];
  subscribedMailboxes?: SubscribedMailbox[];
  lastSyncAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface DecryptedAccount extends StoredAccountRecord {
  password: string;
}

export interface StoredMessageBody {
  bcc?: EmailAddress[];
  text: string;
  html: string | null;
  attachments: AttachmentMeta[];
  hasExternalImages: boolean;
  externalImageOrigins: string[];
  inReplyTo?: string;
  references?: string[];
}

export interface SearchMessagesParams {
  folder?: FolderId | "all";
  remoteMailbox?: string;
  accountId?: string | null;
  allowedAccountIds?: readonly string[];
  query?: string;
  from?: string;
  unreadOnly?: boolean;
  starredOnly?: boolean;
  hasAttachments?: boolean;
  after?: string;
  before?: string;
  includeTrashSpam?: boolean;
  limit?: number;
  offset?: number;
}

interface AccountIndexFile {
  messages: MessageSummary[];
  deletedRemoteUids: string[];
}

export interface StoredTriggersFile {
  config: TriggerGlobalConfig;
  rules: TriggerRule[];
}

const DEFAULT_TRIGGER_GLOBAL_CONFIG: TriggerGlobalConfig = TriggerGlobalConfigSchema.parse({});

const SAFE_ACCOUNT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function assertSafeAccountId(accountId: string): void {
  if (typeof accountId !== "string" || !SAFE_ACCOUNT_ID_RE.test(accountId)) {
    throw new Error("Invalid account ID");
  }
}

function safeArtifactKey(id: string): string {
  return createHash("sha256").update(id, "utf8").digest("hex").slice(0, 32);
}

function defaultDataDir(): string {
  return process.env.PASEO_EMAIL_DATA_DIR?.trim() || join(homedir(), ".paseo", "plugin-data", "paseo-email");
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function atomicWriteFile(filePath: string, data: string | Buffer, mode = 0o600): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, data, { mode });
    await chmod(tmp, mode).catch(() => {});
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export class EmailStorage {
  readonly dataDir: string;
  private readonly secretBox: SecretBox;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(dataDir: string = defaultDataDir()) {
    this.dataDir = dataDir;
    this.secretBox = new SecretBox(dataDir);
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.locks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) {
        this.locks.delete(key);
      }
    }
  }

  private accountsPath(): string {
    return join(this.dataDir, "accounts.json");
  }

  private triggersPath(): string {
    return join(this.dataDir, "triggers.json");
  }

  private triggerRunsPath(): string {
    return join(this.dataDir, "trigger-runs.json");
  }

  private accountDir(accountId: string): string {
    assertSafeAccountId(accountId);
    const accountsRoot = resolve(this.dataDir, "accounts");
    const dir = resolve(accountsRoot, accountId);
    if (dir === accountsRoot || !dir.startsWith(`${accountsRoot}${sep}`)) {
      throw new Error("Invalid account directory");
    }
    return dir;
  }

  private accountIndexPath(accountId: string): string {
    return join(this.accountDir(accountId), "messages.json");
  }

  private bodyPath(accountId: string, messageId: string): string {
    return join(this.accountDir(accountId), "bodies", `${safeArtifactKey(messageId)}.json`);
  }

  private rawPath(accountId: string, messageId: string): string {
    return join(this.accountDir(accountId), "raw", `${safeArtifactKey(messageId)}.eml`);
  }

  private attachmentDir(accountId: string, messageId: string): string {
    return join(this.accountDir(accountId), "attachments", safeArtifactKey(messageId));
  }

  private attachmentPath(accountId: string, messageId: string, attachmentId: string): string {
    return join(this.attachmentDir(accountId, messageId), safeArtifactKey(attachmentId));
  }

  async accountExists(accountId: string): Promise<boolean> {
    if (typeof accountId !== "string" || !SAFE_ACCOUNT_ID_RE.test(accountId)) {
      return false;
    }
    const accounts = await this.listStoredAccounts();
    return accounts.some((a) => a.id === accountId);
  }

  async listStoredAccounts(): Promise<StoredAccountRecord[]> {
    try {
      const raw = await readFile(this.accountsPath(), "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as StoredAccountRecord[]) : [];
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
  }

  async getDecryptedAccount(accountId: string): Promise<DecryptedAccount | null> {
    const accounts = await this.listStoredAccounts();
    const record = accounts.find((a) => a.id === accountId);
    if (!record) return null;
    const password = await this.secretBox.decrypt(record.encryptedPassword);
    return { ...record, password };
  }

  async listDecryptedAccounts(): Promise<DecryptedAccount[]> {
    const accounts = await this.listStoredAccounts();
    return Promise.all(
      accounts.map(async (record) => ({
        ...record,
        password: await this.secretBox.decrypt(record.encryptedPassword),
      })),
    );
  }

  async saveAccount(record: Omit<StoredAccountRecord, "encryptedPassword"> & { password?: string }): Promise<StoredAccountRecord> {
    assertSafeAccountId(record.id);
    return this.withLock("accounts", async () => {
      const accounts = await this.listStoredAccounts();
      const idx = accounts.findIndex((a) => a.id === record.id);
      const existingRecord = idx >= 0 ? accounts[idx] : undefined;
      let encryptedPassword = existingRecord ? existingRecord.encryptedPassword : "";
      if (record.password !== undefined && record.password !== "") {
        encryptedPassword = await this.secretBox.encrypt(record.password);
      }

      const recentFromPrefixes =
        record.recentFromPrefixes !== undefined
          ? record.recentFromPrefixes
          : existingRecord?.recentFromPrefixes;

      const rawSubscribed =
        record.receiveProtocol === "imap"
          ? record.subscribedMailboxes !== undefined
            ? record.subscribedMailboxes
            : existingRecord?.subscribedMailboxes
          : [];
      const seenPaths = new Set<string>();
      const subscribedMailboxes: SubscribedMailbox[] = [];
      for (const item of Array.isArray(rawSubscribed) ? rawSubscribed : []) {
        const path = item?.path?.trim();
        if (!path || path.toUpperCase() === "INBOX" || seenPaths.has(path)) continue;
        seenPaths.add(path);
        const name = item?.name?.trim() || path;
        subscribedMailboxes.push({
          path,
          name,
          ...(item?.delimiter ? { delimiter: item.delimiter } : {}),
        });
      }

      const stored: StoredAccountRecord = {
        id: record.id,
        name: record.name,
        email: record.email,
        color: record.color,
        presetId: record.presetId,
        receiveProtocol: record.receiveProtocol,
        receiveHost: record.receiveHost,
        receivePort: record.receivePort,
        receiveSecurity: record.receiveSecurity,
        smtpHost: record.smtpHost,
        smtpPort: record.smtpPort,
        smtpSecurity: record.smtpSecurity,
        username: record.username,
        smtpUsername: record.smtpUsername ?? record.username,
        encryptedPassword,
        allowCustomFromPrefix: Boolean(record.allowCustomFromPrefix),
        recentFromPrefixes: Array.isArray(recentFromPrefixes) ? recentFromPrefixes : [],
        subscribedMailboxes,
        lastSyncAt: record.lastSyncAt,
        lastError: record.lastError,
        createdAt: record.createdAt,
      };

      if (idx >= 0) {
        accounts[idx] = stored;
      } else {
        accounts.push(stored);
      }

      await atomicWriteFile(this.accountsPath(), JSON.stringify(accounts, null, 2), 0o600);
      return stored;
    });
  }

  async updateAccountSyncStatus(
    accountId: string,
    patch: { lastSyncAt?: string | null; lastError?: string | null },
  ): Promise<void> {
    await this.withLock("accounts", async () => {
      const accounts = await this.listStoredAccounts();
      const idx = accounts.findIndex((a) => a.id === accountId);
      if (idx < 0) return;
      accounts[idx] = {
        ...accounts[idx],
        ...(patch.lastSyncAt !== undefined ? { lastSyncAt: patch.lastSyncAt } : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      };
      await atomicWriteFile(this.accountsPath(), JSON.stringify(accounts, null, 2), 0o600);
    });
  }

  async recordRecentFromPrefix(accountId: string, prefix: string, maxItems = 12): Promise<void> {
    const trimmed = prefix.trim();
    if (!trimmed) return;
    await this.withLock("accounts", async () => {
      const accounts = await this.listStoredAccounts();
      const idx = accounts.findIndex((a) => a.id === accountId);
      if (idx < 0) return;
      const prev = Array.isArray(accounts[idx].recentFromPrefixes)
        ? accounts[idx].recentFromPrefixes!
        : [];
      const lower = trimmed.toLowerCase();
      const next = [trimmed, ...prev.filter((item) => item.toLowerCase() !== lower)].slice(
        0,
        maxItems,
      );
      accounts[idx] = {
        ...accounts[idx],
        recentFromPrefixes: next,
      };
      await atomicWriteFile(this.accountsPath(), JSON.stringify(accounts, null, 2), 0o600);
    });
  }

  async pruneSubscribedMailboxes(
    accountId: string,
    pathsToRemove: ReadonlySet<string>,
  ): Promise<void> {
    if (pathsToRemove.size === 0) return;
    await this.withLock("accounts", async () => {
      const accounts = await this.listStoredAccounts();
      const idx = accounts.findIndex((a) => a.id === accountId);
      if (idx < 0) return;
      const prev = Array.isArray(accounts[idx].subscribedMailboxes)
        ? accounts[idx].subscribedMailboxes!
        : [];
      const next = prev.filter((item) => !pathsToRemove.has(item.path));
      if (next.length === prev.length) return;
      accounts[idx] = {
        ...accounts[idx],
        subscribedMailboxes: next,
      };
      await atomicWriteFile(this.accountsPath(), JSON.stringify(accounts, null, 2), 0o600);
    });
  }

  async deleteAccount(accountId: string): Promise<void> {
    const dir = this.accountDir(accountId);
    await this.withLock("accounts", async () => {
      await this.withLock(`index:${accountId}`, async () => {
        const accounts = await this.listStoredAccounts();
        const existed = accounts.some((a) => a.id === accountId);
        if (!existed) return;
        const next = accounts.filter((a) => a.id !== accountId);
        await atomicWriteFile(this.accountsPath(), JSON.stringify(next, null, 2), 0o600);
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      });
    });
  }

  async loadAccountIndex(accountId: string): Promise<AccountIndexFile> {
    try {
      const raw = await readFile(this.accountIndexPath(accountId), "utf8");
      const parsed = JSON.parse(raw) as Partial<AccountIndexFile>;
      return {
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        deletedRemoteUids: Array.isArray(parsed.deletedRemoteUids) ? parsed.deletedRemoteUids : [],
      };
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return { messages: [], deletedRemoteUids: [] };
      }
      throw error;
    }
  }

  async mutateAccountIndex<T>(
    accountId: string,
    mutator: (index: AccountIndexFile) => Promise<T> | T,
  ): Promise<T> {
    const indexPath = this.accountIndexPath(accountId);
    return this.withLock(`index:${accountId}`, async () => {
      if (!(await this.accountExists(accountId))) {
        return undefined as T;
      }
      const index = await this.loadAccountIndex(accountId);
      const result = await mutator(index);
      index.messages.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
      await atomicWriteFile(indexPath, JSON.stringify(index, null, 2), 0o600);
      return result;
    });
  }

  async saveMessageBody(
    accountId: string,
    messageId: string,
    body: StoredMessageBody,
    attachments?: readonly { id: string; content: Buffer }[],
    rawEml?: Buffer | string,
  ): Promise<void> {
    const bodyFile = this.bodyPath(accountId, messageId);
    const rawFile = rawEml !== undefined ? this.rawPath(accountId, messageId) : null;
    const attachmentFiles = (attachments ?? []).map((att) => ({
      path: this.attachmentPath(accountId, messageId, att.id),
      content: att.content,
    }));
    await this.withLock(`index:${accountId}`, async () => {
      if (!(await this.accountExists(accountId))) {
        return;
      }
      await atomicWriteFile(bodyFile, JSON.stringify(body), 0o600);
      if (rawFile && rawEml !== undefined) {
        await atomicWriteFile(rawFile, rawEml, 0o600);
      }
      for (const att of attachmentFiles) {
        await atomicWriteFile(att.path, att.content, 0o600);
      }
    });
  }

  async saveMessageRaw(
    accountId: string,
    messageId: string,
    rawEml: Buffer | string,
  ): Promise<void> {
    const rawFile = this.rawPath(accountId, messageId);
    await this.withLock(`index:${accountId}`, async () => {
      if (!(await this.accountExists(accountId))) {
        return;
      }
      await atomicWriteFile(rawFile, rawEml, 0o600);
    });
  }

  async loadMessageRaw(accountId: string, messageId: string): Promise<Buffer | null> {
    try {
      return await readFile(this.rawPath(accountId, messageId));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  async loadMessageBody(accountId: string, messageId: string): Promise<StoredMessageBody | null> {
    try {
      const raw = await readFile(this.bodyPath(accountId, messageId), "utf8");
      return JSON.parse(raw) as StoredMessageBody;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  async loadAttachmentBuffer(
    accountId: string,
    messageId: string,
    attachmentId: string,
  ): Promise<Buffer | null> {
    try {
      return await readFile(this.attachmentPath(accountId, messageId, attachmentId));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    }
  }

  async removeMessageArtifacts(accountId: string, messageId: string): Promise<void> {
    const bodyFile = this.bodyPath(accountId, messageId);
    const rawFile = this.rawPath(accountId, messageId);
    const attDir = this.attachmentDir(accountId, messageId);
    await rm(bodyFile, { force: true }).catch(() => {});
    await rm(rawFile, { force: true }).catch(() => {});
    await rm(attDir, {
      recursive: true,
      force: true,
    }).catch(() => {});
  }

  async computeCountsAndAccounts(options?: {
    excludedInboxUnreadKeys?: ReadonlySet<string>;
  }): Promise<{
    accounts: AccountPublic[];
    counts: FolderCounts;
    lastSyncAt: string | null;
  }> {
    const excludedInboxUnreadKeys = options?.excludedInboxUnreadKeys;
    const storedAccounts = await this.listStoredAccounts();
    const counts: FolderCounts = {
      inboxUnread: 0,
      inboxTotal: 0,
      starred: 0,
      sent: 0,
      drafts: 0,
      archive: 0,
      spam: 0,
      trash: 0,
    };

    let latestSync: string | null = null;
    const publicAccounts: AccountPublic[] = [];

    for (const acc of storedAccounts) {
      const idx = await this.loadAccountIndex(acc.id);
      const isSmtpOnly = acc.receiveProtocol === "none";
      const accCounts: FolderCounts = {
        inboxUnread: 0,
        inboxTotal: 0,
        starred: 0,
        sent: 0,
        drafts: 0,
        archive: 0,
        spam: 0,
        trash: 0,
      };
      const subscribedMailboxes =
        acc.receiveProtocol === "imap" && Array.isArray(acc.subscribedMailboxes)
          ? acc.subscribedMailboxes
          : [];
      const customFolderCounts: Record<string, CustomFolderCount> = {};
      for (const sub of subscribedMailboxes) {
        customFolderCounts[sub.path] = { total: 0, unread: 0 };
      }

      for (const msg of idx.messages) {
        if (
          isSmtpOnly &&
          (msg.folder === "inbox" ||
            msg.folder === "archive" ||
            msg.folder === "spam" ||
            msg.folder === "custom")
        ) {
          continue;
        }
        if (msg.folder === "inbox") {
          counts.inboxTotal += 1;
          accCounts.inboxTotal += 1;
          if (!msg.read && !excludedInboxUnreadKeys?.has(`${acc.id}\0${msg.id}`)) {
            counts.inboxUnread += 1;
            accCounts.inboxUnread += 1;
          }
        } else if (msg.folder === "sent") {
          counts.sent += 1;
          accCounts.sent += 1;
        } else if (msg.folder === "drafts") {
          counts.drafts += 1;
          accCounts.drafts += 1;
        } else if (msg.folder === "archive") {
          counts.archive += 1;
          accCounts.archive += 1;
        } else if (msg.folder === "spam") {
          counts.spam += 1;
          accCounts.spam += 1;
        } else if (msg.folder === "trash") {
          counts.trash += 1;
          accCounts.trash += 1;
        } else if (msg.folder === "custom" && msg.remoteMailbox) {
          const entry = customFolderCounts[msg.remoteMailbox] ?? { total: 0, unread: 0 };
          entry.total += 1;
          if (!msg.read) entry.unread += 1;
          customFolderCounts[msg.remoteMailbox] = entry;
        }
        if (msg.starred && msg.folder !== "trash" && msg.folder !== "spam") {
          counts.starred += 1;
          accCounts.starred += 1;
        }
      }

      if (acc.lastSyncAt && (!latestSync || acc.lastSyncAt > latestSync)) {
        latestSync = acc.lastSyncAt;
      }

      publicAccounts.push({
        id: acc.id,
        name: acc.name,
        email: acc.email,
        color: acc.color,
        presetId: acc.presetId,
        receiveProtocol: acc.receiveProtocol,
        receiveHost: acc.receiveHost,
        receivePort: acc.receivePort,
        receiveSecurity: acc.receiveSecurity,
        smtpHost: acc.smtpHost,
        smtpPort: acc.smtpPort,
        smtpSecurity: acc.smtpSecurity,
        username: acc.username,
        smtpUsername: acc.smtpUsername || acc.username,
        allowCustomFromPrefix: Boolean(acc.allowCustomFromPrefix),
        recentFromPrefixes: Array.isArray(acc.recentFromPrefixes) ? acc.recentFromPrefixes : [],
        subscribedMailboxes,
        lastSyncAt: acc.lastSyncAt,
        lastError: acc.lastError,
        unreadCount: accCounts.inboxUnread,
        folderCounts: accCounts,
        customFolderCounts,
        createdAt: acc.createdAt,
      });
    }

    return { accounts: publicAccounts, counts, lastSyncAt: latestSync };
  }

  async queryMessages(params: {
    folder: FolderId;
    remoteMailbox?: string;
    accountId?: string | null;
    query?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ messages: MessageSummary[]; total: number; counts: FolderCounts }> {
    const accounts = await this.listStoredAccounts();
    const targetAccounts = params.accountId
      ? accounts.filter((a) => a.id === params.accountId)
      : accounts;

    const all: MessageSummary[] = [];
    const counts: FolderCounts = {
      inboxUnread: 0,
      inboxTotal: 0,
      starred: 0,
      sent: 0,
      drafts: 0,
      archive: 0,
      spam: 0,
      trash: 0,
    };

    for (const acc of targetAccounts) {
      const isSmtpOnly = acc.receiveProtocol === "none";
      const idx = await this.loadAccountIndex(acc.id);
      for (const msg of idx.messages) {
        if (
          isSmtpOnly &&
          (msg.folder === "inbox" ||
            msg.folder === "archive" ||
            msg.folder === "spam" ||
            msg.folder === "custom")
        ) {
          continue;
        }
        if (msg.folder === "inbox") {
          counts.inboxTotal += 1;
          if (!msg.read) counts.inboxUnread += 1;
        } else if (msg.folder === "sent") {
          counts.sent += 1;
        } else if (msg.folder === "drafts") {
          counts.drafts += 1;
        } else if (msg.folder === "archive") {
          counts.archive += 1;
        } else if (msg.folder === "spam") {
          counts.spam += 1;
        } else if (msg.folder === "trash") {
          counts.trash += 1;
        }
        if (msg.starred && msg.folder !== "trash" && msg.folder !== "spam") {
          counts.starred += 1;
        }

        const matchesFolder =
          params.folder === "starred"
            ? msg.starred && msg.folder !== "trash" && msg.folder !== "spam"
            : params.folder === "custom"
              ? msg.folder === "custom" &&
                Boolean(params.remoteMailbox) &&
                msg.remoteMailbox === params.remoteMailbox
              : msg.folder === params.folder;
        if (matchesFolder) {
          all.push(msg);
        }
      }
    }

    all.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));

    const q = params.query?.trim().toLowerCase();
    const filtered = q
      ? all.filter((msg) => {
          const hay = [
            msg.subject,
            msg.snippet,
            msg.from.name ?? "",
            msg.from.address,
            ...(msg.replyTo ?? []).map((r) => `${r.name ?? ""} ${r.address}`),
            ...msg.to.map((t) => `${t.name ?? ""} ${t.address}`),
          ]
            .join(" ")
            .toLowerCase();
          return hay.includes(q);
        })
      : all;

    const offset = params.offset ?? 0;
    const limit = params.limit ?? 100;
    return {
      messages: filtered.slice(offset, offset + limit),
      total: filtered.length,
      counts,
    };
  }

  async searchMessages(
    params: SearchMessagesParams,
  ): Promise<{ messages: MessageSummary[]; total: number }> {
    const accounts = await this.listStoredAccounts();
    const allowedSet =
      params.allowedAccountIds !== undefined ? new Set(params.allowedAccountIds) : null;

    const targetAccounts = accounts.filter((acc) => {
      if (allowedSet && !allowedSet.has(acc.id)) return false;
      if (params.accountId && acc.id !== params.accountId) return false;
      return true;
    });

    const folder = params.folder ?? "all";
    const includeTrashSpam = params.includeTrashSpam ?? false;
    const q = params.query?.trim().toLowerCase() ?? "";
    const fromQ = params.from?.trim().toLowerCase() ?? "";

    let afterMs: number | null = null;
    if (params.after?.trim()) {
      const parsed = Date.parse(params.after.trim());
      if (Number.isFinite(parsed)) {
        afterMs = parsed;
      }
    }

    let beforeMs: number | null = null;
    if (params.before?.trim()) {
      const trimmedBefore = params.before.trim();
      const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmedBefore)
        ? Date.parse(`${trimmedBefore}T23:59:59.999Z`)
        : Date.parse(trimmedBefore);
      if (Number.isFinite(parsed)) {
        beforeMs = parsed;
      }
    }

    const matched: MessageSummary[] = [];

    for (const acc of targetAccounts) {
      const isSmtpOnly = acc.receiveProtocol === "none";
      const idx = await this.loadAccountIndex(acc.id);
      for (const msg of idx.messages) {
        if (
          isSmtpOnly &&
          (msg.folder === "inbox" ||
            msg.folder === "archive" ||
            msg.folder === "spam" ||
            msg.folder === "custom")
        ) {
          continue;
        }

        let matchesFolder = false;
        if (folder === "all") {
          if (params.remoteMailbox) {
            matchesFolder = msg.folder === "custom" && msg.remoteMailbox === params.remoteMailbox;
          } else {
            matchesFolder = includeTrashSpam || (msg.folder !== "trash" && msg.folder !== "spam");
          }
        } else if (folder === "starred") {
          matchesFolder = msg.starred && msg.folder !== "trash" && msg.folder !== "spam";
        } else if (folder === "custom") {
          matchesFolder =
            msg.folder === "custom" &&
            (!params.remoteMailbox || msg.remoteMailbox === params.remoteMailbox);
        } else {
          matchesFolder = msg.folder === folder;
        }
        if (!matchesFolder) continue;

        if (params.unreadOnly && msg.read) continue;
        if (params.starredOnly && !msg.starred) continue;
        if (params.hasAttachments && !msg.hasAttachments && msg.attachmentCount <= 0) continue;

        if (fromQ) {
          const fromHay = `${msg.from.name ?? ""} ${msg.from.address}`.toLowerCase();
          if (!fromHay.includes(fromQ)) continue;
        }

        if (afterMs !== null || beforeMs !== null) {
          const msgMs = Date.parse(msg.date);
          if (!Number.isFinite(msgMs)) continue;
          if (afterMs !== null && msgMs < afterMs) continue;
          if (beforeMs !== null && msgMs > beforeMs) continue;
        }

        if (q) {
          const hay = [
            msg.subject,
            msg.snippet,
            msg.from.name ?? "",
            msg.from.address,
            ...(msg.replyTo ?? []).map((r) => `${r.name ?? ""} ${r.address}`),
            ...msg.to.map((t) => `${t.name ?? ""} ${t.address}`),
            ...(msg.cc ?? []).map((c) => `${c.name ?? ""} ${c.address}`),
          ]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) continue;
        }

        matched.push(msg);
      }
    }

    matched.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));

    const offset = Math.max(0, Math.floor(params.offset ?? 0));
    const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 20)));
    return {
      messages: matched.slice(offset, offset + limit),
      total: matched.length,
    };
  }

  async getMessageDetailFromCache(accountId: string, id: string): Promise<MessageDetail | null> {
    const idx = await this.loadAccountIndex(accountId);
    const summary = idx.messages.find((m) => m.id === id);
    if (!summary) return null;
    const body = await this.loadMessageBody(accountId, id);
    if (!body) return null;
    return {
      ...summary,
      ...body,
    };
  }

  // ---------------------------------------------------------------------------
  // Trigger rules & run history storage
  // ---------------------------------------------------------------------------

  async ensureTriggerCwd(): Promise<string> {
    const hash = createHash("sha256").update(resolve(this.dataDir), "utf8").digest("hex").slice(0, 12);
    const dir = join(tmpdir(), `paseo-email-trigger-${hash}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async ensureTriggerAttachmentsDir(): Promise<string> {
    const base = await this.ensureTriggerCwd();
    const dir = join(base, "attachments");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async loadTriggersStore(): Promise<StoredTriggersFile> {
    try {
      const raw = await readFile(this.triggersPath(), "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredTriggersFile>;
      const rawConfig =
        parsed.config && typeof parsed.config === "object" && !Array.isArray(parsed.config)
          ? { ...(parsed.config as Record<string, unknown>) }
          : {};
      if (
        typeof rawConfig.defaultProviderModel === "string" &&
        !isValidProviderModel(rawConfig.defaultProviderModel)
      ) {
        rawConfig.defaultProviderModel = "";
      }
      const configRes = TriggerGlobalConfigSchema.safeParse(rawConfig);
      const config = configRes.success ? configRes.data : { ...DEFAULT_TRIGGER_GLOBAL_CONFIG };
      const rules: TriggerRule[] = [];
      if (Array.isArray(parsed.rules)) {
        for (const item of parsed.rules) {
          const ruleRes = TriggerRuleSchema.safeParse(item);
          if (ruleRes.success) {
            rules.push(ruleRes.data);
          }
        }
      }
      return { config, rules };
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return { config: { ...DEFAULT_TRIGGER_GLOBAL_CONFIG }, rules: [] };
      }
      throw error;
    }
  }

  async mutateTriggersStore<T>(
    mutator: (store: StoredTriggersFile) => Promise<T> | T,
  ): Promise<T> {
    return this.withLock("triggers", async () => {
      const store = await this.loadTriggersStore();
      const result = await mutator(store);
      await atomicWriteFile(this.triggersPath(), JSON.stringify(store, null, 2), 0o600);
      return result;
    });
  }

  async loadTriggerRuns(): Promise<TriggerRunRecord[]> {
    try {
      const raw = await readFile(this.triggerRunsPath(), "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const runs: TriggerRunRecord[] = [];
      for (const item of parsed) {
        const res = TriggerRunRecordSchema.safeParse(item);
        if (res.success) {
          runs.push(res.data);
        }
      }
      return pruneTriggerRuns(runs);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
  }

  async mutateTriggerRuns<T>(
    mutator: (runs: TriggerRunRecord[]) => Promise<T> | T,
  ): Promise<T> {
    return this.withLock("trigger-runs", async () => {
      const runs = await this.loadTriggerRuns();
      const result = await mutator(runs);
      const pruned = pruneTriggerRuns(runs);
      await atomicWriteFile(this.triggerRunsPath(), JSON.stringify(pruned, null, 2), 0o600);
      return result;
    });
  }
}
