import type { PluginServerContext } from "@getpaseo/plugin/server";
import { EmailAgentTools, type MessageTranslationResult } from "./server/agent-tools";
import { EmailService } from "./server/service";
import {
  batchMessagesRpc,
  cancelTranslationRpc,
  deleteAccountRpc,
  deleteMessageRpc,
  emailEventsSub,
  EmailSettings,
  emptySpamRpc,
  emptyTrashRpc,
  exportMessageRpc,
  getAttachmentRpc,
  getEmailAttachmentItemRpc,
  getMessageRawRpc,
  getMessageRpc,
  listAccountMailboxesRpc,
  listMessagesRpc,
  listStateRpc,
  saveAccountRpc,
  saveDraftRpc,
  searchEmailAttachmentsRpc,
  sendEmailRpc,
  startTranslationRpc,
  syncAccountsRpc,
  testAccountRpc,
  updateMessageRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const service = new EmailService({ notifications: server.notifications });
  service.configure({ syncIntervalMinutes: 5, notifyNewMail: true });
  const agentTools = new EmailAgentTools(service);
  const settings = server.registerSettings(EmailSettings);

  const applySettings = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (state.status === "ready") {
      service.configure({
        syncIntervalMinutes: state.values.syncIntervalMinutes,
        notifyNewMail: state.values.notifyNewMail,
      });
      agentTools.configure({
        aiToolsEnabled: state.values.aiToolsEnabled,
        aiPermissionMode: state.values.aiPermissionMode,
        aiAllowBackgroundAgents: state.values.aiAllowBackgroundAgents,
        aiAllowedAccountIds: state.values.aiAllowedAccountIds,
        translationModel: state.values.translationModel,
      });
    } else {
      agentTools.configure({ aiToolsEnabled: false });
    }
  };

  const settingsReady = settings
    .read()
    .then(applySettings)
    .catch(() => {
      agentTools.configure({ aiToolsEnabled: false });
    });
  const stopSettings = settings.subscribe((state) => {
    applySettings(state);
  });
  const stopAgentTools = agentTools.install(server, { ready: settingsReady });

  server.handle(listStateRpc, async () => service.getState());

  server.handle(listMessagesRpc, async (input) => service.listMessages(input));

  server.handle(getMessageRpc, async (input) => ({
    message: await service.getMessage(input.accountId, input.id),
  }));

  server.handle(getMessageRawRpc, async (input) =>
    service.getMessageRaw(input.accountId, input.id, { full: input.full }),
  );

  server.handle(testAccountRpc, async (input) => service.testAccount(input));

  server.handle(saveAccountRpc, async (input) => ({
    account: await service.saveAccount(input),
  }));

  server.handle(deleteAccountRpc, async (input) => {
    await service.deleteAccount(input.accountId);
    return { ok: true };
  });

  server.handle(listAccountMailboxesRpc, async (input) => service.listAccountMailboxes(input));

  server.handle(syncAccountsRpc, async (input) =>
    service.syncAccounts({ accountId: input.accountId, notify: false }),
  );

  server.handle(updateMessageRpc, async (input) => ({
    message: await service.updateMessage({ ...input, optimistic: true }),
  }));

  server.handle(deleteMessageRpc, async (input) => {
    await service.deleteMessagePermanently(input.accountId, input.id, { optimistic: true });
    return { ok: true };
  });

  server.handle(batchMessagesRpc, async (input) =>
    service.batchMessages(input, { optimistic: true }),
  );

  server.handle(emptyTrashRpc, async (input) => ({
    deleted: await service.emptyTrash(input.accountId, { optimistic: true }),
  }));

  server.handle(emptySpamRpc, async (input) => ({
    deleted: await service.emptySpam(input.accountId, { optimistic: true }),
  }));

  server.handle(sendEmailRpc, async (input) => ({
    message: await service.sendEmail(input),
  }));

  server.handle(saveDraftRpc, async (input) => ({
    message: await service.saveDraft(input),
  }));

  server.handle(getAttachmentRpc, async (input) => service.getAttachment(input));

  server.handle(exportMessageRpc, async (input) => service.exportMessage(input));

  server.handle(searchEmailAttachmentsRpc, async (input) =>
    agentTools.searchAttachments(input.query),
  );

  server.handle(getEmailAttachmentItemRpc, async (input) => ({
    item: await agentTools.getAttachmentItem(input.accountId, input.id),
  }));

  // One running translation per message and target language; its outcome goes out as an
  // `email.events` event. A cancelled one leaves the map at once, so a new start is not ignored.
  const translations = new Map<
    string,
    { accountId: string; id: string; controller: AbortController }
  >();
  server.handle(startTranslationRpc, (input, { paseo }) => {
    const key = JSON.stringify([input.accountId, input.id, input.targetLanguage]);
    if (translations.has(key)) return { ok: true };
    const controller = new AbortController();
    translations.set(key, { accountId: input.accountId, id: input.id, controller });
    const outcome = { accountId: input.accountId, messageId: input.id };
    // A cancelled job says nothing more, so it cannot touch what a new start put in its place
    const emitResult = (result: MessageTranslationResult, pending: boolean) => {
      if (controller.signal.aborted) return;
      service.emit({
        type: "translation",
        ...outcome,
        targetLanguage: input.targetLanguage,
        translation: { ...result, pending },
      });
    };
    void agentTools
      .translateMessage(
        paseo,
        input.accountId,
        input.id,
        input.targetLanguage,
        controller.signal,
        (partial) => emitResult(partial, true),
      )
      .then(
        (result) => emitResult(result, false),
        (error: unknown) =>
          service.emit({
            type: "translation",
            ...outcome,
            targetLanguage: input.targetLanguage,
            ...(controller.signal.aborted
              ? { cancelled: true }
              : { error: error instanceof Error ? error.message : String(error) }),
          }),
      )
      .finally(() => {
        if (translations.get(key)?.controller === controller) translations.delete(key);
      });
    return { ok: true };
  });

  server.handle(cancelTranslationRpc, (input) => {
    for (const [key, entry] of translations) {
      if (entry.accountId !== input.accountId || entry.id !== input.id) continue;
      translations.delete(key);
      entry.controller.abort();
    }
    return { ok: true };
  });

  server.handle(emailEventsSub, (_input, context) => {
    const unsubscribe = service.subscribe((event) => {
      void context.push(event).catch(() => {});
    });
    return unsubscribe;
  });

  return () => {
    for (const { controller } of translations.values()) controller.abort();
    stopAgentTools();
    stopSettings();
    service.dispose();
  };
}
