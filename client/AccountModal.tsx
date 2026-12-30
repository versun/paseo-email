import { type PluginHostProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  deleteAccountRpc,
  listAccountMailboxesRpc,
  saveAccountRpc,
  testAccountRpc,
  type AccountPublic,
  type RemoteMailboxInfo,
  type SubscribedMailbox,
} from "../shared/contracts";
import {
  isValidEmailDomain,
  isValidEmailLocalPart,
  normalizeAccountEmailInput,
  splitEmailAddress,
} from "../shared/format";
import {
  defaultPortFor,
  detectConfigForEmail,
  findPresetById,
  guessCustomConfigForEmail,
  PROVIDER_PRESETS,
  resolveConfigFromPreset,
  type FriendlyErrorCode,
  type ReceiveProtocol,
  type SecurityMode,
} from "../shared/presets";
import {
  classifyTestFailureTarget,
  isPublicProviderSmtpHost,
  resolveProtocolSwitch,
  resolveSmtpConfigForNone,
  type ProtocolSwitchPreNoneState,
} from "./accountForm";
import { useEmailTranslation } from "./i18n";

interface AccountModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingAccount: AccountPublic | null;
  theme: PluginHostProps["theme"];
  compact: boolean;
  onSaved: (account: AccountPublic) => void;
  onDeleted: (accountId: string) => void;
}

const FEATURED_PRESET_IDS = [
  "qq",
  "163",
  "126",
  "gmail",
  "outlook",
  "icloud",
  "aliyun",
  "exmail",
  "fastmail",
] as const;

