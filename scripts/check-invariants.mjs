#!/usr/bin/env node
/**
 * Executable Paseo plugin conformance, runtime-boundary, cross-platform UI,
 * manifest/media, overview, and i18n invariant checks for paseo-email.
 * Zero external dependencies.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const errors = [];

function fail(category, message) {
  errors.push(`[${category}] ${message}`);
}

function walkFiles(dir, extensions) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkFiles(full, extensions));
    } else if (extensions.some((ext) => entry.endsWith(ext))) {
      results.push(full);
    }
  }
  return results.sort();
}

/** Strips // and /* comments while preserving string literals and newlines. */
function stripComments(source) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractImportSpecifiers(code) {
  const specs = [];
  const staticRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let m;
    while ((m = re.exec(code)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

// ---------------------------------------------------------------------------
// 1. No stray code modules in plugin root (Paseo compile rule)
// ---------------------------------------------------------------------------
const ALLOWED_ROOT_CODE = new Set(["index.client.tsx", "index.server.ts"]);
for (const entry of readdirSync(ROOT)) {
  const full = join(ROOT, entry);
  if (statSync(full).isDirectory()) continue;
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry) && !ALLOWED_ROOT_CODE.has(entry)) {
    fail("root-layout", `unexpected code module in plugin root: "${entry}" (move into client/, server/, shared/, or scripts/)`);
  }
}

// ---------------------------------------------------------------------------
// 2. Strict 3-layer runtime import boundaries (shared / client / server)
// ---------------------------------------------------------------------------
const ALLOWED_CLIENT_PACKAGES = new Set([
  "@getpaseo/plugin",
  "@getpaseo/plugin/client",
  "@getpaseo/plugin/client/ui",
  "react",
  "react-native",
  "@tanstack/react-query",
  "zod",
]);

const LAYER_RULES = [
  {
    name: "shared",
    files: walkFiles(join(ROOT, "shared"), [".ts", ".tsx"]),
    forbidden: [
      { test: (s) => s.startsWith(".") && /(?:^|\/)(?:server|client)(?:\/|$)/.test(s), reason: "shared/ must not import server/ or client/" },
      { test: (s) => s.startsWith("node:"), reason: "shared/ must stay runtime-neutral (no node:* imports)" },
      { test: (s) => s === "react" || s.startsWith("react/") || s === "react-native" || s.startsWith("react-native/"), reason: "shared/ must not import React or React Native" },
      { test: (s) => s.startsWith("@getpaseo/plugin/server") || s.startsWith("@getpaseo/plugin/client"), reason: "shared/ must not import runtime-specific Paseo modules" },
      { test: (s) => s.startsWith("@tanstack/"), reason: "shared/ must not import UI query libraries" },
    ],
  },
  {
    name: "client",
    files: [join(ROOT, "index.client.tsx"), ...walkFiles(join(ROOT, "client"), [".ts", ".tsx"])],
    forbidden: [
      { test: (s) => s.startsWith(".") && /(?:^|\/)server(?:\/|$)/.test(s), reason: "client/ must not import server/" },
      { test: (s) => s.startsWith("node:"), reason: "client/ must not import node:* builtins" },
      { test: (s) => s.startsWith("@getpaseo/plugin/server") || s === "@getpaseo/plugin/client/host", reason: "client/ must not import server or internal host Paseo modules" },
      { test: (s) => !s.startsWith(".") && !ALLOWED_CLIENT_PACKAGES.has(s), reason: "client/ can only import Paseo host-provided packages" },
    ],
  },
  {
    name: "server",
    files: [join(ROOT, "index.server.ts"), ...walkFiles(join(ROOT, "server"), [".ts", ".tsx"])],
    forbidden: [
      { test: (s) => s.startsWith(".") && /(?:^|\/)client(?:\/|$)/.test(s), reason: "server/ must not import client/" },
      { test: (s) => s === "react" || s.startsWith("react/") || s === "react-native" || s.startsWith("react-native/"), reason: "server/ must not import React or React Native" },
      { test: (s) => s.startsWith("@getpaseo/plugin/client") || s.startsWith("@tanstack/"), reason: "server/ must not import client UI modules" },
      { test: (s) => s === "@getpaseo/client" || s.startsWith("@getpaseo/client/"), reason: "server/ must derive Paseo types from @getpaseo/plugin/server because managed production installs omit devDependencies" },
    ],
  },
];

for (const layer of LAYER_RULES) {
  for (const file of layer.files) {
    if (!existsSync(file)) continue;
    const rel = relative(ROOT, file);
    const code = stripComments(readFileSync(file, "utf8"));
    for (const spec of extractImportSpecifiers(code)) {
      for (const rule of layer.forbidden) {
        if (rule.test(spec)) {
          fail("layer-boundary", `${rel}: forbidden import "${spec}" (${rule.reason})`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Cross-platform UI audit (no DOM/HTML outside client/web.ts)
// ---------------------------------------------------------------------------
const DOM_WEB_RE =
  /\b(?:document|window|localStorage|sessionStorage|navigator)\.|className=|onClick=|<\/?(?:div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|canvas|video|audio|ul|ol|li|h[1-6]|section|article|header|footer|main|nav|aside|table|thead|tbody|tr|td|th|pre|code|strong|em|br|hr)[ />]|<\/[a-z]+>/;

for (const file of LAYER_RULES[1].files) {
  if (!existsSync(file)) continue;
  const rel = relative(ROOT, file).replace(/\\/g, "/");
  if (rel === "client/web.ts") continue;
  const code = stripComments(readFileSync(file, "utf8"));
  const lines = code.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const match = DOM_WEB_RE.exec(lines[idx]);
    if (match) {
      fail("mobile-ui", `${rel}:${idx + 1}: forbidden web/DOM token "${match[0]}" outside client/web.ts`);
    }
  }
}

// ---------------------------------------------------------------------------
// 4. tsconfig.json must not enable DOM lib
// ---------------------------------------------------------------------------
const tsconfig = JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8"));
const libs = (tsconfig.compilerOptions?.lib ?? []).map((item) => String(item).toLowerCase());
if (libs.some((item) => item === "dom" || item.startsWith("dom."))) {
  fail("tsconfig", 'tsconfig.json must not include "DOM" in compilerOptions.lib');
}

// ---------------------------------------------------------------------------
// 5. Manifest, package.json, lockfile, icon, and media validation
// ---------------------------------------------------------------------------
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(ROOT, "paseo-plugin.json"), "utf8"));

if (!manifest.id || typeof manifest.id !== "string") {
  fail("manifest", "paseo-plugin.json missing string id");
}
if (!manifest.requirements?.paseo) {
  fail("manifest", "paseo-plugin.json missing requirements.paseo");
}

const runtimeDeps = Object.keys(pkg.dependencies ?? {});
if (runtimeDeps.length > 0) {
  if (!existsSync(join(ROOT, "package-lock.json"))) {
    fail("packaging", "runtime dependencies require a committed package-lock.json");
  }
  const hasNpmCiBuild =
    Array.isArray(manifest.build) &&
    manifest.build.some(
      (cmd) =>
        Array.isArray(cmd) &&
        cmd[0] === "npm" &&
        cmd[1] === "ci" &&
        cmd.includes("--omit=dev") &&
        cmd.includes("--ignore-scripts"),
    );
  if (!hasNpmCiBuild) {
    fail("packaging", 'paseo-plugin.json must declare build: [["npm", "ci", "--omit=dev", "--ignore-scripts"]] for Git installs with runtime dependencies');
  }
}

const SUPPORTED_MEDIA_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm"]);

function checkAssetPath(assetPath, label, allowedExts) {
  if (typeof assetPath !== "string" || !assetPath.trim()) {
    fail("media", `${label} must be a non-empty string`);
    return;
  }
  if (assetPath.includes("\\") || assetPath.startsWith("/") || assetPath.includes("..")) {
    fail("media", `${label} "${assetPath}" must be a package-relative path with forward slashes`);
    return;
  }
  const ext = extname(assetPath).toLowerCase();
  if (!allowedExts.has(ext)) {
    fail("media", `${label} "${assetPath}" has unsupported extension "${ext}"`);
    return;
  }
  if (!existsSync(join(ROOT, assetPath))) {
    fail("media", `${label} "${assetPath}" does not exist on disk`);
  }
}

if (manifest.icon) {
  checkAssetPath(manifest.icon, "icon", new Set([".png"]));
}
if (!Array.isArray(manifest.media) || manifest.media.length === 0) {
  fail("media", "paseo-plugin.json must declare at least one English default screenshot in media");
} else {
  for (const item of manifest.media) {
    checkAssetPath(item, "media", SUPPORTED_MEDIA_EXTS);
  }
}

if (manifest.translations && typeof manifest.translations === "object") {
  for (const [locale, entry] of Object.entries(manifest.translations)) {
    if (locale === "en") {
      fail("manifest", 'translations must not contain "en"');
    }
    if (entry && typeof entry === "object" && Array.isArray(entry.media)) {
      for (const item of entry.media) {
        checkAssetPath(item, `translations.${locale}.media`, SUPPORTED_MEDIA_EXTS);
      }
    }
  }
}

for (const entry of pkg.files ?? []) {
  if (!entry.includes("*")) {
    if (!existsSync(join(ROOT, entry))) {
      fail("manifest", `package.json#files entry "${entry}" does not exist on disk`);
    }
    continue;
  }
  const starIndex = entry.indexOf("*");
  const dirPart = entry.slice(0, starIndex).replace(/[^/]*$/, "");
  const pattern = new RegExp(
    "^" +
      entry
        .split("*")
        .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*") +
      "$",
  );
  const dir = join(ROOT, dirPart || ".");
  const names = existsSync(dir) ? readdirSync(dir) : [];
  if (!names.some((name) => pattern.test(dirPart + name))) {
    fail("manifest", `package.json#files glob "${entry}" matches no file on disk`);
  }
}

// ---------------------------------------------------------------------------
// 6. OVERVIEW.md & localized OVERVIEW.*.md publication validator rules
// ---------------------------------------------------------------------------
const FORBIDDEN_OVERVIEW_RE = /\b(?:paseo\s+plugin\s+add|npm\s+install|npm\s+i)\b/i;
const overviewFiles = readdirSync(ROOT).filter((name) => /^OVERVIEW(?:\.[^.]+)?\.md$/.test(name));
if (!overviewFiles.includes("OVERVIEW.md")) {
  fail("overview", "missing OVERVIEW.md");
}
for (const fileName of overviewFiles) {
  const content = readFileSync(join(ROOT, fileName), "utf8");
  const match = FORBIDDEN_OVERVIEW_RE.exec(content);
  if (match) {
    fail("overview", `${fileName} contains forbidden installation command "${match[0]}"`);
  }
}

if (errors.length > 0) {
  console.error(`Invariant check failed (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Invariants OK (layers: ${LAYER_RULES.reduce((n, l) => n + l.files.length, 0)} files, overviews: ${overviewFiles.length}, media: ${(manifest.media ?? []).length}, runtime deps: ${runtimeDeps.length}).`,
);
