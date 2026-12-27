export type CleanLaunchProfileId = "pi" | "omp" | "antigravity" | "devin" | "claude";

export type CleanLaunchSupportLevel = "full" | "partial" | "passthrough";

export interface CleanLaunchProfileInfo {
  id: CleanLaunchProfileId;
  level: CleanLaunchSupportLevel;
  /** Human-readable summary of flags injected by the launch wrapper. */
  flagsSummary: string;
}

const PROFILES: Record<CleanLaunchProfileId, CleanLaunchProfileInfo> = {
  pi: {
    id: "pi",
    level: "full",
    flagsSummary: "--no-extensions --no-skills --no-prompt-templates --no-themes --no-mcp",
  },
  omp: {
    id: "omp",
    level: "partial",
    flagsSummary: "--no-skills --no-title",
  },
  antigravity: {
    id: "antigravity",
    level: "partial",
    flagsSummary: "--include-default-customizations=false",
  },
  devin: {
    id: "devin",
    level: "partial",
    flagsSummary: "--config <empty-hooks> acp --process-model in-process",
  },
  claude: {
    id: "claude",
    level: "partial",
    flagsSummary: "--disable-slash-commands",
  },
};

function stripExecutableExt(rawCommand: string): string {
  const normalized = rawCommand.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|sh|mjs|cjs|js)$/i, "");
}

function matchProfileToken(rawToken?: string | null): CleanLaunchProfileId | null {
  const token = rawToken?.trim().toLowerCase();
  if (!token) return null;
  if (token === "pi" || token.startsWith("pi-") || token.startsWith("pi_")) return "pi";
  if (token === "omp" || token.startsWith("omp-") || token.startsWith("omp_")) return "omp";
  if (
    token === "antigravity" ||
    token === "agy" ||
    token.startsWith("antigravity-") ||
    token.startsWith("antigravity_") ||
    token.startsWith("agy-") ||
    token.startsWith("agy_")
  ) {
    return "antigravity";
  }
  if (token === "devin" || token.startsWith("devin-") || token.startsWith("devin_")) return "devin";
  if (token === "claude" || token.startsWith("claude-") || token.startsWith("claude_")) return "claude";
  return null;
}

export function normalizeCleanLaunchProviderId(rawProvider?: string | null): string {
  const trimmed = rawProvider?.trim() ?? "";
  if (!trimmed) return "";
  const slashIdx = trimmed.indexOf("/");
  return slashIdx > 0 ? trimmed.slice(0, slashIdx).trim() : trimmed;
}

export function resolveCleanLaunchProfile(
  providerId?: string | null,
  command?: string | null,
): CleanLaunchProfileInfo | null {
  const normalizedProvider = normalizeCleanLaunchProviderId(providerId);
  const matched =
    matchProfileToken(normalizedProvider) ??
    (command ? matchProfileToken(stripExecutableExt(command)) : null);
  return matched ? PROFILES[matched] : null;
}

export function getCleanLaunchSupportLevel(
  providerId?: string | null,
  launchWrap?: boolean,
): CleanLaunchSupportLevel {
  if (launchWrap === false) return "passthrough";
  return resolveCleanLaunchProfile(providerId)?.level ?? "passthrough";
}

const PROBE_FLAGS = new Set(["--version", "-v", "-V", "--help", "-h"]);

function hasAnyFlag(args: readonly string[], candidates: readonly string[]): boolean {
  return args.some((arg) =>
    candidates.some((flag) => arg === flag || (flag.startsWith("--") && arg.startsWith(`${flag}=`))),
  );
}

export interface CleanLaunchRewriteResult {
  command: string;
  args: string[];
  matchedProfile: CleanLaunchProfileId | null;
  appliedFlags: string[];
  skippedReason?: "probe" | "unsupported_provider";
}

/**
 * Pure reference algorithm mirrored by the runtime POSIX/Windows clean-launch
 * wrapper scripts. Given the original `[command, ...args]` that Paseo is about
 * to spawn, computes the rewritten command & arguments with provider-specific
 * clean-launch flags injected idempotently.
 */
