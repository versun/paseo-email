import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import {
  normalizeCleanLaunchProviderId,
  resolveCleanLaunchProfile,
} from "../shared/clean-launch";

const EMPTY_DEVIN_CONFIG_CONTENT = '{"hooks":{}}\n';

/**
 * Pure POSIX `/bin/sh` launch wrapper using `exec "$cmd" "$@"` so:
 *  - No intermediate wrapper process remains alive; signals go straight to the provider PID.
 *  - No `ELECTRON_RUN_AS_NODE` or Node path leakage into provider child processes.
 *  - Exact argument boundaries (spaces, quotes, JSON, newlines, globs) are preserved without `eval`.
 *
 * Invocation: /bin/sh <script> <provider_hint> <devin_empty_config> <command> [args...]
 */
export const POSIX_CLEAN_LAUNCH_SCRIPT = `#!/bin/sh
set -eu

if [ "$#" -lt 3 ]; then
  exit 127
fi

provider_hint="$1"
devin_cfg="$2"
cmd="$3"
shift 3

# Pass version and help probes through untouched (e.g. Claude version check).
for a in "$@"; do
  case "$a" in
    --version|-v|-V|--help|-h)
      exec "$cmd" "$@"
      ;;
  esac
done

lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

match_profile() {
  case "$1" in
    pi|pi-*|pi_*) printf 'pi' ;;
    omp|omp-*|omp_*) printf 'omp' ;;
    antigravity|antigravity-*|antigravity_*|agy|agy-*|agy_*) printf 'antigravity' ;;
    devin|devin-*|devin_*) printf 'devin' ;;
    claude|claude-*|claude_*) printf 'claude' ;;
    *) printf '' ;;
  esac
}

base_cmd() {
  b="\${1##*/}"
  b="\${b##*\\\\}"
  b="$(lower "$b")"
  case "$b" in
    *.exe|*.cmd|*.bat|*.mjs|*.cjs) b="\${b%.*}" ;;
    *.sh|*.js) b="\${b%.*}" ;;
  esac
  printf '%s' "$b"
}

profile="$(match_profile "$(lower "$provider_hint")")"
if [ -z "$profile" ]; then
  profile="$(match_profile "$(base_cmd "$cmd")")"
fi

if [ -z "$profile" ]; then
  exec "$cmd" "$@"
fi

has_flag() {
  target="$1"
  shift
  for arg in "$@"; do
    if [ "$arg" = "$target" ]; then
      return 0
    fi
    case "$target" in
      --*)
        case "$arg" in
          "$target"=*) return 0 ;;
        esac
        ;;
    esac
  done
  return 1
}

case "$profile" in
  pi)
    if ! has_flag --no-mcp "$@" && ! has_flag --mcp-config "$@"; then
      set -- --no-mcp "$@"
    fi
    if ! has_flag --no-themes "$@"; then
      set -- --no-themes "$@"
    fi
    if ! has_flag --no-prompt-templates "$@" && ! has_flag -np "$@"; then
      set -- --no-prompt-templates "$@"
    fi
    if ! has_flag --no-skills "$@" && ! has_flag -ns "$@"; then
      set -- --no-skills "$@"
    fi
    if ! has_flag --no-extensions "$@" && ! has_flag -ne "$@"; then
      set -- --no-extensions "$@"
    fi
    exec "$cmd" "$@"
    ;;

  omp)
    if ! has_flag --no-title "$@"; then
      set -- --no-title "$@"
    fi
    if ! has_flag --no-skills "$@"; then
      set -- --no-skills "$@"
    fi
    exec "$cmd" "$@"
    ;;

  antigravity)
    has_acp=0
    for arg in "$@"; do
      if [ "$arg" = "acp" ]; then
        has_acp=1
        break
      fi
    done
    if [ "$has_acp" = 1 ]; then
      if ! has_flag --include-default-customizations "$@"; then
        count="$#"
        inserted=0
        i=0
        while [ "$i" -lt "$count" ]; do
          a="$1"
          shift
          set -- "$@" "$a"
          if [ "$inserted" = 0 ] && [ "$a" = "acp" ]; then
            set -- "$@" "--include-default-customizations=false"
            inserted=1
          fi
          i=$((i + 1))
        done
      fi
    else
      if ! has_flag --disable-slash-commands "$@"; then
        set -- "$@" "--disable-slash-commands"
      fi
    fi
    exec "$cmd" "$@"
    ;;

  devin)
    # Paseo runs an ACP session's terminal commands (bash, git, ...) behind the same wrap, so
    # anything without the acp subcommand is not Devin's own launch and must stay untouched.
    has_acp=0
    for arg in "$@"; do
      if [ "$arg" = "acp" ]; then
        has_acp=1
        break
      fi
    done
    if [ "$has_acp" = 0 ]; then
      exec "$cmd" "$@"
    fi
    need_cfg=0
    if [ -n "$devin_cfg" ] && ! has_flag --config "$@"; then
      need_cfg=1
    fi
    need_pm=0
    if ! has_flag --process-model "$@"; then
      need_pm=1
    fi
    count="$#"
    inserted=0
    i=0
    while [ "$i" -lt "$count" ]; do
      a="$1"
      shift
      if [ "$inserted" = 0 ] && [ "$a" = "acp" ]; then
        if [ "$need_cfg" = 1 ]; then
          set -- "$@" --config "$devin_cfg"
        fi
        set -- "$@" "$a"
        if [ "$need_pm" = 1 ]; then
          set -- "$@" --process-model in-process
        fi
        inserted=1
      else
        set -- "$@" "$a"
      fi
      i=$((i + 1))
    done
    exec "$cmd" "$@"
    ;;

  claude)
    if ! has_flag --disable-slash-commands "$@"; then
      set -- "$@" "--disable-slash-commands"
    fi
    exec "$cmd" "$@"
    ;;
esac

exec "$cmd" "$@"
`;

