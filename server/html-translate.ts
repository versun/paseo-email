/**
 * Zero-dependency HTML block-level translation slot extractor & safe reinjector.
 *
 * Extracts visible translatable segments from email HTML while preserving the
 * exact original HTML skeleton (layout tables, CSS, inline styles, links, images).
 * Inline phrasing tags inside a block are mapped to numbered placeholders
 * (`<g1>...</g1>` for paired tags with text, `<x1/>` for void/opaque inline nodes).
 *
 * Security invariants:
 * - Original HTML is never mutated; output is a new string derived from it.
 * - `<head>`, `<script>`, `<style>`, `<noscript>`, `<template>`, `<svg>`, `<math>`,
 *   `<title>`, HTML comments, and CSS/attribute-hidden subtrees are skipped so
 *   hidden prompt-injection payloads are never sent to the AI.
 * - During re-injection, every character outside validated placeholders is HTML-escaped,
 *   and every placeholder expands strictly to its original unmodified tag string from
 *   the source HTML. AI cannot invent, modify, or inject any HTML tags or attributes.
 * - If AI drops or misnests required placeholders in a segment, that segment gracefully
 *   falls back to its original HTML without breaking layout or losing links/images.
 */

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const SKIP_SUBTREE_TAGS = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "math",
  "title",
  "textarea",
  "iframe",
  "object",
  "embed",
]);

const INLINE_PAIRED_TAGS = new Set([
  "a",
  "abbr",
  "acronym",
  "b",
  "bdi",
  "bdo",
  "big",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "font",
  "i",
  "ins",
  "kbd",
  "label",
  "mark",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "time",
  "tt",
  "u",
  "var",
]);

const INLINE_VOID_TAGS = new Set(["br", "wbr", "img"]);

