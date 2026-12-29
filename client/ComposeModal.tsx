import { type PluginHostProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  saveDraftRpc,
  sendEmailRpc,
  type AccountPublic,
  type AttachmentMeta,
} from "../shared/contracts";
import {
  formatAccountEmailLabel,
  formatFileSize,
  isValidCustomFromAddress,
  parseRecipientInput,
  resolveComposePrefixForAccount,
  splitEmailAddress,
  stripMatchingDomainFromPrefix,
} from "../shared/format";
import { classifyMailError, extractEmailDomain } from "../shared/presets";
import { useEmailTranslation } from "./i18n";
import { canPickFiles, pickAttachmentFiles, type PickedAttachmentFile } from "./web";

export interface ComposeSeed {
  mode: "new" | "reply" | "replyAll" | "forward" | "draft";
  accountId?: string;
  fromAddress?: string;
  draftId?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  text?: string;
  inReplyTo?: string;
  references?: string[];
  existingAttachments?: AttachmentMeta[];
}

interface ComposeModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accounts: readonly AccountPublic[];
  seed: ComposeSeed | null;
  theme: PluginHostProps["theme"];
  compact: boolean;
  onDone: () => void;
}

export function ComposeModal({
  open,
  onOpenChange,
  accounts,
  seed,
  theme,
  compact,
  onDone,
}: ComposeModalProps) {
  const { t } = useEmailTranslation();
  const toast = useToast();
  const sendEmail = useRpc(sendEmailRpc);
  const saveDraft = useRpc(saveDraftRpc);

  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;

  const [accountId, setAccountId] = useState("");
  const [fromPrefix, setFromPrefix] = useState("");
  const prefixByAccountRef = useRef<Record<string, string>>({});
  const [toText, setToText] = useState("");
  const [ccText, setCcText] = useState("");
  const [bccText, setBccText] = useState("");
  const [showCcBcc, setShowCcBcc] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [existingAttachments, setExistingAttachments] = useState<AttachmentMeta[]>([]);
  const [attachments, setAttachments] = useState<PickedAttachmentFile[]>([]);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setErrorText(null);
    const currentAccounts = accountsRef.current;
    const defaultAccountId =
      seed?.accountId && currentAccounts.some((a) => a.id === seed.accountId)
        ? seed.accountId
        : currentAccounts[0]?.id ?? "";
    const defaultAccount = currentAccounts.find((a) => a.id === defaultAccountId);
    const defaultAccountParts = defaultAccount ? splitEmailAddress(defaultAccount.email) : null;
    const seedFromParts = seed?.fromAddress ? splitEmailAddress(seed.fromAddress) : null;
    const seedMatchesDomain = Boolean(
      seedFromParts &&
        defaultAccountParts &&
        seedFromParts.domain === defaultAccountParts.domain &&
        seedFromParts.localPart,
    );
    const initialPrefix = seedMatchesDomain
      ? seedFromParts!.localPart
      : (defaultAccountParts?.localPart ?? "");
    prefixByAccountRef.current =
      defaultAccount?.allowCustomFromPrefix && defaultAccountId
        ? { [defaultAccountId]: initialPrefix }
        : {};
    setAccountId(defaultAccountId);
    setFromPrefix(initialPrefix);
    setToText(seed?.to ?? "");
    setCcText(seed?.cc ?? "");
    setBccText(seed?.bcc ?? "");
    setShowCcBcc(Boolean(seed?.cc || seed?.bcc));
    setSubject(seed?.subject ?? "");
    setBody(seed?.text ?? "");
    setExistingAttachments(seed?.existingAttachments ?? []);
    setAttachments([]);
  }, [open, seed]);

  useEffect(() => {
    if (!open || accounts.length === 0) return;
    if (!accountId || !accounts.some((a) => a.id === accountId)) {
      const fallbackAcc = accounts[0];
      const fallbackPrefix = resolveComposePrefixForAccount(
        fallbackAcc,
        prefixByAccountRef.current,
      );
      setAccountId(fallbackAcc.id);
      setFromPrefix(fallbackPrefix);
    }
  }, [open, accounts, accountId]);

  const currentAccount = accounts.find((a) => a.id === accountId) ?? accounts[0];
  const effectiveAccountId = currentAccount?.id ?? "";
  const currentDomain = currentAccount ? extractEmailDomain(currentAccount.email) : "";
  const canCustomizePrefix = Boolean(currentAccount?.allowCustomFromPrefix && currentDomain);
  const trimmedPrefix = fromPrefix.trim();
  const isPrefixInvalid = Boolean(
    canCustomizePrefix &&
      trimmedPrefix.length > 0 &&
      !isValidCustomFromAddress(`${trimmedPrefix}@${currentDomain}`, currentDomain),
  );

  const handleSelectAccount = (acc: AccountPublic) => {
    if (isBusy) return;
    if (currentAccount?.allowCustomFromPrefix) {
      prefixByAccountRef.current[currentAccount.id] = fromPrefix;
    }
    setAccountId(acc.id);
    setErrorText(null);
    setFromPrefix(resolveComposePrefixForAccount(acc, prefixByAccountRef.current));
  };

  const resolveSubmitFromAddress = (requirePrefix: boolean): string | undefined => {
    if (!canCustomizePrefix) return undefined;
    const prefix = fromPrefix.trim();
    if (!prefix) {
      if (requirePrefix) {
        throw new Error(t("compose.missingFromPrefix"));
      }
      return undefined;
    }
    const candidate = `${prefix}@${currentDomain}`;
    if (!isValidCustomFromAddress(candidate, currentDomain)) {
      throw new Error(t("compose.invalidFromPrefix"));
    }
    return candidate;
  };

  const sendMutation = useMutation({
    mutationFn: async () => {
      const fromAddress = resolveSubmitFromAddress(true);
      const to = parseRecipientInput(toText);
      if (to.length === 0) {
        throw new Error(t("compose.missingRecipient"));
      }
      const cc = parseRecipientInput(ccText);
      const bcc = parseRecipientInput(bccText);
      return sendEmail({
        accountId: effectiveAccountId,
        fromAddress,
        to,
        cc: cc.length > 0 ? cc : undefined,
        bcc: bcc.length > 0 ? bcc : undefined,
        subject: subject.trim(),
        text: body,
        inReplyTo: seed?.inReplyTo,
        references: seed?.references,
        draftId: seed?.draftId,
        draftAccountId: seed?.draftId ? seed.accountId : undefined,
        draftAttachmentIds:
          existingAttachments.length > 0 ? existingAttachments.map((a) => a.id) : undefined,
        attachments:
          attachments.length > 0
            ? attachments.map((att) => ({
                filename: att.filename,
                contentType: att.contentType,
                contentBase64: att.contentBase64,
              }))
            : undefined,
      });
    },
    onSuccess: () => {
      toast.show(t("compose.sentToast"), { variant: "success" });
      onDone();
      onOpenChange(false);
    },
    onError: (err) => {
      const raw = err instanceof Error ? err.message : String(err);
      if (classifyMailError(raw, currentAccount?.presetId) === "sender_rejected") {
        setErrorText(`${t("compose.errSenderRejected")} (${raw})`);
      } else {
        setErrorText(raw);
      }
    },
  });

  const draftMutation = useMutation({
    mutationFn: async () => {
      const fromAddress = resolveSubmitFromAddress(false);
      return saveDraft({
        id: seed?.draftId,
        accountId: effectiveAccountId,
        previousAccountId: seed?.draftId ? seed.accountId : undefined,
        fromAddress,
        to: parseRecipientInput(toText),
        cc: parseRecipientInput(ccText),
        bcc: parseRecipientInput(bccText),
        subject: subject.trim(),
        text: body,
        inReplyTo: seed?.inReplyTo,
        references: seed?.references,
        keepAttachmentIds: existingAttachments.map((a) => a.id),
        attachments:
          attachments.length > 0
            ? attachments.map((att) => ({
                filename: att.filename,
                contentType: att.contentType,
                contentBase64: att.contentBase64,
              }))
            : undefined,
      });
    },
    onSuccess: () => {
      toast.show(t("compose.draftSavedToast"), { variant: "info" });
      onDone();
      onOpenChange(false);
    },
    onError: (err) => {
      setErrorText(err instanceof Error ? err.message : String(err));
    },
  });

  const isBusy = sendMutation.isPending || draftMutation.isPending;

  const handlePickFiles = async () => {
    if (isBusy) return;
    const picked = await pickAttachmentFiles({
      maxBytes: 15 * 1024 * 1024,
      onSkipped: (names) =>
        toast.show(`${t("compose.fileTooLarge")}: ${names.join(", ")}`, { variant: "warning" }),
    });
    if (picked.length > 0) {
      setAttachments((prev) => [...prev, ...picked]);
    }
  };

  const title =
    seed?.mode === "reply" || seed?.mode === "replyAll"
      ? t("compose.replyTitle")
      : seed?.mode === "forward"
        ? t("compose.forwardTitle")
        : seed?.mode === "draft"
          ? t("compose.draftTitle")
          : t("compose.newTitle");

  const fontSizeBase = theme.fontSize?.base ?? 14;
  const fontSizeSm = theme.fontSize?.sm ?? 12;
  const totalAttachments = existingAttachments.length + attachments.length;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      icon={<Icon name="SquarePen" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content contentContainerStyle={{ padding: compact ? 12 : 16, gap: 10 }}>
        {/* Thunderbird Top Composition Toolbar */}
        <View
          style={[
            styles.composeToolbar,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <View style={styles.toolbarLeft}>
            <Pressable
              accessibilityRole="button"
              disabled={!effectiveAccountId || isBusy}
              onPress={() => {
                if (!effectiveAccountId || isBusy) return;
                sendMutation.mutate();
              }}
              style={[
                styles.sendBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: !effectiveAccountId || isBusy ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="Send" size={13} color={theme.colors.accentForeground} />
              <Text
                style={{
                  fontSize: fontSizeSm,
                  fontWeight: "600",
                  color: theme.colors.accentForeground,
                }}
              >
                {sendMutation.isPending ? t("compose.sending") : t("compose.send")}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={!effectiveAccountId || isBusy}
              onPress={() => {
                if (!effectiveAccountId || isBusy) return;
                draftMutation.mutate();
              }}
              style={[
                styles.toolBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: !effectiveAccountId || isBusy ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="FileEdit" size={13} color={theme.colors.foregroundMuted} />
              <Text style={{ fontSize: fontSizeSm, fontWeight: "500", color: theme.colors.foreground }}>
                {t("compose.saveDraft")}
              </Text>
            </Pressable>

            {canPickFiles() && (
              <Pressable
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void handlePickFiles()}
                style={[
                  styles.toolBtn,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    opacity: isBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="Paperclip" size={13} color={theme.colors.foregroundMuted} />
                <Text
                  style={{ fontSize: fontSizeSm, fontWeight: "500", color: theme.colors.foreground }}
                >
                  {t("compose.attach")}
                </Text>
              </Pressable>
            )}
          </View>

          {totalAttachments > 0 && (
            <View
              style={[
                styles.attCountBadge,
                { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Paperclip" size={11} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
                {totalAttachments}
              </Text>
            </View>
          )}
        </View>

        {/* Thunderbird Structured Addressing Grid */}
        <View
          style={[
            styles.headerGrid,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          {/* From row (hidden when there is only one standard account) */}
          {(accounts.length > 1 || canCustomizePrefix) && (
            <>
              <View style={[styles.lineRow, styles.fromRowAlign]}>
                <Text
                  style={[
                    styles.lineLabel,
                    styles.fromLabelOffset,
                    { color: theme.colors.foregroundMuted, fontSize: fontSizeSm },
                  ]}
                >
                  {t("compose.fromLabel")}
                </Text>
                <View style={styles.fromColumn}>
                  {accounts.length > 1 ? (
                    <View style={styles.accountRow}>
                      {accounts.map((acc) => {
                        const selected = acc.id === effectiveAccountId;
                        return (
                          <Pressable
                            key={acc.id}
                            accessibilityRole="button"
                            disabled={isBusy}
                            onPress={() => handleSelectAccount(acc)}
                            style={[
                              styles.accountTab,
                              {
                                backgroundColor: selected
                                  ? theme.colors.surface0
                                  : "transparent",
                                borderColor: selected
                                  ? theme.colors.accent
                                  : theme.colors.border,
                                opacity: isBusy ? 0.5 : 1,
                              },
                            ]}
                          >
                            <View style={[styles.dot, { backgroundColor: acc.color }]} />
                            <Text
                              numberOfLines={1}
                              style={{
                                fontSize: fontSizeSm - 1,
                                fontWeight: selected ? "600" : "400",
                                color: theme.colors.foreground,
                              }}
                            >
                              {formatAccountEmailLabel(acc.email)}
                            </Text>
                            {acc.receiveProtocol === "none" && (
                              <Text
                                style={{
                                  fontSize: 9,
                                  fontWeight: "700",
                                  color: theme.colors.foregroundMuted,
                                }}
                              >
                                {t("account.smtpOnlyTag")}
                              </Text>
                            )}
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}

                  {canCustomizePrefix && (
                    <View style={styles.prefixEditorWrap}>
                      <View
                        style={[
                          styles.prefixInputBox,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: isPrefixInvalid
                              ? theme.colors.statusDanger
                              : theme.colors.border,
                          },
                        ]}
                      >
                        {accounts.length === 1 && currentAccount && (
                          <View style={[styles.dot, { backgroundColor: currentAccount.color }]} />
                        )}
                        <TextInput
                          value={fromPrefix}
                          onChangeText={(val) => {
                            const nextPrefix = stripMatchingDomainFromPrefix(val, currentDomain);
                            if (effectiveAccountId && canCustomizePrefix) {
                              prefixByAccountRef.current[effectiveAccountId] = nextPrefix;
                            }
                            setFromPrefix(nextPrefix);
                            setErrorText(null);
                          }}
                          placeholder={t("compose.fromPrefixPlaceholder")}
                          placeholderTextColor={theme.colors.foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          editable={!isBusy}
                          style={[
                            styles.prefixInput,
                            { color: theme.colors.foreground, fontSize: fontSizeSm + 1 },
                          ]}
                        />
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: fontSizeSm,
                            fontWeight: "600",
                            color: theme.colors.foregroundMuted,
                          }}
                        >
                          @{currentDomain}
                        </Text>
                      </View>

                      {currentAccount?.recentFromPrefixes &&
                        currentAccount.recentFromPrefixes.length > 0 && (
                          <View style={styles.recentPrefixRow}>
                            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                              {t("compose.recentPrefixes")}:
                            </Text>
                            {currentAccount.recentFromPrefixes.slice(0, 6).map((prefix) => {
                              const active = fromPrefix.trim().toLowerCase() === prefix.toLowerCase();
                              return (
                                <Pressable
                                  key={prefix}
                                  accessibilityRole="button"
                                  disabled={isBusy}
                                  onPress={() => {
                                    if (isBusy) return;
                                    if (effectiveAccountId) {
                                      prefixByAccountRef.current[effectiveAccountId] = prefix;
                                    }
                                    setFromPrefix(prefix);
                                    setErrorText(null);
                                  }}
                                  style={[
                                    styles.recentChip,
                                    {
                                      backgroundColor: active
                                        ? theme.colors.surface2
                                        : theme.colors.surface0,
                                      borderColor: active
                                        ? theme.colors.accent
                                        : theme.colors.border,
                                    },
                                  ]}
                                >
                                  <Text
                                    style={{
                                      fontSize: 11,
                                      fontWeight: active ? "600" : "400",
                                      color: theme.colors.foreground,
                                    }}
                                  >
                                    {prefix}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        )}
                    </View>
                  )}
                </View>
              </View>
              <View style={[styles.hairline, { backgroundColor: theme.colors.border }]} />
            </>
          )}

          {/* To row */}
          <View style={styles.lineRow}>
            <Text
              style={[
                styles.lineLabel,
                { color: theme.colors.foregroundMuted, fontSize: fontSizeSm },
              ]}
            >
              {t("mail.to")}
            </Text>
            <TextInput
              value={toText}
              onChangeText={(v) => {
                setToText(v);
                setErrorText(null);
              }}
              placeholder={t("compose.toPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              style={[styles.lineInput, { color: theme.colors.foreground, fontSize: fontSizeSm + 1 }]}
            />
            {!showCcBcc && (
              <Pressable
                accessibilityRole="button"
                onPress={() => setShowCcBcc(true)}
                style={[
                  styles.inlineToggleBtn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, fontWeight: "500" }}>
                  {t("compose.ccBccToggle")}
                </Text>
              </Pressable>
            )}
          </View>

          {showCcBcc && (
            <>
              <View style={[styles.hairline, { backgroundColor: theme.colors.border }]} />
              <View style={styles.lineRow}>
                <Text
                  style={[
                    styles.lineLabel,
                    { color: theme.colors.foregroundMuted, fontSize: fontSizeSm },
                  ]}
                >
                  {t("mail.cc")}
                </Text>
                <TextInput
                  value={ccText}
                  onChangeText={setCcText}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  style={[
                    styles.lineInput,
                    { color: theme.colors.foreground, fontSize: fontSizeSm + 1 },
                  ]}
                />
              </View>
              <View style={[styles.hairline, { backgroundColor: theme.colors.border }]} />
              <View style={styles.lineRow}>
                <Text
                  style={[
                    styles.lineLabel,
                    { color: theme.colors.foregroundMuted, fontSize: fontSizeSm },
                  ]}
                >
                  {t("mail.bcc")}
                </Text>
                <TextInput
                  value={bccText}
                  onChangeText={setBccText}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  style={[
                    styles.lineInput,
                    { color: theme.colors.foreground, fontSize: fontSizeSm + 1 },
                  ]}
                />
              </View>
            </>
          )}

          <View style={[styles.hairline, { backgroundColor: theme.colors.border }]} />

          {/* Subject row */}
          <View style={styles.lineRow}>
            <Text
              style={[
                styles.lineLabel,
                { color: theme.colors.foregroundMuted, fontSize: fontSizeSm },
              ]}
            >
              {t("mail.subject")}
            </Text>
            <TextInput
              value={subject}
              onChangeText={setSubject}
              placeholder={t("compose.subjectPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.lineInput,
                { color: theme.colors.foreground, fontSize: fontSizeBase, fontWeight: "600" },
              ]}
            />
          </View>
        </View>

        {errorText ? (
          <View
            style={[
              styles.errorBanner,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusDanger },
            ]}
          >
            <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
            <Text style={{ color: theme.colors.statusDanger, fontSize: fontSizeSm, flex: 1 }}>
              {errorText}
            </Text>
          </View>
        ) : null}

        {/* Body editor */}
        <View
          style={[
            styles.bodyFrame,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <TextInput
            value={body}
            onChangeText={setBody}
            placeholder={t("compose.bodyPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            textAlignVertical="top"
            style={[
              styles.bodyInput,
              { color: theme.colors.foreground, fontSize: fontSizeBase },
            ]}
          />
        </View>

        {/* Bottom Attachment Pane */}
        {totalAttachments > 0 && (
          <View
            style={[
              styles.attPane,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.attRow}>
              {existingAttachments.map((att) => (
                <View
                  key={`existing-${att.id}`}
                  style={[
                    styles.attTile,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Icon name="Paperclip" size={12} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: fontSizeSm, color: theme.colors.foreground, maxWidth: 160 }}
                  >
                    {att.filename}
                  </Text>
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {formatFileSize(att.size)}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={isBusy}
                    onPress={() => {
                      if (isBusy) return;
                      setExistingAttachments((prev) => prev.filter((item) => item.id !== att.id));
                    }}
                    style={{ opacity: isBusy ? 0.5 : 1 }}
                  >
                    <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
                  </Pressable>
                </View>
              ))}
              {attachments.map((att, index) => (
                <View
                  key={`${att.filename}-${index}`}
                  style={[
                    styles.attTile,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Icon name="Paperclip" size={12} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: fontSizeSm, color: theme.colors.foreground, maxWidth: 160 }}
                  >
                    {att.filename}
                  </Text>
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {formatFileSize(att.size)}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={isBusy}
                    onPress={() => {
                      if (isBusy) return;
                      setAttachments((prev) => prev.filter((_, i) => i !== index));
                    }}
                    style={{ opacity: isBusy ? 0.5 : 1 }}
                  >
                    <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
                  </Pressable>
                </View>
              ))}
            </View>
          </View>
        )}
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  composeToolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 5,
    borderWidth: 1,
    gap: 8,
  },
  toolbarLeft: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  sendBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 28,
    paddingHorizontal: 12,
    borderRadius: 4,
  },
  toolBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 4,
    borderWidth: 1,
  },
  attCountBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 4,
    borderWidth: 1,
  },
  headerGrid: {
    borderRadius: 5,
    borderWidth: 1,
    overflow: "hidden",
  },
  lineRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 7,
    gap: 10,
  },
  lineLabel: {
    width: 54,
    textAlign: "right",
    fontWeight: "600",
  },
  lineInput: {
    flex: 1,
    paddingVertical: 1,
  },
  inlineToggleBtn: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 4,
    borderWidth: 1,
  },
  accountRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
  },
  fromRowAlign: {
    alignItems: "flex-start",
  },
  fromLabelOffset: {
    paddingTop: 4,
  },
  fromColumn: {
    flex: 1,
    gap: 6,
  },
  prefixEditorWrap: {
    gap: 5,
  },
  prefixInputBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
    borderWidth: 1,
  },
  prefixInput: {
    flex: 1,
    minWidth: 72,
    paddingVertical: 1,
  },
  recentPrefixRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  recentChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 3,
    borderWidth: 1,
  },
  accountTab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 4,
    borderWidth: 1,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 2,
  },
  hairline: {
    height: StyleSheet.hairlineWidth,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 5,
    borderWidth: 1,
  },
  bodyFrame: {
    borderRadius: 5,
    borderWidth: 1,
    overflow: "hidden",
  },
  bodyInput: {
    minHeight: 220,
    padding: 12,
    lineHeight: 21,
  },
  attPane: {
    borderRadius: 5,
    borderWidth: 1,
    padding: 8,
  },
  attRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  attTile: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 4,
    borderWidth: 1,
  },
});
