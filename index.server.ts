import type { PaseoApi } from "./server/paseo-types";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { EmailAgentTools } from "./server/agent-tools";
import { CleanLaunchManager } from "./server/clean-launch";
import { EmailService } from "./server/service";
import {
  DEFAULT_TRANSLATE_SETTINGS,
  EmailTranslator,
  type TranslateSettingsConfig,
} from "./server/translate";
import { EmailTriggerEngine } from "./server/triggers";
import {
  batchMessagesRpc,
  clearTriggerRunsRpc,
  deleteAccountRpc,
  deleteMessageRpc,
  deleteTriggerRuleRpc,
  emailEventsSub,
  EmailSettings,
  emptySpamRpc,
  emptyTrashRpc,
  exportMessageRpc,
  getAttachmentRpc,
  getMessageRawRpc,
  getMessageRpc,
  getTriggersStateRpc,
  listAccountMailboxesRpc,
  listMessagesRpc,
  listStateRpc,
  reorderTriggerRulesRpc,
  resetTriggerRuleSessionRpc,
  retryTriggerRunRpc,
  saveAccountRpc,
  saveDraftRpc,
  saveTriggerConfigRpc,
  saveTriggerRuleRpc,
  searchEmailAttachmentsRpc,
  sendEmailRpc,
  syncAccountsRpc,
  testAccountRpc,
  translateMessageRpc,
  updateMessageRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const service = new EmailService({ notifications: server.notifications });
  service.configure({ syncIntervalMinutes: 5, notifyNewMail: true });
  const cleanLaunch = new CleanLaunchManager({ dataDir: service.storage.dataDir });
  const agentTools = new EmailAgentTools(service, undefined, { cleanLaunch });
  const settings = server.registerSettings(EmailSettings);
  let translateSettings: TranslateSettingsConfig = { ...DEFAULT_TRANSLATE_SETTINGS };

  const applySettings = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (state.status === "ready") {
      service.configure({
        syncIntervalMinutes: state.values.syncIntervalMinutes,
        notifyNewMail: state.values.notifyNewMail,
      });
      agentTools.configure({
        aiToolsEnabled: state.values.aiToolsEnabled,
        aiPermissionMode: state.values.aiPermissionMode,
        aiAllowedActions: state.values.aiAllowedActions,
        // Plan C CoC: general background agents are always disabled;
        // background email automation is explicitly authorized via Email Automations rules.
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: state.values.aiAllowedAccountIds,
      });
      translateSettings = {
        provider: state.values.translateProvider ?? "",
        model: state.values.translateModel ?? "",
        thinking: state.values.translateThinking ?? "",
        customPrompt: state.values.translateCustomPrompt ?? "",
      };
    } else {
      agentTools.configure({ aiToolsEnabled: false });
      translateSettings = { ...DEFAULT_TRANSLATE_SETTINGS };
    }
  };

  const settingsReady = settings
    .read()
    .then(applySettings)
    .catch(() => {
      agentTools.configure({ aiToolsEnabled: false });
      translateSettings = { ...DEFAULT_TRANSLATE_SETTINGS };
    });
  const stopSettings = settings.subscribe((state) => {
    applySettings(state);
  });

  const serverPaseo = (server as unknown as { paseo?: PaseoApi }).paseo ?? null;
  const translator = new EmailTranslator(service, {
    getAiConfig: () => agentTools.getConfig(),
    getTranslateConfig: () => translateSettings,
    settingsReady,
  });
  const triggers = new EmailTriggerEngine({
    service,
    notifications: server.notifications,
    getAiConfig: () => agentTools.getConfig(),
    settingsReady,
    serverPaseo,
  });

  agentTools.setTriggerIntegration({
    resolveActiveContext: (agentId) => triggers.resolveActiveAgentContext(agentId),
    resolveActiveOrigin: (agentId) => triggers.resolveActiveAgentOrigin(agentId),
    recordAction: (runId, record) => triggers.recordAction(runId, record),
    onContextPaseo: (paseo) => triggers.observeContextPaseo(paseo),
  });

  const stopAgentTools = agentTools.install(server, { ready: settingsReady });
  triggers.start();

  server.handle(listStateRpc, async (_input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return service.getState();
  });

  server.handle(listMessagesRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return service.listMessages(input);
  });

  server.handle(getMessageRpc, async (input) => ({
    message: await service.getMessage(input.accountId, input.id),
  }));

  server.handle(getMessageRawRpc, async (input) =>
    service.getMessageRaw(input.accountId, input.id, { full: input.full }),
  );

  server.handle(translateMessageRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return translator.translate(context.paseo, input);
  });

  server.handle(testAccountRpc, async (input) => service.testAccount(input));

  server.handle(saveAccountRpc, async (input) => ({
    account: await service.saveAccount(input),
  }));

  server.handle(deleteAccountRpc, async (input) => {
    await service.deleteAccount(input.accountId);
    return { ok: true };
  });

  server.handle(listAccountMailboxesRpc, async (input) => service.listAccountMailboxes(input));

  server.handle(syncAccountsRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return service.syncAccounts({ accountId: input.accountId, notify: false });
  });

  server.handle(updateMessageRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return {
      message: await service.updateMessage({ ...input, optimistic: true }),
    };
  });

  server.handle(deleteMessageRpc, async (input) => {
    await service.deleteMessagePermanently(input.accountId, input.id, { optimistic: true });
    return { ok: true };
  });

  server.handle(batchMessagesRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return service.batchMessages(input, { optimistic: true });
  });

  server.handle(emptyTrashRpc, async (input) => ({
    deleted: await service.emptyTrash(input.accountId, { optimistic: true }),
  }));

  server.handle(emptySpamRpc, async (input) => ({
    deleted: await service.emptySpam(input.accountId, { optimistic: true }),
  }));

  server.handle(sendEmailRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return {
      message: await service.sendEmail(input),
    };
  });

  server.handle(saveDraftRpc, async (input) => ({
    message: await service.saveDraft(input),
  }));

  server.handle(getAttachmentRpc, async (input) => service.getAttachment(input));

  server.handle(exportMessageRpc, async (input) => service.exportMessage(input));

  server.handle(searchEmailAttachmentsRpc, async (input) =>
    agentTools.searchAttachments(input.query),
  );

  server.handle(getTriggersStateRpc, async (_input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return triggers.getState();
  });

  server.handle(saveTriggerConfigRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return { config: await triggers.saveConfig(input) };
  });

  server.handle(saveTriggerRuleRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return { rule: await triggers.saveRule(input) };
  });

  server.handle(deleteTriggerRuleRpc, async (input) => {
    await triggers.deleteRule(input.id);
    return { ok: true };
  });

  server.handle(reorderTriggerRulesRpc, async (input) => ({
    rules: await triggers.reorderRules(input.ruleIds),
  }));

  server.handle(resetTriggerRuleSessionRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return { rule: await triggers.resetRuleSession(input.id, context.paseo) };
  });

  server.handle(retryTriggerRunRpc, async (input, context) => {
    triggers.observeContextPaseo(context.paseo);
    return triggers.retryRun(input.runId, context.paseo);
  });

  server.handle(clearTriggerRunsRpc, async () => ({
    cleared: await triggers.clearRuns(),
  }));

  server.handle(emailEventsSub, (_input, context) => {
    const releaseSubPaseo = triggers.registerSubscriptionPaseo(context.paseo);
    const unsubscribe = service.subscribe((event) => {
      void context.push(event).catch(() => {});
    });
    return () => {
      unsubscribe();
      releaseSubPaseo();
    };
  });

  return () => {
    translator.clearCache();
    triggers.dispose();
    stopAgentTools();
    stopSettings();
    service.dispose();
  };
}