const ZERO_WIDTH_AND_BIDI_RE =
  /[\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const HAS_LETTER_RE = /\p{L}/u;
const PURE_URL_RE = /^(?:https?:\/\/|mailto:)[^\s]+$/i;
const PURE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const NAMED_HTML_ENTITIES: Record<string, string> = {
  // Core HTML / XML
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  // Spaces, soft hyphen, zero-width & directional marks
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  hairsp: " ",
  zwnj: "\u200c",
  zwj: "\u200d",
  lrm: "\u200e",
  rlm: "\u200f",
  shy: "",
  // Typography, quotes & punctuation
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  sbquo: "\u201a",
  ldquo: "\u201c",
  rdquo: "\u201d",
  bdquo: "\u201e",
  laquo: "\u00ab",
  raquo: "\u00bb",
  lsaquo: "\u2039",
  rsaquo: "\u203a",
  bull: "\u2022",
  middot: "\u00b7",
  dagger: "\u2020",
  Dagger: "\u2021",
  permil: "\u2030",
  prime: "\u2032",
  Prime: "\u2033",
  sect: "\u00a7",
  para: "\u00b6",
  iexcl: "\u00a1",
  iquest: "\u00bf",
  brvbar: "\u00a6",
  ordf: "\u00aa",
  ordm: "\u00ba",
  not: "\u00ac",
  macr: "\u00af",
  acute: "\u00b4",
  cedil: "\u00b8",
  uml: "\u00a8",
  // Symbols, currency, math & fractions
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  curren: "\u00a4",
  deg: "\u00b0",
  plusmn: "\u00b1",
  times: "\u00d7",
  divide: "\u00f7",
  minus: "\u2212",
  sup1: "\u00b9",
  sup2: "\u00b2",
  sup3: "\u00b3",
  frac14: "\u00bc",
  frac12: "\u00bd",
  frac34: "\u00be",
  micro: "\u00b5",
  ne: "\u2260",
  le: "\u2264",
  ge: "\u2265",
  asymp: "\u2248",
  infin: "\u221e",
  // Arrows
  larr: "\u2190",
  uarr: "\u2191",
  rarr: "\u2192",
  darr: "\u2193",
  harr: "\u2194",
  lArr: "\u21d0",
  uArr: "\u21d1",
  rArr: "\u21d2",
  dArr: "\u21d3",
  hArr: "\u21d4",
  // Latin-1 & common Western European accented letters
  Agrave: "\u00c0",
  Aacute: "\u00c1",
  Acirc: "\u00c2",
  Atilde: "\u00c3",
  Auml: "\u00c4",
  Aring: "\u00c5",
  AElig: "\u00c6",
  Ccedil: "\u00c7",
  Egrave: "\u00c8",
  Eacute: "\u00c9",
  Ecirc: "\u00ca",
  Euml: "\u00cb",
  Igrave: "\u00cc",
  Iacute: "\u00cd",
  Icirc: "\u00ce",
  Iuml: "\u00cf",
  ETH: "\u00d0",
  Ntilde: "\u00d1",
  Ograve: "\u00d2",
  Oacute: "\u00d3",
  Ocirc: "\u00d4",
  Otilde: "\u00d5",
  Ouml: "\u00d6",
  Oslash: "\u00d8",
  Ugrave: "\u00d9",
  Uacute: "\u00da",
  Ucirc: "\u00db",
  Uuml: "\u00dc",
  Yacute: "\u00dd",
  THORN: "\u00de",
  szlig: "\u00df",
  agrave: "\u00e0",
  aacute: "\u00e1",
  acirc: "\u00e2",
  atilde: "\u00e3",
  auml: "\u00e4",
  aring: "\u00e5",
  aelig: "\u00e6",
  ccedil: "\u00e7",
  egrave: "\u00e8",
  eacute: "\u00e9",
  ecirc: "\u00ea",
  euml: "\u00eb",
  igrave: "\u00ec",
  iacute: "\u00ed",
  icirc: "\u00ee",
  iuml: "\u00ef",
  eth: "\u00f0",
  ntilde: "\u00f1",
  ograve: "\u00f2",
  oacute: "\u00f3",
  ocirc: "\u00f4",
  otilde: "\u00f5",
  ouml: "\u00f6",
  oslash: "\u00f8",
  ugrave: "\u00f9",
  uacute: "\u00fa",
  ucirc: "\u00fb",
  uuml: "\u00fc",
  yacute: "\u00fd",
  thorn: "\u00fe",
  yuml: "\u00ff",
  OElig: "\u0152",
  oelig: "\u0153",
  Scaron: "\u0160",
  scaron: "\u0161",
  Yuml: "\u0178",
};

export const MAX_TRANSLATE_HTML_SEGMENTS = 250;

export interface HtmlInlinePairedPlaceholder {
  kind: "paired";
  id: number;
  tagName: string;
  openRaw: string;
  closeRaw: string;
}

export interface HtmlInlineVoidPlaceholder {
  kind: "void";
  id: number;
  tagName: string;
  raw: string;
  required: boolean;
}

export type HtmlInlinePlaceholder = HtmlInlinePairedPlaceholder | HtmlInlineVoidPlaceholder;

export interface HtmlTranslationSegment {
  id: number;
  start: number;
  end: number;
  /** Prompt-ready text with `<gN>...</gN>` / `<xN/>` inline placeholders. */
  promptText: string;
  /** Plain text approximation (used for fallback / length accounting). */
  plainText: string;
  /** Placeholders local to this segment, indexed by their numeric ID. */
  placeholders: ReadonlyMap<number, HtmlInlinePlaceholder>;
  /** Tag prefix used for paired placeholders in this segment (usually "g"). */
  pairedTagPrefix: string;
  /** Tag prefix used for void placeholders in this segment (usually "x"). */
  voidTagPrefix: string;
  /** True when segment originated inside a `<pre>` element. */
  preserveWhitespace: boolean;
}

export interface HtmlTranslationPlan {
  originalHtml: string;
  segments: HtmlTranslationSegment[];
  /** Non-colliding marker prefix/suffix used around segment IDs, e.g. `[[` and `]]`. */
  segmentMarkerOpen: string;
  segmentMarkerClose: string;
  /** True when extraction stopped early due to char or segment budget. */
  truncated: boolean;
  /** Total extracted visible characters across all segments in `segments`. */
  totalChars: number;
}

export interface HtmlReinjectResult {
  html: string;
  text: string;
  appliedCount: number;
  fallbackCount: number;
  totalSegments: number;
}

interface HtmlTokenBase {
  start: number;
  end: number;
}

interface RawToken extends HtmlTokenBase {
  type: "raw";
}

interface TextToken extends HtmlTokenBase {
  type: "text";
  raw: string;
  inPre: boolean;
}

interface OpenTagToken extends HtmlTokenBase {
  type: "open";
  tagName: string;
  raw: string;
  selfClosing: boolean;
  isVoid: boolean;
  isInline: boolean;
  inPre: boolean;
}

interface CloseTagToken extends HtmlTokenBase {
  type: "close";
  tagName: string;
  raw: string;
  isInline: boolean;
  inPre: boolean;
}

type HtmlToken = RawToken | TextToken | OpenTagToken | CloseTagToken;

function isHtmlSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&#x([0-9a-fA-F]{1,7});?|&#([0-9]{1,8});?|&([a-zA-Z][a-zA-Z0-9]{1,15});/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
          return String.fromCodePoint(code);
        }
        return "";
      }
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
          return String.fromCodePoint(code);
        }
        return "";
      }
      if (named !== undefined) {
        if (Object.hasOwn(NAMED_HTML_ENTITIES, named)) {
          return NAMED_HTML_ENTITIES[named];
        }
        const lower = named.toLowerCase();
        if (Object.hasOwn(NAMED_HTML_ENTITIES, lower)) {
          return NAMED_HTML_ENTITIES[lower];
        }
      }
      return match;
    },
  );
}

