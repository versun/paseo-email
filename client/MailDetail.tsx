import { type PluginHostProps, useRpc } from "@getpaseo/plugin/client";
import { copyText, HtmlFrame, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  exportMessageRpc,
  getAttachmentRpc,
  getMessageRawRpc,
  resolveDefaultTranslateLanguage,
  TRANSLATE_TARGET_LANGUAGES,
  translateMessageRpc,
  type AttachmentMeta,
  type MailFormat,
  type MessageDetail,
  type StoredFolder,
  type TranslateTargetLanguage,
  type TranslateTargetLanguageSetting,
} from "../shared/contracts";
import {
  buildPrintDocumentTitle,
  formatAccountEmailLabel,
  formatAddressFull,
  formatAddressShort,
  formatFileSize,
  formatFullDate,
} from "../shared/format";
import {
  analyzePlainTextPrivacy,
  createEmptyPrivacyReport,
  extractPlainTextUrls,
  inspectOutgoingLink,
  normalizeSenderDomain,
  prepareEmailHtmlDocument,
  resolvePrivacyPillState,
  type EmailPrivacyReport,
  type OutgoingLinkInspection,
} from "../shared/html-doc";
import { buildEmailPrintHtml } from "../shared/print-html";
import { isAccountAllowedForAi } from "../shared/settings";
import { useEmailTranslation } from "./i18n";
import {
  OutgoingLinkConfirmModal,
  PrivacyInspectorModal,
  type PrivacySectionKey,
} from "./PrivacyModals";
import { canPrint, openExternal, printHtmlDocument, triggerWebDownload } from "./web";

const EMPTY_PRIVACY_REPORT = createEmptyPrivacyReport();

type PlainTextSegment = { type: "text"; value: string } | { type: "url"; value: string };

const PLAIN_TEXT_URL_SCAN_RE = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/gi;
const MAX_LINKIFIED_PLAIN_TEXT_URLS = 200;

function splitPlainTextWithUrls(text: string): PlainTextSegment[] {
  if (!text) return [];
  const segments: PlainTextSegment[] = [];
  const re = new RegExp(PLAIN_TEXT_URL_SCAN_RE.source, "gi");
  let cursor = 0;
  let urlCount = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (urlCount >= MAX_LINKIFIED_PLAIN_TEXT_URLS) break;
    const raw = match[0];
    const cleaned = extractPlainTextUrls(raw, 1)[0];
    if (!cleaned || !raw.startsWith(cleaned)) continue;
    const start = match.index;
    if (start > cursor) {
      segments.push({ type: "text", value: text.slice(cursor, start) });
    }
    segments.push({ type: "url", value: cleaned });
    cursor = start + cleaned.length;
    urlCount += 1;
  }
  if (cursor < text.length) {
    segments.push({ type: "text", value: text.slice(cursor) });
  }
  return segments;
}

interface HeaderActionButtonProps {
  icon: string;
  trailingIcon?: string;
  label: string;
  showLabel?: boolean;
  color?: string;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  theme: PluginHostProps["theme"];
  onPress: () => void;
}

function HeaderActionButton({
  icon,
  trailingIcon,
  label,
  showLabel = true,
  color,
  active,
  danger,
  disabled,
  theme,
  onPress,
}: HeaderActionButtonProps) {
  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fgColor = danger
    ? theme.colors.statusDanger
    : active
      ? theme.colors.accent
      : (color ?? theme.colors.foreground);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={active !== undefined ? { selected: active } : undefined}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.headerActionBtn,
        {
          backgroundColor:
            pressed || active ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: danger
            ? theme.colors.statusDanger
            : active
              ? theme.colors.accent
              : theme.colors.border,
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      <Icon name={icon} size={13} color={fgColor} />
      {showLabel && (
        <Text
          numberOfLines={1}
          style={{
            fontSize: fontSizeSm - 1,
            fontWeight: active || danger ? "600" : "500",
            color: fgColor,
          }}
        >
          {label}
        </Text>
      )}
      {trailingIcon ? <Icon name={trailingIcon} size={11} color={fgColor} /> : null}
    </Pressable>
  );
}

export interface MoveFolderOption {
  folder: StoredFolder;
  remoteMailbox?: string;
  label: string;
  icon: string;
  color?: string;
  isCurrent?: boolean;
  isCustom?: boolean;
}

interface MailDetailProps {
  message: MessageDetail | null;
  loading: boolean;
  error?: Error | null;
  onRetry?: () => void;
  deleting?: boolean;
  theme: PluginHostProps["theme"];
  compact: boolean;
  autoLoadImages: boolean;
  defaultFormat: MailFormat;
  blockTrackers: boolean;
  blockTrackingLinks: boolean;
  aiToolsEnabled: boolean;
  aiAllowedAccountIds: readonly string[];
  defaultTranslateTargetLang?: TranslateTargetLanguageSetting;
  translateConfigKey?: string;
  onBack?: () => void;
  onReply: (message: MessageDetail, all: boolean) => void;
  onForward: (message: MessageDetail) => void;
  onEditDraft: (message: MessageDetail) => void;
  onToggleStar: (message: MessageDetail) => void;
  onToggleRead: (message: MessageDetail) => void;
  onMoveTrash: (message: MessageDetail) => void;
  onRestore: (message: MessageDetail) => void;
  onDeleteForever: (message: MessageDetail) => void;
  onArchive?: (message: MessageDetail) => void;
  onMarkSpam?: (message: MessageDetail) => void;
  onNotSpam?: (message: MessageDetail) => void;
  moveOptions?: MoveFolderOption[];
  onMoveToFolder?: (
    message: MessageDetail,
    target: { folder: StoredFolder; remoteMailbox?: string; label: string },
  ) => void;
  isSmtpOnlyAccount?: boolean;
}

