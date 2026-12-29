import { type PluginHostProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  normalizeSenderDomain,
  resolvePrivacyInspectorVisualState,
  type CleanedLinkFinding,
  type EmailPrivacyReport,
  type ExternalImageFinding,
  type LinkWarningReason,
  type OutgoingLinkInspection,
  type PrivacyFinding,
  type PrivacyModuleCountTone,
  type PrivacyModuleIconTone,
  type PrivacyModuleProtectionState,
  type PrivacyReasonCode,
  type TrackingLinkFinding,
} from "../shared/privacy";
import { useEmailTranslation } from "./i18n";

const SECTION_PREVIEW_LIMIT = 5;

const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "monospace",
});

export type PrivacySectionKey = "trackers" | "external" | "links";

type LinkListEntry =
  | { kind: "tracking"; item: TrackingLinkFinding }
  | { kind: "cleaned"; item: CleanedLinkFinding };

function formatCompactUrlPreview(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  let preview = trimmed;
  try {
    const parsed = new URL(trimmed);
    const tail = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    preview = tail && tail !== "/" ? tail : parsed.href;
  } catch {
    preview = trimmed;
  }
  if (preview.length > 100) {
    return `${preview.slice(0, 99)}…`;
  }
  return preview;
}

function getReasonLabel(
  t: ReturnType<typeof useEmailTranslation>["t"],
  reasonCode: PrivacyReasonCode,
  blocked = true,
): string {
  switch (reasonCode) {
    case "known_tracker_url":
      return t("privacy.reasonKnownTracker");
    case "zero_size_pixel":
      return t("privacy.reasonZeroSizePixel");
    case "tiny_pixel":
      return t("privacy.reasonTinyPixel");
    case "hidden_element_pixel":
      return t("privacy.reasonHiddenElementPixel");
    case "hidden_tracker_url":
      return t("privacy.reasonHiddenTrackerUrl");
    case "css_background_pixel":
      return t("privacy.reasonCssBackgroundPixel");
    case "link_ping_attribute":
      return blocked ? t("privacy.reasonLinkPing") : t("privacy.reasonLinkPingDetected");
    case "suspicious_tracking_url":
      return t("privacy.reasonSuspiciousTrackingUrl");
    case "tracking_redirect_link":
      return t("privacy.reasonTrackingRedirectLink");
    case "unsubscribe_tracking_link":
      return t("privacy.reasonUnsubscribeTrackingLink");
    case "tracking_query_params":
      return t("privacy.reasonTrackingQueryParams");
  }
}

function getLinkWarningReasonLabel(
  t: ReturnType<typeof useEmailTranslation>["t"],
  reason: LinkWarningReason,
): string {
  switch (reason) {
    case "display_domain_mismatch":
      return t("privacy.linkReasonDisplayMismatch");
    case "userinfo_in_url":
      return t("privacy.linkReasonUserinfo");
    case "ip_address_host":
      return t("privacy.linkReasonIpHost");
    case "punycode_homograph":
      return t("privacy.linkReasonPunycode");
    case "tracking_redirect":
      return t("privacy.linkReasonTrackingRedirect");
  }
}

function getModuleIconColor(
  tone: PrivacyModuleIconTone,
  theme: PluginHostProps["theme"],
): string {
  return tone === "success" ? theme.colors.statusSuccess : theme.colors.statusWarning;
}

function getModuleCountColor(
  tone: PrivacyModuleCountTone,
  theme: PluginHostProps["theme"],
): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "muted":
      return theme.colors.foregroundMuted;
  }
}

function getModuleStatusLabel(
  t: ReturnType<typeof useEmailTranslation>["t"],
  state: PrivacyModuleProtectionState,
): string | null {
  switch (state) {
    case "off":
      return t("privacy.statusOff");
    case "allowed":
      return t("privacy.statusAllowed");
    case "enabled":
      return null;
  }
}

interface ChipProps {
  label: string;
  color: string;
  borderColor?: string;
  backgroundColor: string;
}

function Chip({ label, color, borderColor, backgroundColor }: ChipProps) {
  return (
    <View
      style={[
        styles.chip,
        {
          backgroundColor,
          borderColor: borderColor ?? color,
        },
      ]}
    >
      <Text numberOfLines={1} style={[styles.chipText, { color }]}>
        {label}
      </Text>
    </View>
  );
}

interface CopyUrlButtonProps {
  label: string;
  onPress: () => void;
  theme: PluginHostProps["theme"];
}

function CopyUrlButton({ label, onPress, theme }: CopyUrlButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        styles.copyBtn,
        {
          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Icon name="Copy" size={11} color={theme.colors.foregroundMuted} />
      <Text style={[styles.copyBtnText, { color: theme.colors.foreground }]}>{label}</Text>
    </Pressable>
  );
}