export function escapeHtmlText(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

interface ScannedTag {
  tagName: string;
  attrsRaw: string;
  selfClosing: boolean;
  tagEnd: number;
}

function scanStartTag(html: string, lt: number): ScannedTag | null {
  const len = html.length;
  let nameEnd = lt + 1;
  while (
    nameEnd < len &&
    !isHtmlSpace(html[nameEnd]) &&
    html[nameEnd] !== "/" &&
    html[nameEnd] !== ">"
  ) {
    nameEnd += 1;
  }
  const tagName = html.slice(lt + 1, nameEnd).toLowerCase();
  if (!tagName) return null;

  let j = nameEnd;
  let selfClosing = false;
  let tagEnd = -1;
  const attrsStart = nameEnd;
  let attrsEnd = nameEnd;

  while (j < len) {
    const ch = html[j];
    if (ch === ">") {
      attrsEnd = j;
      tagEnd = j + 1;
      break;
    }
    if (ch === "/" && html[j + 1] === ">") {
      selfClosing = true;
      attrsEnd = j;
      tagEnd = j + 2;
      break;
    }
    if (ch === '"' || ch === "'") {
      const closeQ = html.indexOf(ch, j + 1);
      if (closeQ === -1) {
        return null;
      }
      j = closeQ + 1;
      continue;
    }
    j += 1;
  }

  if (tagEnd === -1) return null;
  return {
    tagName,
    attrsRaw: html.slice(attrsStart, attrsEnd),
    selfClosing,
    tagEnd,
  };
}

function scanCloseTag(html: string, lt: number): { tagName: string; tagEnd: number } | null {
  const len = html.length;
  let p = lt + 2;
  while (p < len && isHtmlSpace(html[p])) p += 1;
  const nameStart = p;
  while (p < len && !isHtmlSpace(html[p]) && html[p] !== ">") p += 1;
  const tagName = html.slice(nameStart, p).toLowerCase();
  const gt = html.indexOf(">", p);
  if (gt === -1 || !tagName) return null;
  return { tagName, tagEnd: gt + 1 };
}

const ZERO_FONT_SIZE_RE = /^0(?:\.0+)?(?:px|pt|em|rem|%|ex|ch|vw|vh)?$/;

function extractNormalizedStyle(attrsRaw: string): string | null {
  if (!attrsRaw) return null;
  const styleMatch = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrsRaw);
  if (!styleMatch) return null;
  const rawStyle = decodeHtmlEntities(styleMatch[1] ?? styleMatch[2] ?? styleMatch[3] ?? "");
  return rawStyle.replace(/\/\*[\s\S]*?\*\//g, "").toLowerCase();
}

function isHiddenElementAttrs(attrsRaw: string, normalizedStyle: string | null): boolean {
  if (!attrsRaw) return false;
  if (/(?:^|\s)hidden(?:\s*=|\s|$)/i.test(attrsRaw)) {
    return true;
  }
  if (!normalizedStyle) return false;

  if (/(?:^|;)\s*display\s*:\s*none(?:\s*!important)?\s*(?:;|$)/.test(normalizedStyle)) {
    return true;
  }
  if (/(?:^|;)\s*visibility\s*:\s*hidden(?:\s*!important)?\s*(?:;|$)/.test(normalizedStyle)) {
    return true;
  }
  if (/(?:^|;)\s*opacity\s*:\s*0(?:\.0+)?(?:\s*!important)?\s*(?:;|$)/.test(normalizedStyle)) {
    return true;
  }
  if (
    /(?:^|;)\s*(?:max-height|height)\s*:\s*0(?:\.0+)?(?:px|pt|em|rem|%)?(?:\s*!important)?\s*(?:;|$)/.test(
      normalizedStyle,
    ) &&
    /(?:^|;)\s*overflow\s*:\s*hidden(?:\s*!important)?\s*(?:;|$)/.test(normalizedStyle)
  ) {
    return true;
  }
  return false;
}

/**
 * Inspects an element's inline style for an explicit `font-size` (or `font` shorthand) override.
 * Returns `true` for zero font-size (hidden text), `false` for non-zero (visible text),
 * or `null` to inherit the parent's effective font-size state.
 */
function getElementZeroFontState(normalizedStyle: string | null): boolean | null {
  if (!normalizedStyle) return null;
  let state: boolean | null = null;
  for (const decl of normalizedStyle.split(";")) {
    const colonIdx = decl.indexOf(":");
    if (colonIdx === -1) continue;
    const prop = decl.slice(0, colonIdx).trim();
    const rawVal = decl
      .slice(colonIdx + 1)
      .replace(/\s*!important\s*$/, "")
      .trim();
    if (!rawVal) continue;
    if (prop === "font-size") {
      if (rawVal === "inherit" || rawVal === "unset") {
        state = null;
      } else if (ZERO_FONT_SIZE_RE.test(rawVal)) {
        state = true;
      } else {
        state = false;
      }
    } else if (prop === "font" && rawVal !== "inherit" && rawVal !== "unset") {
      if (/(?:^|\s)0(?:\.0+)?(?:px|pt|em|rem|%)?(?:\s*\/|\s|$)/.test(rawVal)) {
        state = true;
      } else if (
        /(?:^|\s)(?:\d*\.?\d+(?:px|pt|em|rem|%)|xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)(?:\s*\/|\s|$)/.test(
          rawVal,
        )
      ) {
        state = false;
      }
    }
  }
  return state;
}

function findRawTextCloseEnd(html: string, from: number, tagName: string): number {
  const re = new RegExp(`</${tagName}\\s*>`, "gi");
  re.lastIndex = from;
  const match = re.exec(html);
  return match ? match.index + match[0].length : html.length;
}

function findSubtreeCloseEnd(html: string, from: number, rootTag: string): number {
  const len = html.length;
  const stack: string[] = [rootTag];
  let i = from;

  while (i < len && stack.length > 0) {
    const lt = html.indexOf("<", i);
    if (lt === -1) return len;
    if (lt + 1 >= len) return len;

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    const nextCh = html[lt + 1];
    if (nextCh === "/") {
      const close = scanCloseTag(html, lt);
      if (!close) {
        i = lt + 2;
        continue;
      }
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k] === close.tagName) {
          stack.splice(k);
          break;
        }
      }
      i = close.tagEnd;
      continue;
    }

    if (isAsciiLetter(nextCh)) {
      const open = scanStartTag(html, lt);
      if (!open) {
        i = lt + 1;
        continue;
      }
      if (open.tagName === "script" || open.tagName === "style") {
        i = open.selfClosing ? open.tagEnd : findRawTextCloseEnd(html, open.tagEnd, open.tagName);
        continue;
      }
      if (!open.selfClosing && !VOID_HTML_TAGS.has(open.tagName)) {
        stack.push(open.tagName);
      }
      i = open.tagEnd;
      continue;
    }

    if (nextCh === "!" || nextCh === "?") {
      const gt = html.indexOf(">", lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    i = lt + 1;
  }

  return i;
}

function tokenizeHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const len = html.length;
  let i = 0;
  let textStart = -1;
  let preDepth = 0;
  const elementStack: Array<{ tagName: string; zeroFont: boolean }> = [];

  const isZeroFontActive = (): boolean =>
    elementStack.length > 0 && elementStack[elementStack.length - 1].zeroFont;

  const flushText = (end: number) => {
    if (textStart !== -1 && end > textStart) {
      if (isZeroFontActive()) {
        tokens.push({
          type: "raw",
          start: textStart,
          end,
        });
      } else {
        tokens.push({
          type: "text",
          start: textStart,
          end,
          raw: html.slice(textStart, end),
          inPre: preDepth > 0,
        });
      }
    }
    textStart = -1;
  };

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (textStart === -1) textStart = i;
      flushText(len);
      break;
    }

    if (lt + 1 >= len) {
      if (textStart === -1) textStart = i;
      flushText(len);
      break;
    }

    const nextCh = html[lt + 1];

    // HTML comment
    if (html.startsWith("<!--", lt)) {
      if (lt > i && textStart === -1) textStart = i;
      flushText(lt);
      const end = html.indexOf("-->", lt + 4);
      const next = end === -1 ? len : end + 3;
      tokens.push({ type: "raw", start: lt, end: next });
      i = next;
      continue;
    }

    // Declaration / processing instruction / downlevel conditional comment
    if (nextCh === "!" || nextCh === "?") {
      if (lt > i && textStart === -1) textStart = i;
      flushText(lt);
      const gt = html.indexOf(">", lt + 2);
      const next = gt === -1 ? len : gt + 1;
      tokens.push({ type: "raw", start: lt, end: next });
      i = next;
      continue;
    }

    // Closing tag
    if (nextCh === "/") {
      const close = scanCloseTag(html, lt);
      if (!close) {
        if (textStart === -1) textStart = i;
        i = lt + 1;
        continue;
      }
      if (lt > i && textStart === -1) textStart = i;
      flushText(lt);
      if (close.tagName === "pre" && preDepth > 0) {
        preDepth -= 1;
      }
      for (let k = elementStack.length - 1; k >= 0; k -= 1) {
        if (elementStack[k].tagName === close.tagName) {
          elementStack.splice(k);
          break;
        }
      }
      tokens.push({
        type: "close",
        start: lt,
        end: close.tagEnd,
        tagName: close.tagName,
        raw: html.slice(lt, close.tagEnd),
        isInline: INLINE_PAIRED_TAGS.has(close.tagName),
        inPre: preDepth > 0,
      });
      i = close.tagEnd;
      continue;
    }

    // Opening tag
    if (isAsciiLetter(nextCh)) {
      const open = scanStartTag(html, lt);
      if (!open) {
        if (textStart === -1) textStart = i;
        i = lt + 1;
        continue;
      }
      if (lt > i && textStart === -1) textStart = i;
      flushText(lt);

      const isVoid = open.selfClosing || VOID_HTML_TAGS.has(open.tagName);

      // Skip raw / non-content subtrees completely
      if (SKIP_SUBTREE_TAGS.has(open.tagName)) {
        const end = isVoid
          ? open.tagEnd
          : open.tagName === "script" ||
              open.tagName === "style" ||
              open.tagName === "title" ||
              open.tagName === "textarea"
            ? findRawTextCloseEnd(html, open.tagEnd, open.tagName)
            : findSubtreeCloseEnd(html, open.tagEnd, open.tagName);
        tokens.push({ type: "raw", start: lt, end });
        i = end;
        continue;
      }

      const normalizedStyle = extractNormalizedStyle(open.attrsRaw);

      // Skip hard CSS/attribute-hidden subtrees (prompt-injection defense)
      if (isHiddenElementAttrs(open.attrsRaw, normalizedStyle)) {
        const end = isVoid ? open.tagEnd : findSubtreeCloseEnd(html, open.tagEnd, open.tagName);
        tokens.push({ type: "raw", start: lt, end });
        i = end;
        continue;
      }

      const isInline =
        INLINE_VOID_TAGS.has(open.tagName) || INLINE_PAIRED_TAGS.has(open.tagName);
      tokens.push({
        type: "open",
        start: lt,
        end: open.tagEnd,
        tagName: open.tagName,
        raw: html.slice(lt, open.tagEnd),
        selfClosing: open.selfClosing,
        isVoid,
        isInline,
        inPre: preDepth > 0,
      });

      if (!isVoid) {
        const explicitZeroFont = getElementZeroFontState(normalizedStyle);
        const effectiveZeroFont =
          explicitZeroFont !== null ? explicitZeroFont : isZeroFontActive();
        elementStack.push({ tagName: open.tagName, zeroFont: effectiveZeroFont });
      }

      if (open.tagName === "pre" && !isVoid) {
        preDepth += 1;
      }

      i = open.tagEnd;
      continue;
    }

    // Bare `<` in text (e.g. `a < 5`)
    if (textStart === -1) textStart = i;
    i = lt + 1;
  }

  return tokens;
}

function normalizeTextForPrompt(rawHtmlText: string, preserveWhitespace: boolean): string {
  const decoded = decodeHtmlEntities(rawHtmlText).replace(ZERO_WIDTH_AND_BIDI_RE, "");
  if (preserveWhitespace) {
    return decoded.replace(/\r\n?/g, "\n");
  }
  return decoded.replace(/[\r\n\t\f ]+/g, " ");
}

function hasTranslatableLetters(text: string): boolean {
  const cleaned = text.replace(ZERO_WIDTH_AND_BIDI_RE, "").trim();
  if (!cleaned) return false;
  if (!HAS_LETTER_RE.test(cleaned)) return false;
  if (PURE_URL_RE.test(cleaned) || PURE_EMAIL_RE.test(cleaned)) return false;
  return true;
}