export function MailDetail({
  message,
  loading,
  error,
  onRetry,
  deleting,
  theme,
  compact,
  autoLoadImages,
  defaultFormat,
  blockTrackers,
  blockTrackingLinks,
  aiToolsEnabled,
  aiAllowedAccountIds,
  defaultTranslateTargetLang = "auto",
  translateConfigKey = "",
  onBack,
  onReply,
  onForward,
  onEditDraft,
  onToggleStar,
  onToggleRead,
  onMoveTrash,
  onRestore,
  onDeleteForever,
  onArchive,
  onMarkSpam,
  onNotSpam,
  moveOptions,
  onMoveToFolder,
  isSmtpOnlyAccount = false,
}: MailDetailProps) {
  const { t, locale } = useEmailTranslation();
  const toast = useToast();
  const getAttachment = useRpc(getAttachmentRpc);
  const getMessageRaw = useRpc(getMessageRawRpc);
  const exportMessage = useRpc(exportMessageRpc);
  const translateMessage = useRpc(translateMessageRpc);

  const messageKey = message ? `${message.accountId}:${message.id}` : null;
  const defaultTranslateLang = useMemo(
    () => resolveDefaultTranslateLanguage(locale, defaultTranslateTargetLang),
    [locale, defaultTranslateTargetLang],
  );

  const [imagesOverride, setImagesOverride] = useState<{
    messageKey: string;
    baseAutoLoad: boolean;
    allow: boolean;
  } | null>(null);
  const [formatOverride, setFormatOverride] = useState<{
    messageKey: string;
    baseDefault: MailFormat;
    format: MailFormat;
  } | null>(null);
  const [fullEmlMessageKey, setFullEmlMessageKey] = useState<string | null>(null);
  const [confirmDeleteMessageKey, setConfirmDeleteMessageKey] = useState<string | null>(null);
  const [actionMenuState, setActionMenuState] = useState<{
    messageKey: string;
    moveSubmenuOpen: boolean;
  } | null>(null);
  const [privacyModalState, setPrivacyModalState] = useState<{
    messageKey: string;
    initialSection?: PrivacySectionKey;
  } | null>(null);
  const [pendingLinkConfirm, setPendingLinkConfirm] = useState<{
    messageKey: string;
    inspection: OutgoingLinkInspection;
  } | null>(null);
  const [actionBarWidth, setActionBarWidth] = useState(0);
  const [moreBtnX, setMoreBtnX] = useState(0);
  const [attachmentsOverride, setAttachmentsOverride] = useState<{
    messageKey: string;
    expanded: boolean;
  } | null>(null);
  const [detailsOverride, setDetailsOverride] = useState<{
    messageKey: string;
    expanded: boolean;
  } | null>(null);
  const [translateState, setTranslateState] = useState<{
    messageKey: string;
    active: boolean;
    targetLang: TranslateTargetLanguage | null;
  } | null>(null);
  const [langPickerMessageKey, setLangPickerMessageKey] = useState<string | null>(null);

  // Derive per-message UI state synchronously by messageKey (and base settings)
  // so queries and child frames never observe stale values from the previous message.
  const allowImages =
    messageKey !== null &&
    imagesOverride !== null &&
    imagesOverride.messageKey === messageKey &&
    imagesOverride.baseAutoLoad === autoLoadImages
      ? imagesOverride.allow
      : autoLoadImages;

  const selectedFormat: MailFormat =
    messageKey !== null &&
    formatOverride !== null &&
    formatOverride.messageKey === messageKey &&
    formatOverride.baseDefault === defaultFormat
      ? formatOverride.format
      : defaultFormat;

  const hasActionableMoveOptions = (moveOptions ?? []).some((opt) => !opt.isCurrent);
  const loadFullEml = messageKey !== null && fullEmlMessageKey === messageKey;
  const confirmDeleteForever = messageKey !== null && confirmDeleteMessageKey === messageKey;
  const moreMenuOpen = messageKey !== null && actionMenuState?.messageKey === messageKey;
  const moveSubmenuOpen =
    hasActionableMoveOptions &&
    moreMenuOpen &&
    Boolean(actionMenuState?.moveSubmenuOpen);
  const privacyModalOpen =
    messageKey !== null && privacyModalState?.messageKey === messageKey;
  const privacyModalInitialSection = privacyModalOpen
    ? privacyModalState?.initialSection
    : undefined;
  const activeLinkInspection =
    messageKey !== null && pendingLinkConfirm?.messageKey === messageKey
      ? pendingLinkConfirm.inspection
      : null;
  const attachmentsExpanded =
    messageKey !== null && attachmentsOverride?.messageKey === messageKey
      ? attachmentsOverride.expanded
      : true;
  const detailsExpanded =
    messageKey !== null && detailsOverride?.messageKey === messageKey
      ? detailsOverride.expanded
      : false;
  const translateAllowed =
    Boolean(message) &&
    isAccountAllowedForAi(message?.accountId, {
      aiToolsEnabled,
      aiAllowedAccountIds,
    });
  const translateActive =
    translateAllowed &&
    messageKey !== null &&
    translateState?.messageKey === messageKey &&
    translateState.active;
  const translateTargetLang: TranslateTargetLanguage =
    messageKey !== null && translateState?.messageKey === messageKey && translateState.targetLang
      ? translateState.targetLang
      : defaultTranslateLang;

  // Garbage-collect stale overrides after navigation or setting changes so
  // returning to a previously viewed message starts fresh.
  useEffect(() => {
    setFullEmlMessageKey((prev) => (prev && prev !== messageKey ? null : prev));
    setConfirmDeleteMessageKey((prev) => (prev && prev !== messageKey ? null : prev));
    setActionMenuState((prev) => (prev && prev.messageKey !== messageKey ? null : prev));
    setPrivacyModalState((prev) => (prev && prev.messageKey !== messageKey ? null : prev));
    setPendingLinkConfirm((prev) => (prev && prev.messageKey !== messageKey ? null : prev));
    setAttachmentsOverride((prev) => (prev && prev.messageKey !== messageKey ? null : prev));
    setDetailsOverride((prev) => (prev && prev.messageKey !== messageKey ? null : prev));
    setTranslateState((prev) => (prev && prev.messageKey !== messageKey ? null : prev));
    setLangPickerMessageKey((prev) => (prev && prev !== messageKey ? null : prev));
  }, [messageKey]);

  useEffect(() => {
    setFormatOverride((prev) =>
      prev && (prev.messageKey !== messageKey || prev.baseDefault !== defaultFormat) ? null : prev,
    );
  }, [messageKey, defaultFormat]);

  useEffect(() => {
    setImagesOverride((prev) =>
      prev && (prev.messageKey !== messageKey || prev.baseAutoLoad !== autoLoadImages) ? null : prev,
    );
  }, [messageKey, autoLoadImages]);

  useEffect(() => {
    if (!translateAllowed) {
      setTranslateState(null);
      setLangPickerMessageKey(null);
    }
  }, [translateAllowed]);

  const handleSelectFormat = useCallback(
    (format: MailFormat) => {
      if (!messageKey) return;
      setFormatOverride({ messageKey, baseDefault: defaultFormat, format });
      setTranslateState((prev) =>
        prev && prev.messageKey === messageKey && prev.active ? { ...prev, active: false } : prev,
      );
      setLangPickerMessageKey(null);
    },
    [messageKey, defaultFormat],
  );

  const handleToggleTranslate = useCallback(() => {
    if (!messageKey || !translateAllowed) return;
    setLangPickerMessageKey(null);
    setTranslateState((prev) => {
      if (prev && prev.messageKey === messageKey) {
        return { ...prev, active: !prev.active };
      }
      return { messageKey, active: true, targetLang: null };
    });
  }, [messageKey, translateAllowed]);

  const handleShowOriginal = useCallback(() => {
    if (!messageKey) return;
    setLangPickerMessageKey(null);
    setTranslateState((prev) =>
      prev && prev.messageKey === messageKey ? { ...prev, active: false } : prev,
    );
  }, [messageKey]);

  const handleToggleLangPicker = useCallback(() => {
    if (!messageKey || !translateAllowed) return;
    setLangPickerMessageKey((prev) => (prev === messageKey ? null : messageKey));
  }, [messageKey, translateAllowed]);

  const handleSelectTranslateLang = useCallback(
    (targetLang: TranslateTargetLanguage) => {
      if (!messageKey || !translateAllowed) return;
      setLangPickerMessageKey(null);
      setTranslateState({ messageKey, active: true, targetLang });
    },
    [messageKey, translateAllowed],
  );

  const handleAllowImages = useCallback(() => {
    if (!messageKey) return;
    setImagesOverride({ messageKey, baseAutoLoad: autoLoadImages, allow: true });
  }, [messageKey, autoLoadImages]);

  const handleLoadFullEml = useCallback(() => {
    if (!messageKey) return;
    setFullEmlMessageKey(messageKey);
  }, [messageKey]);

  const handleArmDeleteForever = useCallback(() => {
    if (!messageKey) return;
    setConfirmDeleteMessageKey(messageKey);
  }, [messageKey]);

  const handleToggleMoreMenu = useCallback(() => {
    if (!messageKey) return;
    setActionMenuState((prev) =>
      prev?.messageKey === messageKey ? null : { messageKey, moveSubmenuOpen: false },
    );
  }, [messageKey]);

  const handleToggleMoveSubmenu = useCallback(() => {
    if (!messageKey) return;
    setActionMenuState((prev) =>
      prev?.messageKey === messageKey
        ? { messageKey, moveSubmenuOpen: !prev.moveSubmenuOpen }
        : { messageKey, moveSubmenuOpen: true },
    );
  }, [messageKey]);

  const handleCloseActionMenus = useCallback(() => {
    setActionMenuState(null);
  }, []);

  const handleToggleAttachments = useCallback(() => {
    if (!messageKey) return;
    setAttachmentsOverride((prev) => ({
      messageKey,
      expanded: prev?.messageKey === messageKey ? !prev.expanded : false,
    }));
  }, [messageKey]);

  const handleToggleDetails = useCallback(() => {
    if (!messageKey) return;
    setDetailsOverride((prev) => ({
      messageKey,
      expanded: prev?.messageKey === messageKey ? !prev.expanded : true,
    }));
  }, [messageKey]);

  const handleOpenPrivacyModal = useCallback(
    (initialSection?: PrivacySectionKey) => {
      if (!messageKey) return;
      setPrivacyModalState({ messageKey, initialSection });
    },
    [messageKey],
  );

  const handleOpenPrivacyModalDefault = useCallback(() => {
    handleOpenPrivacyModal(undefined);
  }, [handleOpenPrivacyModal]);

  const handlePrivacyModalOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setPrivacyModalState(null);
      } else if (messageKey) {
        setPrivacyModalState((prev) =>
          prev && prev.messageKey === messageKey ? prev : { messageKey },
        );
      }
    },
    [messageKey],
  );

  const handleRequestOpenLink = useCallback(
    (rawUrl: string, displayText?: string) => {
      const inspection = inspectOutgoingLink(rawUrl, displayText, {
        stripTracking: blockTrackingLinks,
        warnTrackingRedirect: blockTrackingLinks,
      });
      if (inspection.risk === "none") {
        void openExternal(inspection.cleanedUrl).catch(() => {});
        return;
      }
      if (!messageKey) return;
      setPendingLinkConfirm({ messageKey, inspection });
    },
    [blockTrackingLinks, messageKey],
  );

  const handleCancelLinkConfirm = useCallback(() => {
    setPendingLinkConfirm(null);
  }, []);

  const handleConfirmOpenLink = useCallback((url: string) => {
    setPendingLinkConfirm(null);
    void openExternal(url).catch(() => {});
  }, []);

  const handleFrameMessage = useCallback(
    (payload: unknown) => {
      if (
        payload &&
        typeof payload === "object" &&
        "type" in payload &&
        (payload as { type?: unknown }).type === "paseo-email:open-link" &&
        "url" in payload &&
        typeof (payload as { url?: unknown }).url === "string"
      ) {
        const text =
          "text" in payload && typeof (payload as { text?: unknown }).text === "string"
            ? (payload as { text: string }).text
            : undefined;
        handleRequestOpenLink((payload as { url: string }).url, text);
      }
    },
    [handleRequestOpenLink],
  );

  const downloadMutation = useMutation({
    mutationFn: async (att: AttachmentMeta) => {
      if (!message) return;
      const saveToDownloads = Platform.OS !== "web";
      const res = await getAttachment({
        accountId: message.accountId,
        messageId: message.id,
        attachmentId: att.id,
        saveToDownloads,
      });
      if (res.contentBase64 && Platform.OS === "web") {
        triggerWebDownload(res.filename, res.contentType, res.contentBase64);
      }
      return res;
    },
    onSuccess: (res) => {
      if (res?.savedPath) {
        toast.show(`${t("mail.savedToHostDownloads")}: ${res.filename}`, { variant: "success" });
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const exportMutation = useMutation({
    mutationFn: async (input: { accountId: string; id: string }) => {
      const saveToDownloads = Platform.OS !== "web";
      const res = await exportMessage({
        accountId: input.accountId,
        id: input.id,
        format: "eml",
        saveToDownloads,
      });
      if (res.contentBase64 && Platform.OS === "web") {
        triggerWebDownload(res.filename, res.contentType, res.contentBase64);
      }
      return res;
    },
    onSuccess: (res) => {
      if (!res) return;
      if (res.savedPath) {
        toast.show(`${t("mail.savedToHostDownloads")}: ${res.filename}`, { variant: "success" });
      } else {
        toast.show(t("mail.exportSuccess", { filename: res.filename }), { variant: "success" });
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const printMutation = useMutation({
    mutationFn: async (input: {
      detail: MessageDetail;
      showImages: boolean;
      blockTrackers: boolean;
      blockTrackingLinks: boolean;
      locale: string;
    }) => {
      const title = buildPrintDocumentTitle(input.detail.subject, input.detail.date);
      const html = buildEmailPrintHtml(input.detail, {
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
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const handleExportEml = useCallback(() => {
    handleCloseActionMenus();
    if (!message || exportMutation.isPending) return;
    exportMutation.mutate({
      accountId: message.accountId,
      id: message.id,
    });
  }, [message, exportMutation, handleCloseActionMenus]);

  const handlePrint = useCallback(() => {
    handleCloseActionMenus();
    if (!message || printMutation.isPending || !canPrint()) return;
    printMutation.mutate({
      detail: message,
      showImages: allowImages,
      blockTrackers,
      blockTrackingLinks,
      locale,
    });
  }, [
    message,
    printMutation,
    allowImages,
    blockTrackers,
    blockTrackingLinks,
    locale,
    handleCloseActionMenus,
  ]);

  const preparedHtml = useMemo(() => {
    if (!message?.html) return null;
    return prepareEmailHtmlDocument(message.html, theme.colors, {
      showImages: allowImages,
      allowInlineImages: true,
      blockTrackers,
      blockTrackingLinks,
      senderDomain: message.from.address,
    });
  }, [
    message?.html,
    message?.from.address,
    theme.colors,
    allowImages,
    blockTrackers,
    blockTrackingLinks,
  ]);

  const plainTextPrivacyReport = useMemo(
    () =>
      message?.text
        ? analyzePlainTextPrivacy(message.text, {
            senderDomain: message.from.address,
            stripTracking: blockTrackingLinks,
          })
        : createEmptyPrivacyReport(),
    [message?.text, message?.from.address, blockTrackingLinks],
  );

  const plainTextSegments = useMemo(
    () => (message?.text ? splitPlainTextWithUrls(message.text) : []),
    [message?.text],
  );

  const senderDomain = useMemo(
    () => normalizeSenderDomain(message?.from.address),
    [message?.from.address],
  );

  const htmlDocument = preparedHtml?.html ?? null;
  const blockedPixelCount = preparedHtml?.blockedPixels ?? 0;
  const cleanedLinkCount = preparedHtml?.cleanedLinks ?? 0;
  const hasRemoteImages = preparedHtml?.hasRemoteImages ?? false;
  const effectiveExternalImageOrigins = preparedHtml?.externalImageOrigins ?? [];
  const hasHtml = Boolean(htmlDocument) && Boolean(HtmlFrame);
  const effectiveFormat: MailFormat =
    selectedFormat === "eml" ? "eml" : selectedFormat === "html" && hasHtml ? "html" : "txt";

  const activePrivacyReport: EmailPrivacyReport | null =
    effectiveFormat === "html"
      ? (preparedHtml?.privacyReport ?? null)
      : effectiveFormat === "txt"
        ? plainTextPrivacyReport
        : null;

  const privacyPillInfo = useMemo(() => {
    const state = resolvePrivacyPillState({
      format: effectiveFormat,
      report: activePrivacyReport,
      blockTrackers,
      blockTrackingLinks,
      blockedPixels: blockedPixelCount,
      cleanedLinks: cleanedLinkCount,
      blockExternalImages: !autoLoadImages,
      remoteImagesHidden: effectiveFormat === "html" && !allowImages,
      hasRemoteImages: effectiveFormat === "html" && hasRemoteImages,
    });
    if (!state) return null;

    const iconColor =
      state.tone === "accent"
        ? theme.colors.accent
        : state.tone === "warning"
          ? theme.colors.statusWarning
          : theme.colors.foregroundMuted;

    let label: string;
    switch (state.kind) {
      case "trackers_blocked":
        label =
          state.count === 1
            ? t("mail.trackerBlockedSingle")
            : t("mail.trackersBlocked", { count: state.count });
        break;
      case "links_cleaned":
        label =
          state.count === 1
            ? t("mail.linkCleanedSingle")
            : t("mail.linksCleaned", { count: state.count });
        break;
      case "external_hosts":
        label =
          state.count === 1
            ? t("mail.externalHostSingle")
            : t("mail.externalHosts");
        break;
      default:
        label =
          state.count === 1
            ? t("mail.privacyNoticeSingle")
            : t("mail.privacyNotices", { count: state.count });
        break;
    }

    return {
      icon: state.icon,
      iconColor,
      label,
      showWarningDot: state.showWarningDot,
    };
  }, [
    effectiveFormat,
    activePrivacyReport,
    blockTrackers,
    blockTrackingLinks,
    blockedPixelCount,
    cleanedLinkCount,
    autoLoadImages,
    allowImages,
    hasRemoteImages,
    theme.colors.accent,
    theme.colors.statusWarning,
    theme.colors.foregroundMuted,
    t,
  ]);

  const remoteHostCount = preparedHtml?.privacyReport.externalImageHosts.length ?? 0;

  const rawEmlQuery = useQuery({
    queryKey: ["email", "raw", message?.accountId, message?.id, loadFullEml],
    queryFn: () =>
      getMessageRaw({
        accountId: message!.accountId,
        id: message!.id,
        full: loadFullEml || undefined,
      }),
    enabled: Boolean(message) && effectiveFormat === "eml",
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[2] === message?.accountId && prevQuery?.queryKey[3] === message?.id
        ? prev
        : undefined,
    staleTime: 5 * 60_000,
  });

  const translateQuery = useQuery({
    queryKey: [
      "email",
      "translate",
      message?.accountId,
      message?.id,
      translateTargetLang,
      translateConfigKey,
    ],
    queryFn: () =>
      translateMessage({
        accountId: message!.accountId,
        id: message!.id,
        targetLang: translateTargetLang,
      }),
    enabled: Boolean(message) && translateActive,
    staleTime: (query) => (query.state.data?.status === "done" ? Infinity : 0),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (query) =>
      translateActive &&
      query.state.status === "success" &&
      query.state.data?.status === "pending"
        ? 300
        : false,
  });

  const translatedData =
    translateQuery.data?.status === "done" ? translateQuery.data : null;
  const isTranslating =
    translateActive &&
    !translatedData &&
    (translateQuery.isFetching ||
      (!translateQuery.isError && translateQuery.data?.status === "pending"));
  const translateHasError =
    translateActive && !translatedData && !isTranslating && translateQuery.isError;
  const showingTranslatedBody = translateActive && Boolean(translatedData);
  const showingTranslatedHtml =
    showingTranslatedBody &&
    effectiveFormat === "html" &&
    Boolean(translatedData?.html) &&
    Boolean(HtmlFrame);
  const preparedTranslatedHtml = useMemo(() => {
    if (!showingTranslatedHtml || !translatedData?.html || !message) return null;
    return prepareEmailHtmlDocument(translatedData.html, theme.colors, {
      showImages: allowImages,
      allowInlineImages: true,
      blockTrackers,
      blockTrackingLinks,
      senderDomain: message.from.address,
    });
  }, [
    showingTranslatedHtml,
    translatedData?.html,
    message,
    theme.colors,
    allowImages,
    blockTrackers,
    blockTrackingLinks,
  ]);
  const translatedHtmlDocument = preparedTranslatedHtml?.html ?? null;
  const translatedExternalImageOrigins = preparedTranslatedHtml?.externalImageOrigins ?? [];
  const langPickerOpen =
    showingTranslatedBody && messageKey !== null && langPickerMessageKey === messageKey;
  const translatedTextSegments = useMemo(
    () =>
      showingTranslatedBody && !showingTranslatedHtml && translatedData?.text
        ? splitPlainTextWithUrls(translatedData.text)
        : [],
    [showingTranslatedBody, showingTranslatedHtml, translatedData?.text],
  );
  const translateLangLabel =
    TRANSLATE_TARGET_LANGUAGES.find((item) => item.code === translateTargetLang)?.label ??
    translateTargetLang;

  const handleCopyEml = useCallback(() => {
    const raw = rawEmlQuery.data?.raw;
    if (!raw) return;
    void copyText(raw)
      .then(() => {
        toast.show(t("mail.emlCopied"), { variant: "success" });
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err));
      });
  }, [rawEmlQuery.data?.raw, t, toast]);

  const totalAttachmentSize = useMemo(() => {
    if (!message || message.attachments.length === 0) return 0;
    return message.attachments.reduce((acc, att) => acc + att.size, 0);
  }, [message]);

  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;
  const fontSizeLg = theme.fontSize?.lg ?? 16;

  const compactBackBar =
    compact && onBack ? (
      <View
        style={[
          styles.compactTopBar,
          { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          onPress={onBack}
          style={[
            styles.headerActionBtn,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="ChevronLeft" size={14} color={theme.colors.accent} />
          <Text style={{ color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "500" }}>
            {t("app.back")}
          </Text>
        </Pressable>
      </View>
    ) : null;

  if (loading && !message) {
    return (
      <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
        {compactBackBar}
        <View style={styles.emptyWrap}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
            {t("app.loading")}
          </Text>
        </View>
      </View>
    );
  }

  if (error && !message) {
    return (
      <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
        {compactBackBar}
        <View style={styles.emptyWrap}>
          <Icon name="AlertCircle" size={26} color={theme.colors.statusDanger} />
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: fontSizeBase,
              fontWeight: "600",
              textAlign: "center",
            }}
          >
            {t("mail.loadError")}
          </Text>
          {error.message ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: fontSizeSm,
                textAlign: "center",
              }}
            >
              {error.message}
            </Text>
          ) : null}
          {onRetry ? (
            <Pressable
              accessibilityRole="button"
              onPress={onRetry}
              style={[styles.primaryAction, { backgroundColor: theme.colors.accent, marginTop: 4 }]}
            >
              <Icon name="RefreshCw" size={13} color={theme.colors.accentForeground} />
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: fontSizeSm,
                  fontWeight: "600",
                }}
              >
                {t("app.retry")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }

  if (!message) {
    return (
      <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
        {compactBackBar}
        <View style={styles.emptyWrap}>
          <Icon name="MailOpen" size={32} color={theme.colors.border} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
            {t("app.selectMessagePrompt")}
          </Text>
        </View>
      </View>
    );
  }

  const isTrash = message.folder === "trash";
  const isSpam = message.folder === "spam";
  const isArchive = message.folder === "archive";
  const isDraft = message.folder === "drafts";
  const isPermanentDeleteFolder = isTrash || isSpam;
  const canArchive =
    !isDraft && !isSmtpOnlyAccount && !isArchive && !isTrash && !isSpam && Boolean(onArchive);
  const canToggleRead = !isDraft;
  const canMarkSpam =
    !isDraft && !isSmtpOnlyAccount && !isSpam && !isTrash && Boolean(onMarkSpam);
  const canMoveToFolder = !isDraft && Boolean(onMoveToFolder) && hasActionableMoveOptions;
  const hasMoreActions = canArchive || canToggleRead || canMarkSpam || canMoveToFolder;
  const effectiveMoreMenuOpen = hasMoreActions && moreMenuOpen;
  const effectiveMoveSubmenuOpen = effectiveMoreMenuOpen && canMoveToFolder && moveSubmenuOpen;
  const anyActionMenuOpen = effectiveMoreMenuOpen;
  const builtinMoveOptions = (moveOptions ?? []).filter((opt) => !opt.isCustom);
  const customMoveOptions = (moveOptions ?? []).filter((opt) => opt.isCustom);
  const showActionLabels = !compact;
  const replyToText = message.replyTo ? message.replyTo.map(formatAddressFull).join(", ") : "";
  const toText = message.to.map(formatAddressFull).join(", ");
  const ccText = message.cc ? message.cc.map(formatAddressFull).join(", ") : "";
  const sizeText =
    typeof message.size === "number" && Number.isFinite(message.size) && message.size >= 0
      ? formatFileSize(message.size)
      : "—";

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
      {/* Thunderbird Message Header Pane (inline action bar + compact/expandable metadata) */}
      <View
        style={[
          styles.headerPane,
          {
            backgroundColor: theme.colors.surface1,
            borderBottomColor: theme.colors.border,
            paddingHorizontal: compact ? 12 : 16,
            paddingVertical: compact ? 10 : 12,
            zIndex: anyActionMenuOpen ? 30 : 1,
          },
        ]}
      >
        {/* Top Row: Back (compact) / Thunderbird Action Buttons */}
        <View style={[styles.headerTopRow, { zIndex: anyActionMenuOpen ? 30 : 1 }]}>
          {compact && onBack ? (
            <Pressable
              accessibilityRole="button"
              onPress={onBack}
              style={[
                styles.headerActionBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="ChevronLeft" size={14} color={theme.colors.accent} />
              <Text
                style={{ color: theme.colors.foreground, fontSize: fontSizeSm, fontWeight: "500" }}
              >
                {t("app.back")}
              </Text>
            </Pressable>
          ) : null}

          {/* Thunderbird bordered button bar */}
          <View
            onLayout={(e) => setActionBarWidth(e.nativeEvent.layout.width)}
            style={styles.actionBar}
          >
            {isDraft ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onEditDraft(message)}
                style={[styles.primaryAction, { backgroundColor: theme.colors.accent }]}
              >
                <Icon name="SquarePen" size={13} color={theme.colors.accentForeground} />
                <Text
                  style={{
                    fontSize: fontSizeSm - 1,
                    fontWeight: "600",
                    color: theme.colors.accentForeground,
                  }}
                >
                  {t("mail.draftEdited")}
                </Text>
              </Pressable>
            ) : (
              <>
                <HeaderActionButton
                  icon="Reply"
                  label={t("mail.reply")}
                  showLabel={showActionLabels}
                  theme={theme}
                  onPress={() => onReply(message, false)}
                />
                {(message.to.length > 1 || (message.cc && message.cc.length > 0)) && (
                  <HeaderActionButton
                    icon="ReplyAll"
                    label={t("mail.replyAll")}
                    showLabel={showActionLabels}
                    theme={theme}
                    onPress={() => onReply(message, true)}
                  />
                )}
                <HeaderActionButton
                  icon="Forward"
                  label={t("mail.forward")}
                  showLabel={showActionLabels}
                  theme={theme}
                  onPress={() => onForward(message)}
                />
              </>
            )}

            {translateAllowed && (
              <HeaderActionButton
                icon="Languages"
                label={t("mail.translate")}
                showLabel={showActionLabels}
                active={translateActive}
                theme={theme}
                onPress={handleToggleTranslate}
              />
            )}

            {isPermanentDeleteFolder && (
              <HeaderActionButton
                icon="RotateCcw"
                label={isSpam ? t("mail.notSpam") : t("mail.restore")}
                showLabel={showActionLabels}
                disabled={deleting}
                theme={theme}
                onPress={() => (isSpam && onNotSpam ? onNotSpam(message) : onRestore(message))}
              />
            )}

            {isPermanentDeleteFolder ? (
              confirmDeleteForever ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("mail.confirmDeleteForever")}
                  disabled={deleting}
                  onPress={() => onDeleteForever(message)}
                  style={[
                    styles.primaryAction,
                    {
                      backgroundColor: theme.colors.statusDanger,
                      opacity: deleting ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="Trash2" size={13} color={theme.colors.accentForeground} />
                  <Text
                    style={{
                      fontSize: fontSizeSm - 1,
                      fontWeight: "600",
                      color: theme.colors.accentForeground,
                    }}
                  >
                    {t("mail.confirmDeleteForever")}
                  </Text>
                </Pressable>
              ) : (
                <HeaderActionButton
                  icon="Trash2"
                  label={t("mail.deleteForever")}
                  showLabel={showActionLabels}
                  danger
                  disabled={deleting}
                  theme={theme}
                  onPress={handleArmDeleteForever}
                />
              )
            ) : (
              <HeaderActionButton
                icon="Trash2"
                label={t("mail.trash")}
                showLabel={showActionLabels}
                danger={isDraft}
                disabled={deleting}
                theme={theme}
                onPress={() => (isDraft ? onDeleteForever(message) : onMoveTrash(message))}
              />
            )}

            {hasMoreActions && (
              <View
                onLayout={(e) => setMoreBtnX(e.nativeEvent.layout.x)}
                style={styles.exportWrap}
              >
                <HeaderActionButton
                  icon="MoreHorizontal"
                  trailingIcon="ChevronDown"
                  label={t("mail.more")}
                  showLabel={showActionLabels}
                  active={effectiveMoreMenuOpen}
                  disabled={deleting && !canToggleRead}
                  theme={theme}
                  onPress={handleToggleMoreMenu}
                />
                {effectiveMoreMenuOpen && (
                  <View
                    style={[
                      styles.exportDropdown,
                      styles.moveDropdown,
                      actionBarWidth > 0 && moreBtnX + 210 > actionBarWidth
                        ? styles.exportDropdownRight
                        : styles.exportDropdownLeft,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <ScrollView style={styles.moveDropdownScroll}>
                      {canArchive && onArchive && (
                        <Pressable
                          accessibilityRole="button"
                          disabled={deleting}
                          onPress={() => {
                            if (deleting) return;
                            handleCloseActionMenus();
                            onArchive(message);
                          }}
                          style={({ pressed }) => [
                            styles.exportMenuItem,
                            pressed && { backgroundColor: theme.colors.surface2 },
                            deleting && { opacity: 0.5 },
                          ]}
                        >
                          <Icon name="Archive" size={14} color={theme.colors.foregroundMuted} />
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              fontSize: fontSizeSm,
                              fontWeight: "500",
                              color: theme.colors.foreground,
                            }}
                          >
                            {t("mail.archive")}
                          </Text>
                        </Pressable>
                      )}

                      {canToggleRead && (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            handleCloseActionMenus();
                            onToggleRead(message);
                          }}
                          style={({ pressed }) => [
                            styles.exportMenuItem,
                            pressed && { backgroundColor: theme.colors.surface2 },
                          ]}
                        >
                          <Icon
                            name={message.read ? "Mail" : "MailOpen"}
                            size={14}
                            color={theme.colors.foregroundMuted}
                          />
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              fontSize: fontSizeSm,
                              fontWeight: "500",
                              color: theme.colors.foreground,
                            }}
                          >
                            {message.read ? t("mail.markUnread") : t("mail.markRead")}
                          </Text>
                        </Pressable>
                      )}

                      {canMarkSpam && onMarkSpam && (
                        <Pressable
                          accessibilityRole="button"
                          disabled={deleting}
                          onPress={() => {
                            if (deleting) return;
                            handleCloseActionMenus();
                            onMarkSpam(message);
                          }}
                          style={({ pressed }) => [
                            styles.exportMenuItem,
                            pressed && { backgroundColor: theme.colors.surface2 },
                            deleting && { opacity: 0.5 },
                          ]}
                        >
                          <Icon
                            name="ShieldAlert"
                            size={14}
                            color={theme.colors.foregroundMuted}
                          />
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              fontSize: fontSizeSm,
                              fontWeight: "500",
                              color: theme.colors.foreground,
                            }}
                          >
                            {t("mail.markSpam")}
                          </Text>
                        </Pressable>
                      )}

                      {canMoveToFolder && onMoveToFolder && (
                        <>
                          {(canArchive || canToggleRead || canMarkSpam) && (
                            <View
                              style={[
                                styles.exportMenuDivider,
                                { backgroundColor: theme.colors.border },
                              ]}
                            />
                          )}
                          <Pressable
                            accessibilityRole="button"
                            disabled={deleting}
                            onPress={handleToggleMoveSubmenu}
                            style={({ pressed }) => [
                              styles.exportMenuItem,
                              pressed && { backgroundColor: theme.colors.surface2 },
                              deleting && { opacity: 0.5 },
                            ]}
                          >
                            <Icon
                              name="FolderInput"
                              size={14}
                              color={theme.colors.foregroundMuted}
                            />
                            <Text
                              numberOfLines={1}
                              style={{
                                flex: 1,
                                fontSize: fontSizeSm,
                                fontWeight: "500",
                                color: theme.colors.foreground,
                              }}
                            >
                              {t("mail.moveToFolder")}
                            </Text>
                            <Icon
                              name={effectiveMoveSubmenuOpen ? "ChevronDown" : "ChevronRight"}
                              size={12}
                              color={theme.colors.foregroundMuted}
                            />
                          </Pressable>
                          {effectiveMoveSubmenuOpen && (
                            <>
                              {builtinMoveOptions.map((opt) => (
                                <Pressable
                                  key={`${opt.folder}:${opt.remoteMailbox ?? ""}`}
                                  accessibilityRole="button"
                                  disabled={deleting || opt.isCurrent}
                                  onPress={() => {
                                    if (deleting || opt.isCurrent) return;
                                    handleCloseActionMenus();
                                    onMoveToFolder(message, {
                                      folder: opt.folder,
                                      remoteMailbox: opt.remoteMailbox,
                                      label: opt.label,
                                    });
                                  }}
                                  style={({ pressed }) => [
                                    styles.exportMenuItem,
                                    styles.moveSubmenuItem,
                                    pressed &&
                                      !opt.isCurrent && { backgroundColor: theme.colors.surface2 },
                                    opt.isCurrent && { opacity: 0.5 },
                                  ]}
                                >
                                  <Icon
                                    name={opt.icon}
                                    size={14}
                                    color={opt.color ?? theme.colors.foregroundMuted}
                                  />
                                  <Text
                                    numberOfLines={1}
                                    style={{
                                      flex: 1,
                                      fontSize: fontSizeSm,
                                      fontWeight: opt.isCurrent ? "600" : "500",
                                      color: theme.colors.foreground,
                                    }}
                                  >
                                    {opt.label}
                                  </Text>
                                  {opt.isCurrent ? (
                                    <Icon name="Check" size={12} color={theme.colors.accent} />
                                  ) : null}
                                </Pressable>
                              ))}
                              {customMoveOptions.length > 0 && (
                                <>
                                  <View
                                    style={[
                                      styles.exportMenuDivider,
                                      { backgroundColor: theme.colors.border },
                                    ]}
                                  />
                                  <Text
                                    style={[
                                      styles.moveGroupLabel,
                                      styles.moveSubmenuLabel,
                                      { color: theme.colors.foregroundMuted },
                                    ]}
                                  >
                                    {t("mail.subscribedFoldersGroup")}
                                  </Text>
                                  {customMoveOptions.map((opt) => (
                                    <Pressable
                                      key={`custom:${opt.remoteMailbox ?? opt.label}`}
                                      accessibilityRole="button"
                                      disabled={deleting || opt.isCurrent}
                                      onPress={() => {
                                        if (deleting || opt.isCurrent) return;
                                        handleCloseActionMenus();
                                        onMoveToFolder(message, {
                                          folder: opt.folder,
                                          remoteMailbox: opt.remoteMailbox,
                                          label: opt.label,
                                        });
                                      }}
                                      style={({ pressed }) => [
                                        styles.exportMenuItem,
                                        styles.moveSubmenuItem,
                                        pressed &&
                                          !opt.isCurrent && {
                                            backgroundColor: theme.colors.surface2,
                                          },
                                        opt.isCurrent && { opacity: 0.5 },
                                      ]}
                                    >
                                      <Icon
                                        name={opt.icon}
                                        size={14}
                                        color={opt.color ?? theme.colors.accent}
                                      />
                                      <Text
                                        numberOfLines={1}
                                        style={{
                                          flex: 1,
                                          fontSize: fontSizeSm,
                                          fontWeight: opt.isCurrent ? "600" : "500",
                                          color: theme.colors.foreground,
                                        }}
                                      >
                                        {opt.label}
                                      </Text>
                                      {opt.isCurrent ? (
                                        <Icon name="Check" size={12} color={theme.colors.accent} />
                                      ) : null}
                                    </Pressable>
                                  ))}
                                </>
                              )}
                            </>
                          )}
                        </>
                      )}
                    </ScrollView>
                  </View>
                )}
              </View>
            )}

            <View style={styles.actionBarTrailing}>
              <HeaderActionButton
                icon="Star"
                label={message.starred ? t("mail.unstar") : t("mail.star")}
                showLabel={showActionLabels}
                color={message.starred ? "#D97706" : undefined}
                theme={theme}
                onPress={() => onToggleStar(message)}
              />

              <HeaderActionButton
                icon="Download"
                label={exportMutation.isPending ? t("mail.exporting") : t("mail.exportEml")}
                showLabel={showActionLabels}
                disabled={exportMutation.isPending}
                theme={theme}
                onPress={handleExportEml}
              />

              {canPrint() && (
                <HeaderActionButton
                  icon="Printer"
                  label={printMutation.isPending ? t("mail.printing") : t("mail.print")}
                  showLabel={showActionLabels}
                  disabled={printMutation.isPending}
                  theme={theme}
                  onPress={handlePrint}
                />
              )}
            </View>
          </View>
        </View>

        {/* Full-width wrapping Subject row */}
        <View style={styles.subjectRow}>
          <Text
            selectable
            style={{
              color: theme.colors.foreground,
              fontSize: fontSizeLg,
              fontWeight: "700",
              lineHeight: Math.round(fontSizeLg * 1.3),
              flexShrink: 1,
            }}
          >
            {(showingTranslatedBody && translatedData?.subject) ||
              message.subject ||
              t("mail.noSubject")}
          </Text>
          {showingTranslatedBody &&
            translatedData?.subject &&
            message.subject &&
            translatedData.subject.trim() !== message.subject.trim() && (
              <Text
                selectable
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: fontSizeSm,
                  lineHeight: Math.round(fontSizeSm * 1.4),
                  marginTop: 2,
                }}
              >
                {message.subject}
              </Text>
            )}
        </View>

        {/* Compact Single-Line Meta Summary + Left-side Details Toggle + Privacy */}
        <View style={[styles.compactMetaRow, { borderTopColor: theme.colors.border }]}>
          <View style={styles.compactMetaLeading}>
            <Text
              selectable
              numberOfLines={1}
              style={{
                color: theme.colors.foreground,
                fontSize: fontSizeSm,
                fontWeight: "600",
                flexShrink: 1,
                minWidth: 0,
              }}
            >
              {formatAddressShort(message.from)}
            </Text>
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: fontSizeSm - 1,
              }}
            >
              · {formatFullDate(message.date, locale)}
            </Text>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("mail.details")}
              onPress={handleToggleDetails}
              style={({ pressed }) => [
                styles.detailsToggleBtn,
                { opacity: pressed ? 0.65 : 1 },
              ]}
            >
              <Text
                style={{
                  fontSize: fontSizeSm - 1,
                  color: theme.colors.accent,
                  fontWeight: "500",
                }}
              >
                {t("mail.details")}
              </Text>
              <Icon
                name={detailsExpanded ? "ChevronUp" : "ChevronDown"}
                size={12}
                color={theme.colors.accent}
              />
            </Pressable>
          </View>

          {privacyPillInfo && (
            <View style={styles.compactMetaTrailing}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("mail.inspectPrivacy")}
                onPress={handleOpenPrivacyModalDefault}
                style={({ pressed }) => [
                  styles.trackerBadge,
                  {
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name={privacyPillInfo.icon} size={12} color={privacyPillInfo.iconColor} />
                {privacyPillInfo.showWarningDot ? (
                  <View
                    style={[
                      styles.privacyWarningDot,
                      { backgroundColor: theme.colors.statusWarning },
                    ]}
                  />
                ) : null}
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: fontSizeSm - 1,
                    fontWeight: "500",
                  }}
                >
                  {privacyPillInfo.label}
                </Text>
              </Pressable>
            </View>
          )}
        </View>

        {detailsExpanded && (
          <View style={[styles.metaGrid, { borderTopColor: theme.colors.border }]}>
            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted, fontSize: fontSizeSm }]}>
                {t("mail.from")}
              </Text>
              <Text selectable style={{ color: theme.colors.foreground, fontSize: fontSizeSm, flex: 1 }}>
                {message.from.name &&
                message.from.address &&
                formatAccountEmailLabel(message.from.address).toLowerCase() !==
                  message.from.name.trim().toLowerCase()
                  ? `${message.from.name} <${formatAccountEmailLabel(message.from.address)}>`
                  : formatAccountEmailLabel(message.from.address) || formatAddressFull(message.from)}
              </Text>
            </View>

            {message.replyTo && message.replyTo.length > 0 && (
              <View style={[styles.metaRow, styles.metaRowTop]}>
                <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted, fontSize: fontSizeSm }]}>
                  {t("mail.replyTo")}
                </Text>
                <Text selectable style={{ color: theme.colors.foreground, fontSize: fontSizeSm, flex: 1 }}>
                  {replyToText}
                </Text>
              </View>
            )}

            {message.to.length > 0 && (
              <View style={[styles.metaRow, styles.metaRowTop]}>
                <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted, fontSize: fontSizeSm }]}>
                  {t("mail.to")}
                </Text>
                <Text selectable style={{ color: theme.colors.foreground, fontSize: fontSizeSm, flex: 1 }}>
                  {toText}
                </Text>
              </View>
            )}

            {message.cc && message.cc.length > 0 && (
              <View style={[styles.metaRow, styles.metaRowTop]}>
                <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted, fontSize: fontSizeSm }]}>
                  {t("mail.cc")}
                </Text>
                <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm, flex: 1 }}>
                  {ccText}
                </Text>
              </View>
            )}

            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted, fontSize: fontSizeSm }]}>
                {t("mail.size")}
              </Text>
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm, flex: 1 }}>
                {sizeText}
              </Text>
            </View>

            {/* Mail format switcher at the bottom of meta details */}
            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted, fontSize: fontSizeSm }]}>
                {t("mail.format")}
              </Text>
              <View style={styles.metaValueRow}>
                <View
                  style={[
                    styles.formatSegment,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("mail.formatHtml")}
                    disabled={!hasHtml}
                    onPress={() => handleSelectFormat("html")}
                    style={[
                      styles.formatSegmentBtn,
                      effectiveFormat === "html" && { backgroundColor: theme.colors.surface2 },
                      !hasHtml && { opacity: 0.45 },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: fontSizeSm - 1,
                        fontWeight: effectiveFormat === "html" ? "600" : "500",
                        color:
                          effectiveFormat === "html"
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted,
                      }}
                    >
                      {t("mail.formatHtml")}
                    </Text>
                  </Pressable>
                  <View
                    style={[styles.formatSegmentDivider, { backgroundColor: theme.colors.border }]}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("mail.formatTxt")}
                    onPress={() => handleSelectFormat("txt")}
                    style={[
                      styles.formatSegmentBtn,
                      effectiveFormat === "txt" && { backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: fontSizeSm - 1,
                        fontWeight: effectiveFormat === "txt" ? "600" : "500",
                        color:
                          effectiveFormat === "txt"
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted,
                      }}
                    >
                      {t("mail.formatTxt")}
                    </Text>
                  </Pressable>
                  <View
                    style={[styles.formatSegmentDivider, { backgroundColor: theme.colors.border }]}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("mail.formatEml")}
                    onPress={() => handleSelectFormat("eml")}
                    style={[
                      styles.formatSegmentBtn,
                      effectiveFormat === "eml" && { backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: fontSizeSm - 1,
                        fontWeight: effectiveFormat === "eml" ? "600" : "500",
                        color:
                          effectiveFormat === "eml"
                            ? theme.colors.accent
                            : theme.colors.foregroundMuted,
                      }}
                    >
                      {t("mail.formatEml")}
                    </Text>
                  </Pressable>
                </View>

                {effectiveFormat === "eml" &&
                  rawEmlQuery.data?.available &&
                  rawEmlQuery.data.raw.length > 0 && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("mail.emlCopy")}
                      onPress={handleCopyEml}
                      style={({ pressed }) => [
                        styles.trackerBadge,
                        {
                          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: fontSizeSm - 1,
                          fontWeight: "500",
                        }}
                      >
                        {t("mail.emlCopy")}
                      </Text>
                    </Pressable>
                  )}
              </View>
            </View>
          </View>
        )}
      </View>

      {anyActionMenuOpen && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("app.cancel")}
          onPress={handleCloseActionMenus}
          style={styles.exportBackdrop}
        />
      )}

      {/* Translation Notice & Language Switcher Bar */}
      {translateActive && (
        <View
          style={[
            styles.translateBarWrap,
            {
              backgroundColor: theme.colors.surface2,
              borderBottomColor: theme.colors.border,
              borderLeftColor: translateHasError
                ? theme.colors.statusDanger
                : theme.colors.accent,
            },
          ]}
        >
          <View style={styles.translateBarRow}>
            <Icon
              name={translateHasError ? "AlertCircle" : "Languages"}
              size={15}
              color={translateHasError ? theme.colors.statusDanger : theme.colors.accent}
            />
            {isTranslating ? (
              <Text style={{ flexShrink: 1, color: theme.colors.foreground, fontSize: fontSizeSm }}>
                {t("mail.translating")}
              </Text>
            ) : translateHasError ? (
              <>
                <Text
                  style={{
                    flexShrink: 1,
                    color: theme.colors.statusDanger,
                    fontSize: fontSizeSm,
                  }}
                >
                  {translateQuery.error instanceof Error && translateQuery.error.message
                    ? `${t("mail.translateFailed")}: ${translateQuery.error.message}`
                    : t("mail.translateFailed")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("app.retry")}
                  hitSlop={6}
                  onPress={() => void translateQuery.refetch()}
                  style={({ pressed }) => [
                    styles.remoteImagesLink,
                    { opacity: pressed ? 0.55 : 1 },
                  ]}
                >
                  <Text
                    style={{
                      color: theme.colors.accent,
                      fontSize: fontSizeSm,
                      textDecorationLine: "underline",
                    }}
                  >
                    {t("app.retry")}
                  </Text>
                </Pressable>
              </>
            ) : (
              <>
                <Text
                  style={{ flexShrink: 1, color: theme.colors.foreground, fontSize: fontSizeSm }}
                >
                  {t("mail.translatedTo")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("mail.translateSelectLanguage")}
                  onPress={handleToggleLangPicker}
                  style={({ pressed }) => [
                    styles.translateLangBtn,
                    {
                      backgroundColor: pressed ? theme.colors.surface1 : theme.colors.surface0,
                      borderColor: langPickerOpen ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: fontSizeSm - 1,
                      fontWeight: "500",
                    }}
                  >
                    {translateLangLabel}
                  </Text>
                  <Icon
                    name={langPickerOpen ? "ChevronUp" : "ChevronDown"}
                    size={11}
                    color={theme.colors.foregroundMuted}
                  />
                </Pressable>
                {translatedData?.truncated && (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm - 1 }}>
                    ({t("mail.translateTruncated")})
                  </Text>
                )}
              </>
            )}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("mail.translateShowOriginal")}
              hitSlop={6}
              onPress={handleShowOriginal}
              style={({ pressed }) => [
                styles.remoteImagesLink,
                { opacity: pressed ? 0.55 : 1 },
              ]}
            >
              <Text
                style={{
                  color: theme.colors.accent,
                  fontSize: fontSizeSm,
                  textDecorationLine: "underline",
                }}
              >
                {t("mail.translateShowOriginal")}
              </Text>
            </Pressable>
          </View>

          {langPickerOpen && (
            <View style={styles.translateLangRow}>
              {TRANSLATE_TARGET_LANGUAGES.map((lang) => {
                const selected = lang.code === translateTargetLang;
                return (
                  <Pressable
                    key={lang.code}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => handleSelectTranslateLang(lang.code)}
                    style={({ pressed }) => [
                      styles.translateLangChip,
                      {
                        backgroundColor: selected
                          ? theme.colors.accent
                          : pressed
                            ? theme.colors.surface1
                            : theme.colors.surface0,
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: selected
                          ? theme.colors.accentForeground
                          : theme.colors.foreground,
                        fontSize: fontSizeSm - 1,
                        fontWeight: selected ? "600" : "500",
                      }}
                    >
                      {lang.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>
      )}

      {/* HTML Hidden Remote Images Notice Bar */}
      {(!showingTranslatedBody || showingTranslatedHtml) &&
        effectiveFormat === "html" &&
        hasRemoteImages &&
        !allowImages && (
        <View
          style={[
            styles.remoteBar,
            {
              backgroundColor: theme.colors.surface2,
              borderBottomColor: theme.colors.border,
              borderLeftColor: theme.colors.statusSuccess,
            },
          ]}
        >
          <Icon name="ShieldCheck" size={15} color={theme.colors.statusSuccess} />
          <Text
            style={{
              flexShrink: 1,
              color: theme.colors.foreground,
              fontSize: fontSizeSm,
            }}
          >
            {remoteHostCount === 1
              ? t("mail.remoteBlockedBannerSingleHost")
              : remoteHostCount > 1
                ? t("mail.remoteBlockedBannerMultiHosts")
                : t("mail.remoteBlockedBanner")}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("mail.loadImages")}
            hitSlop={6}
            onPress={handleAllowImages}
            style={({ pressed }) => [
              styles.remoteImagesLink,
              { opacity: pressed ? 0.55 : 1 },
            ]}
          >
            <Text
              style={{
                color: theme.colors.accent,
                fontSize: fontSizeSm,
                textDecorationLine: "underline",
              }}
            >
              {t("mail.loadImages")}
            </Text>
          </Pressable>
        </View>
      )}

      {/* Raw EML Truncation Notice Bar */}
      {!showingTranslatedBody &&
        effectiveFormat === "eml" &&
        rawEmlQuery.data?.available &&
        rawEmlQuery.data.truncated && (
          <View
            style={[
              styles.remoteBar,
              {
                backgroundColor: theme.colors.surface2,
                borderBottomColor: theme.colors.border,
                borderLeftColor: theme.colors.accent,
              },
            ]}
          >
            <Icon name="FileCode2" size={15} color={theme.colors.accent} />
            <Text
              style={{
                flexShrink: 1,
                color: theme.colors.foreground,
                fontSize: fontSizeSm,
              }}
            >
              {t("mail.emlTruncated", { total: formatFileSize(rawEmlQuery.data.size) })}
            </Text>
            {!loadFullEml && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("mail.emlLoadFull")}
                hitSlop={6}
                disabled={rawEmlQuery.isFetching}
                onPress={handleLoadFullEml}
                style={({ pressed }) => [
                  styles.remoteImagesLink,
                  { opacity: pressed || rawEmlQuery.isFetching ? 0.55 : 1 },
                ]}
              >
                <Text
                  style={{
                    color: theme.colors.accent,
                    fontSize: fontSizeSm,
                    textDecorationLine: "underline",
                  }}
                >
                  {t("mail.emlLoadFull")}
                </Text>
              </Pressable>
            )}
          </View>
        )}

      {/* Scrollable Email Body Canvas */}
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={{ padding: compact ? 14 : 20 }}
      >
        {showingTranslatedHtml && translatedHtmlDocument ? (
          <HtmlFrame
            key={`${message.accountId}:${message.id}:tr:${translateTargetLang}:${translateConfigKey}-${allowImages ? "img" : "noimg"}-${blockTrackers ? "notrk" : "trk"}-${blockTrackingLinks ? "nolnk" : "lnk"}`}
            html={translatedHtmlDocument}
            csp={
              allowImages && translatedExternalImageOrigins.length > 0
                ? { resourceDomains: translatedExternalImageOrigins }
                : undefined
            }
            autoHeight={{ min: 120, max: 4000 }}
            onMessage={handleFrameMessage}
          />
        ) : showingTranslatedBody ? (
          <Text
            selectable
            style={{
              color: theme.colors.foreground,
              fontSize: fontSizeBase,
              lineHeight: fontSizeBase * 1.6,
            }}
          >
            {translatedTextSegments.length > 0
              ? translatedTextSegments.map((segment, index) =>
                  segment.type === "url" ? (
                    <Text
                      key={`tr-url-${index}`}
                      accessibilityRole="link"
                      onPress={() => handleRequestOpenLink(segment.value, segment.value)}
                      style={{
                        color: theme.colors.accent,
                        textDecorationLine: "underline",
                      }}
                    >
                      {segment.value}
                    </Text>
                  ) : (
                    segment.value
                  ),
                )
              : translatedData?.text || ""}
          </Text>
        ) : effectiveFormat === "html" && htmlDocument ? (
          <HtmlFrame
            key={`${message.accountId}:${message.id}-${allowImages ? "img" : "noimg"}-${blockTrackers ? "notrk" : "trk"}-${blockTrackingLinks ? "nolnk" : "lnk"}`}
            html={htmlDocument}
            csp={
              allowImages && effectiveExternalImageOrigins.length > 0
                ? { resourceDomains: effectiveExternalImageOrigins }
                : undefined
            }
            autoHeight={{ min: 120, max: 4000 }}
            onMessage={handleFrameMessage}
          />
        ) : effectiveFormat === "eml" ? (
          rawEmlQuery.isPending && !rawEmlQuery.data ? (
            <View style={styles.emlStateWrap}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
                {t("app.loading")}
              </Text>
            </View>
          ) : rawEmlQuery.isError && !rawEmlQuery.data ? (
            <View style={styles.emlStateWrap}>
              <Icon name="AlertCircle" size={22} color={theme.colors.statusDanger} />
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: fontSizeSm,
                  fontWeight: "600",
                  textAlign: "center",
                }}
              >
                {t("mail.emlLoadError")}
              </Text>
              {rawEmlQuery.error instanceof Error && rawEmlQuery.error.message ? (
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: fontSizeSm,
                    textAlign: "center",
                  }}
                >
                  {rawEmlQuery.error.message}
                </Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => void rawEmlQuery.refetch()}
                style={[styles.primaryAction, { backgroundColor: theme.colors.accent, marginTop: 4 }]}
              >
                <Icon name="RefreshCw" size={13} color={theme.colors.accentForeground} />
                <Text
                  style={{
                    color: theme.colors.accentForeground,
                    fontSize: fontSizeSm,
                    fontWeight: "600",
                  }}
                >
                  {t("app.retry")}
                </Text>
              </Pressable>
            </View>
          ) : rawEmlQuery.data && !rawEmlQuery.data.available ? (
            <View style={styles.emlStateWrap}>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: fontSizeSm,
                  textAlign: "center",
                }}
              >
                {t("mail.emlUnavailable")}
              </Text>
            </View>
          ) : (
            <View
              style={[
                styles.emlBlock,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text
                selectable
                style={[
                  styles.emlText,
                  {
                    color: theme.colors.foreground,
                    fontSize: fontSizeSm,
                    lineHeight: Math.round(fontSizeSm * 1.55),
                  },
                ]}
              >
                {rawEmlQuery.data?.raw ?? ""}
              </Text>
            </View>
          )
        ) : (
          <Text
            selectable
            style={{
              color: theme.colors.foreground,
              fontSize: fontSizeBase,
              lineHeight: fontSizeBase * 1.6,
            }}
          >
            {plainTextSegments.length > 0
              ? plainTextSegments.map((segment, index) =>
                  segment.type === "url" ? (
                    <Text
                      key={`url-${index}`}
                      accessibilityRole="link"
                      onPress={() => handleRequestOpenLink(segment.value, segment.value)}
                      style={{
                        color: theme.colors.accent,
                        textDecorationLine: "underline",
                      }}
                    >
                      {segment.value}
                    </Text>
                  ) : (
                    segment.value
                  ),
                )
              : message.text || ""}
          </Text>
        )}
      </ScrollView>

      {/* Classic Thunderbird Bottom Attachment Pane */}
      {message.attachments.length > 0 && (
        <View
          style={[
            styles.attachmentPane,
            { backgroundColor: theme.colors.surface1, borderTopColor: theme.colors.border },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            onPress={handleToggleAttachments}
            style={styles.attachmentHeader}
          >
            <Icon
              name={attachmentsExpanded ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
            <Icon name="Paperclip" size={13} color={theme.colors.accent} />
            <Text style={{ fontSize: fontSizeSm, fontWeight: "600", color: theme.colors.foreground }}>
              {message.attachments.length === 1
                ? t("mail.attachmentSingle")
                : `${message.attachments.length} ${t("mail.attachmentsLabel")}`}
            </Text>
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              ({formatFileSize(totalAttachmentSize)})
            </Text>
          </Pressable>

          {attachmentsExpanded && (
            <View style={styles.attGrid}>
              {message.attachments.map((att) => (
                <Pressable
                  key={att.id}
                  accessibilityRole="button"
                  disabled={downloadMutation.isPending}
                  onPress={() => {
                    if (downloadMutation.isPending) return;
                    downloadMutation.mutate(att);
                  }}
                  style={({ pressed }) => [
                    styles.attTile,
                    {
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: theme.colors.border,
                      opacity: downloadMutation.isPending ? 0.6 : 1,
                    },
                  ]}
                >
                  <Icon name="Paperclip" size={13} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foreground, fontSize: fontSizeSm, maxWidth: 190 }}
                  >
                    {att.filename}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {formatFileSize(att.size)}
                  </Text>
                  <Icon name="Download" size={12} color={theme.colors.foregroundMuted} />
                </Pressable>
              ))}
            </View>
          )}
        </View>
      )}

      <PrivacyInspectorModal
        open={privacyModalOpen && Boolean(activePrivacyReport)}
        onOpenChange={handlePrivacyModalOpenChange}
        report={activePrivacyReport ?? EMPTY_PRIVACY_REPORT}
        resetKey={`${messageKey ?? ""}:${effectiveFormat}`}
        initialSection={privacyModalInitialSection}
        senderDomain={senderDomain}
        blockTrackers={blockTrackers}
        blockExternalImages={!autoLoadImages}
        blockTrackingLinks={blockTrackingLinks}
        remoteImagesHidden={effectiveFormat === "html" && !allowImages}
        hasRemoteImages={effectiveFormat === "html" && hasRemoteImages}
        onAllowImages={
          effectiveFormat === "html" && hasRemoteImages && !allowImages
            ? handleAllowImages
            : undefined
        }
        theme={theme}
        compact={compact}
      />

      <OutgoingLinkConfirmModal
        inspection={activeLinkInspection}
        onCancel={handleCancelLinkConfirm}
        onConfirmOpen={handleConfirmOpenLink}
        theme={theme}
        compact={compact}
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
  emptyWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    padding: 24,
  },
  compactTopBar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  headerPane: {
    borderBottomWidth: 1,
    gap: 8,
  },
  headerTopRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-start",
    justifyContent: "flex-start",
    gap: 8,
  },
  subjectRow: {
    width: "100%",
    minWidth: 0,
  },
  actionBar: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
  },
  actionBarTrailing: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 5,
    marginLeft: "auto",
  },
  headerActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 26,
    paddingHorizontal: 8,
    borderRadius: 4,
    borderWidth: 1,
  },
  exportWrap: {
    position: "relative",
    zIndex: 40,
  },
  exportBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 20,
  },
  exportDropdown: {
    position: "absolute",
    top: 30,
    minWidth: 172,
    borderRadius: 6,
    borderWidth: 1,
    paddingVertical: 4,
    zIndex: 50,
    shadowColor: "#000000",
    shadowOpacity: 0.16,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 6,
  },
  exportDropdownLeft: {
    left: 0,
  },
  exportDropdownRight: {
    right: 0,
  },
  exportMenuItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  exportMenuDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 2,
  },
  moveDropdown: {
    minWidth: 196,
  },
  moveDropdownScroll: {
    maxHeight: 260,
  },
  moveSubmenuItem: {
    paddingLeft: 24,
  },
  moveSubmenuLabel: {
    paddingLeft: 24,
  },
  moveGroupLabel: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.3,
    textTransform: "uppercase",
    paddingHorizontal: 10,
    paddingTop: 5,
    paddingBottom: 3,
  },
  formatSegment: {
    flexDirection: "row",
    alignItems: "center",
    height: 24,
    borderRadius: 4,
    borderWidth: 1,
    overflow: "hidden",
  },
  formatSegmentBtn: {
    height: "100%",
    paddingHorizontal: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  formatSegmentDivider: {
    width: StyleSheet.hairlineWidth,
    height: "100%",
  },
  trackerBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 24,
    paddingHorizontal: 7,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  privacyWarningDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  primaryAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 26,
    paddingHorizontal: 10,
    borderRadius: 4,
  },
  metaGrid: {
    paddingTop: 7,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  compactMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    rowGap: 6,
    columnGap: 10,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  compactMetaLeading: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  compactMetaTrailing: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  detailsToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  metaRowTop: {
    alignItems: "flex-start",
  },
  metaLabel: {
    width: 58,
    textAlign: "right",
    fontWeight: "600",
  },
  metaValueRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  remoteBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderLeftWidth: 3,
  },
  remoteImagesLink: {
    paddingVertical: 1,
  },
  translateBarWrap: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderLeftWidth: 3,
    gap: 8,
  },
  translateBarRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  translateLangBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 22,
    paddingHorizontal: 7,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  translateLangRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  translateLangChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scroll: {
    flex: 1,
  },
  emlStateWrap: {
    paddingVertical: 32,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  emlBlock: {
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  emlText: {
    fontFamily: Platform.select({
      ios: "Menlo",
      android: "monospace",
      default: "monospace",
    }),
  },
  attachmentPane: {
    borderTopWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 8,
  },
  attachmentHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  attGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  attTile: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 4,
    borderWidth: 1,
  },
});
