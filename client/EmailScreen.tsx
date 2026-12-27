import {
  type PluginScreenProps,
  useRpc,
  useSettings,
  useSubscription,
} from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  batchMessagesRpc,
  deleteMessageRpc,
  emailEventsSub,
  EmailSettings,
  emptySpamRpc,
  emptyTrashRpc,
  exportMessageRpc,
  getMessageRpc,
  listMessagesRpc,
  listStateRpc,
  syncAccountsRpc,
  updateMessageRpc,
  type AccountPublic,
  type BatchMessageAction,
  type CustomFolderCount,
  type EmailSubscriptionEvent,
  type FolderCounts,
  type FolderId,
  type LayoutMode,
  type MailFormat,
  type MessageDetail,
  type MessageListStyle,
  type MessageSummary,
  type StoredFolder,
  type SubscribedMailbox,
  type TranslateTargetLanguageSetting,
} from "../shared/contracts";
import {
  buildForwardSubject,
  buildQuotedBody,
  buildReplySubject,
  formatAccountDisplayLabel,
  formatAddressFull,
  formatAddressShort,
  formatShortDate,
  resolveReplyRecipients,
  resolveSmartReplyFrom,
} from "../shared/format";
import { buildBatchEmailPrintHtml, resolveBatchPrintTitle } from "../shared/print-html";
import { AccountModal } from "./AccountModal";
import { AutomationsModal, TRIGGERS_QUERY_KEY } from "./AutomationsModal";
import { ComposeModal, type ComposeSeed } from "./ComposeModal";
import { useEmailTranslation } from "./i18n";
import { MailDetail, type MoveFolderOption } from "./MailDetail";
import {
  buildSelectionNeighborSnapshot,
  getMessageKey,
  isSameMessageRef,
  pickNextMessageAfterDelete,
  resolveEffectiveAccountId,
  resolveNotificationTargetAccountId,
  type MessageRef,
  type SelectionNeighborSnapshot,
} from "./messageSelection";
import {
  MessageCardRow,
  MessageTableRow,
  SelectionCheckbox,
  type CheckboxState,
} from "./MessageListRow";
import { formatRemoteOpFailedToast } from "./remoteSync";
import { SelectedMessagesPane } from "./SelectedMessagesPane";
import { EmailSettingsModal } from "./SettingsScreen";
import { printHtmlDocument, triggerWebDownload } from "./web";

const STATE_KEY = ["email", "state"];
const MESSAGES_KEY = ["email", "messages"];
const DETAIL_KEY = ["email", "detail"];
const MAX_PAGE_LIMIT = 2000;
const MODAL_TRANSITION_DELAY_MS = 200;

type OverlayModalKind = "drawer" | "account" | "settings" | "automations" | "compose";

type SortField = "date" | "subject" | "correspondent" | "starred" | "unread";
type SortDir = "asc" | "desc";
type DisplayPrefPatch = Partial<{
  layoutMode: LayoutMode;
  messageListStyle: MessageListStyle;
  unifiedFolders: boolean;
}>;
type BatchActionInput =
  | { kind: "star"; messages: MessageSummary[]; starred: boolean }
  | { kind: "read"; messages: MessageSummary[]; read: boolean }
  | { kind: "moveTrash"; messages: MessageSummary[] }
  | { kind: "restore"; messages: MessageSummary[] }
  | { kind: "deleteForever"; messages: MessageSummary[] }
  | {
      kind: "move";
      messages: MessageSummary[];
      targetFolder: StoredFolder;
      targetMailbox?: string;
      label: string;
    };

const messageKey = getMessageKey;

function parseDateMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

interface FolderDef {
  id: FolderId;
  icon: string;
  color: string;
}

const FOLDERS: readonly FolderDef[] = [
  { id: "inbox", icon: "Inbox", color: "#0A84FF" },
  { id: "starred", icon: "Star", color: "#D97706" },
  { id: "sent", icon: "Send", color: "#059669" },
  { id: "drafts", icon: "FileEdit", color: "#7C3AED" },
  { id: "archive", icon: "Archive", color: "#0891B2" },
  { id: "spam", icon: "ShieldAlert", color: "#EA580C" },
  { id: "trash", icon: "Trash2", color: "#6B7280" },
];

const SMTP_ONLY_HIDDEN_FOLDERS = new Set<FolderId>(["inbox", "archive", "spam", "custom"]);

const EMPTY_ACCOUNTS: AccountPublic[] = [];

const EMPTY_COUNTS: FolderCounts = {
  inboxUnread: 0,
  inboxTotal: 0,
  starred: 0,
  sent: 0,
  drafts: 0,
  archive: 0,
  spam: 0,
  trash: 0,
};

function badgeForFolder(counts: FolderCounts, id: FolderId): number {
  switch (id) {
    case "inbox":
      return counts.inboxUnread;
    case "starred":
      return counts.starred;
    case "drafts":
      return counts.drafts;
    case "spam":
      return counts.spam;
    case "trash":
      return counts.trash;
    default:
      return 0;
  }
}