interface PairedRunInfo {
  /** Maps open token index -> close token index (local to run). */
  openToClose: Map<number, number>;
  /** Maps close token index -> open token index (local to run). */
  closeToOpen: Map<number, number>;
  /** Token indices (local to run) that are unmatched open/close tags. */
  unmatched: Set<number>;
}

function analyzeInlinePairing(run: ReadonlyArray<HtmlToken>): PairedRunInfo {
  const openToClose = new Map<number, number>();
  const closeToOpen = new Map<number, number>();
  const unmatched = new Set<number>();
  const stack: Array<{ index: number; tagName: string }> = [];

  for (let i = 0; i < run.length; i += 1) {
    const tok = run[i];
    if (tok.type === "open" && !tok.isVoid) {
      stack.push({ index: i, tagName: tok.tagName });
    } else if (tok.type === "close") {
      let matchPos = -1;
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s].tagName === tok.tagName) {
          matchPos = s;
          break;
        }
      }
      if (matchPos === -1) {
        unmatched.add(i);
      } else {
        for (let s = stack.length - 1; s > matchPos; s -= 1) {
          unmatched.add(stack[s].index);
        }
        const openItem = stack[matchPos];
        stack.splice(matchPos);
        openToClose.set(openItem.index, i);
        closeToOpen.set(i, openItem.index);
      }
    }
  }

  for (const leftover of stack) {
    unmatched.add(leftover.index);
  }

  return { openToClose, closeToOpen, unmatched };
}

function isWhitespaceOnlyTextToken(tok: HtmlToken): boolean {
  if (tok.type !== "text") return false;
  const decoded = decodeHtmlEntities(tok.raw).replace(ZERO_WIDTH_AND_BIDI_RE, "");
  return decoded.trim().length === 0;
}

function isTrimmedBoundaryVoid(tok: HtmlToken): boolean {
  return tok.type === "open" && tok.isVoid;
}

function sliceContainsVisibleText(
  tokens: ReadonlyArray<HtmlToken>,
  from: number,
  toExclusive: number,
): boolean {
  for (let i = from; i < toExclusive; i += 1) {
    const tok = tokens[i];
    if (tok.type === "text" && !isWhitespaceOnlyTextToken(tok)) {
      return true;
    }
  }
  return false;
}

function textlessSubtreeIsRequired(
  tokens: ReadonlyArray<HtmlToken>,
  openIdx: number,
  closeIdx: number,
): boolean {
  for (let i = openIdx; i < closeIdx; i += 1) {
    const tok = tokens[i];
    if (tok.type !== "open") continue;
    if (tok.tagName === "a") return true;
    if (tok.isVoid && tok.tagName !== "br" && tok.tagName !== "wbr") {
      return true;
    }
  }
  return false;
}

function chooseNonCollidingPrefix(text: string, preferred: string, alternates: string[]): string {
  const candidates = [preferred, ...alternates];
  for (const prefix of candidates) {
    const re = new RegExp(`</?${prefix}\\d+\\s*/?>`, "i");
    if (!re.test(text)) {
      return prefix;
    }
  }
  return `${preferred}z`;
}

function chooseSegmentMarkers(segments: ReadonlyArray<HtmlTranslationSegment>): {
  open: string;
  close: string;
} {
  const candidates = [
    { open: "[[", close: "]]" },
    { open: "[[[", close: "]]]" },
    { open: "{{SEG:", close: "}}" },
  ];
  for (const cand of candidates) {
    const escapedOpen = cand.open.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escapedClose = cand.close.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`${escapedOpen}\\s*\\d+\\s*${escapedClose}`);
    if (!segments.some((seg) => re.test(seg.promptText))) {
      return cand;
    }
  }
  return { open: "<<<SEG:", close: ">>>" };
}

function trimEdgeTextOffsets(
  html: string,
  tok: TextToken,
  side: "leading" | "trailing",
): { start: number; end: number } {
  // Trim plain ASCII whitespace at the outer boundary of a segment so indentation/spacing
  // in the source HTML remains in the untouched skeleton rather than entering the prompt.
  let start = tok.start;
  let end = tok.end;
  if (side === "leading") {
    while (start < end && isHtmlSpace(html[start])) start += 1;
  } else {
    while (end > start && isHtmlSpace(html[end - 1])) end -= 1;
  }
  return { start, end };
}