/**
 * Windows Node.js fallback wrapper mirroring the same provider rewrite rules.
 * Invocation: node.exe <script> <provider_hint> <devin_empty_config> <command> [args...]
 */
export const WINDOWS_CLEAN_LAUNCH_SCRIPT = `"use strict";
const { spawn } = require("node:child_process");
const { statSync } = require("node:fs");
const { extname, join } = require("node:path");

const [, , providerHint = "", devinCfg = "", command, ...origArgs] = process.argv;
if (!command) process.exit(127);

const PROBE_FLAGS = new Set(["--version", "-v", "-V", "--help", "-h"]);
const hasFlag = (args, candidates) =>
  args.some((arg) =>
    candidates.some((flag) => arg === flag || (flag.startsWith("--") && arg.startsWith(flag + "="))),
  );
const matchProfile = (raw) => {
  const token = String(raw || "").trim().toLowerCase();
  if (!token) return null;
  if (token === "pi" || token.startsWith("pi-") || token.startsWith("pi_")) return "pi";
  if (token === "omp" || token.startsWith("omp-") || token.startsWith("omp_")) return "omp";
  if (
    token === "antigravity" || token === "agy" ||
    token.startsWith("antigravity-") || token.startsWith("antigravity_") ||
    token.startsWith("agy-") || token.startsWith("agy_")
  ) return "antigravity";
  if (token === "devin" || token.startsWith("devin-") || token.startsWith("devin_")) return "devin";
  if (token === "claude" || token.startsWith("claude-") || token.startsWith("claude_")) return "claude";
  return null;
};
const stripExt = (cmd) => {
  const norm = String(cmd).replace(/\\\\/g, "/");
  return norm.slice(norm.lastIndexOf("/") + 1).toLowerCase().replace(/\\.(?:exe|cmd|bat|sh|mjs|cjs|js)$/i, "");
};
const readEnv = (env, name) => {
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key] || undefined;
  }
  return undefined;
};
const findWindowsCommand = (name, env) => {
  if (name.includes("/") || name.includes("\\\\") || extname(name)) return null;
  const exts = (readEnv(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const dirs = (readEnv(env, "PATH") || "").split(";").filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return null;
};
const isBatchScript = (target) => {
  const ext = extname(target).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
};
const CMD_METACHARS = /([()\\][%!^"\`<>&|;, *?])/g;
const NEEDS_CMD_ESCAPE = /[()\\][%!^"\`<>&|;, *?=\\t]/;
const escapeCmdArg = (arg, twice) => {
  const quoted = '"' + arg.replace(/(\\\\*)"/g, '$1$1\\\\"').replace(/(\\\\*)$/, "$1$1") + '"';
  const escaped = quoted.replace(CMD_METACHARS, "^$1");
  return twice ? escaped.replace(CMD_METACHARS, "^$1") : escaped;
};
const quoteCmdCommand = (cmd) => {
  if (cmd.startsWith('"') && cmd.endsWith('"')) return cmd;
  if (cmd === "" || /[\\s()!^"<>&|%;,=]/.test(cmd)) return '"' + cmd + '"';
  return cmd;
};
const buildWindowsCmdLine = (target, args) => {
  const escaped = args.map((arg) => {
    if (/[\\r\\n]/.test(arg)) {
      throw new Error("cmd.exe cannot pass an argument with a line break to " + target);
    }
    if (arg !== "" && !NEEDS_CMD_ESCAPE.test(arg)) return arg;
    return escapeCmdArg(arg, arg.includes('"'));
  });
  return '"' + [quoteCmdCommand(target), ...escaped].join(" ") + '"';
};

let nextArgs = origArgs;
if (!origArgs.some((a) => PROBE_FLAGS.has(a))) {
  const profile = matchProfile(providerHint) || matchProfile(stripExt(command));
  if (profile === "pi") {
    const inject = [];
    if (!hasFlag(origArgs, ["--no-extensions", "-ne"])) inject.push("--no-extensions");
    if (!hasFlag(origArgs, ["--no-skills", "-ns"])) inject.push("--no-skills");
    if (!hasFlag(origArgs, ["--no-prompt-templates", "-np"])) inject.push("--no-prompt-templates");
    if (!hasFlag(origArgs, ["--no-themes"])) inject.push("--no-themes");
    if (!hasFlag(origArgs, ["--no-mcp", "--mcp-config"])) inject.push("--no-mcp");
    nextArgs = [...inject, ...origArgs];
  } else if (profile === "omp") {
    const inject = [];
    if (!hasFlag(origArgs, ["--no-skills"])) inject.push("--no-skills");
    if (!hasFlag(origArgs, ["--no-title"])) inject.push("--no-title");
    nextArgs = [...inject, ...origArgs];
  } else if (profile === "antigravity") {
    const acpIdx = origArgs.indexOf("acp");
    if (acpIdx >= 0) {
      if (!hasFlag(origArgs, ["--include-default-customizations"])) {
        nextArgs = [...origArgs.slice(0, acpIdx + 1), "--include-default-customizations=false", ...origArgs.slice(acpIdx + 1)];
      }
    } else if (!hasFlag(origArgs, ["--disable-slash-commands"])) {
      nextArgs = [...origArgs, "--disable-slash-commands"];
    }
  } else if (profile === "devin") {
    // Only Devin's own acp launch: an ACP session's terminal commands run behind the same wrap.
    const acpIdx = origArgs.indexOf("acp");
    if (acpIdx >= 0) {
      const before = devinCfg && !hasFlag(origArgs, ["--config"]) ? ["--config", devinCfg] : [];
      const after = !hasFlag(origArgs, ["--process-model"]) ? ["--process-model", "in-process"] : [];
      nextArgs = [...origArgs.slice(0, acpIdx), ...before, origArgs[acpIdx], ...after, ...origArgs.slice(acpIdx + 1)];
    }
  } else if (profile === "claude") {
    if (!hasFlag(origArgs, ["--disable-slash-commands"])) {
      nextArgs = [...origArgs, "--disable-slash-commands"];
    }
  }
}

let spawnCmd = command;
let spawnArgs = nextArgs;
const spawnOpts = { stdio: "inherit", windowsHide: true, shell: false };
if (process.platform === "win32") {
  const resolved = findWindowsCommand(command, process.env) || command;
  if (isBatchScript(resolved)) {
    try {
      spawnCmd = readEnv(process.env, "ComSpec") || "cmd.exe";
      spawnArgs = ["/d", "/s", "/c", buildWindowsCmdLine(resolved, nextArgs)];
      spawnOpts.windowsVerbatimArguments = true;
    } catch (err) {
      process.stderr.write(String(err && err.message ? err.message : err) + "\\n");
      process.exit(127);
    }
  } else {
    spawnCmd = resolved;
  }
}

const child = spawn(spawnCmd, spawnArgs, spawnOpts);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    try { child.kill(sig); } catch {}
  });
}
child.on("error", (err) => {
  process.stderr.write(String(err && err.message ? err.message : err) + "\\n");
  process.exit(127);
});
child.on("exit", (code, signal) => {
  if (signal) {
    try { process.kill(process.pid, signal); } catch {}
    process.exit(1);
  }
  process.exit(code ?? 1);
});
`;