export function EmailScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const { t, locale } = useEmailTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();

  const fetchState = useRpc(listStateRpc);
  const fetchMessages = useRpc(listMessagesRpc);
  const fetchMessageDetail = useRpc(getMessageRpc);
  const syncAccounts = useRpc(syncAccountsRpc);
  const updateMessage = useRpc(updateMessageRpc);
  const deleteMessage = useRpc(deleteMessageRpc);
  const batchMessages = useRpc(batchMessagesRpc);
  const emptyTrash = useRpc(emptyTrashRpc);
  const emptySpam = useRpc(emptySpamRpc);
  const exportMessage = useRpc(exportMessageRpc);

  const settings = useSettings(EmailSettings);
  const autoLoadImages =
    settings.status === "ready" ? Boolean(settings.values.autoLoadImages) : false;
  const defaultFormat: MailFormat = "html";
  const blockTrackers = true;
  const blockTrackingLinks = true;
  const aiToolsEnabled =
    settings.status === "ready" ? Boolean(settings.values.aiToolsEnabled) : true;
  const aiPermissionMode =
    settings.status === "ready" ? settings.values.aiPermissionMode : "draft_only";
  const aiAllowedActions =
    settings.status === "ready" ? settings.values.aiAllowedActions : undefined;
  const aiAllowedAccountIds =
    settings.status === "ready" ? settings.values.aiAllowedAccountIds : [];
  const translateTargetLangSetting: TranslateTargetLanguageSetting =
    settings.status === "ready" ? settings.values.translateTargetLang : "auto";
  const translateConfigKey =
    settings.status === "ready"
      ? `${settings.values.translateProvider}\0${settings.values.translateModel}\0${settings.values.translateThinking}\0${settings.values.translateCustomPrompt}`
      : "";
  const syncIntervalMinutes =
    settings.status === "ready" ? settings.values.syncIntervalMinutes : 5;
  const persistedUnifiedFolders =
    settings.status === "ready" ? Boolean(settings.values.unifiedFolders) : null;
  const [unifiedFoldersOverride, setUnifiedFoldersOverride] = useState<boolean | null>(null);
  const unifiedFoldersEnabled = unifiedFoldersOverride ?? persistedUnifiedFolders ?? false;

  const stateQuery = useQuery({
    queryKey: STATE_KEY,
    queryFn: () => fetchState({}),
    refetchOnWindowFocus: true,
  });
  const accounts = stateQuery.data?.accounts ?? EMPTY_ACCOUNTS;
  const showUnifiedFolders = accounts.length > 1 && unifiedFoldersEnabled;

  const [folder, setFolder] = useState<FolderId>("inbox");
  const [selectedRemoteMailbox, setSelectedRemoteMailbox] = useState<string | null>(null);
  const [rawSelectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const selectedAccountId = useMemo(
    () =>
      resolveEffectiveAccountId({
        accounts,
        selectedAccountId: rawSelectedAccountId,
        unifiedFoldersEnabled,
      }),
    [accounts, rawSelectedAccountId, unifiedFoldersEnabled],
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [pageLimit, setPageLimit] = useState(100);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [confirmEmptySpam, setConfirmEmptySpam] = useState(false);
  const [selectedMessageRef, setSelectedMessageRef] = useState<MessageRef | null>(null);
  const selectedMessageRefRef = useRef<MessageRef | null>(null);
  selectedMessageRefRef.current = selectedMessageRef;
  const selectionNeighborsRef = useRef<SelectionNeighborSnapshot | null>(null);
  const inFlightDeleteKeysRef = useRef<Set<string>>(new Set());
  const recentlyRemovedKeysRef = useRef<Set<string>>(new Set());
  const rawMessagesRef = useRef<MessageSummary[]>([]);
  const visibleMessagesRef = useRef<MessageSummary[]>([]);
  const viewScopeKey = `${folder}\0${selectedRemoteMailbox ?? ""}\0${selectedAccountId ?? ""}\0${debouncedSearch}`;
  const viewScopeKeyRef = useRef(viewScopeKey);
  viewScopeKeyRef.current = viewScopeKey;

  const updateSelectedMessageRef = useCallback((next: MessageRef | null) => {
    selectedMessageRefRef.current = next;
    setSelectedMessageRef(next);
  }, []);
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set());
  const [compactSelectionView, setCompactSelectionView] = useState(false);
  const [compactDrawerOpen, setCompactDrawerOpen] = useState(false);
  const [pendingRowKeys, setPendingRowKeys] = useState<Set<string>>(() => new Set());
  const pendingRowKeysRef = useRef<Set<string>>(new Set());
  const [swipedRowKey, setSwipedRowKey] = useState<string | null>(null);

  // Thunderbird layout & view controls
  const [layoutModeOverride, setLayoutModeOverride] = useState<LayoutMode | null>(null);
  const [listStyleOverride, setListStyleOverride] = useState<MessageListStyle | null>(null);
  const [prefSaveTick, setPrefSaveTick] = useState(0);
  const pendingPrefPatchRef = useRef<DisplayPrefPatch | null>(null);
  const savingPrefRef = useRef(false);
  const awaitingSaveRef = useRef<{ revision: string; patch: DisplayPrefPatch } | null>(null);
  const mountedRef = useRef(true);
  const accountCountRef = useRef(0);
  const [quickFilterOpen, setQuickFilterOpen] = useState(false);
  const [quickFilterText, setQuickFilterText] = useState("");
  const [filterUnread, setFilterUnread] = useState(false);
  const [filterStarred, setFilterStarred] = useState(false);
  const [filterAttachment, setFilterAttachment] = useState(false);
  const [sort, setSort] = useState<{ field: SortField; dir: SortDir }>({
    field: "date",
    dir: "desc",
  });
  const { field: sortField, dir: sortDir } = sort;

  // Collapsible folder tree state
  const [unifiedExpanded, setUnifiedExpanded] = useState(true);
  const [collapsedAccountIds, setCollapsedAccountIds] = useState<Record<string, boolean>>({});

  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<AccountPublic | null>(null);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [automationsModalOpen, setAutomationsModalOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeSeed, setComposeSeed] = useState<ComposeSeed | null>(null);
  const modalTransitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingOverlayTargetRef = useRef<OverlayModalKind | null>(null);
  const openOverlaysRef = useRef({
    drawer: false,
    account: false,
    settings: false,
    automations: false,
    compose: false,
  });

  const clearModalTransitionTimer = useCallback(() => {
    if (modalTransitionTimerRef.current !== null) {
      clearTimeout(modalTransitionTimerRef.current);
      modalTransitionTimerRef.current = null;
    }
    pendingOverlayTargetRef.current = null;
  }, []);

  const scheduleOverlayOpen = useCallback(
    (target: OverlayModalKind, openTarget: () => void) => {
      const hadPendingTransition = modalTransitionTimerRef.current !== null;
      clearModalTransitionTimer();

      const openState = openOverlaysRef.current;
      const hasOtherOpenModal =
        (target !== "drawer" && openState.drawer) ||
        (target !== "account" && openState.account) ||
        (target !== "settings" && openState.settings) ||
        (target !== "automations" && openState.automations) ||
        (target !== "compose" && openState.compose);

      if (target !== "drawer") setCompactDrawerOpen(false);
      if (target !== "account") setAccountModalOpen(false);
      if (target !== "settings") setSettingsModalOpen(false);
      if (target !== "automations") setAutomationsModalOpen(false);
      if (target !== "compose") setComposeOpen(false);

      if (hasOtherOpenModal || hadPendingTransition) {
        pendingOverlayTargetRef.current = target;
        modalTransitionTimerRef.current = setTimeout(() => {
          modalTransitionTimerRef.current = null;
          pendingOverlayTargetRef.current = null;
          if (!mountedRef.current) return;
          if (target === "compose" && accountCountRef.current === 0) return;
          openTarget();
        }, MODAL_TRANSITION_DELAY_MS);
        return;
      }

      openTarget();
    },
    [clearModalTransitionTimer],
  );

  const closeAllOverlays = useCallback(() => {
    clearModalTransitionTimer();
    setCompactDrawerOpen(false);
    setAccountModalOpen(false);
    setSettingsModalOpen(false);
    setAutomationsModalOpen(false);
    setComposeOpen(false);
  }, [clearModalTransitionTimer]);

  const openSettingsModal = useCallback(() => {
    scheduleOverlayOpen("settings", () => {
      setSettingsModalOpen(true);
    });
  }, [scheduleOverlayOpen]);

  const openAutomationsModal = useCallback(() => {
    scheduleOverlayOpen("automations", () => {
      setAutomationsModalOpen(true);
    });
  }, [scheduleOverlayOpen]);

  const openAccountModal = useCallback(
    (account: AccountPublic | null) => {
      scheduleOverlayOpen("account", () => {
        setEditingAccount(account);
        setAccountModalOpen(true);
      });
    },
    [scheduleOverlayOpen],
  );

  const openComposeModal = useCallback(
    (seed: ComposeSeed) => {
      scheduleOverlayOpen("compose", () => {
        setComposeSeed(seed);
        setComposeOpen(true);
      });
    },
    [scheduleOverlayOpen],
  );

  const persistedLayoutMode = settings.status === "ready" ? settings.values.layoutMode : null;
  const persistedListStyle = settings.status === "ready" ? settings.values.messageListStyle : null;

  const layoutMode: LayoutMode = layoutModeOverride ?? persistedLayoutMode ?? "vertical";
  const listStyle: MessageListStyle = listStyleOverride ?? persistedListStyle ?? "cards";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearModalTransitionTimer();
    };
  }, [clearModalTransitionTimer]);

  const persistDisplayPreference = useCallback(
    (patch: DisplayPrefPatch) => {
      if (settings.status !== "ready") return;
      const nextPatch: DisplayPrefPatch = {};
      if (patch.layoutMode && patch.layoutMode !== layoutMode) {
        nextPatch.layoutMode = patch.layoutMode;
      }
      if (patch.messageListStyle && patch.messageListStyle !== listStyle) {
        nextPatch.messageListStyle = patch.messageListStyle;
      }
      if (
        patch.unifiedFolders !== undefined &&
        patch.unifiedFolders !== unifiedFoldersEnabled
      ) {
        nextPatch.unifiedFolders = patch.unifiedFolders;
      }
      if (
        !nextPatch.layoutMode &&
        !nextPatch.messageListStyle &&
        nextPatch.unifiedFolders === undefined
      ) {
        return;
      }

      if (nextPatch.layoutMode) setLayoutModeOverride(nextPatch.layoutMode);
      if (nextPatch.messageListStyle) setListStyleOverride(nextPatch.messageListStyle);
      if (nextPatch.unifiedFolders !== undefined) {
        setUnifiedFoldersOverride(nextPatch.unifiedFolders);
      }
      pendingPrefPatchRef.current = { ...pendingPrefPatchRef.current, ...nextPatch };
      setPrefSaveTick((n) => n + 1);
    },
    [settings.status, layoutMode, listStyle, unifiedFoldersEnabled],
  );

  useEffect(() => {
    if (settings.status !== "ready") return;

    const awaiting = awaitingSaveRef.current;
    if (awaiting) {
      const valuesMatched =
        (!awaiting.patch.layoutMode || settings.values.layoutMode === awaiting.patch.layoutMode) &&
        (!awaiting.patch.messageListStyle ||
          settings.values.messageListStyle === awaiting.patch.messageListStyle) &&
        (awaiting.patch.unifiedFolders === undefined ||
          settings.values.unifiedFolders === awaiting.patch.unifiedFolders);
      if (settings.revision === awaiting.revision && !valuesMatched) {
        return;
      }
      awaitingSaveRef.current = null;
      if (awaiting.patch.layoutMode && !pendingPrefPatchRef.current?.layoutMode) {
        setLayoutModeOverride((curr) => (curr === awaiting.patch.layoutMode ? null : curr));
      }
      if (awaiting.patch.messageListStyle && !pendingPrefPatchRef.current?.messageListStyle) {
        setListStyleOverride((curr) => (curr === awaiting.patch.messageListStyle ? null : curr));
      }
      if (
        awaiting.patch.unifiedFolders !== undefined &&
        pendingPrefPatchRef.current?.unifiedFolders === undefined
      ) {
        setUnifiedFoldersOverride((curr) => (curr === awaiting.patch.unifiedFolders ? null : curr));
      }
    }

    if (settings.saving || savingPrefRef.current || !pendingPrefPatchRef.current) {
      return;
    }

    const batch = pendingPrefPatchRef.current;
    pendingPrefPatchRef.current = null;

    const effectiveBatch: DisplayPrefPatch = {};
    if (batch.layoutMode && batch.layoutMode !== settings.values.layoutMode) {
      effectiveBatch.layoutMode = batch.layoutMode;
    }
    if (batch.messageListStyle && batch.messageListStyle !== settings.values.messageListStyle) {
      effectiveBatch.messageListStyle = batch.messageListStyle;
    }
    if (
      batch.unifiedFolders !== undefined &&
      batch.unifiedFolders !== settings.values.unifiedFolders
    ) {
      effectiveBatch.unifiedFolders = batch.unifiedFolders;
    }

    if (
      !effectiveBatch.layoutMode &&
      !effectiveBatch.messageListStyle &&
      effectiveBatch.unifiedFolders === undefined
    ) {
      if (batch.layoutMode) {
        setLayoutModeOverride((curr) => (curr === batch.layoutMode ? null : curr));
      }
      if (batch.messageListStyle) {
        setListStyleOverride((curr) => (curr === batch.messageListStyle ? null : curr));
      }
      if (batch.unifiedFolders !== undefined) {
        setUnifiedFoldersOverride((curr) => (curr === batch.unifiedFolders ? null : curr));
      }
      return;
    }

    const submittedRevision = settings.revision;
    savingPrefRef.current = true;
    void (async () => {
      let ok = false;
      try {
        ok = await settings.save({ ...settings.values, ...effectiveBatch }, submittedRevision);
      } catch {
        ok = false;
      } finally {
        savingPrefRef.current = false;
      }

      if (!mountedRef.current) return;

      if (!ok) {
        if (effectiveBatch.layoutMode && !pendingPrefPatchRef.current?.layoutMode) {
          setLayoutModeOverride((curr) => (curr === effectiveBatch.layoutMode ? null : curr));
        }
        if (effectiveBatch.messageListStyle && !pendingPrefPatchRef.current?.messageListStyle) {
          setListStyleOverride((curr) => (curr === effectiveBatch.messageListStyle ? null : curr));
        }
        if (
          effectiveBatch.unifiedFolders !== undefined &&
          pendingPrefPatchRef.current?.unifiedFolders === undefined
        ) {
          setUnifiedFoldersOverride((curr) =>
            curr === effectiveBatch.unifiedFolders ? null : curr,
          );
        }
        toast.error(t("settings.saveError"));
        if (pendingPrefPatchRef.current) {
          setPrefSaveTick((n) => n + 1);
        }
        return;
      }

      awaitingSaveRef.current = { revision: submittedRevision, patch: effectiveBatch };
      setPrefSaveTick((n) => n + 1);
    })();
  }, [settings, prefSaveTick, t, toast]);

  useEffect(() => {
    if (
      persistedUnifiedFolders !== null &&
      !savingPrefRef.current &&
      !awaitingSaveRef.current &&
      pendingPrefPatchRef.current?.unifiedFolders === undefined
    ) {
      setUnifiedFoldersOverride(null);
    }
  }, [persistedUnifiedFolders]);

  useEffect(() => {
    if (
      persistedLayoutMode !== null &&
      !savingPrefRef.current &&
      !awaitingSaveRef.current &&
      !pendingPrefPatchRef.current?.layoutMode
    ) {
      setLayoutModeOverride(null);
    }
  }, [persistedLayoutMode]);

  useEffect(() => {
    if (
      persistedListStyle !== null &&
      !savingPrefRef.current &&
      !awaitingSaveRef.current &&
      !pendingPrefPatchRef.current?.messageListStyle
    ) {
      setListStyleOverride(null);
    }
  }, [persistedListStyle]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedSearch("");
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    setPageLimit(100);
  }, [folder, selectedRemoteMailbox, selectedAccountId, debouncedSearch]);

  useEffect(() => {
    setConfirmEmptyTrash(false);
    setConfirmEmptySpam(false);
    setCheckedKeys((prev) => (prev.size > 0 ? new Set() : prev));
    setCompactSelectionView(false);
    setSwipedRowKey(null);
    recentlyRemovedKeysRef.current.clear();
    selectionNeighborsRef.current = null;
  }, [folder, selectedRemoteMailbox, selectedAccountId, debouncedSearch]);

  useEffect(() => {
    setSwipedRowKey(null);
  }, [
    folder,
    selectedRemoteMailbox,
    selectedAccountId,
    searchQuery,
    debouncedSearch,
    quickFilterOpen,
    quickFilterText,
    filterUnread,
    filterStarred,
    filterAttachment,
    sortField,
    sortDir,
    layout.compact,
    listStyle,
  ]);

  const messagesQuery = useQuery({
    queryKey: [
      ...MESSAGES_KEY,
      folder,
      selectedRemoteMailbox,
      selectedAccountId,
      debouncedSearch,
      pageLimit,
    ],
    queryFn: () =>
      fetchMessages({
        folder,
        remoteMailbox: folder === "custom" ? (selectedRemoteMailbox ?? undefined) : undefined,
        accountId: selectedAccountId,
        query: debouncedSearch.trim() || undefined,
        limit: pageLimit,
      }),
    enabled:
      accounts.length > 0 &&
      (accounts.length === 1 || settings.status !== "loading") &&
      (folder !== "custom" || Boolean(selectedRemoteMailbox)),
    placeholderData: keepPreviousData,
  });

  const detailQuery = useQuery({
    queryKey: [...DETAIL_KEY, selectedMessageRef?.accountId, selectedMessageRef?.id],
    queryFn: () =>
      fetchMessageDetail({
        accountId: selectedMessageRef!.accountId,
        id: selectedMessageRef!.id,
      }),
    enabled: Boolean(selectedMessageRef),
  });

  const invalidateAll = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: STATE_KEY });
    void queryClient.invalidateQueries({ queryKey: MESSAGES_KEY });
    if (selectedMessageRef) {
      void queryClient.invalidateQueries({
        queryKey: [...DETAIL_KEY, selectedMessageRef.accountId, selectedMessageRef.id],
      });
    }
  }, [queryClient, selectedMessageRef]);

  const resolveRemoteErrorFolderLabel = useCallback(
    (targetFolder?: StoredFolder, remoteMailbox?: string, accountId?: string): string => {
      if (targetFolder === "custom" && remoteMailbox) {
        if (accountId) {
          const targetAccount = accounts.find((a) => a.id === accountId);
          const matched = (targetAccount?.subscribedMailboxes ?? []).find(
            (m) => m.path === remoteMailbox,
          );
          if (matched) return matched.name;
        }
        for (const acc of accounts) {
          const matched = (acc.subscribedMailboxes ?? []).find((m) => m.path === remoteMailbox);
          if (matched) return matched.name;
        }
        return remoteMailbox;
      }
      switch (targetFolder) {
        case "inbox":
          return t("folders.inbox");
        case "sent":
          return t("folders.sent");
        case "drafts":
          return t("folders.drafts");
        case "archive":
          return t("folders.archive");
        case "spam":
          return t("folders.spam");
        case "trash":
          return t("folders.trash");
        default:
          return remoteMailbox || t("folders.inbox");
      }
    },
    [accounts, t],
  );

  type MessagesListData = { messages: MessageSummary[]; total: number; counts: FolderCounts };
  type DetailData = { message: MessageDetail };

  const patchOptimisticMessages = useCallback(
    (
      updater: (
        data: MessagesListData,
        queryFolder: FolderId | undefined,
        queryRemoteMailbox: string | null | undefined,
        queryAccountId: string | null | undefined,
      ) => MessagesListData,
    ) => {
      const previous = queryClient.getQueriesData<MessagesListData>({ queryKey: MESSAGES_KEY });
      for (const [queryKey, data] of previous) {
        if (!data) continue;
        const qFolder = queryKey[2] as FolderId | undefined;
        const qRemoteMailbox = queryKey[3] as string | null | undefined;
        const qAccountId = queryKey[4] as string | null | undefined;
        const next = updater(data, qFolder, qRemoteMailbox, qAccountId);
        if (next !== data) {
          queryClient.setQueryData<MessagesListData>(queryKey, next);
        }
      }
      return previous;
    },
    [queryClient],
  );

  const restoreOptimisticMessages = useCallback(
    (previous: ReadonlyArray<[readonly unknown[], MessagesListData | undefined]> | undefined) => {
      if (!previous) return;
      for (const [queryKey, data] of previous) {
        queryClient.setQueryData(queryKey, data);
      }
    },
    [queryClient],
  );

  const onEmailEventRef = useRef<(event: EmailSubscriptionEvent) => void>(() => {});
  onEmailEventRef.current = (event) => {
    if (event.type === "triggersUpdated") {
      void queryClient.invalidateQueries({ queryKey: TRIGGERS_QUERY_KEY });
      return;
    }
    void queryClient.invalidateQueries({ queryKey: STATE_KEY });
    if (
      event.type === "updated" ||
      event.type === "newMail" ||
      event.type === "syncEnd" ||
      event.type === "remoteOpFailed"
    ) {
      void queryClient.invalidateQueries({ queryKey: MESSAGES_KEY });
    }
    if ((event.type === "updated" || event.type === "remoteOpFailed") && selectedMessageRef) {
      void queryClient.invalidateQueries({
        queryKey: [...DETAIL_KEY, selectedMessageRef.accountId, selectedMessageRef.id],
      });
    }
    if (event.type === "remoteOpFailed") {
      toast.error(
        formatRemoteOpFailedToast(event, t, (targetFolder, remoteMailbox) =>
          resolveRemoteErrorFolderLabel(targetFolder, remoteMailbox, event.accountId),
        ),
      );
    }
  };

  // Real-time daemon updates (sync progress, new mail, flag changes, async sync failures)
  useSubscription(emailEventsSub, {}, (event) => {
    onEmailEventRef.current(event);
  });

  const syncMutation = useMutation({
    mutationFn: () => syncAccounts({ accountId: selectedAccountId ?? undefined }),
    onSuccess: (res) => {
      invalidateAll();
      if (res.errors.length > 0) {
        toast.error(res.errors[0].error);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const updateMutation = useMutation({
    mutationFn: updateMessage,
    onMutate: async (vars) => {
      const previousMessages = patchOptimisticMessages((data, qFolder, qRemoteMailbox) => {
        const idx = data.messages.findIndex(
          (m) => m.accountId === vars.accountId && m.id === vars.id,
        );
        if (idx < 0) return data;
        const current = data.messages[idx];
        const nextFolder = vars.folder ?? current.folder;
        const nextRemoteMailbox =
          vars.folder === "custom" ? (vars.targetMailbox ?? current.remoteMailbox) : current.remoteMailbox;
        const nextStarred = vars.starred ?? current.starred;
        const nextRead = vars.read ?? current.read;

        const staysInView =
          qFolder === "starred"
            ? nextStarred && nextFolder !== "trash" && nextFolder !== "spam"
            : qFolder === "custom"
              ? nextFolder === "custom" && nextRemoteMailbox === qRemoteMailbox
              : qFolder === undefined || nextFolder === qFolder;

        if (!staysInView) {
          const filtered = data.messages.filter((_, i) => i !== idx);
          return {
            ...data,
            messages: filtered,
            total: Math.max(0, data.total - 1),
          };
        }

        const updated = [...data.messages];
        updated[idx] = {
          ...current,
          folder: nextFolder,
          remoteMailbox: nextRemoteMailbox,
          read: nextRead,
          starred: nextStarred,
        };
        return {
          ...data,
          messages: updated,
        };
      });

      const detailKey = [...DETAIL_KEY, vars.accountId, vars.id];
      const previousDetail = queryClient.getQueryData<DetailData>(detailKey);
      if (previousDetail) {
        queryClient.setQueryData<DetailData>(detailKey, {
          message: {
            ...previousDetail.message,
            ...(vars.read !== undefined ? { read: vars.read } : {}),
            ...(vars.starred !== undefined ? { starred: vars.starred } : {}),
            ...(vars.folder !== undefined ? { folder: vars.folder } : {}),
            ...(vars.folder === "custom" && vars.targetMailbox
              ? { remoteMailbox: vars.targetMailbox }
              : {}),
          },
        });
      }

      return { previousMessages, detailKey, previousDetail };
    },
    onSuccess: () => {
      invalidateAll();
    },
    onError: (err, _vars, context) => {
      restoreOptimisticMessages(context?.previousMessages);
      if (context?.detailKey && context.previousDetail !== undefined) {
        queryClient.setQueryData(context.detailKey, context.previousDetail);
      }
      invalidateAll();
      if (context?.detailKey) {
        void queryClient.invalidateQueries({ queryKey: context.detailKey });
      }
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const { mutate: mutateUpdateMessage, mutateAsync: mutateUpdateMessageAsync } = updateMutation;

  const lastDeepLinkKeyRef = useRef<string | null>(null);
  const lastSettingsDeepLinkKeyRef = useRef<string | null>(null);
  const lastAutomationsDeepLinkKeyRef = useRef<string | null>(null);

  const accountCount = stateQuery.data?.accounts.length ?? 0;
  accountCountRef.current = accountCount;

  useEffect(() => {
    if (accountCount === 0) {
      if (pendingOverlayTargetRef.current === "compose") {
        clearModalTransitionTimer();
      }
      setComposeOpen(false);
    }
  }, [accountCount, clearModalTransitionTimer]);

  useEffect(() => {
    if (
      !layout.compact ||
      accountCount === 0 ||
      Boolean(selectedMessageRef) ||
      (compactSelectionView && checkedKeys.size > 0)
    ) {
      setCompactDrawerOpen(false);
    }
  }, [layout.compact, accountCount, selectedMessageRef, compactSelectionView, checkedKeys.size]);

  useEffect(() => {
    if (params.settings !== "1") {
      lastSettingsDeepLinkKeyRef.current = null;
      return;
    }
    const settingsDeepLinkKey = params.nonce ?? "open";
    if (lastSettingsDeepLinkKeyRef.current === settingsDeepLinkKey) return;
    lastSettingsDeepLinkKeyRef.current = settingsDeepLinkKey;
    openSettingsModal();
  }, [params.settings, params.nonce, openSettingsModal]);

  useEffect(() => {
    if (params.automations !== "1") {
      lastAutomationsDeepLinkKeyRef.current = null;
      return;
    }
    const automationsDeepLinkKey = params.nonce ?? "open";
    if (lastAutomationsDeepLinkKeyRef.current === automationsDeepLinkKey) return;
    lastAutomationsDeepLinkKeyRef.current = automationsDeepLinkKey;
    openAutomationsModal();
  }, [params.automations, params.nonce, openAutomationsModal]);

  // Handle deep-link screen params (compose / notification tap)
  useEffect(() => {
    const isCompose = params.compose === "1";
    const isNotificationTap = Boolean(params.accountId && params.messageId);
    if (!isCompose && !isNotificationTap) {
      lastDeepLinkKeyRef.current = null;
      return;
    }
    if (!stateQuery.data) return;
    if (stateQuery.data.accounts.length > 1 && settings.status === "loading") return;

    const deepLinkKey = JSON.stringify([
      params.compose ?? "",
      params.to ?? "",
      params.subject ?? "",
      params.accountId ?? "",
      params.messageId ?? "",
      params.nonce ?? "",
    ]);
    if (lastDeepLinkKeyRef.current === deepLinkKey) return;
    lastDeepLinkKeyRef.current = deepLinkKey;

    if (isCompose) {
      if (stateQuery.data.accounts.length === 0) return;
      openComposeModal({
        mode: "new",
        accountId: selectedAccountId ?? undefined,
        to: params.to ?? "",
        subject: params.subject ?? "",
      });
    } else if (params.accountId && params.messageId) {
      const accountExists = stateQuery.data.accounts.some((a) => a.id === params.accountId);
      if (!accountExists) return;
      const targetAccountId = params.accountId;
      closeAllOverlays();
      setFolder("inbox");
      setSelectedRemoteMailbox(null);
      setSelectedAccountId((prev) =>
        resolveNotificationTargetAccountId({
          accounts: stateQuery.data.accounts,
          currentAccountId: prev,
          targetAccountId,
          unifiedFoldersEnabled,
        }),
      );
      setCheckedKeys(new Set());
      setCompactSelectionView(false);
      setSwipedRowKey(null);
      updateSelectedMessageRef({ accountId: targetAccountId, id: params.messageId });
      mutateUpdateMessage({ accountId: targetAccountId, id: params.messageId, read: true });
    }
  }, [
    params.compose,
    params.to,
    params.subject,
    params.accountId,
    params.messageId,
    params.nonce,
    stateQuery.data,
    settings.status,
    unifiedFoldersEnabled,
    selectedAccountId,
    closeAllOverlays,
    openComposeModal,
    mutateUpdateMessage,
    updateSelectedMessageRef,
  ]);

  const deleteMutation = useMutation({
    mutationFn: deleteMessage,
    onMutate: async (vars) => {
      const previousMessages = patchOptimisticMessages((data) => {
        const idx = data.messages.findIndex(
          (m) => m.accountId === vars.accountId && m.id === vars.id,
        );
        if (idx < 0) return data;
        return {
          ...data,
          messages: data.messages.filter((_, i) => i !== idx),
          total: Math.max(0, data.total - 1),
        };
      });
      return { previousMessages };
    },
    onSuccess: (_res, vars) => {
      const key = messageKey(vars);
      setSwipedRowKey((curr) => (curr === key ? null : curr));
      setCheckedKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      void queryClient.removeQueries({
        queryKey: [...DETAIL_KEY, vars.accountId, vars.id],
      });
      void queryClient.removeQueries({
        queryKey: ["email", "raw", vars.accountId, vars.id],
      });
      void queryClient.invalidateQueries({ queryKey: STATE_KEY });
      void queryClient.invalidateQueries({ queryKey: MESSAGES_KEY });
    },
    onError: (err, _vars, context) => {
      restoreOptimisticMessages(context?.previousMessages);
      invalidateAll();
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const batchMutation = useMutation({
    mutationFn: async (input: BatchActionInput) => {
      const sourceFolder = folder;
      const originScopeKey = viewScopeKeyRef.current;
      const removedKeys: string[] = [];
      let succeededCount = 0;
      let failedCount = 0;
      let firstError: string | null = null;

      const runBatchAction = async (action: BatchMessageAction, removesFromView: boolean) => {
        if (action.items.length === 0) return;
        try {
          const res = await batchMessages(action);
          succeededCount += res.succeededCount;
          failedCount += res.failedCount;
          if (res.firstError && !firstError) {
            firstError = res.firstError;
          }
          if (removesFromView) {
            for (const item of res.succeededItems) {
              removedKeys.push(messageKey(item));
            }
          }
        } catch (err) {
          failedCount += action.items.length;
          if (!firstError) {
            firstError = err instanceof Error ? err.message : String(err);
          }
        }
      };

      if (input.kind === "star") {
        const items = input.messages
          .filter((msg) => msg.starred !== input.starred)
          .map((msg) => ({ accountId: msg.accountId, id: msg.id }));
        await runBatchAction(
          { kind: "flag", items, starred: input.starred },
          sourceFolder === "starred" && !input.starred,
        );
      } else if (input.kind === "read") {
        const items = input.messages
          .filter((msg) => msg.folder !== "drafts" && msg.read !== input.read)
          .map((msg) => ({ accountId: msg.accountId, id: msg.id }));
        await runBatchAction({ kind: "flag", items, read: input.read }, false);
      } else if (input.kind === "moveTrash") {
        const draftItems = input.messages
          .filter((msg) => msg.folder === "drafts")
          .map((msg) => ({ accountId: msg.accountId, id: msg.id }));
        const nonDraftItems = input.messages
          .filter((msg) => msg.folder !== "drafts")
          .map((msg) => ({ accountId: msg.accountId, id: msg.id }));
        await runBatchAction({ kind: "delete", items: draftItems }, true);
        await runBatchAction({ kind: "move", items: nonDraftItems, folder: "trash" }, true);
      } else if (input.kind === "restore") {
        const smtpOnlyItems: Array<{ accountId: string; id: string }> = [];
        const inboxItems: Array<{ accountId: string; id: string }> = [];
        for (const msg of input.messages) {
          const msgAcc = accounts.find((a) => a.id === msg.accountId);
          if (msgAcc?.receiveProtocol === "none") {
            smtpOnlyItems.push({ accountId: msg.accountId, id: msg.id });
          } else {
            inboxItems.push({ accountId: msg.accountId, id: msg.id });
          }
        }
        await runBatchAction({ kind: "move", items: smtpOnlyItems, folder: "sent" }, true);
        await runBatchAction({ kind: "move", items: inboxItems, folder: "inbox" }, true);
      } else if (input.kind === "deleteForever") {
        const items = input.messages.map((msg) => ({ accountId: msg.accountId, id: msg.id }));
        await runBatchAction({ kind: "delete", items }, true);
      } else if (input.kind === "move") {
        const items = input.messages
          .filter((msg) => {
            if (msg.folder === "drafts") return false;
            if (
              msg.folder === input.targetFolder &&
              (input.targetFolder !== "custom" || msg.remoteMailbox === input.targetMailbox)
            ) {
              return false;
            }
            const msgAcc = accounts.find((a) => a.id === msg.accountId);
            if (
              msgAcc?.receiveProtocol === "none" &&
              SMTP_ONLY_HIDDEN_FOLDERS.has(input.targetFolder)
            ) {
              return false;
            }
            return true;
          })
          .map((msg) => ({ accountId: msg.accountId, id: msg.id }));
        const staysInCurrentView =
          sourceFolder === "starred" &&
          input.targetFolder !== "trash" &&
          input.targetFolder !== "spam";
        await runBatchAction(
          {
            kind: "move",
            items,
            folder: input.targetFolder,
            targetMailbox: input.targetFolder === "custom" ? input.targetMailbox : undefined,
          },
          !staysInCurrentView,
        );
      }

      return {
        originScopeKey,
        removedKeys,
        succeededCount,
        failedCount,
        firstError,
        moveLabel: input.kind === "move" ? input.label : null,
      };
    },
    onSuccess: ({ originScopeKey, removedKeys, succeededCount, failedCount, firstError, moveLabel }) => {
      setSwipedRowKey(null);
      if (removedKeys.length > 0) {
        const removedSet = new Set(removedKeys);
        if (viewScopeKeyRef.current === originScopeKey) {
          const rawKeys = new Set(rawMessagesRef.current.map((msg) => messageKey(msg)));
          for (const key of removedKeys) {
            if (rawKeys.has(key)) {
              recentlyRemovedKeysRef.current.add(key);
            }
          }
        }
        setCheckedKeys((prev) => {
          let changed = false;
          const next = new Set<string>();
          for (const key of prev) {
            if (removedSet.has(key)) {
              changed = true;
            } else {
              next.add(key);
            }
          }
          return changed ? next : prev;
        });
        if (selectedMessageRefRef.current && removedSet.has(messageKey(selectedMessageRefRef.current))) {
          selectionNeighborsRef.current = null;
          updateSelectedMessageRef(null);
        }
      }
      invalidateAll();
      if (failedCount > 0) {
        const errText = firstError ?? "";
        if (succeededCount > 0) {
          toast.error(
            t("mail.batchPartialFailure", {
              succeeded: succeededCount,
              failed: failedCount,
              error: errText,
            }),
          );
        } else {
          toast.error(errText || t("mail.batchActionFailed"));
        }
      } else if (moveLabel && succeededCount > 0) {
        toast.show(
          succeededCount === 1
            ? t("mail.movedToast", { folder: moveLabel })
            : t("mail.movedBatchToast", { count: succeededCount, folder: moveLabel }),
          { variant: "success" },
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const batchExportMutation = useMutation({
    mutationFn: async (input: { messages: MessageSummary[] }) => {
      const saveToDownloads = Platform.OS !== "web";
      let succeededCount = 0;
      let failedCount = 0;
      let firstError: string | null = null;
      let lastFilename = "";

      for (const msg of input.messages) {
        try {
          const res = await exportMessage({
            accountId: msg.accountId,
            id: msg.id,
            format: "eml",
            saveToDownloads,
          });
          if (res.contentBase64 && Platform.OS === "web") {
            triggerWebDownload(res.filename, res.contentType, res.contentBase64);
            if (input.messages.length > 1) {
              await new Promise((resolve) => setTimeout(resolve, 120));
            }
          }
          succeededCount += 1;
          lastFilename = res.filename;
        } catch (err) {
          failedCount += 1;
          if (!firstError) {
            firstError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      return { succeededCount, failedCount, firstError, lastFilename, saveToDownloads };
    },
    onSuccess: ({ succeededCount, failedCount, firstError, lastFilename, saveToDownloads }) => {
      if (failedCount > 0) {
        const errText = firstError ?? "";
        if (succeededCount > 0) {
          toast.error(
            t("mail.batchPartialFailure", {
              succeeded: succeededCount,
              failed: failedCount,
              error: errText,
            }),
          );
        } else {
          toast.error(errText || t("mail.batchActionFailed"));
        }
        return;
      }
      if (succeededCount === 1 && lastFilename) {
        if (saveToDownloads) {
          toast.show(`${t("mail.savedToHostDownloads")}: ${lastFilename}`, { variant: "success" });
        } else {
          toast.show(t("mail.exportSuccess", { filename: lastFilename }), { variant: "success" });
        }
      } else if (succeededCount > 1) {
        toast.show(
          saveToDownloads
            ? t("mail.exportBatchSavedToHost", { count: succeededCount })
            : t("mail.exportBatchSuccess", { count: succeededCount }),
          { variant: "success" },
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const batchPrintMutation = useMutation({
    mutationFn: async (input: {
      messages: MessageSummary[];
      showImages: boolean;
      blockTrackers: boolean;
      blockTrackingLinks: boolean;
      locale: string;
    }) => {
      const details: MessageDetail[] = [];
      let failedCount = 0;
      let firstError: string | null = null;

      for (const msg of input.messages) {
        try {
          const res = await fetchMessageDetail({ accountId: msg.accountId, id: msg.id });
          details.push(res.message);
        } catch (err) {
          failedCount += 1;
          if (!firstError) {
            firstError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      if (details.length === 0) {
        throw new Error(firstError || t("mail.batchActionFailed"));
      }

      const title = resolveBatchPrintTitle(details, input.locale);
      const html = buildBatchEmailPrintHtml(details, {
        locale: input.locale,
        showImages: input.showImages,
        allowInlineImages: true,
        blockTrackers: input.blockTrackers,
        blockTrackingLinks: input.blockTrackingLinks,
        documentTitle: title,
      });
      const ok = await printHtmlDocument(html, title);
      if (!ok) {
        throw new Error(t("mail.printFailed"));
      }
      return { succeededCount: details.length, failedCount, firstError };
    },
    onSuccess: ({ succeededCount, failedCount, firstError }) => {
      if (failedCount > 0) {
        toast.error(
          t("mail.batchPartialFailure", {
            succeeded: succeededCount,
            failed: failedCount,
            error: firstError ?? "",
          }),
        );
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const batchPendingRef = useRef(false);
  batchPendingRef.current = batchMutation.isPending;
  const deletePendingRef = useRef(false);
  deletePendingRef.current = deleteMutation.isPending;

  const beginRowAction = useCallback((key: string): boolean => {
    if (pendingRowKeysRef.current.has(key)) return false;
    pendingRowKeysRef.current.add(key);
    setPendingRowKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    return true;
  }, []);

  const endRowAction = useCallback((key: string) => {
    if (!pendingRowKeysRef.current.has(key)) return;
    pendingRowKeysRef.current.delete(key);
    if (!mountedRef.current) return;
    setPendingRowKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const emptyTrashMutation = useMutation({
    mutationFn: () => emptyTrash({ accountId: selectedAccountId }),
    onMutate: async () => {
      const targetAccountId = selectedAccountId;
      const previousMessages = patchOptimisticMessages((data, qFolder) => {
        if (qFolder !== "trash") return data;
        if (!targetAccountId) {
          return data.messages.length === 0 ? data : { ...data, messages: [], total: 0 };
        }
        const remaining = data.messages.filter((m) => m.accountId !== targetAccountId);
        if (remaining.length === data.messages.length) return data;
        return {
          ...data,
          messages: remaining,
          total: Math.max(0, data.total - (data.messages.length - remaining.length)),
        };
      });
      return { previousMessages };
    },
    onSuccess: () => {
      setConfirmEmptyTrash(false);
      selectionNeighborsRef.current = null;
      recentlyRemovedKeysRef.current.clear();
      updateSelectedMessageRef(null);
      setCheckedKeys(new Set());
      setCompactSelectionView(false);
      setSwipedRowKey(null);
      invalidateAll();
    },
    onError: (err, _vars, context) => {
      restoreOptimisticMessages(context?.previousMessages);
      invalidateAll();
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const emptySpamMutation = useMutation({
    mutationFn: () => emptySpam({ accountId: selectedAccountId }),
    onMutate: async () => {
      const targetAccountId = selectedAccountId;
      const previousMessages = patchOptimisticMessages((data, qFolder) => {
        if (qFolder !== "spam") return data;
        if (!targetAccountId) {
          return data.messages.length === 0 ? data : { ...data, messages: [], total: 0 };
        }
        const remaining = data.messages.filter((m) => m.accountId !== targetAccountId);
        if (remaining.length === data.messages.length) return data;
        return {
          ...data,
          messages: remaining,
          total: Math.max(0, data.total - (data.messages.length - remaining.length)),
        };
      });
      return { previousMessages };
    },
    onSuccess: () => {
      setConfirmEmptySpam(false);
      selectionNeighborsRef.current = null;
      recentlyRemovedKeysRef.current.clear();
      updateSelectedMessageRef(null);
      setCheckedKeys(new Set());
      setCompactSelectionView(false);
      setSwipedRowKey(null);
      invalidateAll();
    },
    onError: (err, _vars, context) => {
      restoreOptimisticMessages(context?.previousMessages);
      invalidateAll();
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const globalCounts = stateQuery.data?.counts ?? EMPTY_COUNTS;
  const activeAccount = useMemo(
    () => (selectedAccountId ? accounts.find((a) => a.id === selectedAccountId) ?? null : null),
    [accounts, selectedAccountId],
  );
  const allAccountsSmtpOnly = useMemo(
    () => accounts.length > 0 && accounts.every((a) => a.receiveProtocol === "none"),
    [accounts],
  );

  useEffect(() => {
    if (accounts.length > 1 && settings.status === "loading") return;
    if (
      selectedAccountId !== null &&
      selectedMessageRef &&
      selectedMessageRef.accountId !== selectedAccountId
    ) {
      updateSelectedMessageRef(null);
    }
  }, [
    accounts.length,
    settings.status,
    selectedAccountId,
    selectedMessageRef,
    updateSelectedMessageRef,
  ]);

  useEffect(() => {
    if (accounts.length > 1 && settings.status === "loading") return;
    if (folder === "custom") {
      const ownerAccount = activeAccount ?? (accounts.length === 1 ? accounts[0] : null);
      const stillSubscribed = Boolean(
        ownerAccount &&
          ownerAccount.receiveProtocol === "imap" &&
          selectedRemoteMailbox &&
          (ownerAccount.subscribedMailboxes ?? []).some((m) => m.path === selectedRemoteMailbox),
      );
      if (!stillSubscribed) {
        setFolder(ownerAccount?.receiveProtocol === "none" ? "sent" : "inbox");
        setSelectedRemoteMailbox(null);
        updateSelectedMessageRef(null);
      }
      return;
    }
    if (!SMTP_ONLY_HIDDEN_FOLDERS.has(folder)) return;
    if (
      activeAccount?.receiveProtocol === "none" ||
      (selectedAccountId === null && allAccountsSmtpOnly)
    ) {
      setFolder("sent");
      setSelectedRemoteMailbox(null);
      updateSelectedMessageRef(null);
    }
  }, [
    folder,
    selectedRemoteMailbox,
    accounts,
    settings.status,
    activeAccount,
    selectedAccountId,
    allAccountsSmtpOnly,
    updateSelectedMessageRef,
  ]);
  const activeCounts = useMemo<FolderCounts>(() => {
    if (selectedAccountId === null) {
      return stateQuery.data?.counts ?? messagesQuery.data?.counts ?? EMPTY_COUNTS;
    }
    if (activeAccount?.folderCounts) {
      return activeAccount.folderCounts;
    }
    return messagesQuery.data?.counts ?? globalCounts;
  }, [
    selectedAccountId,
    stateQuery.data?.counts,
    activeAccount,
    messagesQuery.data?.counts,
    globalCounts,
  ]);
  const rawMessages = messagesQuery.data?.messages ?? [];
  rawMessagesRef.current = rawMessages;
  const totalInFolder = messagesQuery.data?.total ?? rawMessages.length;
  const isSyncing =
    syncMutation.isPending || (stateQuery.data?.syncingAccountIds.length ?? 0) > 0;
  const accountsWithError = useMemo(() => accounts.filter((a) => Boolean(a.lastError)), [accounts]);

  const accountColorMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const acc of accounts) {
      map.set(acc.id, acc.color);
    }
    return map;
  }, [accounts]);

  const hasQuickFilter =
    quickFilterText.trim().length > 0 || filterUnread || filterStarred || filterAttachment;

  const getCorrespondentText = useCallback(
    (item: MessageSummary): string => {
      if (item.folder === "sent" || item.folder === "drafts") {
        return item.to.length > 0
          ? item.to.map(formatAddressShort).join(", ")
          : t("compose.toPlaceholder");
      }
      return formatAddressShort(item.from);
    },
    [t],
  );

  const visibleMessages = useMemo(() => {
    const q = quickFilterText.trim().toLowerCase();
    let list = rawMessages;
    if (hasQuickFilter) {
      list = rawMessages.filter((msg) => {
        if (filterUnread && msg.read) return false;
        if (filterStarred && !msg.starred) return false;
        if (filterAttachment && !msg.hasAttachments) return false;
        if (q) {
          const hay = [
            msg.subject,
            msg.snippet,
            msg.from.name ?? "",
            msg.from.address,
            ...(msg.replyTo ?? []).map((r) => `${r.name ?? ""} ${r.address}`),
            ...msg.to.map((r) => `${r.name ?? ""} ${r.address}`),
          ]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    }

    if (sortField === "date" && sortDir === "desc") {
      return list;
    }

    const dir = sortDir === "asc" ? 1 : -1;
    return [...list].sort((a, b) => {
      let cmp = 0;
      switch (sortField) {
        case "date":
          cmp = parseDateMs(a.date) - parseDateMs(b.date);
          break;
        case "subject":
          cmp = (a.subject || "").localeCompare(b.subject || "");
          break;
        case "correspondent":
          cmp = getCorrespondentText(a).localeCompare(getCorrespondentText(b));
          break;
        case "starred":
          cmp = Number(a.starred) - Number(b.starred);
          break;
        case "unread":
          cmp = Number(!a.read) - Number(!b.read);
          break;
      }
      if (cmp !== 0) return cmp * dir;
      return parseDateMs(b.date) - parseDateMs(a.date);
    });
  }, [
    rawMessages,
    hasQuickFilter,
    quickFilterText,
    filterUnread,
    filterStarred,
    filterAttachment,
    sortField,
    sortDir,
    getCorrespondentText,
  ]);
  visibleMessagesRef.current = visibleMessages;

  useEffect(() => {
    if (messagesQuery.isPlaceholderData || !messagesQuery.data) return;
    if (recentlyRemovedKeysRef.current.size === 0) return;
    const rawKeySet = new Set(rawMessages.map((msg) => messageKey(msg)));
    for (const key of [...recentlyRemovedKeysRef.current]) {
      if (!rawKeySet.has(key)) {
        recentlyRemovedKeysRef.current.delete(key);
      }
    }
  }, [rawMessages, messagesQuery.data, messagesQuery.isPlaceholderData]);

  useEffect(() => {
    if (!selectedMessageRef) {
      selectionNeighborsRef.current = null;
      return;
    }
    if (messagesQuery.isPlaceholderData) return;
    const snapshot = buildSelectionNeighborSnapshot(visibleMessages, selectedMessageRef);
    if (snapshot) {
      selectionNeighborsRef.current = snapshot;
    } else if (selectionNeighborsRef.current?.key !== messageKey(selectedMessageRef)) {
      selectionNeighborsRef.current = null;
    }
  }, [selectedMessageRef, visibleMessages, messagesQuery.isPlaceholderData]);

  const toggleSort = useCallback((field: SortField) => {
    setSort((prev) => {
      if (prev.field === field) {
        return { field, dir: prev.dir === "desc" ? "asc" : "desc" };
      }
      return {
        field,
        dir: field === "date" || field === "starred" || field === "unread" ? "desc" : "asc",
      };
    });
  }, []);

  const clearQuickFilters = useCallback(() => {
    setQuickFilterText("");
    setFilterUnread(false);
    setFilterStarred(false);
    setFilterAttachment(false);
  }, []);

  const checkedMessages = useMemo(() => {
    if (checkedKeys.size === 0) return [];
    return visibleMessages.filter((msg) => checkedKeys.has(messageKey(msg)));
  }, [visibleMessages, checkedKeys]);

  const visibleCheckedCount = checkedMessages.length;

  useEffect(() => {
    if (messagesQuery.isPlaceholderData || !messagesQuery.data) return;
    const visibleKeySet = new Set(visibleMessages.map((msg) => messageKey(msg)));
    setSwipedRowKey((curr) => (curr && !visibleKeySet.has(curr) ? null : curr));
    setCheckedKeys((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (visibleKeySet.has(key)) {
          next.add(key);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [
    visibleMessages,
    messagesQuery.data,
    messagesQuery.isPlaceholderData,
    quickFilterText,
    filterUnread,
    filterStarred,
    filterAttachment,
  ]);

  const selectAllState: CheckboxState =
    visibleMessages.length > 0 && visibleCheckedCount === visibleMessages.length
      ? "checked"
      : visibleCheckedCount > 0
        ? "indeterminate"
        : "unchecked";

  useEffect(() => {
    if (checkedMessages.length === 0) {
      setCompactSelectionView(false);
    }
  }, [checkedMessages.length]);

  const closeSwipedRow = useCallback(() => {
    setSwipedRowKey(null);
  }, []);

  const handleSwipeOpenChange = useCallback((key: string, open: boolean) => {
    setSwipedRowKey((curr) => {
      if (open) return key;
      return curr === key ? null : curr;
    });
  }, []);

  const toggleCheckMessage = useCallback((msg: MessageSummary) => {
    if (batchPendingRef.current) return;
    setSwipedRowKey(null);
    const key = messageKey(msg);
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const toggleSelectAllVisible = useCallback(() => {
    if (batchPendingRef.current || visibleMessages.length === 0) return;
    setSwipedRowKey(null);
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      const allVisibleChecked = visibleMessages.every((msg) => next.has(messageKey(msg)));
      if (allVisibleChecked) {
        for (const msg of visibleMessages) {
          next.delete(messageKey(msg));
        }
      } else {
        for (const msg of visibleMessages) {
          next.add(messageKey(msg));
        }
      }
      return next;
    });
  }, [visibleMessages]);

  const selectAllVisible = useCallback(() => {
    if (batchPendingRef.current || visibleMessages.length === 0) return;
    setSwipedRowKey(null);
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      for (const msg of visibleMessages) {
        next.add(messageKey(msg));
      }
      return next;
    });
  }, [visibleMessages]);

  const clearCheckedMessages = useCallback(() => {
    setSwipedRowKey(null);
    setCheckedKeys(new Set());
    setCompactSelectionView(false);
  }, []);

  const { mutateAsync: mutateDeleteMessageAsync } = deleteMutation;

  const handleRowToggleStar = useCallback(
    (msg: MessageSummary) => {
      if (batchPendingRef.current) return;
      const key = messageKey(msg);
      if (!beginRowAction(key)) return;
      setSwipedRowKey((curr) => (curr === key ? null : curr));
      const nextStarred = !msg.starred;
      void mutateUpdateMessageAsync({
        accountId: msg.accountId,
        id: msg.id,
        starred: nextStarred,
      })
        .then(() => {
          if (!mountedRef.current) return;
          if (folder === "starred" && !nextStarred) {
            setCheckedKeys((prev) => {
              if (!prev.has(key)) return prev;
              const next = new Set(prev);
              next.delete(key);
              return next;
            });
          }
        })
        .catch(() => {
          // Error toast is already handled by updateMutation.onError.
        })
        .finally(() => {
          endRowAction(key);
        });
    },
    [beginRowAction, endRowAction, folder, mutateUpdateMessageAsync],
  );

  const advanceSelectionAfterDelete = useCallback(
    (
      deleted: MessageRef,
      originScopeKey: string,
      clickSnapshot: SelectionNeighborSnapshot | null,
    ) => {
      if (!isSameMessageRef(selectedMessageRefRef.current, deleted)) {
        return;
      }
      if (viewScopeKeyRef.current !== originScopeKey) {
        selectionNeighborsRef.current = null;
        updateSelectedMessageRef(null);
        return;
      }

      const excludedKeys = new Set<string>([
        ...inFlightDeleteKeysRef.current,
        ...recentlyRemovedKeysRef.current,
      ]);
      const neighborSnapshot =
        clickSnapshot ??
        (selectionNeighborsRef.current?.key === messageKey(deleted)
          ? selectionNeighborsRef.current
          : null);
      const nextMsg = pickNextMessageAfterDelete({
        visibleMessages: visibleMessagesRef.current,
        deleted,
        excludedKeys,
        neighborSnapshot,
      });

      if (!nextMsg) {
        selectionNeighborsRef.current = null;
        updateSelectedMessageRef(null);
        return;
      }

      const nextRef: MessageRef = { accountId: nextMsg.accountId, id: nextMsg.id };
      selectionNeighborsRef.current = buildSelectionNeighborSnapshot(
        visibleMessagesRef.current,
        nextRef,
      );
      updateSelectedMessageRef(nextRef);
      if (!nextMsg.read && nextMsg.folder !== "drafts") {
        mutateUpdateMessage({ accountId: nextMsg.accountId, id: nextMsg.id, read: true });
      }
    },
    [mutateUpdateMessage, updateSelectedMessageRef],
  );

  const handleDeleteMessage = useCallback(
    (msg: Pick<MessageSummary, "accountId" | "id" | "folder">, options?: { permanent?: boolean }) => {
      if (batchPendingRef.current) return;
      const key = messageKey(msg);
      const isPermanent =
        options?.permanent ??
        (msg.folder === "trash" || msg.folder === "spam" || msg.folder === "drafts");
      if (isPermanent && deletePendingRef.current) return;
      if (!beginRowAction(key)) return;
      setSwipedRowKey((curr) => (curr === key ? null : curr));

      const deletedRef: MessageRef = { accountId: msg.accountId, id: msg.id };
      const originScopeKey = viewScopeKeyRef.current;
      const clickSnapshot =
        buildSelectionNeighborSnapshot(visibleMessagesRef.current, deletedRef) ??
        (selectionNeighborsRef.current?.key === key ? selectionNeighborsRef.current : null);
      inFlightDeleteKeysRef.current.add(key);

      const finalizeSuccess = () => {
        inFlightDeleteKeysRef.current.delete(key);
        if (
          viewScopeKeyRef.current === originScopeKey &&
          rawMessagesRef.current.some((item) => messageKey(item) === key)
        ) {
          recentlyRemovedKeysRef.current.add(key);
        }
        if (!mountedRef.current) return;
        advanceSelectionAfterDelete(deletedRef, originScopeKey, clickSnapshot);
      };

      const finalizeError = () => {
        inFlightDeleteKeysRef.current.delete(key);
        recentlyRemovedKeysRef.current.delete(key);
      };

      if (isPermanent) {
        void mutateDeleteMessageAsync(deletedRef)
          .then(() => {
            finalizeSuccess();
          })
          .catch(() => {
            finalizeError();
          })
          .finally(() => {
            endRowAction(key);
          });
        return;
      }

      void mutateUpdateMessageAsync({ accountId: msg.accountId, id: msg.id, folder: "trash" })
        .then(() => {
          if (mountedRef.current) {
            setCheckedKeys((prev) => {
              if (!prev.has(key)) return prev;
              const next = new Set(prev);
              next.delete(key);
              return next;
            });
          }
          finalizeSuccess();
        })
        .catch(() => {
          finalizeError();
        })
        .finally(() => {
          endRowAction(key);
        });
    },
    [
      advanceSelectionAfterDelete,
      beginRowAction,
      endRowAction,
      mutateDeleteMessageAsync,
      mutateUpdateMessageAsync,
    ],
  );

  const handleMoveMessage = useCallback(
    (
      msg: Pick<MessageSummary, "accountId" | "id" | "folder" | "remoteMailbox">,
      target: { folder: StoredFolder; remoteMailbox?: string; label: string },
    ) => {
      if (batchPendingRef.current) return;
      if (msg.folder === "drafts") return;
      if (
        msg.folder === target.folder &&
        (target.folder !== "custom" || msg.remoteMailbox === target.remoteMailbox)
      ) {
        return;
      }
      const key = messageKey(msg);
      if (!beginRowAction(key)) return;
      setSwipedRowKey((curr) => (curr === key ? null : curr));

      const staysInCurrentView =
        folder === "starred" && target.folder !== "trash" && target.folder !== "spam";
      const movedRef: MessageRef = { accountId: msg.accountId, id: msg.id };
      const originScopeKey = viewScopeKeyRef.current;
      const clickSnapshot =
        buildSelectionNeighborSnapshot(visibleMessagesRef.current, movedRef) ??
        (selectionNeighborsRef.current?.key === key ? selectionNeighborsRef.current : null);
      if (!staysInCurrentView) {
        inFlightDeleteKeysRef.current.add(key);
      }

      void mutateUpdateMessageAsync({
        accountId: msg.accountId,
        id: msg.id,
        folder: target.folder,
        targetMailbox: target.folder === "custom" ? target.remoteMailbox : undefined,
      })
        .then(() => {
          inFlightDeleteKeysRef.current.delete(key);
          if (!mountedRef.current) return;
          toast.show(t("mail.movedToast", { folder: target.label }), { variant: "success" });
          if (!staysInCurrentView) {
            if (
              viewScopeKeyRef.current === originScopeKey &&
              rawMessagesRef.current.some((item) => messageKey(item) === key)
            ) {
              recentlyRemovedKeysRef.current.add(key);
            }
            setCheckedKeys((prev) => {
              if (!prev.has(key)) return prev;
              const next = new Set(prev);
              next.delete(key);
              return next;
            });
            advanceSelectionAfterDelete(movedRef, originScopeKey, clickSnapshot);
          }
        })
        .catch(() => {
          inFlightDeleteKeysRef.current.delete(key);
          recentlyRemovedKeysRef.current.delete(key);
        })
        .finally(() => {
          endRowAction(key);
        });
    },
    [
      advanceSelectionAfterDelete,
      beginRowAction,
      endRowAction,
      folder,
      mutateUpdateMessageAsync,
      t,
      toast,
    ],
  );

  const handleRowDelete = useCallback(
    (msg: MessageSummary) => {
      handleDeleteMessage(msg);
    },
    [handleDeleteMessage],
  );

  const openDraftInComposer = useCallback(
    async (summary: MessageSummary) => {
      try {
        const { message } = await fetchMessageDetail({
          accountId: summary.accountId,
          id: summary.id,
        });
        openComposeModal({
          mode: "draft",
          accountId: message.accountId,
          fromAddress: message.from.address,
          draftId: message.id,
          to: message.to.map((a) => a.address).join(", "),
          cc: (message.cc ?? []).map((a) => a.address).join(", "),
          bcc: (message.bcc ?? []).map((a) => a.address).join(", "),
          subject: message.subject,
          text: message.text,
          inReplyTo: message.inReplyTo,
          references: message.references,
          existingAttachments: message.attachments,
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [fetchMessageDetail, openComposeModal, toast],
  );

  const handleSelectMessage = useCallback(
    (msg: MessageSummary) => {
      setSwipedRowKey(null);
      setCheckedKeys((prev) => (prev.size > 0 ? new Set() : prev));
      setCompactSelectionView(false);
      if (msg.folder === "drafts") {
        void openDraftInComposer(msg);
        return;
      }
      const nextRef: MessageRef = { accountId: msg.accountId, id: msg.id };
      selectionNeighborsRef.current = buildSelectionNeighborSnapshot(
        visibleMessagesRef.current,
        nextRef,
      );
      updateSelectedMessageRef(nextRef);
      if (!msg.read) {
        mutateUpdateMessage({ accountId: msg.accountId, id: msg.id, read: true });
      }
    },
    [openDraftInComposer, mutateUpdateMessage, updateSelectedMessageRef],
  );

  const handleReply = useCallback(
    (msg: MessageDetail, all: boolean) => {
      const owningAccount = accounts.find((a) => a.id === msg.accountId);
      const smartFrom = resolveSmartReplyFrom(msg, accounts);
      const matchedAccount = accounts.find((a) => a.id === smartFrom.accountId);
      const selfAddresses = [
        owningAccount?.email,
        matchedAccount?.email,
        smartFrom.fromAddress,
      ].filter((addr): addr is string => Boolean(addr && !addr.startsWith("@")));

      const { to: toList, cc: ccList } = resolveReplyRecipients(msg, {
        selfAddresses,
        all,
      });

      const refs = [...(msg.references ?? [])];
      if (msg.messageId && !refs.includes(msg.messageId)) {
        refs.push(msg.messageId);
      }

      openComposeModal({
        mode: all ? "replyAll" : "reply",
        accountId: smartFrom.accountId,
        fromAddress: smartFrom.fromAddress,
        to: toList.join(", "),
        cc: ccList.join(", "),
        subject: buildReplySubject(msg.subject),
        text: buildQuotedBody(msg.text, msg.from, msg.date, locale),
        inReplyTo: msg.messageId,
        references: refs.length > 0 ? refs : undefined,
      });
    },
    [accounts, locale, openComposeModal],
  );

  const handleForward = useCallback(
    (msg: MessageDetail) => {
      const smartFrom = resolveSmartReplyFrom(msg, accounts);
      const headerLines = [
        "----------",
        `${t("mail.from")}: ${formatAddressFull(msg.from)}`,
      ];
      if (msg.replyTo && msg.replyTo.length > 0) {
        headerLines.push(`${t("mail.replyTo")}: ${msg.replyTo.map(formatAddressFull).join(", ")}`);
      }
      headerLines.push(
        `${t("mail.to")}: ${msg.to.map(formatAddressFull).join(", ")}`,
        "",
        msg.text,
      );
      const header = headerLines.join("\n");

      openComposeModal({
        mode: "forward",
        accountId: smartFrom.accountId,
        fromAddress: smartFrom.fromAddress,
        subject: buildForwardSubject(msg.subject),
        text: `\n\n${header}`,
      });
    },
    [accounts, openComposeModal, t],
  );

  const handleEditDraft = useCallback(
    (msg: MessageDetail) => {
      openComposeModal({
        mode: "draft",
        accountId: msg.accountId,
        fromAddress: msg.from.address,
        draftId: msg.id,
        to: msg.to.map((a) => a.address).join(", "),
        cc: (msg.cc ?? []).map((a) => a.address).join(", "),
        bcc: (msg.bcc ?? []).map((a) => a.address).join(", "),
        subject: msg.subject,
        text: msg.text,
        inReplyTo: msg.inReplyTo,
        references: msg.references,
        existingAttachments: msg.attachments,
      });
    },
    [openComposeModal],
  );

  const folderLabel = (id: FolderId, remoteMailbox?: string | null): string => {
    switch (id) {
      case "inbox":
        return t("folders.inbox");
      case "starred":
        return t("folders.starred");
      case "sent":
        return t("folders.sent");
      case "drafts":
        return t("folders.drafts");
      case "archive":
        return t("folders.archive");
      case "spam":
        return t("folders.spam");
      case "trash":
        return t("folders.trash");
      case "custom": {
        const owner = activeAccount ?? (accounts.length === 1 ? accounts[0] : null);
        const matched = owner?.subscribedMailboxes?.find((m) => m.path === remoteMailbox);
        return matched?.name ?? remoteMailbox ?? t("mail.subscribedFoldersGroup");
      }
    }
  };

  const buildMoveOptions = (
    account: AccountPublic | null,
    current?: { folder: StoredFolder; remoteMailbox?: string },
    allowIncoming = true,
  ): MoveFolderOption[] => {
    const isSmtpOnly = account ? account.receiveProtocol === "none" : !allowIncoming;
    const options: MoveFolderOption[] = [];
    if (isSmtpOnly) {
      options.push({
        folder: "sent",
        label: t("folders.sent"),
        icon: "Send",
        color: "#059669",
        isCurrent: current?.folder === "sent",
      });
    } else {
      options.push(
        {
          folder: "inbox",
          label: t("folders.inbox"),
          icon: "Inbox",
          color: "#0A84FF",
          isCurrent: current?.folder === "inbox",
        },
        {
          folder: "archive",
          label: t("folders.archive"),
          icon: "Archive",
          color: "#0891B2",
          isCurrent: current?.folder === "archive",
        },
        {
          folder: "spam",
          label: t("folders.spam"),
          icon: "ShieldAlert",
          color: "#EA580C",
          isCurrent: current?.folder === "spam",
        },
      );
    }
    options.push({
      folder: "trash",
      label: t("folders.trash"),
      icon: "Trash2",
      color: "#6B7280",
      isCurrent: current?.folder === "trash",
    });

    if (account && account.receiveProtocol === "imap") {
      for (const sub of account.subscribedMailboxes ?? []) {
        options.push({
          folder: "custom",
          remoteMailbox: sub.path,
          label: sub.name,
          icon: "Folder",
          color: theme.colors.accent,
          isCustom: true,
          isCurrent: current?.folder === "custom" && current.remoteMailbox === sub.path,
        });
      }
    }
    return options;
  };

  const sortFieldLabel = (field: SortField): string => {
    switch (field) {
      case "date":
        return t("app.colDate");
      case "subject":
        return t("app.colSubject");
      case "correspondent":
        return t("app.colCorrespondents");
      case "starred":
        return t("app.filterStarred");
      case "unread":
        return t("app.filterUnread");
    }
  };

  const activeFolderDef: FolderDef =
    folder === "custom"
      ? { id: "custom", icon: "Folder", color: theme.colors.accent }
      : (FOLDERS.find((f) => f.id === folder) ?? FOLDERS[0]);
  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;

  const listExtraData = useMemo(
    () => ({
      checkedKeys,
      selectedMessageRef,
      batchPending: batchMutation.isPending,
      deletePending: deleteMutation.isPending,
      pendingRowKeys,
      swipedRowKey,
      compact: layout.compact,
    }),
    [
      checkedKeys,
      selectedMessageRef,
      batchMutation.isPending,
      deleteMutation.isPending,
      pendingRowKeys,
      swipedRowKey,
      layout.compact,
    ],
  );

  const hasMultiSelection = checkedMessages.length > 0;
  const compactShowingSecondary =
    layout.compact && ((compactSelectionView && hasMultiSelection) || Boolean(selectedMessageRef));
  const compactAccountsModalOpen =
    layout.compact && compactDrawerOpen && !compactShowingSecondary && accounts.length > 0;
  openOverlaysRef.current = {
    drawer: compactAccountsModalOpen,
    account: accountModalOpen,
    settings: settingsModalOpen,
    automations: automationsModalOpen,
    compose: composeOpen,
  };

  const renderFolderTreeRow = (
    item: FolderDef,
    targetAccountId: string | null,
    badge: number,
    indented: boolean,
    inDrawer = false,
  ) => {
    const isUnifiedScope = targetAccountId === null;
    const active =
      folder === item.id &&
      (accounts.length === 1
        ? true
        : isUnifiedScope
          ? selectedAccountId === null
          : selectedAccountId === targetAccountId);
    const hasUnread = item.id === "inbox" && badge > 0;

    return (
      <Pressable
        key={`${targetAccountId ?? "unified"}:${item.id}`}
        accessibilityRole="button"
        onPress={() => {
          setFolder(item.id);
          setSelectedRemoteMailbox(null);
          setSelectedAccountId(accounts.length === 1 ? null : targetAccountId);
          updateSelectedMessageRef(null);
          if (layout.compact) setCompactDrawerOpen(false);
        }}
        style={[
          styles.treeRow,
          inDrawer && styles.treeRowDrawer,
          indented && styles.treeRowIndented,
          active && {
            backgroundColor: theme.colors.surface2,
            borderLeftColor: theme.colors.accent,
          },
        ]}
      >
        <Icon
          name={item.icon}
          size={14}
          color={
            active
              ? theme.colors.accent
              : item.id === "trash"
                ? theme.colors.foregroundMuted
                : item.color
          }
        />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            fontSize: fontSizeSm + 1,
            fontWeight: hasUnread || active ? "700" : "400",
            color: theme.colors.foreground,
          }}
        >
          {folderLabel(item.id)}
        </Text>
        {badge > 0 && (
          <View
            style={[
              styles.countBadge,
              {
                backgroundColor: hasUnread ? theme.colors.accent : theme.colors.surface2,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 10,
                fontWeight: "700",
                color: hasUnread ? theme.colors.accentForeground : theme.colors.foregroundMuted,
              }}
            >
              {badge}
            </Text>
          </View>
        )}
      </Pressable>
    );
  };

  const renderCustomFolderTreeRow = (
    targetAccountId: string,
    sub: SubscribedMailbox,
    counts: CustomFolderCount | undefined,
    inDrawer = false,
  ) => {
    const active =
      folder === "custom" &&
      selectedRemoteMailbox === sub.path &&
      (accounts.length === 1 ? true : selectedAccountId === targetAccountId);
    const badge = counts?.unread ?? 0;
    const hasUnread = badge > 0;

    return (
      <Pressable
        key={`${targetAccountId}:custom:${sub.path}`}
        accessibilityRole="button"
        onPress={() => {
          setFolder("custom");
          setSelectedRemoteMailbox(sub.path);
          setSelectedAccountId(accounts.length === 1 ? null : targetAccountId);
          updateSelectedMessageRef(null);
          if (layout.compact) setCompactDrawerOpen(false);
        }}
        style={[
          styles.treeRow,
          inDrawer && styles.treeRowDrawer,
          styles.treeRowIndented,
          active && {
            backgroundColor: theme.colors.surface2,
            borderLeftColor: theme.colors.accent,
          },
        ]}
      >
        <Icon
          name="Folder"
          size={14}
          color={active ? theme.colors.accent : theme.colors.foregroundMuted}
        />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            fontSize: fontSizeSm + 1,
            fontWeight: hasUnread || active ? "700" : "400",
            color: theme.colors.foreground,
          }}
        >
          {sub.name}
        </Text>
        {badge > 0 && (
          <View
            style={[
              styles.countBadge,
              {
                backgroundColor: theme.colors.accent,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 10,
                fontWeight: "700",
                color: theme.colors.accentForeground,
              }}
            >
              {badge}
            </Text>
          </View>
        )}
      </Pressable>
    );
  };

  const renderFolderPane = ({ inDrawer = false }: { inDrawer?: boolean } = {}) => (
    <View
      style={[
        inDrawer ? styles.folderPaneDrawer : styles.folderPane,
        { backgroundColor: theme.colors.surface1 },
        !inDrawer && { borderRightColor: theme.colors.border },
      ]}
    >
      {/* Folder Pane Header (wide sidebar; compact modal uses host Modal header) */}
      {!inDrawer && (
        <View style={[styles.paneSubHeader, { borderBottomColor: theme.colors.border }]}>
          <Text
            style={{
              fontSize: 11,
              fontWeight: "700",
              letterSpacing: 0.4,
              textTransform: "uppercase",
              color: theme.colors.foregroundMuted,
              flex: 1,
            }}
          >
            {t("app.folderPaneTitle")}
          </Text>
          <View style={styles.paneSubHeaderActions}>
            {accounts.length > 1 && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("app.toggleUnifiedFolders")}
                disabled={settings.status !== "ready"}
                hitSlop={6}
                onPress={() =>
                  persistDisplayPreference({ unifiedFolders: !unifiedFoldersEnabled })
                }
                style={{ opacity: settings.status === "ready" ? 1 : 0.45 }}
              >
                <Icon
                  name="Layers"
                  size={14}
                  color={
                    unifiedFoldersEnabled
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted
                  }
                />
              </Pressable>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("app.addAccount")}
              hitSlop={6}
              onPress={() => openAccountModal(null)}
            >
              <Icon name="Plus" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
      )}

      <ScrollView style={styles.railScroll} contentContainerStyle={{ paddingVertical: 6 }}>
        {/* Unified Folders node when multiple accounts exist and Unified Folders is enabled */}
        {showUnifiedFolders && (
          <View style={styles.treeSection}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setUnifiedExpanded((v) => !v)}
              style={[styles.treeHeaderRow, inDrawer && styles.treeHeaderRowDrawer]}
            >
              <Icon
                name={unifiedExpanded ? "ChevronDown" : "ChevronRight"}
                size={13}
                color={theme.colors.foregroundMuted}
              />
              <Icon name="Layers" size={14} color={theme.colors.accent} />
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  fontSize: fontSizeSm + 1,
                  fontWeight: "700",
                  color: theme.colors.foreground,
                }}
              >
                {t("app.allAccounts")}
              </Text>
              {!unifiedExpanded && !allAccountsSmtpOnly && globalCounts.inboxUnread > 0 && (
                <View style={[styles.countBadge, { backgroundColor: theme.colors.accent }]}>
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: "700",
                      color: theme.colors.accentForeground,
                    }}
                  >
                    {globalCounts.inboxUnread}
                  </Text>
                </View>
              )}
            </Pressable>

            {unifiedExpanded &&
              (allAccountsSmtpOnly
                ? FOLDERS.filter((f) => !SMTP_ONLY_HIDDEN_FOLDERS.has(f.id))
                : FOLDERS
              ).map((item) =>
                renderFolderTreeRow(item, null, badgeForFolder(globalCounts, item.id), true, inDrawer),
              )}
          </View>
        )}

        {/* Account Folder Trees */}
        {accounts.map((acc) => {
          const isCollapsed = Boolean(collapsedAccountIds[acc.id]);
          const isSmtpOnly = acc.receiveProtocol === "none";
          const accountFolders = isSmtpOnly
            ? FOLDERS.filter((f) => !SMTP_ONLY_HIDDEN_FOLDERS.has(f.id))
            : FOLDERS;
          const subscribedFolders =
            acc.receiveProtocol === "imap" ? (acc.subscribedMailboxes ?? []) : [];
          const accCounts = acc.folderCounts ?? {
            ...EMPTY_COUNTS,
            inboxUnread: acc.unreadCount,
          };

          return (
            <View key={acc.id} style={styles.treeSection}>
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  setCollapsedAccountIds((prev) => ({
                    ...prev,
                    [acc.id]: !prev[acc.id],
                  }))
                }
                style={[styles.treeHeaderRow, inDrawer && styles.treeHeaderRowDrawer]}
              >
                <Icon
                  name={isCollapsed ? "ChevronRight" : "ChevronDown"}
                  size={13}
                  color={theme.colors.foregroundMuted}
                />
                <View style={[styles.accountDot, { backgroundColor: acc.color }]} />
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    fontSize: fontSizeSm + 1,
                    fontWeight: "700",
                    color: theme.colors.foreground,
                  }}
                >
                  {formatAccountDisplayLabel(acc)}
                </Text>

                {isSmtpOnly && (
                  <View
                    style={[
                      styles.smtpBadge,
                      { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 9,
                        fontWeight: "700",
                        color: theme.colors.foregroundMuted,
                      }}
                    >
                      {t("account.smtpOnlyTag")}
                    </Text>
                  </View>
                )}

                {acc.lastError ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("account.syncError")}
                    hitSlop={6}
                    onPress={(e) => {
                      e.stopPropagation?.();
                      openAccountModal(acc);
                    }}
                  >
                    <Icon name="AlertCircle" size={13} color={theme.colors.statusWarning} />
                  </Pressable>
                ) : !isSmtpOnly && isCollapsed && accCounts.inboxUnread > 0 ? (
                  <View style={[styles.countBadge, { backgroundColor: theme.colors.accent }]}>
                    <Text
                      style={{
                        fontSize: 10,
                        fontWeight: "700",
                        color: theme.colors.accentForeground,
                      }}
                    >
                      {accCounts.inboxUnread}
                    </Text>
                  </View>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("account.editTitle")}
                  hitSlop={6}
                  onPress={(e) => {
                    e.stopPropagation?.();
                    openAccountModal(acc);
                  }}
                >
                  <Icon name="SlidersHorizontal" size={12} color={theme.colors.foregroundMuted} />
                </Pressable>
              </Pressable>

              {!isCollapsed && (
                <>
                  {accountFolders.map((item) =>
                    renderFolderTreeRow(item, acc.id, badgeForFolder(accCounts, item.id), true, inDrawer),
                  )}
                  {subscribedFolders.map((sub) =>
                    renderCustomFolderTreeRow(acc.id, sub, acc.customFolderCounts?.[sub.path], inDrawer),
                  )}
                </>
              )}
            </View>
          );
        })}
      </ScrollView>

      {/* Folder Pane Footer */}
      <View style={[styles.folderPaneFooter, { borderTopColor: theme.colors.border }]}>
        {inDrawer && accounts.length > 1 && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("app.toggleUnifiedFolders")}
            disabled={settings.status !== "ready"}
            onPress={() => persistDisplayPreference({ unifiedFolders: !unifiedFoldersEnabled })}
            style={({ pressed }) => [
              styles.folderFooterBtn,
              inDrawer && styles.folderFooterBtnDrawer,
              pressed && { backgroundColor: theme.colors.surface2 },
              settings.status !== "ready" && { opacity: 0.45 },
            ]}
          >
            <Icon
              name="Layers"
              size={14}
              color={
                unifiedFoldersEnabled ? theme.colors.accent : theme.colors.foregroundMuted
              }
            />
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                fontSize: fontSizeSm + 1,
                fontWeight: unifiedFoldersEnabled ? "600" : "500",
                color: unifiedFoldersEnabled ? theme.colors.accent : theme.colors.foreground,
              }}
            >
              {t("app.allAccounts")}
            </Text>
          </Pressable>
        )}
        {inDrawer && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("app.addAccount")}
            onPress={() => openAccountModal(null)}
            style={({ pressed }) => [
              styles.folderFooterBtn,
              inDrawer && styles.folderFooterBtnDrawer,
              pressed && { backgroundColor: theme.colors.surface2 },
            ]}
          >
            <Icon name="Plus" size={14} color={theme.colors.accent} />
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                fontSize: fontSizeSm + 1,
                fontWeight: "600",
                color: theme.colors.foreground,
              }}
            >
              {t("app.addAccount")}
            </Text>
          </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("app.automations")}
          onPress={openAutomationsModal}
          style={({ pressed }) => [
            styles.folderFooterBtn,
            inDrawer && styles.folderFooterBtnDrawer,
            pressed && { backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Icon name="Zap" size={14} color={theme.colors.accent} />
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              fontSize: fontSizeSm + 1,
              fontWeight: "500",
              color: theme.colors.foreground,
            }}
          >
            {t("app.automations")}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("app.settings")}
          onPress={openSettingsModal}
          style={({ pressed }) => [
            styles.folderFooterBtn,
            inDrawer && styles.folderFooterBtnDrawer,
            pressed && { backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Icon name="Settings" size={14} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              fontSize: fontSizeSm + 1,
              fontWeight: "500",
              color: theme.colors.foreground,
            }}
          >
            {t("app.settings")}
          </Text>
        </Pressable>
      </View>
    </View>
  );

  const renderScreenBody = (): ReactNode => {
    // Initial loading state
    if (stateQuery.isLoading && !stateQuery.data) {
      return (
        <View style={[styles.onboardingWrap, { backgroundColor: theme.colors.surface0 }]}>
          <Icon name="Mail" size={28} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeBase }}>
            {t("app.loading")}
          </Text>
        </View>
      );
    }

    // Initial error state
    if (stateQuery.isError && !stateQuery.data) {
      return (
        <View style={[styles.onboardingWrap, { backgroundColor: theme.colors.surface0 }]}>
          <View
            style={[
              styles.onboardingCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="AlertCircle" size={30} color={theme.colors.statusDanger} />
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: fontSizeBase,
                fontWeight: "600",
                textAlign: "center",
              }}
            >
              {stateQuery.error instanceof Error
                ? stateQuery.error.message
                : String(stateQuery.error)}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void stateQuery.refetch()}
              style={[styles.tbPrimaryBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.accentForeground} />
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: fontSizeSm + 1,
                  fontWeight: "600",
                }}
              >
                {t("app.retry")}
              </Text>
            </Pressable>
          </View>
        </View>
      );
    }

    // First-time empty state: Thunderbird Account Hub card
    if (accounts.length === 0) {
      return (
        <View style={[styles.onboardingWrap, { backgroundColor: theme.colors.surface0 }]}>
          <View
            style={[
              styles.onboardingCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View
              style={[
                styles.onboardingIcon,
                { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Mail" size={28} color={theme.colors.accent} />
            </View>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: theme.fontSize?.xl ?? 20,
                fontWeight: "700",
                textAlign: "center",
              }}
            >
              {t("app.title")}
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: fontSizeSm + 1,
                textAlign: "center",
                lineHeight: (fontSizeSm + 1) * 1.45,
              }}
            >
              {t("app.welcomeSubtitle")}
            </Text>

            <View style={styles.onboardingActions}>
              <Pressable
                accessibilityRole="button"
                onPress={() => openAccountModal(null)}
                style={[styles.tbPrimaryBtn, { backgroundColor: theme.colors.accent }]}
              >
                <Icon name="Plus" size={15} color={theme.colors.accentForeground} />
                <Text
                  style={{
                    color: theme.colors.accentForeground,
                    fontSize: fontSizeSm + 1,
                    fontWeight: "600",
                  }}
                >
                  {t("app.addAccount")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={openSettingsModal}
                style={[
                  styles.tbBtn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Settings" size={14} color={theme.colors.foregroundMuted} />
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: fontSizeSm + 1,
                    fontWeight: "500",
                  }}
                >
                  {t("app.settings")}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      );
    }

    const isClassic = !layout.compact && layoutMode === "classic";
    const useTableRows = !layout.compact && listStyle === "table";
    const showCorrespondentCol = isClassic;
    const displayPrefsReady = settings.status === "ready";

    const renderUnifiedToolbar = () => (
      <View
        style={[
          styles.unifiedToolbar,
          {
            backgroundColor: theme.colors.surface1,
            borderBottomColor: theme.colors.border,
            paddingHorizontal: layout.compact ? 10 : 12,
          },
        ]}
      >
        {/* Left primary Thunderbird actions */}
        <View style={styles.toolbarGroup}>
          {layout.compact && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("app.folderPaneTitle")}
              hitSlop={4}
              onPress={() => setCompactDrawerOpen((v) => !v)}
              style={({ pressed }) => [
                styles.tbIconBtn,
                {
                  backgroundColor:
                    compactDrawerOpen || pressed ? theme.colors.surface2 : theme.colors.surface0,
                  borderColor: compactDrawerOpen ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Icon
                name="Menu"
                size={15}
                color={compactDrawerOpen ? theme.colors.accent : theme.colors.foreground}
              />
            </Pressable>
          )}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("app.getMessages")}
            disabled={isSyncing}
            onPress={() => syncMutation.mutate()}
            style={({ pressed }) => [
              styles.tbBtn,
              {
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                borderColor: theme.colors.border,
                opacity: isSyncing ? 0.55 : 1,
              },
            ]}
          >
            <Icon name="RefreshCw" size={14} color={theme.colors.accent} />
            {!layout.compact && (
              <Text style={{ fontSize: fontSizeSm, fontWeight: "500", color: theme.colors.foreground }}>
                {t("app.getMessages")}
              </Text>
            )}
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("app.compose")}
            onPress={() =>
              openComposeModal({ mode: "new", accountId: selectedAccountId ?? accounts[0]?.id })
            }
            style={({ pressed }) => [
              styles.tbPrimaryBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: pressed ? 0.9 : 1,
              },
            ]}
          >
            <Icon name="SquarePen" size={14} color={theme.colors.accentForeground} />
            <Text
              style={{
                fontSize: fontSizeSm,
                fontWeight: "600",
                color: theme.colors.accentForeground,
              }}
            >
              {t("app.compose")}
            </Text>
          </Pressable>
        </View>

        {/* Center global search bar */}
        {!layout.compact && (
          <View style={styles.toolbarSearchWrap}>
            <View
              style={[
                styles.tbSearchBox,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
              <TextInput
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder={t("app.search")}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[styles.searchInput, { color: theme.colors.foreground, fontSize: fontSizeSm }]}
              />
              {searchQuery.length > 0 && (
                <Pressable accessibilityRole="button" onPress={() => setSearchQuery("")}>
                  <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
                </Pressable>
              )}
            </View>
          </View>
        )}

        {/* Right view controls & tools */}
        {!layout.compact && (
          <View style={styles.toolbarGroup}>
            {/* Classic vs Vertical layout switcher */}
            <View
              style={[
                styles.segmentedGroup,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: displayPrefsReady ? 1 : 0.5,
                },
              ]}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("app.layoutClassic")}
                disabled={!displayPrefsReady}
                onPress={() => persistDisplayPreference({ layoutMode: "classic" })}
                style={[
                  styles.segmentIconBtn,
                  layoutMode === "classic" && { backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Icon
                  name="Rows2"
                  size={14}
                  color={
                    layoutMode === "classic" ? theme.colors.accent : theme.colors.foregroundMuted
                  }
                />
              </Pressable>
              <View style={[styles.segDivider, { backgroundColor: theme.colors.border }]} />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("app.layoutVertical")}
                disabled={!displayPrefsReady}
                onPress={() => persistDisplayPreference({ layoutMode: "vertical" })}
                style={[
                  styles.segmentIconBtn,
                  layoutMode === "vertical" && { backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Icon
                  name="Columns3"
                  size={14}
                  color={
                    layoutMode === "vertical" ? theme.colors.accent : theme.colors.foregroundMuted
                  }
                />
              </Pressable>
            </View>

            {/* Table vs Cards list style switcher */}
            <View
              style={[
                styles.segmentedGroup,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: displayPrefsReady ? 1 : 0.5,
                },
              ]}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("app.viewTable")}
                disabled={!displayPrefsReady}
                onPress={() => persistDisplayPreference({ messageListStyle: "table" })}
                style={[
                  styles.segmentIconBtn,
                  listStyle === "table" && { backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Icon
                  name="List"
                  size={14}
                  color={listStyle === "table" ? theme.colors.accent : theme.colors.foregroundMuted}
                />
              </Pressable>
              <View style={[styles.segDivider, { backgroundColor: theme.colors.border }]} />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("app.viewCards")}
                disabled={!displayPrefsReady}
                onPress={() => persistDisplayPreference({ messageListStyle: "cards" })}
                style={[
                  styles.segmentIconBtn,
                  listStyle === "cards" && { backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Icon
                  name="LayoutList"
                  size={14}
                  color={listStyle === "cards" ? theme.colors.accent : theme.colors.foregroundMuted}
                />
              </Pressable>
            </View>
          </View>
        )}
      </View>
    );

    const showAccountDot = accounts.length > 1 && !selectedAccountId;

    const renderTableRow = ({ item, index }: { item: MessageSummary; index: number }) => {
      const key = messageKey(item);
      const selected =
        selectedMessageRef?.id === item.id && selectedMessageRef?.accountId === item.accountId;
      const checked = checkedKeys.has(key);
      const rowPending = pendingRowKeys.has(key);
      const correspondent = showCorrespondentCol ? getCorrespondentText(item) : "";

      return (
        <MessageTableRow
          item={item}
          index={index}
          correspondent={correspondent}
          showCorrespondentCol={showCorrespondentCol}
          selected={selected}
          checked={checked}
          showAccountDot={showAccountDot}
          accountColor={accountColorMap.get(item.accountId)}
          locale={locale}
          actionsDisabled={batchMutation.isPending || rowPending}
          deleteDisabled={batchMutation.isPending || deleteMutation.isPending || rowPending}
          swipeEnabled={layout.compact}
          swipeOpen={swipedRowKey === key}
          onSwipeOpenChange={handleSwipeOpenChange}
          theme={theme}
          onSelect={handleSelectMessage}
          onToggleCheck={toggleCheckMessage}
          onToggleStar={handleRowToggleStar}
          onDelete={handleRowDelete}
        />
      );
    };

    const renderCardRow = ({ item }: { item: MessageSummary }) => {
      const key = messageKey(item);
      const selected =
        selectedMessageRef?.id === item.id && selectedMessageRef?.accountId === item.accountId;
      const checked = checkedKeys.has(key);
      const rowPending = pendingRowKeys.has(key);
      const correspondent = getCorrespondentText(item);

      return (
        <MessageCardRow
          item={item}
          correspondent={correspondent}
          selected={selected}
          checked={checked}
          showAccountDot={showAccountDot}
          accountColor={accountColorMap.get(item.accountId)}
          locale={locale}
          actionsDisabled={batchMutation.isPending || rowPending}
          deleteDisabled={batchMutation.isPending || deleteMutation.isPending || rowPending}
          swipeEnabled={layout.compact}
          swipeOpen={swipedRowKey === key}
          onSwipeOpenChange={handleSwipeOpenChange}
          theme={theme}
          onSelect={handleSelectMessage}
          onToggleCheck={toggleCheckMessage}
          onToggleStar={handleRowToggleStar}
          onDelete={handleRowDelete}
        />
      );
    };

    const renderSortIcon = (field: SortField) => {
      if (sortField !== field) return null;
      return (
        <Icon
          name={sortDir === "asc" ? "ChevronUp" : "ChevronDown"}
          size={12}
          color={theme.colors.accent}
        />
      );
    };

    const renderMessageListPane = () => {
      const activeSortHiddenInTable =
        useTableRows &&
        ((!showCorrespondentCol && sortField === "correspondent") ||
          sortField === "starred" ||
          sortField === "unread");
      const canLoadMore = pageLimit < MAX_PAGE_LIMIT && rawMessages.length < totalInFolder;

      return (
        <View
          style={[
            styles.listPane,
            !layout.compact &&
              (isClassic
                ? {
                    flex: 0.44,
                    minHeight: 190,
                    borderBottomWidth: 1,
                    borderBottomColor: theme.colors.border,
                  }
                : {
                    width: useTableRows ? 420 : 370,
                    borderRightWidth: 1,
                    borderRightColor: theme.colors.border,
                  }),
            layout.compact && { flex: 1 },
            { backgroundColor: theme.colors.surface0 },
          ]}
        >
          {/* Folder Context Header Bar */}
          <View
            style={[
              styles.listHeaderBar,
              { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
            ]}
          >
            <View style={styles.listTitleRow}>
              {!useTableRows && visibleMessages.length > 0 && (
                <SelectionCheckbox
                  state={selectAllState}
                  accessibilityLabel={
                    selectAllState === "checked" ? t("mail.clearSelection") : t("mail.selectAll")
                  }
                  disabled={batchMutation.isPending}
                  theme={theme}
                  onPress={toggleSelectAllVisible}
                />
              )}
              {layout.compact && (
                <>
                  <Icon
                    name={activeFolderDef.icon}
                    size={15}
                    color={
                      activeFolderDef.id === "trash"
                        ? theme.colors.foregroundMuted
                        : activeFolderDef.color
                    }
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: fontSizeBase,
                      fontWeight: "700",
                      color: theme.colors.foreground,
                    }}
                  >
                    {folderLabel(folder, selectedRemoteMailbox)}
                  </Text>
                  {activeAccount && accounts.length > 1 && (
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: fontSizeSm,
                        color: theme.colors.foregroundMuted,
                        flexShrink: 1,
                      }}
                    >
                      · {formatAccountDisplayLabel(activeAccount)}
                    </Text>
                  )}
                </>
              )}
            </View>

            <View style={styles.listActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("app.quickFilter")}
                onPress={() => setQuickFilterOpen((v) => !v)}
                style={[
                  styles.smallTbBtn,
                  {
                    backgroundColor:
                      quickFilterOpen || hasQuickFilter ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor:
                      quickFilterOpen || hasQuickFilter ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Icon
                  name="Filter"
                  size={12}
                  color={
                    quickFilterOpen || hasQuickFilter
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted
                  }
                />
                {!layout.compact && (
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: quickFilterOpen || hasQuickFilter ? "600" : "500",
                      color:
                        quickFilterOpen || hasQuickFilter
                          ? theme.colors.accent
                          : theme.colors.foreground,
                    }}
                  >
                    {t("app.quickFilter")}
                  </Text>
                )}
              </Pressable>

              {folder === "trash" && rawMessages.length > 0 && (
                <Pressable
                  accessibilityRole="button"
                  disabled={emptyTrashMutation.isPending}
                  onPress={() => {
                    if (!confirmEmptyTrash) {
                      setConfirmEmptyTrash(true);
                      return;
                    }
                    emptyTrashMutation.mutate();
                  }}
                  style={[
                    styles.smallTbBtn,
                    {
                      backgroundColor: confirmEmptyTrash
                        ? theme.colors.statusDanger
                        : theme.colors.surface0,
                      borderColor: confirmEmptyTrash
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                      opacity: emptyTrashMutation.isPending ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon
                    name="Trash2"
                    size={12}
                    color={
                      confirmEmptyTrash ? theme.colors.accentForeground : theme.colors.statusDanger
                    }
                  />
                  <Text
                    style={{
                      fontSize: 11,
                      color: confirmEmptyTrash
                        ? theme.colors.accentForeground
                        : theme.colors.statusDanger,
                      fontWeight: "600",
                    }}
                  >
                    {confirmEmptyTrash ? t("app.confirmEmpty") : t("app.emptyTrash")}
                  </Text>
                </Pressable>
              )}

              {folder === "spam" && rawMessages.length > 0 && (
                <Pressable
                  accessibilityRole="button"
                  disabled={emptySpamMutation.isPending}
                  onPress={() => {
                    if (!confirmEmptySpam) {
                      setConfirmEmptySpam(true);
                      return;
                    }
                    emptySpamMutation.mutate();
                  }}
                  style={[
                    styles.smallTbBtn,
                    {
                      backgroundColor: confirmEmptySpam
                        ? theme.colors.statusDanger
                        : theme.colors.surface0,
                      borderColor: confirmEmptySpam
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                      opacity: emptySpamMutation.isPending ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon
                    name="Trash2"
                    size={12}
                    color={
                      confirmEmptySpam ? theme.colors.accentForeground : theme.colors.statusDanger
                    }
                  />
                  <Text
                    style={{
                      fontSize: 11,
                      color: confirmEmptySpam
                        ? theme.colors.accentForeground
                        : theme.colors.statusDanger,
                      fontWeight: "600",
                    }}
                  >
                    {confirmEmptySpam ? t("app.confirmEmpty") : t("app.emptySpam")}
                  </Text>
                </Pressable>
              )}

              {(!useTableRows || activeSortHiddenInTable) && (
                <>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => toggleSort(sortField)}
                    style={[
                      styles.smallTbBtn,
                      { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {sortFieldLabel(sortField)}
                    </Text>
                    <Icon
                      name={sortDir === "asc" ? "ChevronUp" : "ChevronDown"}
                      size={12}
                      color={theme.colors.accent}
                    />
                  </Pressable>
                  {sortField !== "date" && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("app.colDate")}
                      onPress={() => setSort({ field: "date", dir: "desc" })}
                      style={[
                        styles.smallTbBtn,
                        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                      ]}
                    >
                      <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  )}
                </>
              )}
            </View>
          </View>

          {/* Compact Global Search */}
          {layout.compact && (
            <View
              style={[
                styles.compactSearchBar,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              <View
                style={[
                  styles.tbSearchBox,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
                <TextInput
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholder={t("app.search")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.searchInput,
                    { color: theme.colors.foreground, fontSize: fontSizeSm },
                  ]}
                />
                {searchQuery.length > 0 && (
                  <Pressable accessibilityRole="button" onPress={() => setSearchQuery("")}>
                    <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
                  </Pressable>
                )}
              </View>
            </View>
          )}

          {/* Thunderbird Quick Filter Bar */}
          {quickFilterOpen && (
            <View
              style={[
                styles.quickFilterBar,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              <View
                style={[
                  styles.quickFilterInputBox,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Filter" size={12} color={theme.colors.foregroundMuted} />
                <TextInput
                  value={quickFilterText}
                  onChangeText={setQuickFilterText}
                  placeholder={t("app.filterPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[styles.searchInput, { color: theme.colors.foreground, fontSize: fontSizeSm }]}
                />
                {quickFilterText.length > 0 && (
                  <Pressable accessibilityRole="button" onPress={() => setQuickFilterText("")}>
                    <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                  </Pressable>
                )}
              </View>

              <View style={styles.quickFilterToggles}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setFilterUnread((v) => !v)}
                  style={[
                    styles.filterToggleBtn,
                    {
                      backgroundColor: filterUnread ? theme.colors.accent : theme.colors.surface0,
                      borderColor: filterUnread ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Icon
                    name="Mail"
                    size={12}
                    color={filterUnread ? theme.colors.accentForeground : theme.colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: filterUnread ? "600" : "500",
                      color: filterUnread ? theme.colors.accentForeground : theme.colors.foreground,
                    }}
                  >
                    {t("app.filterUnread")}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  onPress={() => setFilterStarred((v) => !v)}
                  style={[
                    styles.filterToggleBtn,
                    {
                      backgroundColor: filterStarred ? theme.colors.accent : theme.colors.surface0,
                      borderColor: filterStarred ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Icon
                    name="Star"
                    size={12}
                    color={filterStarred ? theme.colors.accentForeground : "#D97706"}
                  />
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: filterStarred ? "600" : "500",
                      color: filterStarred ? theme.colors.accentForeground : theme.colors.foreground,
                    }}
                  >
                    {t("app.filterStarred")}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  onPress={() => setFilterAttachment((v) => !v)}
                  style={[
                    styles.filterToggleBtn,
                    {
                      backgroundColor: filterAttachment ? theme.colors.accent : theme.colors.surface0,
                      borderColor: filterAttachment ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Icon
                    name="Paperclip"
                    size={12}
                    color={
                      filterAttachment ? theme.colors.accentForeground : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: filterAttachment ? "600" : "500",
                      color: filterAttachment
                        ? theme.colors.accentForeground
                        : theme.colors.foreground,
                    }}
                  >
                    {t("app.filterAttachment")}
                  </Text>
                </Pressable>

                {hasQuickFilter && (
                  <>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {rawMessages.length < totalInFolder
                        ? `${visibleMessages.length}/${rawMessages.length} (${totalInFolder})`
                        : `${visibleMessages.length}/${rawMessages.length}`}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      onPress={clearQuickFilters}
                      style={[
                        styles.filterToggleBtn,
                        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                      ]}
                    >
                      <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                        {t("app.filterClear")}
                      </Text>
                    </Pressable>
                  </>
                )}
              </View>
            </View>
          )}

          {/* Compact Multi-Select Summary Bar */}
          {layout.compact && checkedMessages.length > 0 && (
            <View
              style={[
                styles.compactSelectionBar,
                { backgroundColor: theme.colors.surface2, borderBottomColor: theme.colors.border },
              ]}
            >
              <View style={styles.compactSelectionLeft}>
                <Icon name="CheckSquare" size={14} color={theme.colors.accent} />
                <Text
                  numberOfLines={1}
                  style={{ fontSize: fontSizeSm, fontWeight: "600", color: theme.colors.foreground }}
                >
                  {t("mail.selectedHeading")} ({checkedMessages.length})
                </Text>
              </View>
              <View style={styles.compactSelectionRight}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setCompactSelectionView(true)}
                  style={[styles.smallTbBtn, { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent }]}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accentForeground }}>
                    {t("mail.viewSelected")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={clearCheckedMessages}
                  style={[
                    styles.smallTbBtn,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t("mail.clearSelection")}
                  </Text>
                </Pressable>
              </View>
            </View>
          )}

          {/* Thunderbird Table Column Headers */}
          {useTableRows && (
            <View
              style={[
                styles.tableHeader,
                { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
              ]}
            >
              <View style={styles.colCheck}>
                <SelectionCheckbox
                  state={selectAllState}
                  accessibilityLabel={
                    selectAllState === "checked" ? t("mail.clearSelection") : t("mail.selectAll")
                  }
                  disabled={visibleMessages.length === 0 || batchMutation.isPending}
                  theme={theme}
                  onPress={toggleSelectAllVisible}
                />
              </View>
              <View style={styles.colAttach}>
                <Icon name="Paperclip" size={11} color={theme.colors.foregroundMuted} />
              </View>
              <Pressable
                accessibilityRole="button"
                onPress={() => toggleSort("subject")}
                style={[styles.colSubject, styles.colHeaderBtn]}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: "600",
                    color:
                      sortField === "subject" ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {t("app.colSubject")}
                </Text>
                {renderSortIcon("subject")}
              </Pressable>
              {showCorrespondentCol && (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => toggleSort("correspondent")}
                  style={[styles.colCorrespondent, styles.colHeaderBtn]}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 11,
                      fontWeight: "600",
                      color:
                        sortField === "correspondent"
                          ? theme.colors.foreground
                          : theme.colors.foregroundMuted,
                    }}
                  >
                    {t("app.colCorrespondents")}
                  </Text>
                  {renderSortIcon("correspondent")}
                </Pressable>
              )}
              <Pressable
                accessibilityRole="button"
                onPress={() => toggleSort("date")}
                style={[
                  styles.colDate,
                  !showCorrespondentCol && styles.colDateCompact,
                  styles.colHeaderBtnRight,
                ]}
              >
                {renderSortIcon("date")}
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: "600",
                    color:
                      sortField === "date" ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {t("app.colDate")}
                </Text>
              </Pressable>
            </View>
          )}

          {/* Message List */}
          <FlatList
            style={styles.messageList}
            data={visibleMessages}
            extraData={listExtraData}
            keyExtractor={(item) => `${item.accountId}:${item.id}`}
            renderItem={useTableRows ? renderTableRow : renderCardRow}
            onScrollBeginDrag={closeSwipedRow}
            contentContainerStyle={
              visibleMessages.length === 0
                ? styles.emptyListContainer
                : useTableRows
                  ? undefined
                  : styles.cardsContent
            }
            ListEmptyComponent={
              <View style={styles.emptyListInner}>
                <Icon
                  name={hasQuickFilter ? "Filter" : activeFolderDef.icon}
                  size={24}
                  color={theme.colors.border}
                />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
                  {isSyncing
                    ? t("app.loading")
                    : hasQuickFilter
                      ? t("mail.noFilterMatches")
                      : t("mail.noMessages")}
                </Text>
                {(hasQuickFilter || canLoadMore) && (
                  <View style={styles.emptyActionsRow}>
                    {hasQuickFilter && (
                      <Pressable
                        accessibilityRole="button"
                        onPress={clearQuickFilters}
                        style={[
                          styles.smallTbBtn,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text style={{ fontSize: fontSizeSm, color: theme.colors.accent }}>
                          {t("app.filterClear")}
                        </Text>
                      </Pressable>
                    )}
                    {canLoadMore && (
                      <Pressable
                        accessibilityRole="button"
                        disabled={messagesQuery.isFetching}
                        onPress={() => setPageLimit((n) => Math.min(n + 100, MAX_PAGE_LIMIT))}
                        style={[
                          styles.smallTbBtn,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: theme.colors.border,
                            opacity: messagesQuery.isFetching ? 0.5 : 1,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: fontSizeSm,
                            fontWeight: "500",
                            color: theme.colors.accent,
                          }}
                        >
                          {messagesQuery.isFetching ? t("app.loading") : t("app.loadMore")}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                )}
              </View>
            }
            ListFooterComponent={
              visibleMessages.length > 0 && canLoadMore ? (
                <View style={styles.loadMoreWrap}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={messagesQuery.isFetching}
                    onPress={() => setPageLimit((n) => Math.min(n + 100, MAX_PAGE_LIMIT))}
                    style={[
                      styles.loadMoreBtn,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        opacity: messagesQuery.isFetching ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={{ fontSize: fontSizeSm, fontWeight: "500", color: theme.colors.accent }}
                    >
                      {messagesQuery.isFetching ? t("app.loading") : t("app.loadMore")}
                    </Text>
                  </Pressable>
                </View>
              ) : undefined
            }
          />
        </View>
      );
    };

    const renderStatusBar = () => {
      const lastSyncAt = stateQuery.data?.lastSyncAt;
      const statusColor = isSyncing
        ? theme.colors.accent
        : accountsWithError.length > 0
          ? theme.colors.statusWarning
          : theme.colors.statusSuccess;
      const statusText = isSyncing
        ? t("app.syncing")
        : accountsWithError.length > 0
          ? `${t("app.syncIssue")}: ${formatAccountDisplayLabel(accountsWithError[0])}`
          : lastSyncAt
            ? `${t("app.lastSynced")} ${formatShortDate(lastSyncAt, locale)}`
            : t("app.onlineReady");

      return (
        <View
          style={[
            styles.statusBar,
            { backgroundColor: theme.colors.surface1, borderTopColor: theme.colors.border },
          ]}
        >
          <View style={styles.statusLeft}>
            <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
            <Text numberOfLines={1} style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {statusText}
            </Text>
          </View>
          <View style={styles.statusRight}>
            {hasQuickFilter && (
              <Text style={{ fontSize: 11, color: theme.colors.accent, fontWeight: "600" }}>
                {t("app.statusShown")}: {visibleMessages.length}
              </Text>
            )}
            {folder === "inbox" && !debouncedSearch && (
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {t("app.statusUnread")}: {activeCounts.inboxUnread}
              </Text>
            )}
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {t("app.statusTotal")}: {totalInFolder}
            </Text>
          </View>
        </View>
      );
    };

    const checkedNonDrafts = checkedMessages.filter((m) => m.folder !== "drafts");
    const checkedAccountIds = Array.from(new Set(checkedNonDrafts.map((m) => m.accountId)));
    const singleCheckedAccount =
      checkedAccountIds.length === 1
        ? (accounts.find((a) => a.id === checkedAccountIds[0]) ?? null)
        : null;
    const allowBatchIncomingActions = checkedNonDrafts.some((m) => {
      const acc = accounts.find((a) => a.id === m.accountId);
      return acc ? acc.receiveProtocol !== "none" : true;
    });
    const batchCurrentFolder =
      folder !== "starred"
        ? {
            folder: folder as StoredFolder,
            remoteMailbox: folder === "custom" ? (selectedRemoteMailbox ?? undefined) : undefined,
          }
        : undefined;
    const batchMoveOptions = buildMoveOptions(
      singleCheckedAccount,
      batchCurrentFolder,
      allowBatchIncomingActions,
    );

    const selectedPaneView = (
      <SelectedMessagesPane
        messages={checkedMessages}
        visibleCheckedCount={visibleCheckedCount}
        totalVisibleCount={visibleMessages.length}
        folder={folder}
        showAccountDot={showAccountDot}
        accountColorMap={accountColorMap}
        busy={
          batchMutation.isPending || batchExportMutation.isPending || batchPrintMutation.isPending
        }
        printing={batchPrintMutation.isPending}
        exporting={batchExportMutation.isPending}
        theme={theme}
        compact={layout.compact}
        onBack={layout.compact ? () => setCompactSelectionView(false) : undefined}
        onSelectAll={selectAllVisible}
        onClearSelection={clearCheckedMessages}
        onDeselect={toggleCheckMessage}
        onOpenMessage={handleSelectMessage}
        onBatchStar={(starred) =>
          batchMutation.mutate({ kind: "star", messages: checkedMessages, starred })
        }
        onBatchRead={(read) =>
          batchMutation.mutate({ kind: "read", messages: checkedMessages, read })
        }
        onBatchMoveTrash={() =>
          batchMutation.mutate({ kind: "moveTrash", messages: checkedMessages })
        }
        onBatchRestore={() =>
          batchMutation.mutate({ kind: "restore", messages: checkedMessages })
        }
        onBatchDeleteForever={() =>
          batchMutation.mutate({ kind: "deleteForever", messages: checkedMessages })
        }
        onBatchArchive={() =>
          batchMutation.mutate({
            kind: "move",
            messages: checkedMessages,
            targetFolder: "archive",
            label: t("folders.archive"),
          })
        }
        onBatchMarkSpam={() =>
          batchMutation.mutate({
            kind: "move",
            messages: checkedMessages,
            targetFolder: "spam",
            label: t("folders.spam"),
          })
        }
        onBatchNotSpam={() =>
          batchMutation.mutate({
            kind: "move",
            messages: checkedMessages,
            targetFolder: "inbox",
            label: t("folders.inbox"),
          })
        }
        moveOptions={batchMoveOptions}
        onBatchMoveToFolder={(target) =>
          batchMutation.mutate({
            kind: "move",
            messages: checkedMessages,
            targetFolder: target.folder,
            targetMailbox: target.remoteMailbox,
            label: target.label,
          })
        }
        allowIncomingFolderActions={allowBatchIncomingActions}
        onBatchPrint={() =>
          batchPrintMutation.mutate({
            messages: checkedMessages,
            showImages: autoLoadImages,
            blockTrackers,
            blockTrackingLinks,
            locale,
          })
        }
        onBatchExportEml={() => batchExportMutation.mutate({ messages: checkedMessages })}
      />
    );

    const isSelectedMessageDeleting =
      batchMutation.isPending ||
      deleteMutation.isPending ||
      Boolean(selectedMessageRef && pendingRowKeys.has(messageKey(selectedMessageRef)));

    const detailMessage = detailQuery.data?.message ?? null;
    const detailAccount = detailMessage
      ? (accounts.find((a) => a.id === detailMessage.accountId) ?? null)
      : null;
    const detailMoveOptions = detailMessage
      ? buildMoveOptions(detailAccount, {
          folder: detailMessage.folder,
          remoteMailbox: detailMessage.remoteMailbox,
        })
      : [];

    const detailView = (
      <MailDetail
        message={detailMessage}
        loading={detailQuery.isLoading}
        error={
          detailQuery.error instanceof Error
            ? detailQuery.error
            : detailQuery.error
              ? new Error(String(detailQuery.error))
              : null
        }
        onRetry={() => void detailQuery.refetch()}
        deleting={isSelectedMessageDeleting}
        theme={theme}
        compact={layout.compact}
        autoLoadImages={autoLoadImages}
        defaultFormat={defaultFormat}
        blockTrackers={blockTrackers}
        blockTrackingLinks={blockTrackingLinks}
        aiToolsEnabled={settings.status === "ready" && Boolean(settings.values.aiToolsEnabled)}
        aiAllowedAccountIds={aiAllowedAccountIds}
        defaultTranslateTargetLang={translateTargetLangSetting}
        translateConfigKey={translateConfigKey}
        onBack={layout.compact ? () => updateSelectedMessageRef(null) : undefined}
        onReply={handleReply}
        onForward={handleForward}
        onEditDraft={handleEditDraft}
        onToggleStar={(msg) =>
          updateMutation.mutate({ accountId: msg.accountId, id: msg.id, starred: !msg.starred })
        }
        onToggleRead={(msg) =>
          updateMutation.mutate({ accountId: msg.accountId, id: msg.id, read: !msg.read })
        }
        onMoveTrash={(msg) => handleDeleteMessage(msg, { permanent: false })}
        onRestore={(msg) =>
          handleMoveMessage(
            msg,
            detailAccount?.receiveProtocol === "none"
              ? { folder: "sent", label: t("folders.sent") }
              : { folder: "inbox", label: t("folders.inbox") },
          )
        }
        onArchive={(msg) =>
          handleMoveMessage(msg, { folder: "archive", label: t("folders.archive") })
        }
        onMarkSpam={(msg) =>
          handleMoveMessage(msg, { folder: "spam", label: t("folders.spam") })
        }
        onNotSpam={(msg) =>
          handleMoveMessage(msg, { folder: "inbox", label: t("folders.inbox") })
        }
        moveOptions={detailMoveOptions}
        onMoveToFolder={handleMoveMessage}
        isSmtpOnlyAccount={detailAccount?.receiveProtocol === "none"}
        onDeleteForever={(msg) => handleDeleteMessage(msg, { permanent: true })}
      />
    );

    const rightPaneView = hasMultiSelection ? selectedPaneView : detailView;

    return (
      <>
        {!compactShowingSecondary && renderUnifiedToolbar()}

        {layout.compact ? (
          compactSelectionView && hasMultiSelection ? (
            selectedPaneView
          ) : selectedMessageRef ? (
            detailView
          ) : (
            renderMessageListPane()
          )
        ) : (
          <View style={styles.workspaceRow}>
            {renderFolderPane()}
            <View
              style={
                layoutMode === "classic" ? styles.classicContentCol : styles.verticalContentRow
              }
            >
              {renderMessageListPane()}
              <View style={layoutMode === "classic" ? styles.classicDetailWrap : styles.verticalDetailWrap}>
                {rightPaneView}
              </View>
            </View>
          </View>
        )}

        {!compactShowingSecondary && renderStatusBar()}
      </>
    );
  };

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
      {renderScreenBody()}

      <Modal
        open={compactAccountsModalOpen}
        onOpenChange={setCompactDrawerOpen}
        title={t("app.folderPaneTitle")}
        icon={<Icon name="Layers" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content
          scrollable={false}
          style={{ backgroundColor: theme.colors.surface1 }}
          contentContainerStyle={{ padding: 0, gap: 0 }}
        >
          {compactAccountsModalOpen ? renderFolderPane({ inDrawer: true }) : null}
        </Modal.Content>
      </Modal>

      <AccountModal
        open={accountModalOpen}
        onOpenChange={setAccountModalOpen}
        editingAccount={editingAccount}
        theme={theme}
        compact={layout.compact}
        onSaved={() => invalidateAll()}
        onDeleted={(removedId) => {
          setSwipedRowKey(null);
          setSelectedAccountId((prev) => (prev === removedId ? null : prev));
          if (selectedMessageRef?.accountId === removedId) updateSelectedMessageRef(null);
          setCheckedKeys((prev) => {
            if (prev.size === 0) return prev;
            const prefix = `${removedId}:`;
            const next = new Set<string>();
            for (const key of prev) {
              if (!key.startsWith(prefix)) next.add(key);
            }
            return next;
          });
          invalidateAll();
        }}
      />

      <EmailSettingsModal
        open={settingsModalOpen}
        onOpenChange={setSettingsModalOpen}
        theme={theme}
        navigation={navigation}
        compact={layout.compact}
      />

      <AutomationsModal
        open={automationsModalOpen}
        onOpenChange={setAutomationsModalOpen}
        theme={theme}
        navigation={navigation}
        compact={layout.compact}
        accounts={accounts}
        aiToolsEnabled={aiToolsEnabled}
        aiPermissionMode={aiPermissionMode}
        aiAllowedActions={aiAllowedActions}
        aiAllowedAccountIds={aiAllowedAccountIds}
        syncIntervalMinutes={syncIntervalMinutes}
        onEnableAutoSync={async () => {
          if (settings.status !== "ready" || settings.saving) return;
          const ok = await settings.save(
            { ...settings.values, syncIntervalMinutes: 5 },
            settings.revision,
          );
          if (ok) {
            toast.show(t("triggers.enableAutoSyncSuccess"), { variant: "success" });
          } else {
            toast.error(t("settings.saveError"));
          }
        }}
        onOpenSettings={openSettingsModal}
      />

      <ComposeModal
        open={composeOpen}
        onOpenChange={setComposeOpen}
        accounts={accounts}
        seed={composeSeed}
        theme={theme}
        compact={layout.compact}
        onDone={() => invalidateAll()}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    position: "relative",
  },
  workspaceRow: {
    flex: 1,
    flexDirection: "row",
    minHeight: 0,
  },
  classicContentCol: {
    flex: 1,
    flexDirection: "column",
    minWidth: 0,
    minHeight: 0,
  },
  verticalContentRow: {
    flex: 1,
    flexDirection: "row",
    minWidth: 0,
    minHeight: 0,
  },
  classicDetailWrap: {
    flex: 0.56,
    minHeight: 200,
  },
  verticalDetailWrap: {
    flex: 1,
    minWidth: 0,
  },
  unifiedToolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 7,
    gap: 10,
    borderBottomWidth: 1,
  },
  toolbarGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  toolbarSearchWrap: {
    flex: 1,
    maxWidth: 420,
    minWidth: 160,
  },
  tbSearchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 9,
    height: 30,
    borderRadius: 5,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    paddingVertical: 0,
  },
  tbBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: 5,
    borderWidth: 1,
  },
  tbPrimaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: 12,
    borderRadius: 5,
  },
  tbIconBtn: {
    width: 30,
    height: 30,
    borderRadius: 5,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  segmentedGroup: {
    flexDirection: "row",
    alignItems: "center",
    height: 30,
    borderRadius: 5,
    borderWidth: 1,
    overflow: "hidden",
  },
  segmentIconBtn: {
    width: 30,
    height: "100%",
    alignItems: "center",
    justifyContent: "center",
  },
  segDivider: {
    width: StyleSheet.hairlineWidth,
    height: "100%",
  },
  onboardingWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  onboardingCard: {
    width: "100%",
    maxWidth: 420,
    alignItems: "center",
    gap: 12,
    padding: 28,
    borderRadius: 8,
    borderWidth: 1,
  },
  onboardingIcon: {
    width: 56,
    height: 56,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  onboardingActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginTop: 6,
  },
  folderPane: {
    width: 232,
    borderRightWidth: 1,
  },
  folderPaneDrawer: {
    flex: 1,
    width: "100%",
    minHeight: 0,
  },
  paneSubHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    height: 32,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  paneSubHeaderActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  railScroll: {
    flex: 1,
    minHeight: 0,
  },
  folderPaneFooter: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 4,
    paddingHorizontal: 6,
  },
  folderFooterBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 7,
    borderRadius: 5,
  },
  folderFooterBtnDrawer: {
    paddingVertical: 10,
  },
  treeSection: {
    marginBottom: 6,
  },
  treeHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  treeHeaderRowDrawer: {
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  treeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderLeftWidth: 3,
    borderLeftColor: "transparent",
  },
  treeRowDrawer: {
    paddingVertical: 9,
  },
  treeRowIndented: {
    paddingLeft: 24,
  },
  smtpBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 3,
    borderWidth: StyleSheet.hairlineWidth,
  },
  countBadge: {
    minWidth: 20,
    height: 17,
    paddingHorizontal: 5,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  accountDot: {
    width: 8,
    height: 8,
    borderRadius: 2,
  },
  accountTinyDot: {
    width: 6,
    height: 6,
    borderRadius: 2,
  },
  listPane: {
    minWidth: 0,
    minHeight: 0,
  },
  messageList: {
    flex: 1,
    minHeight: 0,
  },
  listHeaderBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    minHeight: 34,
    paddingVertical: 5,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  listTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  listActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  smallTbBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
    borderWidth: 1,
  },
  compactSearchBar: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  quickFilterBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  quickFilterInputBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    height: 26,
    minWidth: 150,
    flex: 1,
    borderRadius: 4,
    borderWidth: 1,
  },
  quickFilterToggles: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
  },
  filterToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    height: 26,
    borderRadius: 4,
    borderWidth: 1,
  },
  compactSelectionBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  compactSelectionLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  compactSelectionRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  tableHeader: {
    flexDirection: "row",
    alignItems: "center",
    height: 28,
    paddingHorizontal: 6,
    borderBottomWidth: 1,
    borderLeftWidth: 3,
    borderLeftColor: "transparent",
  },
  colCheck: {
    width: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  colAttach: {
    width: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  colSubject: {
    flex: 1.55,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingRight: 10,
  },
  colCorrespondent: {
    flex: 1,
    minWidth: 0,
    paddingRight: 10,
  },
  colDate: {
    width: 86,
    alignItems: "flex-end",
    paddingRight: 6,
  },
  colDateCompact: {
    width: 72,
  },
  colHeaderBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  colHeaderBtnRight: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 4,
  },
  cardsContent: {
    paddingVertical: 6,
    paddingHorizontal: 8,
    gap: 5,
  },
  emptyListContainer: {
    flexGrow: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  emptyListInner: {
    alignItems: "center",
    gap: 8,
    padding: 28,
  },
  emptyActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
  loadMoreWrap: {
    alignItems: "center",
    paddingVertical: 10,
  },
  loadMoreBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 5,
    borderWidth: 1,
  },
  statusBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    height: 26,
    paddingHorizontal: 12,
    borderTopWidth: 1,
    gap: 12,
  },
  statusLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  statusRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
});