function buildSegmentFromBalancedSubRun(
  html: string,
  subRun: ReadonlyArray<HtmlToken>,
  nextSegmentId: number,
): HtmlTranslationSegment | null {
  if (subRun.length === 0) return null;

  const { openToClose } = analyzeInlinePairing(subRun);
  let left = 0;
  let right = subRun.length - 1;

  // Iteratively trim outer whitespace/void tokens and unwrap full-wrapping inline pairs
  // (e.g. `<a style="..."><span><b>Verify Email</b></span></a>` -> `Verify Email`).
  let changed = true;
  while (changed && left <= right) {
    changed = false;
    while (
      left <= right &&
      (isWhitespaceOnlyTextToken(subRun[left]) || isTrimmedBoundaryVoid(subRun[left]))
    ) {
      left += 1;
      changed = true;
    }
    while (
      left <= right &&
      (isWhitespaceOnlyTextToken(subRun[right]) || isTrimmedBoundaryVoid(subRun[right]))
    ) {
      right -= 1;
      changed = true;
    }
    if (left < right && openToClose.get(left) === right) {
      left += 1;
      right -= 1;
      changed = true;
    }
  }

  if (left > right) return null;

  const slice = subRun.slice(left, right + 1);
  const preserveWhitespace = slice.some((tok) => tok.type === "text" && tok.inPre);

  // Compute exact source offsets, trimming outer ASCII whitespace on first/last text token
  let segStart = slice[0].start;
  let segEnd = slice[slice.length - 1].end;
  if (!preserveWhitespace) {
    const first = slice[0];
    if (first.type === "text") {
      segStart = trimEdgeTextOffsets(html, first, "leading").start;
    }
    const last = slice[slice.length - 1];
    if (last.type === "text") {
      segEnd = trimEdgeTextOffsets(html, last, "trailing").end;
    }
  }
  if (segEnd <= segStart) return null;

  // Collect raw plain text to verify the slice is actually translatable and choose safe prefixes
  const rawTextParts: string[] = [];
  for (let i = 0; i < slice.length; i += 1) {
    const tok = slice[i];
    if (tok.type === "text") {
      const pieceStart = i === 0 ? Math.max(tok.start, segStart) : tok.start;
      const pieceEnd = i === slice.length - 1 ? Math.min(tok.end, segEnd) : tok.end;
      if (pieceEnd > pieceStart) {
        rawTextParts.push(normalizeTextForPrompt(html.slice(pieceStart, pieceEnd), tok.inPre));
      }
    } else if (tok.type === "open" && tok.tagName === "br") {
      rawTextParts.push("\n");
    }
  }

  const plainText = rawTextParts.join("").trim();
  if (!hasTranslatableLetters(plainText)) {
    return null;
  }

  const pairedTagPrefix = chooseNonCollidingPrefix(plainText, "g", ["t", "m", "p"]);
  const voidTagPrefix = chooseNonCollidingPrefix(plainText, "x", ["v", "k", "z"]);

  const slicePairing = analyzeInlinePairing(slice);
  const placeholders = new Map<number, HtmlInlinePlaceholder>();
  let nextPlaceholderId = 1;
  const promptParts: string[] = [];
  const openPlaceholderIdByCloseIndex = new Map<number, number>();

  let idx = 0;
  while (idx < slice.length) {
    const tok = slice[idx];
    if (tok.type === "text") {
      const pieceStart = idx === 0 ? Math.max(tok.start, segStart) : tok.start;
      const pieceEnd = idx === slice.length - 1 ? Math.min(tok.end, segEnd) : tok.end;
      if (pieceEnd > pieceStart) {
        promptParts.push(normalizeTextForPrompt(html.slice(pieceStart, pieceEnd), tok.inPre));
      }
      idx += 1;
      continue;
    }

    if (tok.type === "open" && tok.isVoid) {
      const id = nextPlaceholderId++;
      placeholders.set(id, {
        kind: "void",
        id,
        tagName: tok.tagName,
        raw: tok.raw,
        // Keep images required; `<br>`/`<wbr>` may be dropped naturally when target language reflows.
        required: tok.tagName !== "br" && tok.tagName !== "wbr",
      });
      promptParts.push(`<${voidTagPrefix}${id}/>`);
      idx += 1;
      continue;
    }

    if (tok.type === "open") {
      const closeIdx = slicePairing.openToClose.get(idx);
      if (closeIdx !== undefined) {
        const closeTok = slice[closeIdx] as CloseTagToken;
        // If this paired inline tag has no visible text inside (e.g. `<a href="..."><img/></a>`
        // or decorative `<span></span>`), collapse it into a single atomic void placeholder.
        if (!sliceContainsVisibleText(slice, idx + 1, closeIdx)) {
          const id = nextPlaceholderId++;
          placeholders.set(id, {
            kind: "void",
            id,
            tagName: tok.tagName,
            raw: html.slice(tok.start, closeTok.end),
            required: textlessSubtreeIsRequired(slice, idx, closeIdx),
          });
          promptParts.push(`<${voidTagPrefix}${id}/>`);
          idx = closeIdx + 1;
          continue;
        }

        const id = nextPlaceholderId++;
        placeholders.set(id, {
          kind: "paired",
          id,
          tagName: tok.tagName,
          openRaw: tok.raw,
          closeRaw: closeTok.raw,
        });
        openPlaceholderIdByCloseIndex.set(closeIdx, id);
        promptParts.push(`<${pairedTagPrefix}${id}>`);
        idx += 1;
        continue;
      }
    }

    if (tok.type === "close") {
      const pairedId = openPlaceholderIdByCloseIndex.get(idx);
      if (pairedId !== undefined) {
        promptParts.push(`</${pairedTagPrefix}${pairedId}>`);
      }
      idx += 1;
      continue;
    }

    idx += 1;
  }

  const promptText = preserveWhitespace ? promptParts.join("") : promptParts.join("").trim();
  if (!promptText) return null;

  return {
    id: nextSegmentId,
    start: segStart,
    end: segEnd,
    promptText,
    plainText,
    placeholders,
    pairedTagPrefix,
    voidTagPrefix,
    preserveWhitespace,
  };
}