export interface PrivacyInspectorModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  report: EmailPrivacyReport;
  resetKey?: string;
  initialSection?: PrivacySectionKey;
  senderDomain?: string | null;
  blockTrackers: boolean;
  blockExternalImages: boolean;
  blockTrackingLinks: boolean;
  remoteImagesHidden: boolean;
  hasRemoteImages: boolean;
  onAllowImages?: () => void;
  theme: PluginHostProps["theme"];
  compact: boolean;
}

export function PrivacyInspectorModal({
  open,
  onOpenChange,
  report,
  resetKey,
  initialSection,
  senderDomain,
  blockTrackers,
  blockExternalImages,
  blockTrackingLinks,
  remoteImagesHidden,
  hasRemoteImages,
  onAllowImages,
  theme,
  compact,
}: PrivacyInspectorModalProps) {
  const { t } = useEmailTranslation();
  const toast = useToast();

  const trackerItems = useMemo<PrivacyFinding[]>(
    () => [...report.blockedPixels, ...report.suspiciousImages],
    [report.blockedPixels, report.suspiciousImages],
  );
  const externalItems = report.externalImages;
  const linkEntries = useMemo<LinkListEntry[]>(
    () => [
      ...report.trackingLinks.map((item): LinkListEntry => ({ kind: "tracking", item })),
      ...report.cleanedLinks.map((item): LinkListEntry => ({ kind: "cleaned", item })),
    ],
    [report.trackingLinks, report.cleanedLinks],
  );

  const trackersCount = trackerItems.length;
  const externalCount = externalItems.length;
  const externalHostCount = report.externalImageHosts.length;
  const linksCount = linkEntries.length;
  const totalFindings = trackersCount + externalCount + linksCount;
  const normalizedSender = useMemo(
    () => normalizeSenderDomain(senderDomain ?? undefined),
    [senderDomain],
  );

  const [expandedSections, setExpandedSections] = useState<Record<PrivacySectionKey, boolean>>({
    trackers: false,
    external: false,
    links: false,
  });
  const [showAllSections, setShowAllSections] = useState<Record<PrivacySectionKey, boolean>>({
    trackers: false,
    external: false,
    links: false,
  });

  const effectiveResetKey = resetKey ?? `${trackersCount}:${externalCount}:${linksCount}`;

  // Reset collapsible defaults when the modal opens or switches to a different message/format,
  // without collapsing user-expanded sections on unrelated parent re-renders.
  useEffect(() => {
    if (!open) return;
    const defaultSection: PrivacySectionKey | null =
      initialSection ??
      (trackersCount > 0
        ? "trackers"
        : linksCount > 0
          ? "links"
          : externalCount > 0
            ? "external"
            : null);
    setExpandedSections({
      trackers: defaultSection === "trackers",
      external: defaultSection === "external",
      links: defaultSection === "links",
    });
    setShowAllSections({
      trackers: false,
      external: false,
      links: false,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, effectiveResetKey, initialSection]);

  const toggleSection = useCallback((section: PrivacySectionKey) => {
    setExpandedSections((prev) => ({ ...prev, [section]: !prev[section] }));
  }, []);

  const toggleShowAll = useCallback((section: PrivacySectionKey) => {
    setShowAllSections((prev) => ({ ...prev, [section]: !prev[section] }));
  }, []);

  const handleCopyUrl = useCallback(
    (url: string, cleaned = false) => {
      void copyText(url)
        .then(() => {
          toast.show(cleaned ? t("privacy.cleanedUrlCopied") : t("privacy.urlCopied"), {
            variant: "success",
          });
        })
        .catch((err) => {
          toast.error(err instanceof Error ? err.message : String(err));
        });
    },
    [t, toast],
  );

  const handleAllowImagesFromModal = useCallback(() => {
    onAllowImages?.();
    onOpenChange(false);
  }, [onAllowImages, onOpenChange]);

  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;
  const fontSizeLg = theme.fontSize?.lg ?? 16;

  const visualState = useMemo(
    () =>
      resolvePrivacyInspectorVisualState({
        report,
        blockTrackers,
        blockExternalImages,
        blockTrackingLinks,
        remoteImagesHidden,
        hasRemoteImages,
      }),
    [
      report,
      blockTrackers,
      blockExternalImages,
      blockTrackingLinks,
      remoteImagesHidden,
      hasRemoteImages,
    ],
  );

  const trackersIconColor = getModuleIconColor(visualState.trackers.iconTone, theme);
  const trackersCountColor = getModuleCountColor(visualState.trackers.countTone, theme);
  const trackersStatusLabel = getModuleStatusLabel(t, visualState.trackers.protectionState);

  const externalIconColor = getModuleIconColor(visualState.external.iconTone, theme);
  const externalCountColor = getModuleCountColor(visualState.external.countTone, theme);
  const externalStatusLabel = getModuleStatusLabel(t, visualState.external.protectionState);

  const linksIconColor = getModuleIconColor(visualState.links.iconTone, theme);
  const linksCountColor = getModuleCountColor(visualState.links.countTone, theme);
  const linksStatusLabel = getModuleStatusLabel(t, visualState.links.protectionState);

  const modalIconName = visualState.allProtected ? "ShieldCheck" : "ShieldAlert";
  const modalIconColor = visualState.allProtected
    ? theme.colors.statusSuccess
    : theme.colors.statusWarning;

  const visibleTrackerItems = showAllSections.trackers
    ? trackerItems
    : trackerItems.slice(0, SECTION_PREVIEW_LIMIT);
  const visibleExternalItems = showAllSections.external
    ? externalItems
    : externalItems.slice(0, SECTION_PREVIEW_LIMIT);
  const visibleLinkEntries = showAllSections.links
    ? linkEntries
    : linkEntries.slice(0, SECTION_PREVIEW_LIMIT);

  const remoteNoticeHostCount = Math.max(externalHostCount, 1);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t("privacy.inspectorTitle")}
      icon={<Icon name={modalIconName} size={16} color={modalIconColor} />}
    >
      <Modal.Content contentContainerStyle={{ padding: compact ? 14 : 18, gap: 12 }}>
        {open ? (
          <>
            {/* Top summary strip */}
            <View style={styles.statGrid}>
              <View
                style={[
                  styles.statCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.statValueRow}>
                  <Icon
                    name={
                      visualState.trackers.protectionState === "enabled"
                        ? "ShieldCheck"
                        : "ShieldAlert"
                    }
                    size={14}
                    color={trackersIconColor}
                  />
                  <Text
                    style={{
                      fontSize: fontSizeLg + 2,
                      fontWeight: "700",
                      color: trackersCountColor,
                    }}
                  >
                    {trackersCount}
                  </Text>
                </View>
                <Text
                  numberOfLines={2}
                  style={{
                    fontSize: fontSizeSm - 1,
                    fontWeight: "600",
                    color: theme.colors.foregroundMuted,
                  }}
                >
                  {t("privacy.statTrackers")}
                </Text>
                {trackersStatusLabel ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 10,
                      fontWeight: "600",
                      color: theme.colors.statusWarning,
                    }}
                  >
                    {trackersStatusLabel}
                  </Text>
                ) : null}
              </View>

              <View
                style={[
                  styles.statCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.statValueRow}>
                  <Icon name="Image" size={14} color={externalIconColor} />
                  <Text
                    style={{
                      fontSize: fontSizeLg + 2,
                      fontWeight: "700",
                      color: externalCountColor,
                    }}
                  >
                    {externalCount}
                  </Text>
                </View>
                <Text
                  numberOfLines={2}
                  style={{
                    fontSize: fontSizeSm - 1,
                    fontWeight: "600",
                    color: theme.colors.foregroundMuted,
                  }}
                >
                  {t("privacy.statExternalImages")}
                </Text>
                {externalHostCount > 0 ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 10,
                      color: theme.colors.foregroundMuted,
                    }}
                  >
                    {externalHostCount === 1
                      ? t("privacy.statExternalHostsSingle")
                      : t("privacy.statExternalHosts", { count: externalHostCount })}
                  </Text>
                ) : null}
                {externalStatusLabel ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 10,
                      fontWeight: "600",
                      color: theme.colors.statusWarning,
                    }}
                  >
                    {externalStatusLabel}
                  </Text>
                ) : null}
              </View>

              <View
                style={[
                  styles.statCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.statValueRow}>
                  <Icon name="Link2" size={14} color={linksIconColor} />
                  <Text
                    style={{
                      fontSize: fontSizeLg + 2,
                      fontWeight: "700",
                      color: linksCountColor,
                    }}
                  >
                    {linksCount}
                  </Text>
                </View>
                <Text
                  numberOfLines={2}
                  style={{
                    fontSize: fontSizeSm - 1,
                    fontWeight: "600",
                    color: theme.colors.foregroundMuted,
                  }}
                >
                  {t("privacy.statTrackingLinks")}
                </Text>
                {linksStatusLabel ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 10,
                      fontWeight: "600",
                      color: theme.colors.statusWarning,
                    }}
                  >
                    {linksStatusLabel}
                  </Text>
                ) : null}
              </View>
            </View>

            {normalizedSender ? (
              <Text
                selectable
                style={{
                  fontSize: fontSizeSm - 1,
                  color: theme.colors.foregroundMuted,
                }}
              >
                {t("privacy.senderDomainLabel", { domain: normalizedSender })}
              </Text>
            ) : null}

            {totalFindings === 0 ? (
              <View
                style={[
                  styles.emptyStateCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="ShieldCheck" size={26} color={theme.colors.statusSuccess} />
                <Text
                  style={{
                    fontSize: fontSizeBase,
                    fontWeight: "600",
                    color: theme.colors.foreground,
                    textAlign: "center",
                  }}
                >
                  {t("privacy.emptyTitle")}
                </Text>
                <Text
                  style={{
                    fontSize: fontSizeSm,
                    color: theme.colors.foregroundMuted,
                    textAlign: "center",
                    lineHeight: Math.round(fontSizeSm * 1.45),
                  }}
                >
                  {t("privacy.emptyHint")}
                </Text>
              </View>
            ) : (
              <View style={styles.sectionsWrap}>
                {/* Section 1: Trackers & Suspicious Pixels */}
                <View
                  style={[
                    styles.sectionCard,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => toggleSection("trackers")}
                    style={styles.sectionHeader}
                  >
                    <Icon
                      name={expandedSections.trackers ? "ChevronDown" : "ChevronRight"}
                      size={14}
                      color={theme.colors.foregroundMuted}
                    />
                    <Icon
                      name={
                        visualState.trackers.protectionState === "enabled"
                          ? "ShieldCheck"
                          : "ShieldAlert"
                      }
                      size={14}
                      color={trackersIconColor}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        fontSize: fontSizeSm,
                        fontWeight: "600",
                        color: theme.colors.foreground,
                      }}
                    >
                      {t("privacy.sectionTrackers")}
                    </Text>
                    {trackersStatusLabel ? (
                      <Chip
                        label={trackersStatusLabel}
                        color={theme.colors.statusWarning}
                        backgroundColor={theme.colors.surface0}
                      />
                    ) : null}
                    <View
                      style={[
                        styles.countPill,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: "600",
                          color: trackersCountColor,
                        }}
                      >
                        {trackersCount}
                      </Text>
                    </View>
                  </Pressable>

                  {expandedSections.trackers ? (
                    <View style={[styles.sectionBody, { borderTopColor: theme.colors.border }]}>
                      {trackerItems.length === 0 ? (
                        <Text
                          style={{
                            fontSize: fontSizeSm - 1,
                            color: theme.colors.foregroundMuted,
                          }}
                        >
                          {t("privacy.sectionEmpty")}
                        </Text>
                      ) : (
                        <>
                          {visibleTrackerItems.map((item, idx) => {
                            const statusColor = item.blocked
                              ? theme.colors.statusSuccess
                              : theme.colors.statusWarning;
                            return (
                              <View
                                key={`tracker-${item.host}-${item.reasonCode}-${idx}`}
                                style={[
                                  styles.findingRow,
                                  {
                                    backgroundColor: theme.colors.surface0,
                                    borderColor: theme.colors.border,
                                  },
                                ]}
                              >
                                <View style={styles.findingTopRow}>
                                  <View style={styles.findingHostGroup}>
                                    <Text
                                      numberOfLines={1}
                                      style={{
                                        fontSize: fontSizeSm,
                                        fontWeight: "600",
                                        color: theme.colors.foreground,
                                        flexShrink: 1,
                                      }}
                                    >
                                      {item.host || item.url}
                                    </Text>
                                    <Chip
                                      label={
                                        item.blocked
                                          ? t("privacy.badgeBlocked")
                                          : t("privacy.badgeSuspicious")
                                      }
                                      color={statusColor}
                                      backgroundColor={theme.colors.surface1}
                                    />
                                  </View>
                                  <CopyUrlButton
                                    label={t("privacy.copy")}
                                    onPress={() => handleCopyUrl(item.url)}
                                    theme={theme}
                                  />
                                </View>
                                <Text
                                  style={{
                                    fontSize: fontSizeSm - 1,
                                    color: theme.colors.foregroundMuted,
                                  }}
                                >
                                  {getReasonLabel(t, item.reasonCode, item.blocked)}
                                </Text>
                                <Text
                                  selectable
                                  numberOfLines={1}
                                  style={[
                                    styles.urlPreview,
                                    { color: theme.colors.foregroundMuted },
                                  ]}
                                >
                                  {formatCompactUrlPreview(item.url)}
                                </Text>
                              </View>
                            );
                          })}

                          {trackerItems.length > SECTION_PREVIEW_LIMIT ? (
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => toggleShowAll("trackers")}
                              style={styles.showMoreBtn}
                            >
                              <Text
                                style={{
                                  fontSize: fontSizeSm - 1,
                                  fontWeight: "600",
                                  color: theme.colors.accent,
                                }}
                              >
                                {showAllSections.trackers
                                  ? t("privacy.showLess")
                                  : t("privacy.showAll", { count: trackerItems.length })}
                              </Text>
                            </Pressable>
                          ) : null}
                        </>
                      )}
                    </View>
                  ) : null}
                </View>

                {/* Section 2: External Images */}
                <View
                  style={[
                    styles.sectionCard,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => toggleSection("external")}
                    style={styles.sectionHeader}
                  >
                    <Icon
                      name={expandedSections.external ? "ChevronDown" : "ChevronRight"}
                      size={14}
                      color={theme.colors.foregroundMuted}
                    />
                    <Icon name="Image" size={14} color={externalIconColor} />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        fontSize: fontSizeSm,
                        fontWeight: "600",
                        color: theme.colors.foreground,
                      }}
                    >
                      {t("privacy.sectionExternalImages")}
                    </Text>
                    {externalStatusLabel ? (
                      <Chip
                        label={externalStatusLabel}
                        color={theme.colors.statusWarning}
                        backgroundColor={theme.colors.surface0}
                      />
                    ) : null}
                    <View
                      style={[
                        styles.countPill,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: "600",
                          color: externalCountColor,
                        }}
                      >
                        {externalCount}
                      </Text>
                    </View>
                  </Pressable>

                  {expandedSections.external ? (
                    <View style={[styles.sectionBody, { borderTopColor: theme.colors.border }]}>
                      {remoteImagesHidden && hasRemoteImages ? (
                        <View
                          style={[
                            styles.noticeBox,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                              borderLeftColor: theme.colors.statusSuccess,
                            },
                          ]}
                        >
                          <Icon name="ShieldCheck" size={14} color={theme.colors.statusSuccess} />
                          <Text
                            style={{
                              flex: 1,
                              fontSize: fontSizeSm - 1,
                              color: theme.colors.foreground,
                            }}
                          >
                            {remoteNoticeHostCount === 1
                              ? t("privacy.remoteImagesHiddenNoticeSingle")
                              : t("privacy.remoteImagesHiddenNotice", {
                                  count: remoteNoticeHostCount,
                                })}
                          </Text>
                          {onAllowImages ? (
                            <Pressable
                              accessibilityRole="button"
                              onPress={handleAllowImagesFromModal}
                              style={({ pressed }) => [
                                styles.inlineActionBtn,
                                {
                                  backgroundColor: theme.colors.accent,
                                  opacity: pressed ? 0.75 : 1,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  fontSize: fontSizeSm - 1,
                                  fontWeight: "600",
                                  color: theme.colors.accentForeground,
                                }}
                              >
                                {t("mail.loadImages")}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      ) : visualState.external.protectionState === "allowed" ? (
                        <View
                          style={[
                            styles.noticeBox,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                              borderLeftColor: theme.colors.statusWarning,
                            },
                          ]}
                        >
                          <Icon
                            name="AlertTriangle"
                            size={14}
                            color={theme.colors.statusWarning}
                          />
                          <Text
                            style={{
                              flex: 1,
                              fontSize: fontSizeSm - 1,
                              color: theme.colors.foregroundMuted,
                            }}
                          >
                            {t("privacy.externalImagesAllowedNotice")}
                          </Text>
                        </View>
                      ) : null}

                      {externalItems.length === 0 ? (
                        <Text
                          style={{
                            fontSize: fontSizeSm - 1,
                            color: theme.colors.foregroundMuted,
                          }}
                        >
                          {t("privacy.sectionEmpty")}
                        </Text>
                      ) : (
                        <>
                          {visibleExternalItems.map((item: ExternalImageFinding, idx) => (
                            <View
                              key={`ext-${item.host}-${idx}`}
                              style={[
                                styles.findingRow,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <View style={styles.findingTopRow}>
                                <View style={styles.findingHostGroup}>
                                  <Text
                                    numberOfLines={1}
                                    style={{
                                      fontSize: fontSizeSm,
                                      fontWeight: "600",
                                      color: theme.colors.foreground,
                                      flexShrink: 1,
                                    }}
                                  >
                                    {item.host || item.url}
                                  </Text>
                                  {item.sameSender ? (
                                    <Chip
                                      label={t("privacy.badgeSameSender")}
                                      color={theme.colors.statusSuccess}
                                      backgroundColor={theme.colors.surface1}
                                    />
                                  ) : null}
                                </View>
                                <CopyUrlButton
                                  label={t("privacy.copy")}
                                  onPress={() => handleCopyUrl(item.url)}
                                  theme={theme}
                                />
                              </View>
                              <Text
                                selectable
                                numberOfLines={2}
                                style={[
                                  styles.urlPreview,
                                  { color: theme.colors.foregroundMuted },
                                ]}
                              >
                                {formatCompactUrlPreview(item.url)}
                              </Text>
                            </View>
                          ))}

                          {externalItems.length > SECTION_PREVIEW_LIMIT ? (
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => toggleShowAll("external")}
                              style={styles.showMoreBtn}
                            >
                              <Text
                                style={{
                                  fontSize: fontSizeSm - 1,
                                  fontWeight: "600",
                                  color: theme.colors.accent,
                                }}
                              >
                                {showAllSections.external
                                  ? t("privacy.showLess")
                                  : t("privacy.showAll", { count: externalItems.length })}
                              </Text>
                            </Pressable>
                          ) : null}
                        </>
                      )}
                    </View>
                  ) : null}
                </View>

                {/* Section 3: Tracking Links */}
                <View
                  style={[
                    styles.sectionCard,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => toggleSection("links")}
                    style={styles.sectionHeader}
                  >
                    <Icon
                      name={expandedSections.links ? "ChevronDown" : "ChevronRight"}
                      size={14}
                      color={theme.colors.foregroundMuted}
                    />
                    <Icon name="Link2" size={14} color={linksIconColor} />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        fontSize: fontSizeSm,
                        fontWeight: "600",
                        color: theme.colors.foreground,
                      }}
                    >
                      {t("privacy.sectionTrackingLinks")}
                    </Text>
                    {linksStatusLabel ? (
                      <Chip
                        label={linksStatusLabel}
                        color={theme.colors.statusWarning}
                        backgroundColor={theme.colors.surface0}
                      />
                    ) : null}
                    <View
                      style={[
                        styles.countPill,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: "600",
                          color: linksCountColor,
                        }}
                      >
                        {linksCount}
                      </Text>
                    </View>
                  </Pressable>

                  {expandedSections.links ? (
                    <View style={[styles.sectionBody, { borderTopColor: theme.colors.border }]}>
                      {linkEntries.length === 0 ? (
                        <Text
                          style={{
                            fontSize: fontSizeSm - 1,
                            color: theme.colors.foregroundMuted,
                          }}
                        >
                          {t("privacy.sectionEmpty")}
                        </Text>
                      ) : (
                        <>
                          {visibleLinkEntries.map((entry, idx) => {
                            if (entry.kind === "cleaned") {
                              const { item } = entry;
                              return (
                                <View
                                  key={`cleaned-${item.host}-${idx}`}
                                  style={[
                                    styles.findingRow,
                                    {
                                      backgroundColor: theme.colors.surface0,
                                      borderColor: theme.colors.border,
                                    },
                                  ]}
                                >
                                  <View style={styles.findingTopRow}>
                                    <View style={styles.findingHostGroup}>
                                      <Text
                                        numberOfLines={1}
                                        style={{
                                          fontSize: fontSizeSm,
                                          fontWeight: "600",
                                          color: theme.colors.foreground,
                                          flexShrink: 1,
                                        }}
                                      >
                                        {item.host || item.cleanedUrl}
                                      </Text>
                                      <Chip
                                        label={t("privacy.badgeParamsStripped")}
                                        color={theme.colors.statusSuccess}
                                        backgroundColor={theme.colors.surface1}
                                      />
                                    </View>
                                    <CopyUrlButton
                                      label={t("privacy.copyCleaned")}
                                      onPress={() => handleCopyUrl(item.cleanedUrl, true)}
                                      theme={theme}
                                    />
                                  </View>
                                  {item.removedParams.length > 0 ? (
                                    <Text
                                      style={{
                                        fontSize: fontSizeSm - 1,
                                        color: theme.colors.foregroundMuted,
                                      }}
                                    >
                                      {t("privacy.removedParamsLabel", {
                                        params: item.removedParams.join(", "),
                                      })}
                                    </Text>
                                  ) : null}
                                  <Text
                                    selectable
                                    numberOfLines={2}
                                    style={[
                                      styles.urlPreview,
                                      { color: theme.colors.foregroundMuted },
                                    ]}
                                  >
                                    {formatCompactUrlPreview(item.cleanedUrl)}
                                  </Text>
                                </View>
                              );
                            }

                            const { item } = entry;
                            const paramsRemoved = blockTrackingLinks && item.source === "link";
                            const cleanedCopyTarget =
                              paramsRemoved && item.cleanedUrl ? item.cleanedUrl : null;
                            return (
                              <View
                                key={`trklink-${item.host}-${item.reasonCode}-${idx}`}
                                style={[
                                  styles.findingRow,
                                  {
                                    backgroundColor: theme.colors.surface0,
                                    borderColor: theme.colors.border,
                                  },
                                ]}
                              >
                                <View style={styles.findingTopRow}>
                                  <View style={styles.findingHostGroup}>
                                    <Text
                                      numberOfLines={1}
                                      style={{
                                        fontSize: fontSizeSm,
                                        fontWeight: "600",
                                        color: theme.colors.foreground,
                                        flexShrink: 1,
                                      }}
                                    >
                                      {item.host || item.url}
                                    </Text>
                                    {item.isRedirect ? (
                                      <Chip
                                        label={t("privacy.badgeRedirect")}
                                        color={theme.colors.statusWarning}
                                        backgroundColor={theme.colors.surface1}
                                      />
                                    ) : null}
                                  </View>
                                  <CopyUrlButton
                                    label={
                                      cleanedCopyTarget
                                        ? t("privacy.copyCleaned")
                                        : t("privacy.copy")
                                    }
                                    onPress={() =>
                                      cleanedCopyTarget
                                        ? handleCopyUrl(cleanedCopyTarget, true)
                                        : handleCopyUrl(item.url)
                                    }
                                    theme={theme}
                                  />
                                </View>
                                <Text
                                  style={{
                                    fontSize: fontSizeSm - 1,
                                    color: theme.colors.foregroundMuted,
                                  }}
                                >
                                  {getReasonLabel(t, item.reasonCode, false)}
                                </Text>
                                {item.removedParams && item.removedParams.length > 0 ? (
                                  <Text
                                    style={{
                                      fontSize: fontSizeSm - 1,
                                      color: theme.colors.foregroundMuted,
                                    }}
                                  >
                                    {t(
                                      paramsRemoved
                                        ? "privacy.removedParamsLabel"
                                        : "privacy.detectedParamsLabel",
                                      {
                                        params: item.removedParams.join(", "),
                                      },
                                    )}
                                  </Text>
                                ) : null}
                                <Text
                                  selectable
                                  numberOfLines={1}
                                  style={[
                                    styles.urlPreview,
                                    { color: theme.colors.foregroundMuted },
                                  ]}
                                >
                                  {formatCompactUrlPreview(cleanedCopyTarget ?? item.url)}
                                </Text>
                              </View>
                            );
                          })}

                          {linkEntries.length > SECTION_PREVIEW_LIMIT ? (
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => toggleShowAll("links")}
                              style={styles.showMoreBtn}
                            >
                              <Text
                                style={{
                                  fontSize: fontSizeSm - 1,
                                  fontWeight: "600",
                                  color: theme.colors.accent,
                                }}
                              >
                                {showAllSections.links
                                  ? t("privacy.showLess")
                                  : t("privacy.showAll", { count: linkEntries.length })}
                              </Text>
                            </Pressable>
                          ) : null}
                        </>
                      )}
                    </View>
                  ) : null}
                </View>
              </View>
            )}
          </>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

