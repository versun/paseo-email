import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import test from "node:test";
import vm from "node:vm";
import type { PaseoAgentCreateOptions, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type {
  PluginHookContext,
  PluginLaunchWrap,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import {
  EMAIL_TRANSLATE_METADATA_KEY,
  EMAIL_TRIGGER_METADATA_KEY,
  EmailAgentTools,
  parseEmailTriggerMetadata,
  type EmailTriggerAgentMetadata,
} from "../server/agent-tools";
import {
  CleanLaunchManager,
  resolveCleanLaunchWrap,
  resolveProviderLaunchWrapSupport,
  WINDOWS_CLEAN_LAUNCH_SCRIPT,
} from "../server/clean-launch";
import { EmailService } from "../server/service";
import { EmailTriggerEngine } from "../server/triggers";
import {
  buildCleanLaunchArgv,
  getCleanLaunchSupportLevel,
  normalizeCleanLaunchProviderId,
  resolveCleanLaunchProfile,
} from "../shared/clean-launch";
import { TriggerRuleInputSchema, TriggerRuleSchema } from "../shared/contracts";

test("buildCleanLaunchArgv rewrites pi, omp, antigravity, devin, and claude idempotently and skips probes", () => {
  const devinCfg = "/tmp/empty-devin-config.json";

  // Pi: injects all clean flags while keeping Paseo's explicit --extension bridge.
  const pi = buildCleanLaunchArgv({
    providerHint: "pi",
    command: "/usr/local/bin/pi",
    args: ["--mode", "rpc", "--extension", "/paseo/host-tools.ts"],
  });
  assert.equal(pi.matchedProfile, "pi");
  assert.deepEqual(pi.args, [
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--mode",
    "rpc",
    "--extension",
    "/paseo/host-tools.ts",
  ]);

  // Pi with --mcp-config omits --no-mcp and respects short aliases.
  const piExisting = buildCleanLaunchArgv({
    providerHint: "pi-fast",
    command: "pi",
    args: ["-ne", "-ns", "--mcp-config", "/tmp/mcp.json", "--mode", "rpc"],
  });
  assert.deepEqual(piExisting.appliedFlags, ["--no-prompt-templates", "--no-themes"]);

  // OMP
  const omp = buildCleanLaunchArgv({
    providerHint: "omp",
    command: "omp",
    args: ["--mode", "rpc"],
  });
  assert.deepEqual(omp.args, ["--no-skills", "--no-title", "--mode", "rpc"]);

  // Antigravity ACP
  const agy = buildCleanLaunchArgv({
    providerHint: "antigravity",
    command: "agy",
    args: ["acp", "--stdio"],
  });
  assert.deepEqual(agy.args, ["acp", "--include-default-customizations=false", "--stdio"]);

  // Devin ACP: --config before `acp`, --process-model after `acp`
  const devin = buildCleanLaunchArgv({
    providerHint: "devin",
    command: "devin",
    args: ["acp", "--model", "opus"],
    devinEmptyConfigPath: devinCfg,
  });
  assert.deepEqual(devin.args, [
    "--config",
    devinCfg,
    "acp",
    "--process-model",
    "in-process",
    "--model",
    "opus",
  ]);

  // Custom provider ID falls back to command basename
  const customDevin = buildCleanLaunchArgv({
    providerHint: "my-custom-acp",
    command: "/Users/me/.local/bin/devin",
    args: ["acp"],
    devinEmptyConfigPath: devinCfg,
  });
  assert.equal(customDevin.matchedProfile, "devin");
  assert.deepEqual(customDevin.args, [
    "--config",
    devinCfg,
    "acp",
    "--process-model",
    "in-process",
  ]);

  // Paseo also runs an ACP session's terminal commands behind the same wrap: only Devin's own
  // `acp` launch may be rewritten, every other command must run exactly as requested.
  for (const [command, args] of [
    ["bash", ["-c", "ls -la && git status"]],
    ["git", ["status"]],
  ] as const) {
    const shellCommand = buildCleanLaunchArgv({
      providerHint: "devin",
      command,
      args,
      devinEmptyConfigPath: devinCfg,
    });
    assert.equal(shellCommand.command, command);
    assert.deepEqual(shellCommand.args, args);
    assert.deepEqual(shellCommand.appliedFlags, []);
  }

  // Claude
  const claude = buildCleanLaunchArgv({
    providerHint: "claude",
    command: "/opt/bin/claude",
    args: ["--output-format", "stream-json"],
  });
  assert.deepEqual(claude.args, ["--output-format", "stream-json", "--disable-slash-commands"]);

  // Provider/model spec normalizes cleanly
  assert.equal(normalizeCleanLaunchProviderId("pi/gpt-5-mini"), "pi");
  assert.equal(resolveCleanLaunchProfile("pi/gpt-5-mini")?.id, "pi");

  // Version & help probes MUST pass through untouched
  for (const probe of [["--version"], ["-v"], ["-V"], ["--help"], ["acp", "--help"]]) {
    const res = buildCleanLaunchArgv({
      providerHint: "claude",
      command: "claude",
      args: probe,
      devinEmptyConfigPath: devinCfg,
    });
    assert.equal(res.skippedReason, "probe");
    assert.deepEqual(res.args, probe);
  }

  // Support levels
  assert.equal(getCleanLaunchSupportLevel("pi", true), "full");
  assert.equal(getCleanLaunchSupportLevel("antigravity", true), "partial");
  assert.equal(getCleanLaunchSupportLevel("devin", true), "partial");
  assert.equal(getCleanLaunchSupportLevel("pi", false), "passthrough");
  assert.equal(resolveCleanLaunchProfile("codex"), null);
});

test("CleanLaunchManager POSIX and Windows wrappers execute and preserve exact argv boundaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-email-clean-wrap-"));
  try {
    const echoScript = join(dir, "echo-argv.mjs");
    writeFileSync(
      echoScript,
      `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    chmodSync(echoScript, 0o755);

    const trickyArg = `hello "world" 'a' * $HOME\nline2`;

    if (process.platform !== "win32") {
      const posixMgr = new CleanLaunchManager({ dataDir: dir, platform: "darwin" });
      const assets = await posixMgr.ensureReady();
      assert.deepEqual(JSON.parse(readFileSync(assets.devinEmptyConfigPath, "utf8")), {
        hooks: {},
      });

      const runPosix = async (providerId: string, args: string[]) => {
        const built = await posixMgr.buildLaunchWrap(providerId);
        assert.ok(built.wrap, `expected POSIX wrap for ${providerId}`);
        const [exe, ...wrapArgs] = built.wrap;
        const out = execFileSync(exe, [...wrapArgs, echoScript, ...args], { encoding: "utf8" });
        return JSON.parse(out) as string[];
      };

      assert.deepEqual(
        await runPosix("pi", ["--mode", "rpc", "--extension", "/path/with space/ext.ts", trickyArg]),
        [
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-mcp",
          "--mode",
          "rpc",
          "--extension",
          "/path/with space/ext.ts",
          trickyArg,
        ],
      );

      assert.deepEqual(await runPosix("antigravity", ["acp", "--stdio", trickyArg]), [
        "acp",
        "--include-default-customizations=false",
        "--stdio",
        trickyArg,
      ]);

      assert.deepEqual(await runPosix("devin", ["acp", "--model", "opus", trickyArg]), [
        "--config",
        assets.devinEmptyConfigPath,
        "acp",
        "--process-model",
        "in-process",
        "--model",
        "opus",
        trickyArg,
      ]);

      // Terminal commands of a Devin ACP session run behind the same wrap and must stay untouched.
      assert.deepEqual(await runPosix("devin", ["-c", trickyArg]), ["-c", trickyArg]);
      const devinWrap = (await posixMgr.buildLaunchWrap("devin")).wrap;
      assert.ok(devinWrap);
      assert.equal(
        execFileSync(devinWrap[0], [...devinWrap.slice(1), "bash", "-c", "printf 'a b' && printf ok"], {
          encoding: "utf8",
        }),
        "a bok",
      );

      assert.deepEqual(await runPosix("claude", ["--version"]), ["--version"]);
      assert.deepEqual(await runPosix("unknown-provider", ["run", trickyArg]), ["run", trickyArg]);
    }

    // Windows Node wrapper execution & .cmd/.bat handling
    const winMgr = new CleanLaunchManager({
      dataDir: join(dir, "win"),
      platform: "win32",
      resolveWindowsNode: () => process.execPath,
    });
    const winAssets = await winMgr.ensureReady();
    const winDevinWrap = await winMgr.buildLaunchWrap("devin");
    assert.ok(winDevinWrap.wrap);
    const [winExe, ...winWrapArgs] = winDevinWrap.wrap;
    const winOut = execFileSync(
      winExe,
      [...winWrapArgs, process.execPath, echoScript, "acp", "--model", "opus"],
      { encoding: "utf8" },
    );
    assert.deepEqual(JSON.parse(winOut), [
      "--config",
      winAssets.devinEmptyConfigPath,
      "acp",
      "--process-model",
      "in-process",
      "--model",
      "opus",
    ]);

    const winShellOut = execFileSync(
      winExe,
      [...winWrapArgs, process.execPath, echoScript, "/c", "git status"],
      { encoding: "utf8" },
    );
    assert.deepEqual(JSON.parse(winShellOut), ["/c", "git status"]);

    // Windows without standalone node.exe gracefully skips wrap
    const winNoNode = new CleanLaunchManager({
      dataDir: join(dir, "win-no-node"),
      platform: "win32",
      resolveWindowsNode: () => null,
    });
    const skipped = await winNoNode.buildLaunchWrap("pi");
    assert.equal(skipped.wrap, null);

    // Simulated Windows .cmd handling via vm
    const spawns: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const fakeProcess = {
      platform: "win32",
      argv: [
        "node.exe",
        "clean-launch.cjs",
        "pi",
        "C:\\empty.json",
        "pi",
        "--mode",
        "rpc",
      ],
      env: {
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        PATH: "C:\\npm",
      },
      pid: 12345,
      on: () => {},
      kill: () => {},
      stderr: { write: () => {} },
      exit: (code: number) => {
        throw new Error(`__EXIT_${code}__`);
      },
    };
    const fakeRequire = (id: string) => {
      if (id === "node:child_process") {
        return {
          spawn(cmd: string, args: string[], opts: Record<string, unknown>) {
            spawns.push({ cmd, args, opts });
            return { on: () => {}, kill: () => {} };
          },
        };
      }
      if (id === "node:fs") {
        return {
          statSync(p: string) {
            if (p === "C:\\npm\\pi.CMD") return { isFile: () => true };
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          },
        };
      }
      if (id === "node:path") {
        return { extname: win32Path.extname, join: win32Path.join };
      }
      throw new Error(`unexpected require: ${id}`);
    };
    vm.runInNewContext(WINDOWS_CLEAN_LAUNCH_SCRIPT, {
      require: fakeRequire,
      process: fakeProcess,
    });
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]!.cmd, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(spawns[0]!.opts.windowsVerbatimArguments, true);
    assert.match(spawns[0]!.args[3]!, /--no-extensions --no-skills/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveProviderLaunchWrapSupport and resolveCleanLaunchWrap guard provider support and existing wraps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-wrap-guard-"));
  try {
    const cleanLaunch = new CleanLaunchManager({ dataDir: dir });
    const paseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "pi", launchWrap: true },
            { provider: "claude", launchWrap: false },
            { provider: "codex" },
          ],
        }),
      },
    } as unknown as PaseoApi;

    assert.equal(await resolveProviderLaunchWrapSupport(paseo, "pi"), true);
    assert.equal(await resolveProviderLaunchWrapSupport(paseo, "pi/gpt-5"), true);
    assert.equal(await resolveProviderLaunchWrapSupport(paseo, "claude"), false);
    assert.equal(await resolveProviderLaunchWrapSupport(paseo, "codex"), false);
    assert.equal(await resolveProviderLaunchWrapSupport(undefined, "pi"), false);

    // Enabled + supported -> returns wrap
    const wrap = await resolveCleanLaunchWrap({
      enabled: true,
      providerId: "pi",
      cleanLaunch,
      paseo,
    });
    assert.ok(wrap && wrap.length >= 4);

    // Existing wrap from another plugin -> returns undefined (do not override)
    const existing: PluginLaunchWrap = ["/usr/bin/env", "FOO=1"];
    assert.equal(
      await resolveCleanLaunchWrap({
        enabled: true,
        existingWrap: existing,
        providerId: "pi",
        cleanLaunch,
        paseo,
      }),
      undefined,
    );

    // Disabled -> returns undefined
    assert.equal(
      await resolveCleanLaunchWrap({
        enabled: false,
        providerId: "pi",
        cleanLaunch,
        paseo,
      }),
      undefined,
    );

    // Unsupported provider -> returns undefined
    assert.equal(
      await resolveCleanLaunchWrap({
        enabled: true,
        providerId: "claude",
        cleanLaunch,
        paseo,
      }),
      undefined,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("EmailAgentTools agent.open.before applies clean launchWrap to translation and owned triggers, never to existing_agent or interactive chats", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-open-wrap-"));
  try {
    const service = new EmailService({ dataDir: dir });
    const cleanLaunch = new CleanLaunchManager({ dataDir: dir });
    const tools = new EmailAgentTools(
      service,
      {
        aiToolsEnabled: true,
        aiPermissionMode: "full",
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: [],
      },
      { cleanLaunch },
    );

    let activeTriggerCtx: EmailTriggerAgentMetadata | null = null;
    tools.setTriggerIntegration({
      resolveActiveContext: () => activeTriggerCtx,
    });

    type OpenBeforeFn = (
      payload: { request: PluginSessionOpenRequest },
      context: PluginHookContext,
    ) => Promise<PluginSessionOpenRequest | undefined>;

    let openHook: OpenBeforeFn | undefined;
    const fakeServer = {
      addHook: (name: string, fn: OpenBeforeFn) => {
        if (name === "agent.open.before") openHook = fn;
        return () => {};
      },
    } as unknown as PluginServerContext;

    tools.install(fakeServer);
    assert.ok(openHook);

    const paseoWithWrap = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "pi", launchWrap: true },
            { provider: "antigravity", launchWrap: true },
            { provider: "codex", launchWrap: false },
          ],
        }),
      },
    } as unknown as PaseoApi;
    const hookCtx = {
      paseo: paseoWithWrap,
      signal: new AbortController().signal,
    } as PluginHookContext;

    const makeReq = (
      overrides: Partial<PluginSessionOpenRequest>,
    ): PluginSessionOpenRequest =>
      ({
        agentId: "agent-1",
        workspaceId: "ws-1",
        provider: "pi",
        cwd: dir,
        reason: "create",
        purpose: "interactive",
        title: "Test",
        background: true,
        labels: {},
        metadata: {},
        capabilities: {
          tools: true,
          disabledTools: [],
          appendSystemPrompt: true,
          mcpServers: true,
        },
        tools: [],
        appendSystemPrompt: [],
        env: {},
        mcpServers: {},
        ...overrides,
      }) as PluginSessionOpenRequest;

    // 1. Email Translation session -> gets launchWrap, NO email tools, NO email system prompt!
    const translateRes = await openHook!(
      {
        request: makeReq({
          provider: "pi",
          metadata: { [EMAIL_TRANSLATE_METADATA_KEY]: true },
          labels: { [EMAIL_TRANSLATE_METADATA_KEY]: "1" },
        }),
      },
      hookCtx,
    );
    assert.ok(translateRes, "expected wrap result for email.translate");
    assert.ok(translateRes.wrap, "expected clean launch wrap on email.translate");
    assert.equal(translateRes.tools.length, 0, "translation must remain tool-free");
    assert.equal(translateRes.appendSystemPrompt?.length ?? 0, 0);

    // 1b. Translation on unsupported provider -> returns undefined
    const translateNoWrap = await openHook!(
      {
        request: makeReq({
          provider: "codex",
          metadata: { [EMAIL_TRANSLATE_METADATA_KEY]: true },
        }),
      },
      hookCtx,
    );
    assert.equal(translateNoWrap, undefined);

    // 1c. Translation when another plugin already set wrap -> returns undefined (preserves existing)
    const translateExistingWrap = await openHook!(
      {
        request: makeReq({
          provider: "pi",
          wrap: ["/usr/bin/env", "X=1"],
          metadata: { [EMAIL_TRANSLATE_METADATA_KEY]: true },
        }),
      },
      hookCtx,
    );
    assert.equal(translateExistingWrap, undefined);

    // 1d. History open -> always skipped
    const historyRes = await openHook!(
      {
        request: makeReq({
          purpose: "history",
          metadata: { [EMAIL_TRANSLATE_METADATA_KEY]: true },
        }),
      },
      hookCtx,
    );
    assert.equal(historyRes, undefined);

    // 2. Owned Email Trigger session (default cleanLaunch: true) -> gets BOTH email tools AND launchWrap!
    const ownedTriggerMeta = {
      [EMAIL_TRIGGER_METADATA_KEY]: {
        runId: "run-1",
        ruleId: "rule-1",
        executionMode: "safe_triage",
        allowedActions: ["move", "mark_read"],
        allowedAccountIds: [],
        allowCascade: false,
        cascadeDepth: 0,
      },
    };
    const triggerRes = await openHook!(
      {
        request: makeReq({
          provider: "antigravity",
          metadata: ownedTriggerMeta,
          labels: { "email.trigger.rule": "rule-1", "email.trigger.mode": "safe_triage" },
        }),
      },
      hookCtx,
    );
    assert.ok(triggerRes);
    assert.ok(triggerRes.tools.length > 0, "expected email tools attached");
    assert.ok(triggerRes.wrap, "expected clean launch wrap on owned trigger session");

    // 2b. Owned trigger session when capabilities.tools === false -> still applies launchWrap!
    const triggerNoToolsRes = await openHook!(
      {
        request: makeReq({
          provider: "pi",
          metadata: ownedTriggerMeta,
          labels: { "email.trigger.rule": "rule-1" },
          capabilities: {
            tools: false,
            disabledTools: [],
            appendSystemPrompt: true,
            mcpServers: true,
          },
        }),
      },
      hookCtx,
    );
    assert.ok(triggerNoToolsRes);
    assert.equal(triggerNoToolsRes.tools.length, 0);
    assert.ok(triggerNoToolsRes.wrap, "expected launchWrap even when no plugin tools are attached");

    // 2c. Owned trigger session with cleanLaunch: false -> email tools attached, NO wrap!
    const triggerOptOutRes = await openHook!(
      {
        request: makeReq({
          provider: "pi",
          metadata: {
            [EMAIL_TRIGGER_METADATA_KEY]: {
              ...ownedTriggerMeta[EMAIL_TRIGGER_METADATA_KEY],
              cleanLaunch: false,
            },
          },
          labels: { "email.trigger.rule": "rule-1" },
        }),
      },
      hookCtx,
    );
    assert.ok(triggerOptOutRes);
    assert.ok(triggerOptOutRes.tools.length > 0);
    assert.equal(triggerOptOutRes.wrap, undefined);

    // 3. existing_agent trigger run (active in-memory context, NO stored email.trigger metadata/labels)
    //    -> email tools attached, NO launchWrap (never alters user's interactive session)!
    activeTriggerCtx = {
      runId: "run-existing",
      ruleId: "rule-existing",
      executionMode: "safe_triage",
      allowedActions: ["move"],
      allowedAccountIds: [],
      allowCascade: false,
      cascadeDepth: 0,
      cleanLaunch: true,
    };
    const existingAgentRes = await openHook!(
      {
        request: makeReq({
          provider: "pi",
          background: false,
          metadata: {},
          labels: {},
        }),
      },
      hookCtx,
    );
    assert.ok(existingAgentRes);
    assert.ok(existingAgentRes.tools.length > 0);
    assert.equal(
      existingAgentRes.wrap,
      undefined,
      "existing_agent user session must not receive clean launch wrap",
    );
    activeTriggerCtx = null;

    // 4. Normal interactive user session -> email tools attached, NO launchWrap!
    const interactiveRes = await openHook!(
      {
        request: makeReq({
          provider: "pi",
          background: false,
          metadata: {},
          labels: {},
        }),
      },
      hookCtx,
    );
    assert.ok(interactiveRes);
    assert.ok(interactiveRes.tools.length > 0);
    assert.equal(
      interactiveRes.wrap,
      undefined,
      "regular interactive user sessions must not receive clean launch wrap",
    );

    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TriggerRule cleanLaunch defaults to true, persists in agent metadata, and resets reuse_own session when toggled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-email-trigger-clean-"));
  try {
    // Backward-compatible schema defaults
    const parsedInput = TriggerRuleInputSchema.parse({
      name: "Fast Triage",
      event: "on_receive",
      prompt: "Check if spam",
    });
    assert.equal(parsedInput.cleanLaunch, undefined);

    const parsedLegacyRule = TriggerRuleSchema.parse({
      id: "trg_legacy",
      name: "Legacy Rule",
      event: "on_receive",
      prompt: "Check if spam",
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
    });
    assert.equal(parsedLegacyRule.cleanLaunch, true);

    // Full Agent rules skip CLI plugins by default too
    assert.equal(
      TriggerRuleSchema.parse({
        ...parsedLegacyRule,
        cleanLaunch: undefined,
        executionMode: "full_agent",
        workspaceId: "ws-1",
      }).cleanLaunch,
      true,
    );

    // parseEmailTriggerMetadata defaults missing cleanLaunch to true and respects false
    assert.equal(
      parseEmailTriggerMetadata({
        [EMAIL_TRIGGER_METADATA_KEY]: { ruleId: "r1" },
      })?.cleanLaunch,
      true,
    );
    assert.equal(
      parseEmailTriggerMetadata({
        [EMAIL_TRIGGER_METADATA_KEY]: { ruleId: "r1", cleanLaunch: false },
      })?.cleanLaunch,
      false,
    );

    // Engine saveRule + reuse_own invalidation when cleanLaunch changes
    const service = new EmailService({ dataDir: dir });
    const createdCalls: PaseoAgentCreateOptions[] = [];
    const archivedAgents: string[] = [];
    const fakePaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "pi",
              enabled: true,
              status: "ready",
              launchWrap: true,
              models: [{ id: "gpt-5-mini", label: "GPT-5 Mini", isDefault: true }],
            },
          ],
        }),
      },
      agents: {
        create: async (opts: PaseoAgentCreateOptions) => {
          createdCalls.push(opts);
          return {
            id: `agent-reuse-${createdCalls.length}`,
            workspaceId: "ws-tmp",
            archivedAt: null,
            current: () => ({ id: `agent-reuse-${createdCalls.length}`, workspaceId: "ws-tmp" }),
            waitForFinish: async () => ({
              status: "idle" as const,
              final: null,
              error: null,
              lastMessage: "done",
            }),
            archive: async () => {
              archivedAgents.push(`agent-reuse-${createdCalls.length}`);
              return { archivedAt: new Date().toISOString() };
            },
          } as unknown as PaseoAgentHandle;
        },
        ref: (id: string) =>
          ({
            id,
            refresh: async () => ({ agent: { id, archivedAt: null, cwd: dir } }),
            archive: async () => {
              archivedAgents.push(id);
              return { archivedAt: new Date().toISOString() };
            },
          }) as unknown as PaseoAgentHandle,
      },
    } as unknown as PaseoApi;

    const engine = new EmailTriggerEngine({
      service,
      getAiConfig: () => ({
        aiToolsEnabled: true,
        aiPermissionMode: "draft_only",
        aiAllowBackgroundAgents: false,
        aiAllowedAccountIds: [],
      }),
      serverPaseo: fakePaseo,
    });

    const rule = await engine.saveRule({
      name: "Reuse Rule",
      enabled: true,
      event: "on_receive",
      includeRemoteSync: false,
      filter: { accountIds: [] },
      prompt: "Triage",
      executionMode: "safe_triage",
      allowedActions: ["move", "mark_read"],
      sessionMode: "reuse_own",
      autoArchive: true,
      cleanLaunch: true,
      stopOnMatch: false,
      allowCascade: false,
      notifyPolicy: "on_error",
      timeoutSeconds: 180,
    });
    assert.equal(rule.cleanLaunch, true);

    // Simulate bound reuse session
    await service.storage.mutateTriggersStore((store) => {
      const target = store.rules.find((r) => r.id === rule.id);
      if (target) {
        target.reuseAgentId = "agent-bound-1";
        target.reuseSessionSignature = "sig-1";
      }
    });

    // Saving unchanged cleanLaunch preserves reuseAgentId
    const unchanged = await engine.saveRule({
      ...rule,
      cleanLaunch: true,
    });
    assert.equal(unchanged.reuseAgentId, "agent-bound-1");

    // Toggling cleanLaunch -> false invalidates reuseAgentId & archives stale session
    const toggled = await engine.saveRule({
      ...rule,
      cleanLaunch: false,
    });
    assert.equal(toggled.cleanLaunch, false);
    assert.equal(toggled.reuseAgentId, null);
    assert.equal(toggled.reuseSessionSignature, null);

    engine.dispose();
    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