function splitRunOnParagraphBreaks(run: ReadonlyArray<HtmlToken>): HtmlToken[][] {
  // Split at top-level `<br>` followed by optional whitespace and another `<br>`
  // (very common paragraph separator in Gmail / Apple Mail HTML), while keeping
  // `<br>` elements inside paired inline tags or single line-breaks intact.
  const parts: HtmlToken[][] = [];
  let inlineDepth = 0;
  let chunkStart = 0;

  let i = 0;
  while (i < run.length) {
    const tok = run[i];
    if (tok.type === "open" && !tok.isVoid) {
      inlineDepth += 1;
      i += 1;
      continue;
    }
    if (tok.type === "close") {
      if (inlineDepth > 0) inlineDepth -= 1;
      i += 1;
      continue;
    }
    if (inlineDepth === 0 && tok.type === "open" && tok.tagName === "br") {
      let j = i + 1;
      while (j < run.length && isWhitespaceOnlyTextToken(run[j])) {
        j += 1;
      }
      const nextTok = j < run.length ? run[j] : undefined;
      if (nextTok && nextTok.type === "open" && nextTok.tagName === "br") {
        // Consume any further consecutive `<br>` + whitespace in the same break
        let breakEnd = j + 1;
        while (breakEnd < run.length) {
          const curTok = run[breakEnd];
          if (isWhitespaceOnlyTextToken(curTok)) {
            breakEnd += 1;
          } else if (curTok.type === "open" && curTok.tagName === "br") {
            breakEnd += 1;
          } else {
            break;
          }
        }
        if (i > chunkStart) {
          parts.push(run.slice(chunkStart, i));
        }
        chunkStart = breakEnd;
        i = breakEnd;
        continue;
      }
    }
    i += 1;
  }

  if (chunkStart < run.length) {
    parts.push(run.slice(chunkStart));
  }
  return parts;
}

/**
 * Extracts block-level translatable segments with numbered inline placeholders
 * from an HTML email body, respecting character and segment count budgets.
 */
export function extractHtmlTranslationPlan(
  html: string,
  options?: { maxChars?: number; maxSegments?: number },
): HtmlTranslationPlan {
  const maxChars = Math.max(1, options?.maxChars ?? 16_000);
  const maxSegments = Math.max(1, options?.maxSegments ?? MAX_TRANSLATE_HTML_SEGMENTS);

  const tokens = tokenizeHtml(html);
  const candidateSegments: HtmlTranslationSegment[] = [];
  let currentRun: HtmlToken[] = [];

  const flushRun = () => {
    if (currentRun.length === 0) return;
    const run = currentRun;
    currentRun = [];

    const pairing = analyzeInlinePairing(run);
    // Split run at any unmatched open/close inline tags so every sub-run has strictly balanced tags
    let subStart = 0;
    for (let i = 0; i <= run.length; i += 1) {
      if (i === run.length || pairing.unmatched.has(i)) {
        if (i > subStart) {
          const balancedSlice = run.slice(subStart, i);
          for (const paraSlice of splitRunOnParagraphBreaks(balancedSlice)) {
            const seg = buildSegmentFromBalancedSubRun(
              html,
              paraSlice,
              candidateSegments.length + 1,
            );
            if (seg) {
              candidateSegments.push(seg);
            }
          }
        }
        subStart = i + 1;
      }
    }
  };

  for (const tok of tokens) {
    if (tok.type === "raw" || ((tok.type === "open" || tok.type === "close") && !tok.isInline)) {
      flushRun();
      continue;
    }
    currentRun.push(tok);
  }
  flushRun();

  // Apply character and segment count budgets without dropping already-extracted skeleton
  const accepted: HtmlTranslationSegment[] = [];
  let totalChars = 0;
  let truncated = false;

  for (const seg of candidateSegments) {
    if (accepted.length >= maxSegments) {
      truncated = true;
      break;
    }
    const segLen = seg.promptText.length;
    if (accepted.length > 0 && totalChars + segLen > maxChars) {
      truncated = true;
      break;
    }
    if (accepted.length === 0 && segLen > maxChars) {
      // Single giant block (e.g. entire email inside one `<pre>` without sub-blocks) —
      // let caller fall back or handle truncation cleanly rather than breaking placeholders mid-tag.
      if (seg.placeholders.size === 0) {
        let cut = maxChars;
        const code = seg.promptText.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
        accepted.push({
          ...seg,
          id: 1,
          promptText: seg.promptText.slice(0, cut),
          plainText: seg.plainText.slice(0, cut),
        });
        totalChars = cut;
        truncated = true;
        break;
      }
      truncated = true;
      break;
    }
    accepted.push({
      ...seg,
      id: accepted.length + 1,
    });
    totalChars += segLen;
  }

  const markers = chooseSegmentMarkers(accepted);

  return {
    originalHtml: html,
    segments: accepted,
    segmentMarkerOpen: markers.open,
    segmentMarkerClose: markers.close,
    truncated,
    totalChars,
  };
}

/**
 * Formats the extracted segments into the indexed payload sent inside `<untrusted_email_content>`.
 */
export function formatHtmlTranslationPayload(plan: HtmlTranslationPlan): string {
  return plan.segments
    .map(
      (seg) =>
        `${plan.segmentMarkerOpen}${seg.id}${plan.segmentMarkerClose}\n${seg.promptText}`,
    )
    .join("\n\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parses indexed segment translations (`[[1]] ... [[2]] ...`) from the translated body text.
 */
export function parseTranslatedHtmlSegments(
  bodyText: string,
  plan: HtmlTranslationPlan,
): Map<number, string> {
  const result = new Map<number, string>();
  if (!bodyText.trim() || plan.segments.length === 0) {
    return result;
  }

  const openRe = escapeRegExp(plan.segmentMarkerOpen);
  const closeRe = escapeRegExp(plan.segmentMarkerClose);
  const markerRe = new RegExp(`^[ \\t]*${openRe}[ \\t]*(\\d+)[ \\t]*${closeRe}[ \\t]*`, "gm");

  const validIds = new Set(plan.segments.map((s) => s.id));
  const matches: Array<{ id: number; markerStart: number; contentStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = markerRe.exec(bodyText)) !== null) {
    const id = Number.parseInt(match[1], 10);
    if (!validIds.has(id)) continue;
    matches.push({
      id,
      markerStart: match.index,
      contentStart: match.index + match[0].length,
    });
  }

  if (matches.length === 0) {
    // Graceful single-segment recovery when AI omits `[[1]]` on a 1-block email
    if (plan.segments.length === 1) {
      result.set(plan.segments[0].id, bodyText.trim());
    }
    return result;
  }

  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].markerStart : bodyText.length;
    const rawValue = bodyText.slice(cur.contentStart, nextStart);
    const cleaned = rawValue.replace(/^(?:\r?\n)+/, "").replace(/(?:\r?\n)+$/, "");
    if (!result.has(cur.id)) {
      result.set(cur.id, cleaned);
    }
  }

  return result;
}