export function AccountModal({
  open,
  onOpenChange,
  editingAccount,
  theme,
  compact,
  onSaved,
  onDeleted,
}: AccountModalProps) {
  const { t } = useEmailTranslation();
  const toast = useToast();
  const testAccount = useRpc(testAccountRpc);
  const saveAccount = useRpc(saveAccountRpc);
  const deleteAccount = useRpc(deleteAccountRpc);
  const listAccountMailboxes = useRpc(listAccountMailboxesRpc);

  const [presetId, setPresetId] = useState<string>("qq");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [receiveUsername, setReceiveUsername] = useState("");
  const [smtpUsername, setSmtpUsername] = useState("");
  const [receiveProtocol, setReceiveProtocol] = useState<ReceiveProtocol>("imap");
  const [receiveHost, setReceiveHost] = useState("imap.qq.com");
  const [receivePort, setReceivePort] = useState("993");
  const [receiveSecurity, setReceiveSecurity] = useState<SecurityMode>("tls");
  const [smtpHost, setSmtpHost] = useState("smtp.qq.com");
  const [smtpPort, setSmtpPort] = useState("465");
  const [smtpSecurity, setSmtpSecurity] = useState<SecurityMode>("tls");
  const [allowCustomFromPrefix, setAllowCustomFromPrefix] = useState(false);
  const [subscribedMailboxes, setSubscribedMailboxes] = useState<SubscribedMailbox[]>([]);
  const [remoteMailboxes, setRemoteMailboxes] = useState<RemoteMailboxInfo[] | null>(null);
  const [remoteMailboxesError, setRemoteMailboxesError] = useState<string | null>(null);
  const [remoteMailboxesLoading, setRemoteMailboxesLoading] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showRemoteFolders, setShowRemoteFolders] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [testStatus, setTestStatus] = useState<{ receiveOk: boolean; smtpOk: boolean } | null>(
    null,
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const receiveHostDirtyRef = useRef(false);
  const smtpHostDirtyRef = useRef(false);
  const preNoneStateRef = useRef<ProtocolSwitchPreNoneState | null>(null);
  const mailboxReqSeqRef = useRef(0);

  const clearFeedback = () => {
    setErrorText(null);
    setTestStatus(null);
  };

  const resetRemoteMailboxes = (clearSubscribed = false) => {
    mailboxReqSeqRef.current += 1;
    setRemoteMailboxesLoading(false);
    setRemoteMailboxes(null);
    setRemoteMailboxesError(null);
    if (clearSubscribed) {
      setSubscribedMailboxes([]);
    }
  };

  useEffect(() => {
    if (!open) return;
    setErrorText(null);
    setTestStatus(null);
    setConfirmDelete(false);
    setPassword("");
    setRemoteMailboxes(null);
    setRemoteMailboxesError(null);
    setRemoteMailboxesLoading(false);
    mailboxReqSeqRef.current += 1;
    receiveHostDirtyRef.current = false;
    smtpHostDirtyRef.current = false;
    preNoneStateRef.current = null;

    if (editingAccount) {
      setSubscribedMailboxes(
        editingAccount.receiveProtocol === "imap" && Array.isArray(editingAccount.subscribedMailboxes)
          ? editingAccount.subscribedMailboxes
          : [],
      );
      setPresetId(editingAccount.presetId);
      setEmail(
        editingAccount.receiveProtocol === "none" && editingAccount.email.startsWith("@")
          ? editingAccount.email.slice(1)
          : editingAccount.email,
      );
      setName(editingAccount.name);
      const isEditingDomainOnlySmtp =
        editingAccount.receiveProtocol === "none" &&
        !splitEmailAddress(editingAccount.email)?.localPart;
      const nextReceiveUsername =
        editingAccount.receiveProtocol === "none" || editingAccount.username === editingAccount.email
          ? ""
          : editingAccount.username;
      const effectiveSmtpUser = editingAccount.smtpUsername || editingAccount.username;
      const nextSmtpUsername = isEditingDomainOnlySmtp
        ? effectiveSmtpUser
        : effectiveSmtpUser === editingAccount.email
          ? ""
          : effectiveSmtpUser;
      setReceiveUsername(nextReceiveUsername);
      setSmtpUsername(nextSmtpUsername);
      setReceiveProtocol(editingAccount.receiveProtocol);
      setReceiveHost(editingAccount.receiveHost);
      setReceivePort(editingAccount.receivePort > 0 ? String(editingAccount.receivePort) : "");
      setReceiveSecurity(editingAccount.receiveSecurity);
      setSmtpHost(editingAccount.smtpHost);
      setSmtpPort(String(editingAccount.smtpPort));
      setSmtpSecurity(editingAccount.smtpSecurity);
      const effectivePrefix = isEditingDomainOnlySmtp
        ? true
        : Boolean(editingAccount.allowCustomFromPrefix);
      setAllowCustomFromPrefix(effectivePrefix);
      setShowAdvanced(
        editingAccount.presetId === "custom" ||
          editingAccount.receiveProtocol === "none" ||
          effectivePrefix ||
          nextReceiveUsername.length > 0 ||
          nextSmtpUsername.length > 0,
      );
      setShowRemoteFolders(
        editingAccount.receiveProtocol === "imap" &&
          Array.isArray(editingAccount.subscribedMailboxes) &&
          editingAccount.subscribedMailboxes.length > 0,
      );
    } else {
      const initial = findPresetById("qq")!;
      const cfg = resolveConfigFromPreset(initial, "imap");
      setPresetId(cfg.presetId);
      setEmail("");
      setName("");
      setReceiveUsername("");
      setSmtpUsername("");
      setReceiveProtocol(cfg.receiveProtocol);
      setReceiveHost(cfg.receiveHost);
      setReceivePort(String(cfg.receivePort));
      setReceiveSecurity(cfg.receiveSecurity);
      setSmtpHost(cfg.smtpHost);
      setSmtpPort(String(cfg.smtpPort));
      setSmtpSecurity(cfg.smtpSecurity);
      setAllowCustomFromPrefix(false);
      setSubscribedMailboxes([]);
      setShowAdvanced(false);
      setShowRemoteFolders(false);
    }
  }, [open, editingAccount]);

  const fetchRemoteMailboxes = async (overrides?: {
    accountId?: string;
    host?: string;
    port?: number;
    security?: SecurityMode;
    username?: string;
    password?: string;
    email?: string;
  }) => {
    const seq = ++mailboxReqSeqRef.current;
    setRemoteMailboxesLoading(true);
    setRemoteMailboxesError(null);
    try {
      const host = (overrides?.host ?? receiveHost).trim();
      const rawPort = overrides?.port ?? (Number.parseInt(receivePort.trim(), 10) || defaultPortFor("imap", receiveSecurity));
      const res = await listAccountMailboxes({
        accountId: overrides?.accountId ?? editingAccount?.id,
        receiveHost: host || undefined,
        receivePort: rawPort >= 1 && rawPort <= 65535 ? rawPort : undefined,
        receiveSecurity: overrides?.security ?? receiveSecurity,
        username: (overrides?.username ?? receiveUsername).trim() || undefined,
        password: (overrides?.password ?? password) || undefined,
        email: (overrides?.email ?? email).trim() || undefined,
      });
      if (mailboxReqSeqRef.current !== seq) return;
      setRemoteMailboxes(res.mailboxes);
      const builtinPaths = new Set(
        res.mailboxes.filter((mb) => Boolean(mb.mappedSystemFolder)).map((mb) => mb.path),
      );
      if (builtinPaths.size > 0) {
        setSubscribedMailboxes((prev) => {
          const next = prev.filter((sub) => !builtinPaths.has(sub.path));
          return next.length === prev.length ? prev : next;
        });
      }
    } catch (err) {
      if (mailboxReqSeqRef.current !== seq) return;
      setRemoteMailboxesError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mailboxReqSeqRef.current === seq) {
        setRemoteMailboxesLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!open || !editingAccount || editingAccount.receiveProtocol !== "imap") return;
    void fetchRemoteMailboxes({
      accountId: editingAccount.id,
      host: editingAccount.receiveHost,
      port: editingAccount.receivePort,
      security: editingAccount.receiveSecurity,
      username: editingAccount.username,
      password: "",
      email: editingAccount.email,
    });
  }, [open, editingAccount?.id]);

  const toggleSubscribedMailbox = (item: Pick<SubscribedMailbox, "path" | "name" | "delimiter">) => {
    setSubscribedMailboxes((prev) => {
      if (prev.some((m) => m.path === item.path)) {
        return prev.filter((m) => m.path !== item.path);
      }
      return [
        ...prev,
        {
          path: item.path,
          name: item.name,
          ...(item.delimiter ? { delimiter: item.delimiter } : {}),
        },
      ];
    });
  };

  const applyPreset = (id: string, nextProtocol?: ReceiveProtocol) => {
    clearFeedback();
    resetRemoteMailboxes(!editingAccount);
    receiveHostDirtyRef.current = false;
    smtpHostDirtyRef.current = false;
    preNoneStateRef.current = null;
    setPresetId(id);
    const proto = nextProtocol ?? (receiveProtocol === "none" ? "imap" : receiveProtocol);
    if (id === "custom") {
      const guessed = guessCustomConfigForEmail(email, proto);
      setReceiveProtocol(guessed.receiveProtocol);
      setReceiveHost(guessed.receiveHost);
      setReceivePort(guessed.receivePort > 0 ? String(guessed.receivePort) : "");
      setReceiveSecurity(guessed.receiveSecurity);
      setSmtpHost(guessed.smtpHost);
      setSmtpPort(String(guessed.smtpPort));
      setSmtpSecurity(guessed.smtpSecurity);
      setAllowCustomFromPrefix(false);
      setShowAdvanced(true);
      return;
    }

    const preset = findPresetById(id);
    if (!preset) return;
    const cfg = resolveConfigFromPreset(preset, proto);
    setReceiveProtocol(cfg.receiveProtocol);
    setReceiveHost(cfg.receiveHost);
    setReceivePort(String(cfg.receivePort));
    setReceiveSecurity(cfg.receiveSecurity);
    setSmtpHost(cfg.smtpHost);
    setSmtpPort(String(cfg.smtpPort));
    setSmtpSecurity(cfg.smtpSecurity);
    setAllowCustomFromPrefix(false);
  };

  const handleEmailChange = (val: string) => {
    setEmail(val);
    clearFeedback();
    if (receiveProtocol === "none") {
      if (!editingAccount && !smtpHostDirtyRef.current) {
        const resolvedSmtp = resolveSmtpConfigForNone(val);
        setSmtpHost(resolvedSmtp.smtpHost);
        setSmtpPort(resolvedSmtp.smtpPort);
        setSmtpSecurity(resolvedSmtp.smtpSecurity);
      }
      return;
    }
    if (editingAccount) return;
    const detected = detectConfigForEmail(val, receiveProtocol);
    if (detected) {
      receiveHostDirtyRef.current = false;
      smtpHostDirtyRef.current = false;
      if (
        detected.receiveHost !== receiveHost ||
        detected.presetId !== presetId ||
        detected.receiveProtocol !== receiveProtocol
      ) {
        resetRemoteMailboxes(true);
      }
      setPresetId(detected.presetId);
      setReceiveProtocol(detected.receiveProtocol);
      setReceiveHost(detected.receiveHost);
      setReceivePort(String(detected.receivePort));
      setReceiveSecurity(detected.receiveSecurity);
      setSmtpHost(detected.smtpHost);
      setSmtpPort(String(detected.smtpPort));
      setSmtpSecurity(detected.smtpSecurity);
    } else if (presetId === "custom") {
      const guessed = guessCustomConfigForEmail(val, receiveProtocol);
      if (!receiveHostDirtyRef.current) {
        if (guessed.receiveHost !== receiveHost) {
          resetRemoteMailboxes(true);
        }
        setReceiveHost(guessed.receiveHost);
      }
      if (!smtpHostDirtyRef.current) setSmtpHost(guessed.smtpHost);
    }
  };

  const handleProtocolSwitch = (proto: ReceiveProtocol) => {
    clearFeedback();
    const prevPreNoneHost = preNoneStateRef.current?.receiveHost;
    const next = resolveProtocolSwitch(
      {
        presetId,
        email,
        receiveProtocol,
        receiveHost,
        receivePort,
        receiveSecurity,
        smtpHost,
        smtpPort,
        smtpSecurity,
        allowCustomFromPrefix,
        isEditing: Boolean(editingAccount),
        receiveHostDirty: receiveHostDirtyRef.current,
        smtpHostDirty: smtpHostDirtyRef.current,
        preNoneState: preNoneStateRef.current,
      },
      proto,
    );
    if (next.receiveProtocol !== receiveProtocol || next.receiveHost !== receiveHost) {
      const switchedServerHost =
        !editingAccount &&
        next.receiveProtocol === "imap" &&
        Boolean(prevPreNoneHost) &&
        next.receiveHost !== prevPreNoneHost;
      resetRemoteMailboxes(switchedServerHost);
    }
    preNoneStateRef.current = next.preNoneState;
    setPresetId(next.presetId);
    setReceiveProtocol(next.receiveProtocol);
    setReceiveHost(next.receiveHost);
    setReceivePort(next.receivePort);
    setReceiveSecurity(next.receiveSecurity);
    setSmtpHost(next.smtpHost);
    setSmtpPort(next.smtpPort);
    setSmtpSecurity(next.smtpSecurity);
    setAllowCustomFromPrefix(next.allowCustomFromPrefix);
    if (next.pop3Unsupported) {
      toast.show(t("account.pop3Unsupported"), { variant: "info" });
    }
  };

  const mapErrorCode = (code?: string, raw?: string): string => {
    switch (code as FriendlyErrorCode | undefined) {
      case "app_password_required":
        return t("account.errAppPassword");
      case "auth_failed":
        return t("account.errAuth");
      case "unsafe_login":
        return t("account.errUnsafeLogin");
      case "connection_refused":
        return t("account.errConnectionRefused");
      case "timeout":
        return t("account.errTimeout");
      case "dns_not_found":
        return t("account.errDns");
      case "tls_error":
        return t("account.errTls");
      case "sender_rejected":
        return t("account.errSenderRejected");
      default:
        return raw || t("account.testFailed");
    }
  };

  const connectMutation = useMutation({
    mutationFn: async () => {
      clearFeedback();
      const parsePort = (raw: string, fallback: number): number => {
        const trimmed = raw.trim();
        if (!trimmed) return fallback;
        if (!/^\d+$/.test(trimmed)) {
          throw new Error(t("account.invalidPort"));
        }
        const port = Number(trimmed);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(t("account.invalidPort"));
        }
        return port;
      };

      const isSmtpOnly = receiveProtocol === "none";
      const normalizedEmail = normalizeAccountEmailInput(email, receiveProtocol);
      const normalizedParts = splitEmailAddress(normalizedEmail);
      const effectiveAllowCustomFromPrefix =
        isSmtpOnly && !normalizedParts?.localPart ? true : allowCustomFromPrefix;
      const parsedReceivePort = isSmtpOnly
        ? 0
        : parsePort(receivePort, defaultPortFor(receiveProtocol, receiveSecurity));
      const parsedSmtpPort = parsePort(smtpPort, defaultPortFor("smtp", smtpSecurity));

      const payload = {
        id: editingAccount?.id,
        name: name.trim() || undefined,
        email: normalizedEmail,
        password: password || undefined,
        presetId: isSmtpOnly ? "custom" : presetId,
        receiveProtocol,
        receiveHost: isSmtpOnly ? "" : receiveHost.trim(),
        receivePort: parsedReceivePort,
        receiveSecurity: isSmtpOnly ? ("none" as const) : receiveSecurity,
        smtpHost: smtpHost.trim(),
        smtpPort: parsedSmtpPort,
        smtpSecurity,
        username: isSmtpOnly ? "" : receiveUsername.trim(),
        smtpUsername: smtpUsername.trim(),
        allowCustomFromPrefix: effectiveAllowCustomFromPrefix,
        subscribedMailboxes: receiveProtocol === "imap" ? subscribedMailboxes : [],
      };

      const testRes = await testAccount(payload);
      if (!testRes.ok) {
        setTestStatus({ receiveOk: testRes.receiveOk, smtpOk: testRes.smtpOk });
        setShowAdvanced(true);
        const mapped = mapErrorCode(testRes.errorCode, testRes.error);
        const failureTarget = classifyTestFailureTarget(
          isSmtpOnly,
          testRes.receiveOk,
          testRes.smtpOk,
        );
        if (failureTarget === "receive") {
          throw new Error(`${t("account.receiveErrorPrefix")}: ${mapped}`);
        }
        if (failureTarget === "smtp") {
          throw new Error(`${t("account.smtpErrorPrefix")}: ${mapped}`);
        }
        if (failureTarget === "both") {
          throw new Error(`${t("account.bothErrorPrefix")}: ${mapped}`);
        }
        throw new Error(mapped);
      }

      const saved = await saveAccount({ ...payload, skipVerify: true });
      return saved.account;
    },
    onSuccess: (account) => {
      toast.show(editingAccount ? t("account.updatedToast") : t("account.connectedToast"), {
        variant: "success",
      });
      onSaved(account);
      onOpenChange(false);
    },
    onError: (err) => {
      setErrorText(err instanceof Error ? err.message : String(err));
    },
  });

  const removeMutation = useMutation({
    mutationFn: async (accountId: string) => {
      await deleteAccount({ accountId });
      return accountId;
    },
    onSuccess: (accountId) => {
      toast.show(t("account.removedToast"), { variant: "info" });
      onDeleted(accountId);
      onOpenChange(false);
    },
    onError: (err) => {
      setErrorText(err instanceof Error ? err.message : String(err));
    },
  });

  const isSmtpOnly = receiveProtocol === "none";
  const normalizedPreviewEmail = normalizeAccountEmailInput(email, receiveProtocol);
  const previewParts = splitEmailAddress(normalizedPreviewEmail);
  const previewDomain =
    previewParts && isValidEmailDomain(previewParts.domain) ? previewParts.domain : "";
  const isDomainOnlySmtp = isSmtpOnly && Boolean(previewParts && !previewParts.localPart);
  const effectiveAllowCustomFromPrefix = isDomainOnlySmtp ? true : allowCustomFromPrefix;
  const showPublicSmtpWarning =
    effectiveAllowCustomFromPrefix && isPublicProviderSmtpHost(smtpHost);

  const isEmailOrDomainValid = isSmtpOnly
    ? Boolean(
        previewParts &&
          normalizedPreviewEmail.length <= 254 &&
          isValidEmailDomain(previewParts.domain) &&
          (!previewParts.localPart || isValidEmailLocalPart(previewParts.localPart)),
      )
    : Boolean(
        previewParts &&
          normalizedPreviewEmail.length <= 254 &&
          isValidEmailLocalPart(previewParts.localPart) &&
          isValidEmailDomain(previewParts.domain),
      );
  const hasSmtpUsername =
    !isSmtpOnly || Boolean(smtpUsername.trim().length > 0 || previewParts?.localPart);

  const activePreset = findPresetById(presetId);
  const canSubmit =
    isEmailOrDomainValid &&
    hasSmtpUsername &&
    (Boolean(editingAccount) || password.length > 0) &&
    (isSmtpOnly || receiveHost.trim().length > 0) &&
    smtpHost.trim().length > 0 &&
    !connectMutation.isPending &&
    !removeMutation.isPending;

  const orphanedSubscribedMailboxes = remoteMailboxes
    ? subscribedMailboxes.filter(
        (sub) =>
          !remoteMailboxes.some(
            (mb) => mb.path === sub.path && mb.selectable && !mb.mappedSystemFolder,
          ),
      )
    : [];

  const fontSizeBase = theme.fontSize?.base ?? 14;
  const fontSizeSm = theme.fontSize?.sm ?? 12;

  const renderStatusPill = (ok: boolean) => (
    <View
      style={[
        styles.statusPill,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
        },
      ]}
    >
      <Icon
        name={ok ? "Check" : "AlertCircle"}
        size={11}
        color={ok ? theme.colors.statusSuccess : theme.colors.statusDanger}
      />
      <Text
        style={{
          fontSize: 11,
          fontWeight: "600",
          color: ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
        }}
      >
        {ok ? t("account.testOk") : t("account.testFailedShort")}
      </Text>
    </View>
  );

  const renderSecurityPills = (
    value: SecurityMode,
    onChange: (next: SecurityMode) => void,
    kind: ReceiveProtocol | "smtp",
    setPortStr: (p: string) => void,
  ) => {
    const items: Array<{ key: SecurityMode; label: string }> = [
      { key: "tls", label: "TLS" },
      { key: "starttls", label: "STARTTLS" },
      { key: "none", label: t("account.securityNone") },
    ];
    return (
      <View
        style={[
          styles.segmentRow,
          { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
        ]}
      >
        {items.map((item) => {
          const active = value === item.key;
          return (
            <Pressable
              key={item.key}
              accessibilityRole="button"
              onPress={() => {
                clearFeedback();
                onChange(item.key);
                setPortStr(String(defaultPortFor(kind, item.key)));
              }}
              style={[
                styles.segmentBtn,
                active && { backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text
                style={{
                  fontSize: fontSizeSm - 1,
                  fontWeight: active ? "600" : "400",
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={editingAccount ? t("account.editTitle") : t("account.addTitle")}
      icon={<Icon name="Mail" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content contentContainerStyle={{ padding: compact ? 14 : 18, gap: 14 }}>
        {/* Provider quick-pick tiles */}
        {!editingAccount && (
          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
              {t("account.providerSection")}
            </Text>
            <View style={styles.presetGrid}>
              {FEATURED_PRESET_IDS.map((id) => {
                const preset = PROVIDER_PRESETS.find((p) => p.id === id);
                if (!preset) return null;
                const selected = presetId === preset.id;
                return (
                  <Pressable
                    key={preset.id}
                    accessibilityRole="button"
                    onPress={() => applyPreset(preset.id)}
                    style={[
                      styles.presetTile,
                      {
                        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <View style={[styles.presetDot, { backgroundColor: preset.color }]} />
                    <Text
                      style={{
                        fontSize: fontSizeSm,
                        fontWeight: selected ? "600" : "500",
                        color: theme.colors.foreground,
                      }}
                    >
                      {preset.name}
                    </Text>
                  </Pressable>
                );
              })}
              <Pressable
                accessibilityRole="button"
                onPress={() => applyPreset("custom")}
                style={[
                  styles.presetTile,
                  {
                    backgroundColor:
                      presetId === "custom" ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor:
                      presetId === "custom" ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Icon name="Server" size={12} color={theme.colors.foregroundMuted} />
                <Text
                  style={{
                    fontSize: fontSizeSm,
                    fontWeight: presetId === "custom" ? "600" : "500",
                    color: theme.colors.foreground,
                  }}
                >
                  {t("account.custom")}
                </Text>
              </Pressable>
            </View>
          </View>
        )}

        {/* Primary credentials box */}
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
            {t("account.identitySection")}
          </Text>
          <View
            style={[
              styles.panelBox,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.fieldRow}>
              <Text
                style={[
                  styles.fieldLabel,
                  { color: theme.colors.foregroundMuted, fontSize: fontSizeSm },
                ]}
              >
                {isSmtpOnly ? t("account.domainOrEmail") : t("account.email")}
              </Text>
              <TextInput
                value={email}
                onChangeText={handleEmailChange}
                placeholder={
                  isSmtpOnly
                    ? t("account.domainOrEmailPlaceholder")
                    : t("account.emailPlaceholder")
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                style={[
                  styles.boxInput,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    fontSize: fontSizeBase,
                  },
                ]}
              />
            </View>

            <View style={styles.fieldRow}>
              <Text
                style={[
                  styles.fieldLabel,
                  { color: theme.colors.foregroundMuted, fontSize: fontSizeSm },
                ]}
              >
                {activePreset?.needsAppPassword
                  ? t("account.appPasswordLabel")
                  : t("account.password")}
              </Text>
              <TextInput
                value={password}
                onChangeText={(val) => {
                  setPassword(val);
                  clearFeedback();
                }}
                placeholder={
                  editingAccount
                    ? t("account.passwordKeepPlaceholder")
                    : activePreset?.needsAppPassword
                      ? t("account.appPasswordPlaceholder")
                      : t("account.passwordPlaceholder")
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.boxInput,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    fontSize: fontSizeBase,
                  },
                ]}
              />
            </View>

            {Boolean(editingAccount) && (
              <View style={styles.fieldRow}>
                <Text
                  style={[
                    styles.fieldLabel,
                    { color: theme.colors.foregroundMuted, fontSize: fontSizeSm },
                  ]}
                >
                  {t("account.displayNameOptional")}
                </Text>
                <TextInput
                  value={name}
                  onChangeText={setName}
                  placeholder={t("account.displayNamePlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.boxInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                      fontSize: fontSizeBase,
                    },
                  ]}
                />
              </View>
            )}
          </View>
        </View>

        {/* Collapsible Manual Server Configuration: split into Incoming + Outgoing */}
        <View style={styles.sectionBlock}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowAdvanced((v) => !v)}
            style={[
              styles.advancedBar,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon
              name={showAdvanced ? "ChevronDown" : "ChevronRight"}
              size={14}
              color={theme.colors.foregroundMuted}
            />
            <Text style={{ fontSize: fontSizeSm, color: theme.colors.foreground, fontWeight: "600" }}>
              {t("account.advanced")}
            </Text>
          </Pressable>

          {showAdvanced && (
            <View style={styles.serverStack}>
              {!editingAccount && (
                <View
                  style={[
                    styles.panelBox,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <View style={styles.fieldRow}>
                    <Text
                      style={[
                        styles.miniLabel,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      {t("account.displayNameOptional")}
                    </Text>
                    <TextInput
                      value={name}
                      onChangeText={setName}
                      placeholder={t("account.displayNamePlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        styles.boxInput,
                        {
                          color: theme.colors.foreground,
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                          fontSize: fontSizeSm,
                        },
                      ]}
                    />
                  </View>
                </View>
              )}
              {/* Part 1: Incoming (收信) */}
              <View
                style={[
                  styles.panelBox,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor:
                      !isSmtpOnly && testStatus && !testStatus.receiveOk
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                  },
                ]}
              >
                <View style={styles.cardHeaderRow}>
                  <View style={styles.cardTitleGroup}>
                    <Icon
                      name="Inbox"
                      size={14}
                      color={isSmtpOnly ? theme.colors.foregroundMuted : theme.colors.accent}
                    />
                    <Text
                      style={{
                        fontSize: fontSizeSm,
                        color: theme.colors.foreground,
                        fontWeight: "700",
                      }}
                    >
                      {t("account.incomingSection")}
                    </Text>
                  </View>
                  {!isSmtpOnly && testStatus ? renderStatusPill(testStatus.receiveOk) : null}
                </View>

                <View style={styles.inlineRow}>
                  <Text
                    style={{
                      fontSize: fontSizeSm,
                      color: theme.colors.foregroundMuted,
                      fontWeight: "600",
                      minWidth: 64,
                    }}
                  >
                    {t("account.protocol")}
                  </Text>
                  <View
                    style={[
                      styles.segmentRow,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.border,
                        flex: 1,
                      },
                    ]}
                  >
                    {(["imap", "pop3", "none"] as const).map((proto) => {
                      const active = receiveProtocol === proto;
                      const unsupported =
                        proto === "pop3" && Boolean(activePreset && !activePreset.pop3);
                      const label =
                        proto === "none" ? t("account.receiveNone") : proto.toUpperCase();
                      return (
                        <Pressable
                          key={proto}
                          accessibilityRole="button"
                          disabled={unsupported}
                          onPress={() => handleProtocolSwitch(proto)}
                          style={[
                            styles.segmentBtn,
                            active && { backgroundColor: theme.colors.surface0 },
                            unsupported && { opacity: 0.45 },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: fontSizeSm - 1,
                              fontWeight: active ? "600" : "400",
                              color: active
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
                            }}
                          >
                            {label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                {!isSmtpOnly ? (
                  <>
                    <View style={styles.hostPortRow}>
                      <View style={styles.hostCol}>
                        <Text
                          style={[
                            styles.miniLabel,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {`${t("account.receiveServer")} (${receiveProtocol.toUpperCase()})`}
                        </Text>
                        <TextInput
                          value={receiveHost}
                          onChangeText={(val) => {
                            receiveHostDirtyRef.current = true;
                            setReceiveHost(val);
                            clearFeedback();
                            if (val !== receiveHost) {
                              resetRemoteMailboxes(!editingAccount);
                            }
                          }}
                          placeholder={t("account.host")}
                          placeholderTextColor={theme.colors.foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          style={[
                            styles.boxInput,
                            {
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                              fontSize: fontSizeSm,
                            },
                          ]}
                        />
                      </View>
                      <View style={styles.portCol}>
                        <Text
                          style={[
                            styles.miniLabel,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("account.port")}
                        </Text>
                        <TextInput
                          value={receivePort}
                          onChangeText={(val) => {
                            setReceivePort(val);
                            clearFeedback();
                          }}
                          placeholder={t("account.port")}
                          placeholderTextColor={theme.colors.foregroundMuted}
                          keyboardType="numeric"
                          style={[
                            styles.boxInput,
                            {
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                              fontSize: fontSizeSm,
                            },
                          ]}
                        />
                      </View>
                    </View>
                    <View style={styles.fieldRow}>
                      <Text
                        style={[
                          styles.miniLabel,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("account.security")}
                      </Text>
                      {renderSecurityPills(
                        receiveSecurity,
                        setReceiveSecurity,
                        receiveProtocol,
                        setReceivePort,
                      )}
                    </View>
                    <View style={styles.fieldRow}>
                      <Text
                        style={[
                          styles.miniLabel,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("account.usernameOptional")}
                      </Text>
                      <TextInput
                        value={receiveUsername}
                        onChangeText={(val) => {
                          setReceiveUsername(val);
                          clearFeedback();
                        }}
                        placeholder={t("account.usernameOptionalPlaceholder")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={[
                          styles.boxInput,
                          {
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                            fontSize: fontSizeSm,
                          },
                        ]}
                      />
                    </View>
                  </>
                ) : (
                  <Text
                    style={{
                      fontSize: fontSizeSm - 1,
                      color: theme.colors.foregroundMuted,
                    }}
                  >
                    {t("account.receiveDisabledHint")}
                  </Text>
                )}
              </View>

              {/* Part 2: Outgoing (发信) */}
              <View
                style={[
                  styles.panelBox,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor:
                      testStatus && !testStatus.smtpOk
                        ? theme.colors.statusDanger
                        : theme.colors.border,
                  },
                ]}
              >
                <View style={styles.cardHeaderRow}>
                  <View style={styles.cardTitleGroup}>
                    <Icon name="Send" size={14} color={theme.colors.accent} />
                    <Text
                      style={{
                        fontSize: fontSizeSm,
                        color: theme.colors.foreground,
                        fontWeight: "700",
                      }}
                    >
                      {t("account.outgoingSection")}
                    </Text>
                  </View>
                  {testStatus ? renderStatusPill(testStatus.smtpOk) : null}
                </View>

                {/* Allow custom sender prefix checkbox — switches the SMTP form below */}
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{
                    checked: effectiveAllowCustomFromPrefix,
                    disabled: isDomainOnlySmtp,
                  }}
                  disabled={isDomainOnlySmtp}
                  onPress={() => {
                    if (isDomainOnlySmtp) return;
                    clearFeedback();
                    if (receiveProtocol === "none" && preNoneStateRef.current) {
                      preNoneStateRef.current = {
                        ...preNoneStateRef.current,
                        allowCustomFromPrefixTouchedInNone: true,
                      };
                    }
                    setAllowCustomFromPrefix((v) => !v);
                  }}
                  style={[
                    styles.checkboxRow,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: effectiveAllowCustomFromPrefix
                        ? theme.colors.accent
                        : theme.colors.border,
                      opacity: isDomainOnlySmtp ? 0.72 : 1,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.checkboxBox,
                      {
                        backgroundColor: effectiveAllowCustomFromPrefix
                          ? theme.colors.accent
                          : theme.colors.surface1,
                        borderColor: effectiveAllowCustomFromPrefix
                          ? theme.colors.accent
                          : theme.colors.border,
                      },
                    ]}
                  >
                    {effectiveAllowCustomFromPrefix && (
                      <Icon name="Check" size={11} color={theme.colors.accentForeground} />
                    )}
                  </View>
                  <View style={styles.toggleTextCol}>
                    <Text
                      style={{
                        fontSize: fontSizeSm,
                        color: theme.colors.foreground,
                        fontWeight: "600",
                      }}
                    >
                      {t("account.allowCustomFromPrefix")}
                    </Text>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {isDomainOnlySmtp
                        ? t("account.allowCustomFromPrefixDomainOnlyHint")
                        : t("account.allowCustomFromPrefixHint")}
                    </Text>
                  </View>
                </Pressable>

                <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

                <View style={styles.formSectionGap}>
                  {effectiveAllowCustomFromPrefix && (
                    <>
                      <View
                        style={[
                          styles.infoBanner,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Icon name="Mail" size={13} color={theme.colors.accent} />
                        <Text
                          style={{
                            fontSize: fontSizeSm - 1,
                            color: theme.colors.foreground,
                            fontWeight: "600",
                            flex: 1,
                          }}
                        >
                          {previewDomain
                            ? t("account.customPrefixPreview", { domain: previewDomain })
                            : t("account.customPrefixEnterDomain")}
                        </Text>
                      </View>

                      {showPublicSmtpWarning && (
                        <View
                          style={[
                            styles.infoBanner,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.statusWarning,
                            },
                          ]}
                        >
                          <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
                          <Text
                            style={{
                              fontSize: 11,
                              color: theme.colors.statusWarning,
                              flex: 1,
                            }}
                          >
                            {t("account.customPrefixPublicWarn")}
                          </Text>
                        </View>
                      )}
                    </>
                  )}

                  <View style={styles.hostPortRow}>
                    <View style={styles.hostCol}>
                      <Text
                        style={[
                          styles.miniLabel,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {effectiveAllowCustomFromPrefix
                          ? t("account.customPrefixFormTitle")
                          : t("account.smtpServer")}
                      </Text>
                      <TextInput
                        value={smtpHost}
                        onChangeText={(val) => {
                          smtpHostDirtyRef.current = true;
                          setSmtpHost(val);
                          clearFeedback();
                        }}
                        placeholder={t("account.host")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={[
                          styles.boxInput,
                          {
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                            fontSize: fontSizeSm,
                          },
                        ]}
                      />
                    </View>
                    <View style={styles.portCol}>
                      <Text
                        style={[
                          styles.miniLabel,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("account.port")}
                      </Text>
                      <TextInput
                        value={smtpPort}
                        onChangeText={(val) => {
                          setSmtpPort(val);
                          clearFeedback();
                        }}
                        placeholder={t("account.port")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        keyboardType="numeric"
                        style={[
                          styles.boxInput,
                          {
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                            fontSize: fontSizeSm,
                          },
                        ]}
                      />
                    </View>
                  </View>

                  <View style={styles.fieldRow}>
                    <Text
                      style={[
                        styles.miniLabel,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      {t("account.security")}
                    </Text>
                    {renderSecurityPills(smtpSecurity, setSmtpSecurity, "smtp", setSmtpPort)}
                  </View>

                  <View style={styles.fieldRow}>
                    <Text
                      style={[
                        styles.miniLabel,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      {isDomainOnlySmtp
                        ? `${t("account.smtpUsernameRequired")} *`
                        : t("account.usernameOptional")}
                    </Text>
                    <TextInput
                      value={smtpUsername}
                      onChangeText={(val) => {
                        setSmtpUsername(val);
                        clearFeedback();
                      }}
                      placeholder={
                        isDomainOnlySmtp
                          ? t("account.smtpUsernamePlaceholder")
                          : t("account.usernameOptionalPlaceholder")
                      }
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[
                        styles.boxInput,
                        {
                          color: theme.colors.foreground,
                          backgroundColor: theme.colors.surface0,
                          borderColor:
                            isDomainOnlySmtp && smtpUsername.trim().length === 0
                              ? theme.colors.accent
                              : theme.colors.border,
                          fontSize: fontSizeSm,
                        },
                      ]}
                    />
                  </View>
                </View>
              </View>
            </View>
          )}
        </View>

        {/* Remote IMAP Folder Subscription (only when editing an existing IMAP account, collapsible) */}
        {Boolean(editingAccount) && receiveProtocol === "imap" && (
          <View style={styles.sectionBlock}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setShowRemoteFolders((v) => !v)}
              style={[
                styles.advancedBar,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Icon
                name={showRemoteFolders ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={theme.colors.foregroundMuted}
              />
              <Text style={{ fontSize: fontSizeSm, color: theme.colors.foreground, fontWeight: "600" }}>
                {t("account.remoteFoldersTitle")}
              </Text>
              {subscribedMailboxes.length > 0 && (
                <View
                  style={[
                    styles.badge,
                    {
                      marginLeft: "auto",
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
                    {t("account.remoteFoldersSelectedCount", { count: subscribedMailboxes.length })}
                  </Text>
                </View>
              )}
            </Pressable>

            {showRemoteFolders && (
              <View
                style={[
                  styles.panelBox,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <View style={styles.remoteActionRow}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={
                      remoteMailboxesLoading || receiveHost.trim().length === 0
                    }
                    onPress={() => {
                      void fetchRemoteMailboxes();
                    }}
                    style={[
                      styles.remoteActionBtn,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        opacity:
                          remoteMailboxesLoading || receiveHost.trim().length === 0
                            ? 0.45
                            : 1,
                      },
                    ]}
                  >
                    <Icon name="RefreshCw" size={11} color={theme.colors.accent} />
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: fontSizeSm - 1,
                        fontWeight: "600",
                      }}
                    >
                      {remoteMailboxes ? t("account.remoteFoldersRefresh") : t("account.remoteFoldersLoad")}
                    </Text>
                  </Pressable>
                </View>

              {remoteMailboxesError ? (
                <View
                  style={[
                    styles.errorBox,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.statusWarning },
                  ]}
                >
                  <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
                  <Text style={{ color: theme.colors.statusWarning, fontSize: fontSizeSm - 1, flex: 1 }}>
                    {remoteMailboxesError}
                  </Text>
                </View>
              ) : null}

              {remoteMailboxesLoading ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
                  {t("account.remoteFoldersLoading")}
                </Text>
              ) : remoteMailboxes ? (
                remoteMailboxes.length === 0 && orphanedSubscribedMailboxes.length === 0 ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizeSm }}>
                    {t("account.remoteFoldersEmpty")}
                  </Text>
                ) : (
                  <View style={styles.remoteList}>
                    {remoteMailboxes.map((mb) => {
                      const depth = mb.delimiter
                        ? Math.min(4, Math.max(0, mb.path.split(mb.delimiter).length - 1))
                        : 0;
                      const isBuiltin = Boolean(mb.mappedSystemFolder);
                      const isChecked =
                        isBuiltin || subscribedMailboxes.some((s) => s.path === mb.path);

                      if (!mb.selectable && !isBuiltin) {
                        return (
                          <View
                            key={mb.path}
                            style={[styles.remoteGroupRow, { paddingLeft: 6 + depth * 14 }]}
                          >
                            <Icon name="FolderOpen" size={12} color={theme.colors.foregroundMuted} />
                            <Text
                              numberOfLines={1}
                              style={{
                                color: theme.colors.foregroundMuted,
                                fontSize: fontSizeSm - 1,
                                fontWeight: "600",
                                flex: 1,
                              }}
                            >
                              {mb.name}
                            </Text>
                          </View>
                        );
                      }

                      return (
                        <Pressable
                          key={mb.path}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: isChecked, disabled: isBuiltin }}
                          disabled={isBuiltin}
                          onPress={() => {
                            if (isBuiltin) return;
                            toggleSubscribedMailbox({
                              path: mb.path,
                              name: mb.name,
                              delimiter: mb.delimiter,
                            });
                          }}
                          style={[
                            styles.remoteMailboxRow,
                            {
                              paddingLeft: 8 + depth * 14,
                              backgroundColor:
                                isChecked && !isBuiltin
                                  ? theme.colors.surface0
                                  : "transparent",
                              borderColor:
                                isChecked && !isBuiltin
                                  ? theme.colors.accent
                                  : theme.colors.border,
                              opacity: isBuiltin ? 0.68 : 1,
                            },
                          ]}
                        >
                          <View
                            style={[
                              styles.checkboxBox,
                              {
                                marginTop: 0,
                                backgroundColor: isChecked
                                  ? isBuiltin
                                    ? theme.colors.surface2
                                    : theme.colors.accent
                                  : theme.colors.surface0,
                                borderColor: isChecked
                                  ? isBuiltin
                                    ? theme.colors.border
                                    : theme.colors.accent
                                  : theme.colors.border,
                              },
                            ]}
                          >
                            {isChecked ? (
                              <Icon
                                name="Check"
                                size={11}
                                color={
                                  isBuiltin
                                    ? theme.colors.foregroundMuted
                                    : theme.colors.accentForeground
                                }
                              />
                            ) : null}
                          </View>

                          <Icon
                            name={isBuiltin ? "Inbox" : "Folder"}
                            size={13}
                            color={
                              isChecked && !isBuiltin
                                ? theme.colors.accent
                                : theme.colors.foregroundMuted
                            }
                          />

                          <Text
                            numberOfLines={1}
                            style={{
                              color: theme.colors.foreground,
                              fontSize: fontSizeSm,
                              fontWeight: isChecked && !isBuiltin ? "600" : "400",
                              flex: 1,
                            }}
                          >
                            {mb.name}
                          </Text>

                          {isBuiltin ? (
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  color: theme.colors.foregroundMuted,
                                  fontSize: 10,
                                  fontWeight: "600",
                                }}
                              >
                                {t("account.remoteFoldersBuiltinTag")}
                              </Text>
                            </View>
                          ) : typeof mb.messages === "number" ? (
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                              {mb.messages}
                            </Text>
                          ) : null}
                        </Pressable>
                      );
                    })}
                    {orphanedSubscribedMailboxes.map((sub) => (
                      <Pressable
                        key={`orphan:${sub.path}`}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: true }}
                        onPress={() => toggleSubscribedMailbox(sub)}
                        style={[
                          styles.remoteMailboxRow,
                          {
                            paddingLeft: 8,
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.accent,
                          },
                        ]}
                      >
                        <View
                          style={[
                            styles.checkboxBox,
                            {
                              marginTop: 0,
                              backgroundColor: theme.colors.accent,
                              borderColor: theme.colors.accent,
                            },
                          ]}
                        >
                          <Icon name="Check" size={11} color={theme.colors.accentForeground} />
                        </View>
                        <Icon name="Folder" size={13} color={theme.colors.foregroundMuted} />
                        <Text
                          numberOfLines={1}
                          style={{
                            color: theme.colors.foreground,
                            fontSize: fontSizeSm,
                            fontWeight: "600",
                            flex: 1,
                          }}
                        >
                          {sub.name}
                        </Text>
                        <View
                          style={[
                            styles.badge,
                            {
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: theme.colors.foregroundMuted,
                              fontSize: 10,
                              fontWeight: "600",
                            }}
                          >
                            {t("account.remoteFoldersUnavailableTag")}
                          </Text>
                        </View>
                      </Pressable>
                    ))}
                  </View>
                )
              ) : subscribedMailboxes.length > 0 ? (
                <View style={styles.remoteList}>
                  {subscribedMailboxes.map((sub) => (
                    <Pressable
                      key={sub.path}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: true }}
                      onPress={() => toggleSubscribedMailbox(sub)}
                      style={[
                        styles.remoteMailboxRow,
                        {
                          paddingLeft: 8,
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.accent,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.checkboxBox,
                          {
                            marginTop: 0,
                            backgroundColor: theme.colors.accent,
                            borderColor: theme.colors.accent,
                          },
                        ]}
                      >
                        <Icon name="Check" size={11} color={theme.colors.accentForeground} />
                      </View>
                      <Icon name="Folder" size={13} color={theme.colors.accent} />
                      <Text
                        numberOfLines={1}
                        style={{
                          color: theme.colors.foreground,
                          fontSize: fontSizeSm,
                          fontWeight: "600",
                          flex: 1,
                        }}
                      >
                        {sub.name}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}

              {editingAccount &&
              (editingAccount.subscribedMailboxes ?? []).some(
                (prev) => !subscribedMailboxes.some((cur) => cur.path === prev.path),
              ) ? (
                <View
                  style={[
                    styles.infoBanner,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: fontSizeSm - 1,
                      flex: 1,
                    }}
                  >
                    {t("account.remoteFoldersUnsubscribeHint")}
                  </Text>
                </View>
              ) : null}
              </View>
            )}
          </View>
        )}

        {/* Single-line error banner */}
        {errorText ? (
          <View
            style={[
              styles.errorBox,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusDanger },
            ]}
          >
            <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
            <Text style={{ color: theme.colors.statusDanger, fontSize: fontSizeSm, flex: 1 }}>
              {errorText}
            </Text>
          </View>
        ) : editingAccount?.lastError ? (
          <View
            style={[
              styles.errorBox,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
            ]}
          >
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
            <Text style={{ color: theme.colors.statusWarning, fontSize: fontSizeSm, flex: 1 }}>
              {`${t("account.syncError")}: ${editingAccount.lastError}`}
            </Text>
          </View>
        ) : null}

        {/* Footer actions */}
        <View style={[styles.footer, { borderTopColor: theme.colors.border }]}>
          {editingAccount ? (
            <Pressable
              accessibilityRole="button"
              disabled={removeMutation.isPending || connectMutation.isPending}
              onPress={() => {
                if (removeMutation.isPending || connectMutation.isPending) return;
                if (!confirmDelete) {
                  setConfirmDelete(true);
                } else {
                  removeMutation.mutate(editingAccount.id);
                }
              }}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: confirmDelete
                    ? theme.colors.statusDanger
                    : theme.colors.surface0,
                  borderColor: theme.colors.statusDanger,
                  opacity: removeMutation.isPending || connectMutation.isPending ? 0.5 : 1,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: fontSizeSm,
                  fontWeight: "600",
                  color: confirmDelete ? theme.colors.accentForeground : theme.colors.statusDanger,
                }}
              >
                {confirmDelete ? t("app.confirmDelete") : t("app.delete")}
              </Text>
            </Pressable>
          ) : (
            <View />
          )}

          <View style={styles.footerRight}>
            <Pressable
              accessibilityRole="button"
              onPress={() => onOpenChange(false)}
              style={[
                styles.secondaryBtn,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ fontSize: fontSizeSm + 1, color: theme.colors.foreground }}>
                {t("app.cancel")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={!canSubmit}
              onPress={() => connectMutation.mutate()}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: canSubmit ? 1 : 0.45,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: fontSizeSm + 1,
                  fontWeight: "600",
                  color: theme.colors.accentForeground,
                }}
              >
                {connectMutation.isPending
                  ? t("account.connecting")
                  : editingAccount
                    ? t("app.save")
                    : t("account.connect")}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sectionBlock: {
    gap: 6,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.4,
    textTransform: "uppercase",
  },
  presetGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  presetTile: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 5,
    borderWidth: 1,
  },
  presetDot: {
    width: 7,
    height: 7,
    borderRadius: 2,
  },
  panelBox: {
    borderRadius: 5,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  serverStack: {
    gap: 10,
    marginTop: 6,
  },
  cardHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  fieldRow: {
    gap: 5,
  },
  fieldLabel: {
    fontWeight: "600",
  },
  miniLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  advancedBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 5,
    borderWidth: 1,
  },
  checkboxRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 9,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 5,
    borderWidth: 1,
  },
  checkboxBox: {
    width: 16,
    height: 16,
    borderRadius: 4,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
  },
  toggleTextCol: {
    flex: 1,
    gap: 2,
  },
  formSectionGap: {
    gap: 10,
  },
  infoBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 4,
    borderWidth: 1,
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  hostPortRow: {
    flexDirection: "row",
    gap: 8,
  },
  hostCol: {
    flex: 1,
    gap: 4,
  },
  portCol: {
    width: 78,
    gap: 4,
  },
  boxInput: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 4,
    borderWidth: 1,
  },
  segmentRow: {
    flexDirection: "row",
    borderRadius: 4,
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  segmentBtn: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 5,
    borderRadius: 3,
  },
  errorBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 5,
    borderWidth: 1,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  secondaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 4,
    borderWidth: 1,
  },
  primaryBtn: {
    paddingHorizontal: 16,
    paddingVertical: 7,
    borderRadius: 4,
  },
  remoteActionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
  },
  remoteActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 4,
    borderWidth: 1,
  },
  remoteList: {
    gap: 4,
  },
  remoteGroupRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 4,
    paddingRight: 8,
  },
  remoteMailboxRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 6,
    paddingRight: 10,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