function defaultPluginDataDir(): string {
  return (
    process.env.PASEO_EMAIL_DATA_DIR?.trim() ||
    join(homedir(), ".paseo", "plugin-data", "paseo-email")
  );
}

async function syncFileIfChanged(filePath: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    const existing = await readFile(filePath, "utf8");
    if (existing === content) {
      await chmod(filePath, mode).catch(() => {});
      return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  let renamed = false;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode, flag: "wx" });
    await chmod(tmpPath, mode).catch(() => {});
    await rename(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) await rm(tmpPath, { force: true }).catch(() => {});
  }
}

function resolveWindowsNodeExecutable(): string | null {
  const exec = process.execPath;
  if (exec && isAbsolute(exec) && /^node(?:\.exe)?$/i.test(basename(exec))) {
    return exec;
  }
  return null;
}

export interface CleanLaunchAssets {
  dir: string;
  posixScriptPath: string;
  windowsScriptPath: string;
  devinEmptyConfigPath: string;
}

export class CleanLaunchManager {
  private readonly dir: string;
  private readonly assets: CleanLaunchAssets;
  private readonly platform: NodeJS.Platform;
  private readonly resolveWindowsNode: () => string | null;
  private readyPromise: Promise<CleanLaunchAssets> | null = null;

  constructor(options?: {
    dataDir?: string;
    platform?: NodeJS.Platform;
    resolveWindowsNode?: () => string | null;
  }) {
    const baseDir = options?.dataDir ?? defaultPluginDataDir();
    this.dir = join(baseDir, "clean-launch");
    this.platform = options?.platform ?? process.platform;
    this.resolveWindowsNode = options?.resolveWindowsNode ?? resolveWindowsNodeExecutable;
    this.assets = {
      dir: this.dir,
      posixScriptPath: join(this.dir, "clean-launch.sh"),
      windowsScriptPath: join(this.dir, "clean-launch.cjs"),
      devinEmptyConfigPath: join(this.dir, "empty-devin-config.json"),
    };
  }