export function buildCleanLaunchArgv(options: {
  providerHint?: string | null;
  command: string;
  args: readonly string[];
  devinEmptyConfigPath?: string;
}): CleanLaunchRewriteResult {
  const { providerHint, command, devinEmptyConfigPath } = options;
  const origArgs = [...options.args];

  // Never alter version/help probe invocations (e.g. Claude's `probeClaudeLaunchVersion`).
  if (origArgs.some((arg) => PROBE_FLAGS.has(arg))) {
    return {
      command,
      args: origArgs,
      matchedProfile: null,
      appliedFlags: [],
      skippedReason: "probe",
    };
  }

  const profile = resolveCleanLaunchProfile(providerHint, command);
  if (!profile) {
    return {
      command,
      args: origArgs,
      matchedProfile: null,
      appliedFlags: [],
      skippedReason: "unsupported_provider",
    };
  }

  if (profile.id === "pi") {
    const inject: string[] = [];
    if (!hasAnyFlag(origArgs, ["--no-extensions", "-ne"])) inject.push("--no-extensions");
    if (!hasAnyFlag(origArgs, ["--no-skills", "-ns"])) inject.push("--no-skills");
    if (!hasAnyFlag(origArgs, ["--no-prompt-templates", "-np"])) inject.push("--no-prompt-templates");
    if (!hasAnyFlag(origArgs, ["--no-themes"])) inject.push("--no-themes");
    if (!hasAnyFlag(origArgs, ["--no-mcp", "--mcp-config"])) inject.push("--no-mcp");
    return {
      command,
      args: [...inject, ...origArgs],
      matchedProfile: "pi",
      appliedFlags: inject,
    };
  }

  if (profile.id === "omp") {
    const inject: string[] = [];
    if (!hasAnyFlag(origArgs, ["--no-skills"])) inject.push("--no-skills");
    if (!hasAnyFlag(origArgs, ["--no-title"])) inject.push("--no-title");
    return {
      command,
      args: [...inject, ...origArgs],
      matchedProfile: "omp",
      appliedFlags: inject,
    };
  }

  if (profile.id === "antigravity") {
    const acpIdx = origArgs.indexOf("acp");
    if (acpIdx >= 0) {
      if (hasAnyFlag(origArgs, ["--include-default-customizations"])) {
        return { command, args: origArgs, matchedProfile: "antigravity", appliedFlags: [] };
      }
      const flag = "--include-default-customizations=false";
      const next = [...origArgs.slice(0, acpIdx + 1), flag, ...origArgs.slice(acpIdx + 1)];
      return { command, args: next, matchedProfile: "antigravity", appliedFlags: [flag] };
    }
    if (hasAnyFlag(origArgs, ["--disable-slash-commands"])) {
      return { command, args: origArgs, matchedProfile: "antigravity", appliedFlags: [] };
    }
    const flag = "--disable-slash-commands";
    return { command, args: [...origArgs, flag], matchedProfile: "antigravity", appliedFlags: [flag] };
  }

  if (profile.id === "devin") {
    const acpIdx = origArgs.indexOf("acp");
    // Paseo runs an ACP session's terminal commands (bash, git, ...) behind the same wrap, so
    // anything without the `acp` subcommand is not Devin's own launch and must stay untouched.
    if (acpIdx < 0) {
      return { command, args: origArgs, matchedProfile: "devin", appliedFlags: [] };
    }
    const applied: string[] = [];
    const before: string[] = [];
    const after: string[] = [];
    if (devinEmptyConfigPath && !hasAnyFlag(origArgs, ["--config"])) {
      before.push("--config", devinEmptyConfigPath);
      applied.push("--config", devinEmptyConfigPath);
    }
    if (!hasAnyFlag(origArgs, ["--process-model"])) {
      after.push("--process-model", "in-process");
      applied.push("--process-model", "in-process");
    }
    const next = [
      ...origArgs.slice(0, acpIdx),
      ...before,
      origArgs[acpIdx]!,
      ...after,
      ...origArgs.slice(acpIdx + 1),
    ];
    return { command, args: next, matchedProfile: "devin", appliedFlags: applied };
  }

  // claude
  if (hasAnyFlag(origArgs, ["--disable-slash-commands"])) {
    return { command, args: origArgs, matchedProfile: "claude", appliedFlags: [] };
  }
  const flag = "--disable-slash-commands";
  return { command, args: [...origArgs, flag], matchedProfile: "claude", appliedFlags: [flag] };
}