function renderSegmentSafeHtml(
  segment: HtmlTranslationSegment,
  translatedText: string,
): { html: string; plainText: string } | null {
  const candidate = segment.preserveWhitespace ? translatedText : translatedText.trim();
  if (!candidate) return null;

  if (segment.placeholders.size === 0) {
    return {
      html: escapeHtmlText(candidate),
      plainText: candidate,
    };
  }

  const pfx = escapeRegExp(segment.pairedTagPrefix);
  const vfx = escapeRegExp(segment.voidTagPrefix);
  const placeholderRe = new RegExp(
    `<(\\/)?${pfx}(\\d+)>|<${vfx}(\\d+)\\s*\\/?>`,
    "g",
  );

  const expectedPairedIds = new Set<number>();
  const requiredVoidIds = new Set<number>();
  for (const ph of segment.placeholders.values()) {
    if (ph.kind === "paired") {
      expectedPairedIds.add(ph.id);
    } else if (ph.required) {
      requiredVoidIds.add(ph.id);
    }
  }

  const openStack: number[] = [];
  const seenPaired = new Set<number>();
  const seenVoid = new Set<number>();
  const htmlOut: string[] = [];
  const plainOut: string[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = placeholderRe.exec(candidate)) !== null) {
    if (match.index > cursor) {
      const literal = candidate.slice(cursor, match.index);
      htmlOut.push(escapeHtmlText(literal));
      plainOut.push(literal);
    }
    cursor = match.index + match[0].length;

    const isClose = Boolean(match[1]);
    const pairedIdStr = match[2];
    const voidIdStr = match[3];

    if (pairedIdStr !== undefined) {
      const id = Number.parseInt(pairedIdStr, 10);
      const ph = segment.placeholders.get(id);
      if (!ph || ph.kind !== "paired") {
        return null;
      }
      if (!isClose) {
        if (seenPaired.has(id)) {
          return null;
        }
        seenPaired.add(id);
        openStack.push(id);
        htmlOut.push(ph.openRaw);
      } else {
        if (openStack.length === 0 || openStack[openStack.length - 1] !== id) {
          return null;
        }
        openStack.pop();
        htmlOut.push(ph.closeRaw);
      }
    } else if (voidIdStr !== undefined) {
      const id = Number.parseInt(voidIdStr, 10);
      const ph = segment.placeholders.get(id);
      if (!ph || ph.kind !== "void") {
        return null;
      }
      if (seenVoid.has(id)) {
        return null;
      }
      seenVoid.add(id);
      htmlOut.push(ph.raw);
      if (ph.tagName === "br") {
        plainOut.push("\n");
      }
    }
  }

  if (cursor < candidate.length) {
    const tail = candidate.slice(cursor);
    htmlOut.push(escapeHtmlText(tail));
    plainOut.push(tail);
  }

  // Reject unclosed tags, missing paired tags, or missing required void tags (e.g. `<img>`)
  if (openStack.length !== 0) return null;
  if (seenPaired.size !== expectedPairedIds.size) return null;
  for (const reqId of requiredVoidIds) {
    if (!seenVoid.has(reqId)) return null;
  }

  return {
    html: htmlOut.join(""),
    plainText: plainOut.join("").trim(),
  };
}

/**
 * Safely re-injects translated segments back into the original HTML skeleton.
 * Any segment missing from `translations` or failing placeholder validation falls back
 * to its original unmodified HTML span.
 */
export function reinjectTranslatedHtml(
  plan: HtmlTranslationPlan,
  translations: ReadonlyMap<number, string>,
): HtmlReinjectResult {
  const htmlOut: string[] = [];
  const textParts: string[] = [];
  let cursor = 0;
  let appliedCount = 0;
  let fallbackCount = 0;

  for (const seg of plan.segments) {
    if (seg.start > cursor) {
      htmlOut.push(plan.originalHtml.slice(cursor, seg.start));
    }

    const translatedRaw = translations.get(seg.id);
    const rendered =
      translatedRaw !== undefined ? renderSegmentSafeHtml(seg, translatedRaw) : null;

    if (rendered) {
      htmlOut.push(rendered.html);
      if (rendered.plainText) {
        textParts.push(rendered.plainText);
      }
      appliedCount += 1;
    } else {
      htmlOut.push(plan.originalHtml.slice(seg.start, seg.end));
      if (seg.plainText) {
        textParts.push(seg.plainText);
      }
      fallbackCount += 1;
    }

    cursor = seg.end;
  }

  if (cursor < plan.originalHtml.length) {
    htmlOut.push(plan.originalHtml.slice(cursor));
  }

  return {
    html: htmlOut.join(""),
    text: textParts.join("\n\n"),
    appliedCount,
    fallbackCount,
    totalSegments: plan.segments.length,
  };
}