  getAssets(): CleanLaunchAssets {
    return this.assets;
  }

  ensureReady(): Promise<CleanLaunchAssets> {
    if (!this.readyPromise) {
      this.readyPromise = (async () => {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await syncFileIfChanged(
          this.assets.devinEmptyConfigPath,
          EMPTY_DEVIN_CONFIG_CONTENT,
          0o600,
        );
        if (this.platform === "win32") {
          await syncFileIfChanged(
            this.assets.windowsScriptPath,
            WINDOWS_CLEAN_LAUNCH_SCRIPT,
            0o600,
          );
        } else {
          await syncFileIfChanged(this.assets.posixScriptPath, POSIX_CLEAN_LAUNCH_SCRIPT, 0o755);
        }
        return this.assets;
      })().catch((error) => {
        this.readyPromise = null;
        throw error;
      });
    }
    return this.readyPromise;
  }

  async buildLaunchWrap(providerId: string): Promise<{
    wrap: PluginLaunchWrap | null;
    note: string;
  }> {
    const assets = await this.ensureReady();
    const providerHint = normalizeCleanLaunchProviderId(providerId);
    const profile = resolveCleanLaunchProfile(providerHint);

    if (this.platform === "win32") {
      const nodeExe = this.resolveWindowsNode();
      if (!nodeExe) {
        return {
          wrap: null,
          note: "skipped (standalone node.exe unavailable on Windows host)",
        };
      }
      return {
        wrap: [nodeExe, assets.windowsScriptPath, providerHint, assets.devinEmptyConfigPath],
        note: profile
          ? `enabled (${profile.id}: ${profile.flagsSummary})`
          : `enabled (${providerHint || "custom"}: auto-detect command)`,
      };
    }

    return {
      wrap: ["/bin/sh", assets.posixScriptPath, providerHint, assets.devinEmptyConfigPath],
      note: profile
        ? `enabled (${profile.id}: ${profile.flagsSummary})`
        : `enabled (${providerHint || "custom"}: auto-detect command)`,
    };
  }
}

export async function resolveProviderLaunchWrapSupport(
  paseo: PaseoApi | null | undefined,
  providerId: string,
): Promise<boolean> {
  const normalized = normalizeCleanLaunchProviderId(providerId);
  if (!normalized || typeof paseo?.providers?.snapshot !== "function") return false;
  try {
    const snapshot = await paseo.providers.snapshot();
    const entries = (snapshot?.entries ?? []) as ReadonlyArray<{
      provider?: string;
      launchWrap?: boolean;
    }>;
    return entries.some((entry) => entry.provider === normalized && entry.launchWrap === true);
  } catch {
    return false;
  }
}

export async function resolveCleanLaunchWrap(params: {
  enabled: boolean;
  launchWrapSupported?: boolean;
  existingWrap?: PluginLaunchWrap;
  providerId: string;
  cleanLaunch?: CleanLaunchManager;
  paseo?: PaseoApi | null;
}): Promise<PluginLaunchWrap | undefined> {
  if (!params.enabled) return undefined;
  if (!params.cleanLaunch) return undefined;
  // Never overwrite a wrap already attached by an earlier plugin hook (Paseo rejects mismatched wraps).
  if (params.existingWrap) return undefined;

  const supported =
    params.launchWrapSupported !== undefined
      ? params.launchWrapSupported
      : await resolveProviderLaunchWrapSupport(params.paseo, params.providerId);
  if (!supported) return undefined;

  try {
    const built = await params.cleanLaunch.buildLaunchWrap(params.providerId);
    return built.wrap ?? undefined;
  } catch (error) {
    console.error("[paseo-email] Failed to prepare clean-launch wrap:", error);
    return undefined;
  }
}