export interface OutgoingLinkConfirmModalProps {
  inspection: OutgoingLinkInspection | null;
  onCancel: () => void;
  onConfirmOpen: (url: string) => void;
  theme: PluginHostProps["theme"];
  compact: boolean;
}

export function OutgoingLinkConfirmModal({
  inspection,
  onCancel,
  onConfirmOpen,
  theme,
  compact,
}: OutgoingLinkConfirmModalProps) {
  const { t } = useEmailTranslation();
  const toast = useToast();

  const open = Boolean(inspection);
  const isHighRisk = inspection?.risk === "high";
  const riskColor = isHighRisk ? theme.colors.statusDanger : theme.colors.statusWarning;
  const title = isHighRisk
    ? t("privacy.linkWarningTitleHigh")
    : t("privacy.linkWarningTitleCaution");
  const iconName = isHighRisk ? "ShieldAlert" : "AlertTriangle";

  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const fontSizeBase = theme.fontSize?.base ?? 14;
  const fontSizeLg = theme.fontSize?.lg ?? 16;

  const showMismatchCard = Boolean(
    inspection?.displayedHost && inspection.reasons.includes("display_domain_mismatch"),
  );

  const handleCopyUrl = useCallback(() => {
    if (!inspection) return;
    void copyText(inspection.cleanedUrl)
      .then(() => {
        toast.show(t("privacy.urlCopied"), { variant: "success" });
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : String(err));
      });
  }, [inspection, t, toast]);

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title={title}
      icon={<Icon name={iconName} size={16} color={riskColor} />}
    >
      <Modal.Content contentContainerStyle={{ padding: compact ? 14 : 18, gap: 12 }}>
        {inspection ? (
          <>
            {/* Prominent Destination Domain highlight card */}
            <View
              style={[
                styles.domainCard,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  borderLeftColor: riskColor,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: fontSizeSm - 1,
                  fontWeight: "600",
                  color: theme.colors.foregroundMuted,
                }}
              >
                {t("privacy.linkDestinationDomain")}
              </Text>
              <Text
                selectable
                style={{
                  fontSize: fontSizeLg,
                  fontWeight: "700",
                  color: riskColor,
                  fontFamily: MONO_FONT,
                }}
              >
                {inspection.targetHost || inspection.cleanedUrl}
              </Text>
            </View>

            {/* Explicit display vs actual domain comparison card */}
            {showMismatchCard && inspection.displayedHost ? (
              <View
                style={[
                  styles.compareCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.compareRow}>
                  <Text
                    style={{
                      fontSize: fontSizeSm - 1,
                      color: theme.colors.foregroundMuted,
                      minWidth: 100,
                    }}
                  >
                    {t("privacy.linkShownInEmail")}
                  </Text>
                  <Text
                    selectable
                    style={{
                      flex: 1,
                      fontSize: fontSizeSm,
                      fontWeight: "600",
                      color: theme.colors.foreground,
                      fontFamily: MONO_FONT,
                    }}
                  >
                    {inspection.displayedHost}
                  </Text>
                </View>
                <View style={[styles.compareDivider, { backgroundColor: theme.colors.border }]} />
                <View style={styles.compareRow}>
                  <Text
                    style={{
                      fontSize: fontSizeSm - 1,
                      color: theme.colors.foregroundMuted,
                      minWidth: 100,
                    }}
                  >
                    {t("privacy.linkActuallyOpens")}
                  </Text>
                  <Text
                    selectable
                    style={{
                      flex: 1,
                      fontSize: fontSizeSm,
                      fontWeight: "700",
                      color: riskColor,
                      fontFamily: MONO_FONT,
                    }}
                  >
                    {inspection.targetHost}
                  </Text>
                </View>
              </View>
            ) : null}

            {/* Reasons list */}
            {inspection.reasons.length > 0 ? (
              <View style={styles.reasonsWrap}>
                <Text
                  style={{
                    fontSize: fontSizeSm,
                    fontWeight: "600",
                    color: theme.colors.foreground,
                  }}
                >
                  {t("privacy.linkReasonsHeading")}
                </Text>
                {inspection.reasons.map((reason) => (
                  <View key={reason} style={styles.reasonBulletRow}>
                    <View style={[styles.reasonDot, { backgroundColor: riskColor }]} />
                    <Text
                      style={{
                        flex: 1,
                        fontSize: fontSizeSm,
                        lineHeight: Math.round(fontSizeSm * 1.45),
                        color: theme.colors.foreground,
                      }}
                    >
                      {getLinkWarningReasonLabel(t, reason)}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {/* Full selectable URL box */}
            <View style={styles.urlBoxWrap}>
              <Text
                style={{
                  fontSize: fontSizeSm - 1,
                  fontWeight: "600",
                  color: theme.colors.foregroundMuted,
                }}
              >
                {t("privacy.linkFullUrlLabel")}
              </Text>
              <View
                style={[
                  styles.fullUrlBox,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text
                  selectable
                  style={{
                    fontSize: fontSizeSm - 1,
                    lineHeight: Math.round((fontSizeSm - 1) * 1.5),
                    color: theme.colors.foreground,
                    fontFamily: MONO_FONT,
                  }}
                >
                  {inspection.cleanedUrl}
                </Text>
              </View>
              {inspection.strippedParams.length > 0 ? (
                <Text
                  style={{
                    fontSize: fontSizeSm - 1,
                    color: theme.colors.foregroundMuted,
                  }}
                >
                  {inspection.strippedParams.length === 1
                    ? t("privacy.linkStrippedParamsSingle")
                    : t("privacy.linkStrippedParams", {
                        count: inspection.strippedParams.length,
                      })}
                </Text>
              ) : null}
            </View>

            {/* Footer actions */}
            <View style={[styles.footerRow, { borderTopColor: theme.colors.border }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("privacy.linkDontOpen")}
                onPress={onCancel}
                style={({ pressed }) => [
                  styles.footerPrimaryBtn,
                  {
                    backgroundColor: theme.colors.accent,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: fontSizeBase - 1,
                    fontWeight: "600",
                    color: theme.colors.accentForeground,
                  }}
                >
                  {t("privacy.linkDontOpen")}
                </Text>
              </Pressable>

              <View style={styles.footerSecondaryGroup}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("privacy.linkCopyUrl")}
                  onPress={handleCopyUrl}
                  style={({ pressed }) => [
                    styles.footerSecondaryBtn,
                    {
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
                  <Text
                    style={{
                      fontSize: fontSizeSm,
                      fontWeight: "500",
                      color: theme.colors.foreground,
                    }}
                  >
                    {t("privacy.linkCopyUrl")}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("privacy.linkOpenAnyway")}
                  onPress={() => onConfirmOpen(inspection.cleanedUrl)}
                  style={({ pressed }) => [
                    styles.footerSecondaryBtn,
                    {
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: riskColor,
                    },
                  ]}
                >
                  <Icon name="ExternalLink" size={13} color={riskColor} />
                  <Text
                    style={{
                      fontSize: fontSizeSm,
                      fontWeight: "600",
                      color: riskColor,
                    }}
                  >
                    {t("privacy.linkOpenAnyway")}
                  </Text>
                </Pressable>
              </View>
            </View>
          </>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  statGrid: {
    flexDirection: "row",
    gap: 8,
  },
  statCard: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 6,
    borderWidth: 1,
    gap: 2,
  },
  statValueRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  noticeBox: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 5,
    borderWidth: 1,
    borderLeftWidth: 3,
  },
  inlineActionBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 4,
  },
  emptyStateCard: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 18,
    paddingVertical: 24,
    borderRadius: 6,
    borderWidth: 1,
    gap: 8,
  },
  sectionsWrap: {
    gap: 10,
  },
  sectionCard: {
    borderRadius: 6,
    borderWidth: 1,
    overflow: "hidden",
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  countPill: {
    minWidth: 24,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  sectionBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 8,
  },
  findingRow: {
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  findingTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  findingHostGroup: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 5,
  },
  chip: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: {
    fontSize: 10,
    fontWeight: "600",
  },
  copyBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  copyBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  urlPreview: {
    fontSize: 11,
    fontFamily: MONO_FONT,
  },
  showMoreBtn: {
    alignSelf: "flex-start",
    paddingVertical: 4,
    paddingHorizontal: 2,
  },
  domainCard: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 6,
    borderWidth: 1,
    borderLeftWidth: 3,
    gap: 4,
  },
  compareCard: {
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  compareRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  compareDivider: {
    height: StyleSheet.hairlineWidth,
  },
  reasonsWrap: {
    gap: 6,
  },
  reasonBulletRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingLeft: 2,
  },
  reasonDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginTop: 6,
  },
  urlBoxWrap: {
    gap: 5,
  },
  fullUrlBox: {
    borderRadius: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  footerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 12,
    marginTop: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerSecondaryGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  footerPrimaryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  footerSecondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 5,
    borderWidth: 1,
  },
});
