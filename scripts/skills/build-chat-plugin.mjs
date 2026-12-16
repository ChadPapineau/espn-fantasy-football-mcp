#!/usr/bin/env node
// @ts-check
// build-chat-plugin.mjs — the Skills as a plugin for the Claude Desktop chat (README "Claude Desktop
// chat: the Skills"; plan 09 §4's copy-install tree, research 06 §C.3 item 3). The chat installs a
// plugin from a zip (Customize > Plugins > Add > Upload plugin) and loads its Skills; it ignores a
// local stdio server in a plugin, so the read-only server stays the claude_desktop_config.json entry
// `eff print-config --client desktop` prints. This writes, under dist/chat-plugin/:
//   espn-fantasy-football/                the full variant as a tree, to inspect
//   espn-fantasy-football-chat.zip        each description + " Use when the user asks: " + when_to_use
//   espn-fantasy-football-chat-short.zip  each description from the reviewed table (≤ 200, plain ASCII)
// each zip holding that one top-level directory: .claude-plugin/plugin.json (no userConfig, no
// mcpServers, no .mcp.json) and skills/espn-<name>/, build-skills' copy-install form of every Skill
// (cross-Skill references renamed espn-<name>, references copied, no evals/) with the Agent Skills
// spec's frontmatter keys only and every metadata value a string. The manifest carries the Claude
// Code plugin's name, so the copy the account syncs back into Claude Code (<name>@synced) should
// yield to the plugin there (Claude Code's documentation). It never writes skills/ (a stale skills/ is refused: npm run build:skills first),
// writes the zips in pure Node (STORE or DEFLATE, zlib.crc32; no zip binary, no dependency), and
// nothing it writes is committed (dist/ is git-ignored; scan-secrets refuses archives). `--check`
// writes nothing: it validates the tree (Finder's .DS_Store files aside) and both zips
// (validateBundle, readZip, bundleFromZip) and that they are what skills/ builds now.
//
// It also writes and checks the committed marketplace copy (chat-marketplace.mjs: plugins/
// espn-fantasy-football-chat/, its lock and its .claude-plugin/marketplace.json entry), which the chat
// installs from this repository and updates on its own; the zips stay for a manual upload.
// Usage: node scripts/skills/build-chat-plugin.mjs [--check] [--root <repo root>] [--out <dir>]
// Exit:  0 built / valid and current · 1 a problem (a build then writes nothing) · 2 usage error.
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { pathFindings, scanText } from "../dev/scan-secrets.mjs";
import {
  COPY_PREFIX,
  STANDARD_FRONTMATTER,
  TEMP_FILE_RE,
  buildSkills,
  copyInstallSkill,
  copyInstallText,
} from "./build-skills.mjs";
import { PLATFORM_PHRASE, identifierFindings } from "./check-skills.mjs";
// a cycle on purpose: chat-marketplace.mjs builds on this module's bundle and validator, and this
// CLI writes and checks its committed copy too; neither module uses the other's bindings at load
import { buildMarketplacePlugin, checkMarketplacePlugin } from "./chat-marketplace.mjs";
import {
  REPO_ROOT,
  SKILLS_DIR,
  errMsg,
  isMain,
  isRecord,
  parseFrontmatter,
  readManifest,
  readPackageVersion,
  toPosix,
} from "./_lib.mjs";

/** The chat plugin's name: the Claude Code plugin's, so a synced copy should not load beside it. */
export const CHAT_PLUGIN_NAME = "espn-fantasy-football";
/** The output directory, relative to the repository root (git-ignored, never packed). */
export const CHAT_OUT_DIR = "dist/chat-plugin";
/** @typedef {"full" | "short"} Variant */
/** @type {readonly Variant[]} */
export const VARIANTS = Object.freeze(["full", "short"]);
/** The two zips, one per description variant. */
export const ZIP_NAMES = Object.freeze({
  full: "espn-fantasy-football-chat.zip",
  short: "espn-fantasy-football-chat-short.zip",
});
/**
 * Description caps: 1,024 characters per the Agent Skills spec and the claude.com docs; the Help
 * Center says 200, so the short variant fits that too (which one the upload enforces is unresolved).
 * Whether it counts characters or UTF-8 bytes is unknown as well, so a description must fit its cap
 * in both (UTF-8 bytes are never fewer than code points or UTF-16 units, so that covers each count of
 * the parsed value — not of the quoted YAML text, two more, nor of a normalized form).
 */
export const DESCRIPTION_CAPS = Object.freeze({ full: 1024, short: 200 });
/** The upload's limits: 5,000 files and 200 MB. */
export const MAX_FILES = 5000;
export const MAX_BYTES = 200 * 1024 * 1024;
/** The manifest's keys, in order: no userConfig, no mcpServers (the chat runs no plugin server). */
export const PLUGIN_KEYS = Object.freeze([
  "name",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
]);
/** The keys copied from the Claude Code plugin's .claude-plugin/plugin.json. */
const COPIED_KEYS = Object.freeze(["author", "homepage", "repository", "license", "keywords"]);
/** The manifest's description: Skills only; the server is configured on its own. */
export const CHAT_DESCRIPTION =
  "Format-aware fantasy-football decision Skills for your own ESPN league, for Claude chat. Skills only: the local, read-only MCP server is configured separately (eff print-config --client desktop).";
/** The package's own name, which Skill text may write in backticks without naming a Skill. */
const PACKAGE_NAME = "espn-fantasy-football-mcp";
/** Between a Skill's description and its when_to_use in the full variant. */
export const USE_WHEN = " Use when the user asks: ";

/**
 * The short variant's descriptions — reviewed by hand, one per Skill: ≤ 200 characters in plain
 * ASCII (so ≤ 200 UTF-8 bytes too: an em dash alone is 3 bytes), third person, "in the user's ESPN league", the core use first, then the Skill's distinctive
 * when_to_use triggers — every one an eval positive leans on — and the boundaries the full
 * descriptions draw (weekly the whole plan; start-sit the lineup; stream-kdef K and D/ST; waivers
 * the other adds and the drop for an add; injury-cascade an absence's consequences; news-check a
 * relayed claim and what it logged; roster-audit rest of season, IR spots and eligibility, and the
 * droppable that is not a drop for an add; trade; schedule-plan byes and playoffs; retro last week's
 * advice; onboard setup, rules, scoring and seeding by record or points; session-check a broken
 * session and a setup command's output; apply a change already agreed). Checked against every
 * Skill's evals/trigger_eval.json by tests/skills/build-chat-plugin.test.ts: a word-overlap proxy,
 * plus the triggers it cannot see (a stem, a synonym, a boundary) pinned by name.
 * @type {Readonly<Record<string, string>>}
 */
export const SHORT_DESCRIPTIONS = Object.freeze({
  apply:
    "Gives the exact ESPN clicks for a change already agreed in the user's ESPN league when the user asks to apply, do it, make the move, go ahead, place the claim, send the offer or put him in IR.",
  "injury-cascade":
    "Analyses an NFL injury in the user's ESPN league: a player hurt, suspended, broken or out for weeks; what changes for the team, who benefits, the next man up and who to grab.",
  "news-check":
    "Checks if what the user heard is true in the user's ESPN league (a tweet, beat writer, rumor or what ESPN's outlook says) vs usage, snap share and numbers; what it logged, if a role still holds.",
  onboard:
    "Sets up and connects this assistant in the user's ESPN league: which team is the user's, the rules, settings changes, if scoring is right, trust in the numbers, how seeding works by record or points.",
  retro:
    "Reviews how last week's advice did in the user's ESPN league: a recap of the calls and picks made, whether they were right or ESPN was, the regret and the calibration.",
  "roster-audit":
    "Rates the roster rest of season in the user's ESPN league: what to do with IR spots, who's IR eligible or droppable (not for an add), a handcuff, stash or backup QB, an invalid roster, why adds fail.",
  "schedule-plan":
    "Plans ahead for byes and the playoffs in the user's ESPN league: how to cover a bye week, the playoff schedule, odds and seed, a first-round bye, wins or points, weeks 15-17, whether to coast.",
  "session-check":
    "Fixes the ESPN session in the user's ESPN league: the assistant stopped working, can't see the team, 401s, rejected or old cookies, a valid session, eff setup or pasting its output, an ESPN API key.",
  "start-sit":
    "Decides who to start, sit, bench or flex in the user's ESPN league: whether the lineup is right, Questionable or inactive players, late scratches, ceiling plays, what can still change, live odds.",
  "stream-kdef":
    "Chooses the best kicker or defense (D/ST) to pick up, stream or hold in the user's ESPN league: which K or DST, a better one on the wire, using implied totals, weather and the league's scoring.",
  trade:
    "Evaluates a trade in the user's ESPN league: whether an offer is fair, a 2-for-1 deal, buy-low and sell-high targets, who to trade with, a counter-offer and the trade deadline.",
  waivers:
    "Ranks waiver claims and free agents in the user's ESPN league: who to pick up, a claim worth the waiver spot or priority, the drop for an add, who can clear, the scramble list, FAAB, work the wire.",
  weekly:
    "Builds the weekly game plan in the user's ESPN league: a briefing or prep for the week, the moves for this week, what happened in the league, a weekly check-in once waivers cleared.",
});

/** A spec name: 1-64 lowercase letters, digits and single hyphens, no hyphen at either end. */
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** One path segment of a bundle file or a zip entry. */
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const XML_TAG_RE = /<\/?[A-Za-z]/;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Where the build sends the reader when an output is stale or missing. */
const REBUILD = "run npm run build:chat-plugin";

/** @param {string} s */
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * True when `rel` (POSIX, relative) is a safe path: segments of letters, digits, `.`, `_`, `-`,
 * none of them empty, `.` or `..`; a trailing `/` only when `dir`.
 * @param {string} rel
 * @param {boolean} [dir]
 */
function safePath(rel, dir = false) {
  const body = dir && rel.endsWith("/") ? rel.slice(0, -1) : rel;
  if (body === "") return false;
  return body.split("/").every((s) => SEGMENT_RE.test(s) && s !== "." && s !== "..");
}

/**
 * `child` sits inside `parent` (or is it).
 * @param {string} parent
 * @param {string} child
 */
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * A path as the reader should see it: relative to the root when inside it.
 * @param {string} root
 * @param {string} p
 */
function show(root, p) {
  return inside(root, p) ? toPosix(path.relative(root, p)) || "." : p;
}

/**
 * The full variant's description: the Skill's description, then its trigger phrases.
 * @param {string} description
 * @param {string} whenToUse
 * @returns {string}
 */
export function fullDescription(description, whenToUse) {
  return `${description.trim()}${USE_WHEN}${whenToUse.trim().replace(/\.+$/, "")}.`;
}

/**
 * A copy-install SKILL.md (build-skills' copyInstallSkill) as the chat plugin ships it: the
 * frontmatter re-emitted in its order with `description` replaced and quoted and every `metadata`
 * value a quoted string; everything from the closing `---` on, byte for byte.
 * @param {string} copyText
 * @param {string} description
 * @returns {string}
 */
export function chatSkillMd(copyText, description) {
  const fm = parseFrontmatter(copyText);
  /** @type {string[]} */
  const head = [];
  for (const [key, value] of Object.entries(fm.data)) {
    if (key === "description") head.push(`description: ${JSON.stringify(description)}`);
    else if (key === "metadata") {
      if (!isRecord(value)) throw new Error("frontmatter: metadata must be a map");
      head.push("metadata:");
      for (const [k, v] of Object.entries(value)) head.push(`  ${k}: ${JSON.stringify(String(v))}`);
    } else if (typeof value === "string") {
      head.push(`${key}: ${key === "name" && NAME_RE.test(value) ? value : JSON.stringify(value)}`);
    } else throw new Error(`frontmatter: \`${key}\` must be a string`);
  }
  return ["---", ...head, ...copyText.split("\n").slice(fm.end)].join("\n");
}

/**
 * The chat manifest: the Claude Code plugin's name, package.json's version, the chat description,
 * and the descriptive keys copied from the Claude Code manifest — nothing else.
 * @param {Record<string, unknown>} cc the Claude Code plugin's manifest
 * @param {string} version
 * @returns {Record<string, unknown>}
 */
function chatManifest(cc, version) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const k of PLUGIN_KEYS) {
    if (k === "name") out[k] = CHAT_PLUGIN_NAME;
    else if (k === "version") out[k] = version;
    else if (k === "description") out[k] = CHAT_DESCRIPTION;
    else if (COPIED_KEYS.includes(k) && cc[k] !== undefined) out[k] = cc[k];
  }
  return out;
}

/** @param {Map<string, Buffer>} m */
const sorted = (m) => new Map([...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/**
 * Both bundles in memory, as POSIX paths under the plugin root → bytes: .claude-plugin/plugin.json
 * and skills/espn-<name>/{SKILL.md, references/*.md}. skills/ must be built and current
 * (buildSkills --check); nothing is written anywhere.
 * @param {{ root?: string, shortDescriptions?: Readonly<Record<string, string>> }} [opts]
 * @returns {{ full: Map<string, Buffer>, short: Map<string, Buffer>, skills: string[], errors: string[] }}
 */
export function chatBundles(opts = {}) {
  const root = opts.root ?? REPO_ROOT;
  const table = opts.shortDescriptions ?? SHORT_DESCRIPTIONS;
  /** @type {string[]} */
  const errors = [];
  /** @type {Map<string, Buffer>} */
  const full = new Map();
  /** @type {Map<string, Buffer>} */
  const short = new Map();
  const none = () => ({ full: new Map(), short: new Map(), skills: [], errors });

  const built = buildSkills({ root, check: true });
  if (built.errors.length) {
    for (const e of built.errors)
      errors.push(`skills/ does not build (${e}) — fix it, then run npm run build:skills`);
    return none();
  }
  if (built.changed.length) {
    errors.push(
      `skills/ is stale: ${String(built.changed.length)} generated file(s) differ from their sources (${built.changed.join(", ")}) — run npm run build:skills first; this build never writes skills/`,
    );
    return none();
  }
  let plugin = "";
  let version = "";
  try {
    plugin = readManifest(root).plugin;
  } catch (e) {
    errors.push(errMsg(e));
  }
  try {
    version = readPackageVersion(root);
  } catch (e) {
    errors.push(errMsg(e));
  }
  /** @type {unknown} */
  let cc;
  try {
    cc = JSON.parse(readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8"));
  } catch (e) {
    errors.push(`.claude-plugin/plugin.json: cannot read it: ${errMsg(e)}`);
  }
  if (cc !== undefined && !isRecord(cc))
    errors.push(".claude-plugin/plugin.json: not a JSON object");
  else if (isRecord(cc) && cc["name"] !== CHAT_PLUGIN_NAME) {
    errors.push(
      `.claude-plugin/plugin.json: name ${JSON.stringify(cc["name"])} — the chat plugin carries the Claude Code plugin's name, "${CHAT_PLUGIN_NAME}", so the copy synced back into Claude Code should yield to it`,
    );
  }
  if (plugin !== "" && plugin !== CHAT_PLUGIN_NAME)
    errors.push(`scripts/skills/manifest.json: plugin "${plugin}" is not "${CHAT_PLUGIN_NAME}"`);
  for (const s of built.skills)
    if (typeof table[s] !== "string")
      errors.push(`SHORT_DESCRIPTIONS: no short description for ${s}`);
  for (const s of Object.keys(table))
    if (!built.skills.includes(s))
      errors.push(
        `SHORT_DESCRIPTIONS: a short description for ${s}, which is not a Skill of skills/`,
      );
  if (errors.length || !isRecord(cc)) return none();

  const refs = { plugin, skills: built.skills };
  for (const skill of built.skills) {
    const rel = `skills/${skill}/SKILL.md`;
    const text = readFileSync(path.join(root, SKILLS_DIR, skill, "SKILL.md"), "utf8");
    const src = parseFrontmatter(text).data; // parsed by buildSkills already
    const d = src["description"];
    const w = src["when_to_use"];
    if (typeof d !== "string" || typeof w !== "string" || d.trim() === "" || w.trim() === "") {
      errors.push(`${rel}: description and when_to_use must be non-empty strings`);
      continue;
    }
    const dir = `skills/${COPY_PREFIX}${skill}`;
    const copy = copyInstallSkill(text, skill, refs);
    try {
      full.set(`${dir}/SKILL.md`, Buffer.from(chatSkillMd(copy, fullDescription(d, w))));
      short.set(`${dir}/SKILL.md`, Buffer.from(chatSkillMd(copy, table[skill] ?? "")));
    } catch (e) {
      errors.push(`${rel}: ${errMsg(e)}`);
      continue;
    }
    // the references exactly as build-skills' emitCopyTree writes them
    const refDir = path.join(root, SKILLS_DIR, skill, "references");
    if (!existsSync(refDir)) continue;
    for (const f of readdirSync(refDir).sort()) {
      if (!f.endsWith(".md") || TEMP_FILE_RE.test(f)) continue;
      const body = Buffer.from(copyInstallText(readFileSync(path.join(refDir, f), "utf8"), refs));
      full.set(`${dir}/references/${f}`, body);
      short.set(`${dir}/references/${f}`, body);
    }
  }
  if (errors.length) return none();
  const manifest = Buffer.from(`${JSON.stringify(chatManifest(cc, version), null, 2)}\n`);
  full.set(".claude-plugin/plugin.json", manifest);
  short.set(".claude-plugin/plugin.json", manifest);
  return { full: sorted(full), short: sorted(short), skills: built.skills, errors };
}

// --- the validator -------------------------------------------------------------------------------

/**
 * The problems of the chat manifest's text.
 * @param {string} text
 * @returns {string[]}
 */
function manifestProblems(text, name = CHAT_PLUGIN_NAME) {
  /** @type {unknown} */
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return ["not valid JSON"];
  }
  if (!isRecord(j)) return ["must be a JSON object"];
  /** @type {string[]} */
  const out = [];
  for (const k of Object.keys(j)) {
    if (k === "userConfig" || k === "mcpServers")
      out.push(
        `${k} is not allowed (the chat plugin is Skills only; its server is configured with eff print-config --client desktop)`,
      );
    else if (!PLUGIN_KEYS.includes(k)) out.push(`unknown key \`${k}\``);
  }
  if (j["name"] !== name) out.push(`name must be "${name}"`);
  const v = j["version"];
  if (typeof v !== "string" || !SEMVER_RE.test(v)) out.push("version must be a semver string");
  const d = j["description"];
  if (typeof d !== "string" || d.trim() === "") out.push("description is required");
  return out;
}

/**
 * The frontmatter problems of one chat SKILL.md (the Agent Skills spec as uploads outside Claude
 * Code read it: its six keys only; the name rules; metadata a map of strings).
 * @param {string} text
 * @param {string} dir the Skill's folder name
 * @param {Variant} variant
 * @returns {string[]}
 */
function frontmatterProblems(text, dir, variant) {
  /** @type {import("./_lib.mjs").Frontmatter} */
  let fm;
  try {
    fm = parseFrontmatter(text);
  } catch (e) {
    return [errMsg(e)];
  }
  /** @type {string[]} */
  const out = [];
  for (const k of Object.keys(fm.data))
    if (!STANDARD_FRONTMATTER.includes(k))
      out.push(
        `frontmatter key \`${k}\` is not an Agent Skills spec key (allowed: ${STANDARD_FRONTMATTER.join(", ")})`,
      );
  const name = fm.data["name"];
  if (typeof name !== "string" || !NAME_RE.test(name) || name.length > 64)
    out.push(
      `name ${JSON.stringify(name ?? null)} must be 1-64 lowercase letters, digits and single hyphens, with no hyphen at either end`,
    );
  else if (/anthropic|claude/.test(name)) out.push('name may not contain "anthropic" or "claude"');
  if (name !== dir) out.push(`name ${JSON.stringify(name ?? null)} must equal its folder "${dir}"`);
  const d = fm.data["description"];
  if (typeof d !== "string" || d.trim() === "") out.push("description is required");
  else {
    const n = [...d].length;
    const bytes = Buffer.byteLength(d, "utf8");
    const cap = DESCRIPTION_CAPS[variant];
    if (n > cap)
      out.push(
        `description is ${String(n)} characters (the ${variant} variant's cap is ${String(cap)})`,
      );
    else if (bytes > cap)
      out.push(
        `description is ${String(bytes)} UTF-8 bytes (the ${variant} variant's cap is ${String(cap)}, and the upload may count bytes)`,
      );
    if (XML_TAG_RE.test(d)) out.push("description may not contain XML tags");
    if (!d.includes(PLATFORM_PHRASE)) out.push(`description must contain "${PLATFORM_PHRASE}"`);
  }
  const meta = fm.data["metadata"];
  if (meta !== undefined) {
    if (!isRecord(meta)) out.push("metadata must be a map of string keys to string values");
    else
      for (const [k, v] of Object.entries(meta))
        if (typeof v !== "string") out.push(`metadata.${k} must be a string (quote it)`);
  }
  for (const k of ["license", "compatibility", "allowed-tools"]) {
    const v = fm.data[k];
    if (v !== undefined && typeof v !== "string") out.push(`${k} must be a string`);
  }
  const compat = fm.data["compatibility"];
  if (typeof compat === "string" && Buffer.byteLength(compat, "utf8") > 500)
    out.push("compatibility is over 500 characters or UTF-8 bytes");
  return out;
}

/** @param {string} s */
function safeDecode(s) {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}

/**
 * The local link targets of a Skill text, in every form a reader or a model may follow: inline
 * links and images (`[t](target "title")`, an `<…>` target with spaces included), reference-style
 * definitions (`[label]: target`; a footnote, `[^x]:`, is no link) and HTML `href`/`src`
 * attributes — inside code spans and fenced blocks too, since the chat reads the text, not its
 * rendering. External (`scheme:`, `//…`) and fragment-only targets are skipped. Each target comes
 * with the span of the text it was read from.
 * @param {string} text
 * @returns {{ target: string, start: number, end: number }[]}
 */
export function linkTargets(text) {
  /** @type {{ target: string, start: number, end: number }[]} */
  const out = [];
  /** @param {RegExp} re @param {(m: RegExpMatchArray) => string | undefined} pick */
  const scan = (re, pick) => {
    for (const m of text.matchAll(re)) {
      const t = (pick(m) ?? "").trim();
      if (t === "" || /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("//") || t.startsWith("#"))
        continue;
      out.push({ target: t, start: m.index, end: m.index + m[0].length });
    }
  };
  scan(
    /!?\[[^\]\n]*\]\(\s*(?:<([^>\n]*)>|([^\s)]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g,
    (m) => m[1] ?? m[2],
  );
  scan(/^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:<([^>\n]*)>|(\S+))/gm, (m) => m[1] ?? m[2]);
  scan(
    /<[A-Za-z][A-Za-z0-9-]*\b[^<>]*?\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/gi,
    (m) => m[1] ?? m[2] ?? m[3],
  );
  return out;
}

/**
 * The text problems of one file of a Skill (SKILL.md or a reference). In the chat only the
 * Skill's own folder is copied into the sandbox, so: every link target (linkTargets) must resolve
 * to a file of that folder (a target starting with `references/` is read from the Skill's root —
 * where SKILL.md is — as the Skills read it; any other from the file's own folder); no other path
 * may climb out of it (`../`); every `references/<file>` pointer, whatever its extension, must name
 * a file there. No plugin-qualified Skill name may be left in any form — backticked, bare or inside
 * a longer code span (the copy install renames only `espn-fantasy-football:<name>` alone in
 * backticks; the slash command and the `<name>` placeholder are not Skill references); no
 * `espn-<name>` that is no Skill of the bundle; no qualified tool name.
 * @param {string} text
 * @param {string} file the file's bundle path
 * @param {string} dir the Skill's folder name
 * @param {ReadonlyMap<string, Buffer>} files
 * @param {ReadonlySet<string>} skills the bundle's Skill folders
 * @returns {string[]}
 */
function textProblems(text, file, dir, files, skills) {
  /** @type {Set<string>} */
  const out = new Set();
  const skillRoot = `skills/${dir}`;
  const links = linkTargets(text);
  for (const { target } of links) {
    const clean = safeDecode(target.replace(/[#?].*$/, ""));
    if (clean === "") continue;
    const base = clean.startsWith("references/") ? skillRoot : path.posix.dirname(file);
    const resolved = path.posix.normalize(path.posix.join(base, clean));
    if (!resolved.startsWith(`${skillRoot}/`) || !files.has(resolved))
      out.add(`link "${target}" does not resolve to a file inside ${skillRoot}/`);
  }
  for (const m of text.matchAll(/(?<![\w.])\.\.\/[^\s"'`<>()[\]]*/g)) {
    if (links.some((l) => m.index >= l.start && m.index < l.end)) continue; // resolved above
    out.add(`"${m[0]}" climbs out of ${skillRoot}/, the only folder the chat copies`);
  }
  for (const m of text.matchAll(
    /(?<![\w./-])(?:\.\/)?references\/([A-Za-z0-9_-][A-Za-z0-9._-]*)/g,
  )) {
    const f = (m[1] ?? "").replace(/\.+$/, "");
    if (!files.has(`${skillRoot}/references/${f}`))
      out.add(`"references/${f}" names no file in ${skillRoot}/references/`);
  }
  for (const m of text.matchAll(
    new RegExp(`(?<![\\w-])(/?)${reEscape(CHAT_PLUGIN_NAME)}:([A-Za-z0-9<>_-]*)`, "g"),
  )) {
    const [whole, slash = "", name = ""] = m;
    if (slash === "/" || name === "" || name === "<name>") continue;
    const own = text[m.index - 1] === "`" && text[m.index + whole.length] === "`";
    out.add(
      own
        ? `\`${CHAT_PLUGIN_NAME}:${name}\` is a plugin-qualified Skill name — the chat Skills are named ${COPY_PREFIX}<name>`
        : `${CHAT_PLUGIN_NAME}:${name} is a plugin-qualified Skill name outside backticks of its own — the copy install renames only \`${CHAT_PLUGIN_NAME}:${name}\`, so write it so in skills/ (check-skills' rule)`,
    );
  }
  for (const m of text.matchAll(/`espn-([a-z0-9][a-z0-9-]*)`/g)) {
    const name = `espn-${m[1] ?? ""}`;
    if (name === CHAT_PLUGIN_NAME || name === PACKAGE_NAME) continue;
    if (!skills.has(name)) out.add(`\`${name}\` names no Skill of this bundle`);
  }
  if (/\bmcp__[A-Za-z]/.test(text))
    out.add("a qualified tool name (mcp__…) — bare tool names only (plan 09 convention)");
  return [...out];
}

/**
 * Every rule a chat bundle must meet (paths under the plugin root → bytes; `dirs`, a tree's or a
 * zip's directories, empty ones included): only .claude-plugin/plugin.json and
 * skills/<name>/{SKILL.md, references/*.md}; no .mcp.json, no top-level bin/, no evals/, no empty
 * directory; the manifest without userConfig or mcpServers; each SKILL.md's frontmatter
 * (frontmatterProblems) and every Skill file's text (textProblems); no identifier (check-skills'
 * identifierFindings and scan-secrets' rules, by rule id and line, never the value); the upload's
 * file and byte limits.
 * @param {ReadonlyMap<string, Buffer>} files
 * @param {{ variant: Variant, where?: string, dirs?: Iterable<string>,
 *   limits?: { files: number, bytes: number }, pluginName?: string }} opts the manifest's name is
 *   pluginName (default CHAT_PLUGIN_NAME; the marketplace copy's differs, chat-marketplace.mjs)
 * @returns {string[]}
 */
export function validateBundle(files, opts) {
  const where = opts.where ?? "bundle";
  const limits = opts.limits ?? { files: MAX_FILES, bytes: MAX_BYTES };
  /** @type {string[]} */
  const errors = [];
  /** @param {string} p @param {string} m */
  const at = (p, m) => errors.push(`${where}: ${p}: ${m}`);

  let bytes = 0;
  for (const b of files.values()) bytes += b.length;
  if (files.size > limits.files)
    errors.push(
      `${where}: ${String(files.size)} files (the upload's limit is ${String(limits.files)})`,
    );
  if (bytes > limits.bytes)
    errors.push(
      `${where}: ${String(bytes)} bytes (the upload's limit is ${String(limits.bytes)} bytes)`,
    );

  /** @type {Set<string>} every directory a file sits in */
  const parents = new Set();
  for (const p of files.keys()) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) parents.add(parts.slice(0, i).join("/"));
  }
  const dirSet = new Set([...parents, ...(opts.dirs ?? [])]);
  if (dirSet.has("bin")) errors.push(`${where}: bin/: a top-level bin/ blocks the upload`);
  for (const d of [...dirSet].sort()) {
    if (d.split("/").at(-1) === "evals")
      at(`${d}/`, "no evals/ in the chat plugin (the Lane 2 cases stay in the repository)");
    else if (d !== "bin" && !parents.has(d))
      at(`${d}/`, "an empty directory — the build writes none (no file of the bundle sits in it)");
  }

  /** @type {Map<string, string>} */
  const texts = new Map();
  /** @type {Set<string>} */
  const skillDirs = new Set();
  for (const [p, b] of files) {
    if (!safePath(p)) {
      at(p, "path not allowed (segments of letters, digits, '.', '_' and '-'; no '..')");
      continue;
    }
    const parts = p.split("/");
    if (parts.at(-1) === ".mcp.json") {
      at(
        p,
        "no .mcp.json — the chat ignores a plugin's MCP server (configure it with eff print-config --client desktop)",
      );
      continue;
    }
    if (parts[0] === "bin" || parts.includes("evals")) continue; // reported above
    if (p === ".claude-plugin/plugin.json") {
      /* the manifest */
    } else if (parts[0] === "skills" && parts.length === 3 && parts[2] === "SKILL.md") {
      skillDirs.add(parts[1] ?? "");
    } else if (
      parts[0] === "skills" &&
      parts.length === 4 &&
      parts[2] === "references" &&
      p.endsWith(".md")
    ) {
      skillDirs.add(parts[1] ?? "");
    } else {
      at(
        p,
        "unexpected file — the chat plugin holds .claude-plugin/plugin.json and skills/<name>/{SKILL.md, references/*.md} only",
      );
      continue;
    }
    /** @type {string} */
    let t;
    try {
      t = UTF8.decode(b);
    } catch {
      at(p, "not valid UTF-8 text");
      continue;
    }
    texts.set(p, t);
  }

  if (!files.has(".claude-plugin/plugin.json"))
    errors.push(`${where}: .claude-plugin/plugin.json is missing`);
  const manifest = texts.get(".claude-plugin/plugin.json");
  if (manifest !== undefined)
    for (const m of manifestProblems(manifest, opts.pluginName ?? CHAT_PLUGIN_NAME))
      at(".claude-plugin/plugin.json", m);

  if (skillDirs.size === 0) errors.push(`${where}: no Skills under skills/`);
  for (const dir of [...skillDirs].sort()) {
    const md = `skills/${dir}/SKILL.md`;
    if (!files.has(md)) {
      errors.push(`${where}: skills/${dir}/: no SKILL.md`);
      continue;
    }
    const text = texts.get(md);
    if (text !== undefined) for (const m of frontmatterProblems(text, dir, opts.variant)) at(md, m);
  }

  let n = 0;
  for (const [p, t] of texts) {
    const parts = p.split("/");
    if (parts[0] === "skills")
      for (const m of textProblems(t, p, parts[1] ?? "", files, skillDirs)) at(p, m);
    for (const f of identifierFindings(t)) {
      const [line = "?", rule = "?"] = f.split(": ");
      at(p, `line ${line}: an identifier (${rule}; the value is not printed)`);
    }
    for (const f of scanText(p, t, [])) errors.push(`${where}: scan-secrets: ${f}`);
  }
  for (const p of files.keys())
    for (const f of pathFindings(p, ++n, [])) errors.push(`${where}: ${f}`);
  return errors;
}

// --- the zip writer and reader -------------------------------------------------------------------

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
/** 1980-01-01 00:00 (the DOS epoch): a fixed stamp, so the same files give the same bytes. */
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;
const MADE_BY = (3 << 8) | 20; // UNIX, spec 2.0
const NEEDED = 20; // 2.0: DEFLATE
const FILE_ATTR = (0o100644 << 16) >>> 0;
const DIR_ATTR = ((0o040755 << 16) | 0x10) >>> 0;

/**
 * A zip of `files` (POSIX names, regular files only): one entry per file and per directory above
 * it (directories first), sorted by name; each file DEFLATEd when that makes it smaller, else
 * STOREd; CRC-32 from zlib.crc32; no flags, no extra fields, no comment, no Zip64.
 * @param {readonly { name: string, data: Buffer }[]} files
 * @returns {Buffer}
 */
export function writeZip(files) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const f of files) {
    if (!safePath(f.name) || f.name.endsWith("/"))
      throw new Error(`writeZip: unsafe file name ${JSON.stringify(f.name)}`);
    if (names.has(f.name)) throw new Error(`writeZip: ${f.name} listed twice`);
    names.add(f.name);
  }
  /** @type {Set<string>} every directory above a file */
  const above = new Set();
  for (const n of names) {
    const parts = n.split("/");
    for (let i = 1; i < parts.length; i++) above.add(parts.slice(0, i).join("/"));
  }
  for (const n of names)
    if (above.has(n)) throw new Error(`writeZip: unsafe — ${n} is a file and a directory`);
  /** @type {{ name: string, data: Buffer, dir: boolean }[]} */
  const entries = [];
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const f of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const parts = f.name.split("/");
    for (let i = 1; i < parts.length; i++) {
      const d = `${parts.slice(0, i).join("/")}/`;
      if (!dirs.has(d)) {
        dirs.add(d);
        entries.push({ name: d, data: Buffer.alloc(0), dir: true });
      }
    }
    entries.push({ name: f.name, data: f.data, dir: false });
  }
  if (entries.length > 0xffff)
    throw new Error("writeZip: more entries than a zip without Zip64 holds");
  /** @type {Buffer[]} */
  const locals = [];
  /** @type {Buffer[]} */
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "latin1");
    const crc = e.dir ? 0 : crc32(e.data);
    let method = 0;
    let body = e.data;
    if (!e.dir && e.data.length > 0) {
      const packed = deflateRawSync(e.data, { level: 9 });
      if (packed.length < e.data.length) {
        method = 8;
        body = packed;
      }
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(NEEDED, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(MADE_BY, 4);
    central.writeUInt16LE(NEEDED, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra field
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(e.dir ? DIR_ATTR : FILE_ATTR, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
    if (offset > 0xffffffff) throw new Error("writeZip: larger than a zip without Zip64 holds");
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIG, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * A bundle's zip: every file under the one top-level directory espn-fantasy-football/.
 * @param {ReadonlyMap<string, Buffer>} files
 * @returns {Buffer}
 */
export function bundleZip(files) {
  return writeZip(
    [...files].map(([name, data]) => ({ name: `${CHAT_PLUGIN_NAME}/${name}`, data })),
  );
}

/** @typedef {{ name: string, dir: boolean, data: Buffer }} ZipEntry */
/** @typedef {{ files: number, bytes: number }} Limits */
/**
 * A central record readZip accepted, before its local header and data are read.
 * @typedef {{ name: string, label: string, dir: boolean, nameBytes: Buffer, method: number,
 *   crc: number, csize: number, usize: number, lho: number }} ZipRecord
 */

/** @param {number} n */
const hex = (n) => `0x${n.toString(16).padStart(4, "0")}`;

/**
 * The problems of one central record's fixed fields — each what writeZip writes for every entry,
 * so any other value is bytes no rule of this build reads (an extra field, a comment) or an entry
 * the upload may treat as something else (a symlink, a setuid file, a directory with data).
 * @param {Buffer} buf
 * @param {number} at the record's offset
 * @param {boolean} dir
 * @returns {string[]}
 */
function centralProblems(buf, at, dir) {
  /** @type {string[]} */
  const out = [];
  const flags = buf.readUInt16LE(at + 8);
  const method = buf.readUInt16LE(at + 10);
  if (flags !== 0)
    out.push(
      `flags 0x${flags.toString(16)} (encrypted, data-descriptor and other flagged entries are refused)`,
    );
  if (method !== 0 && method !== 8)
    out.push(`compression method ${String(method)} (only 0, STORE, and 8, DEFLATE)`);
  const madeBy = buf.readUInt16LE(at + 4);
  if (madeBy !== MADE_BY)
    out.push(`version made by ${hex(madeBy)} (the build writes ${hex(MADE_BY)})`);
  const needed = buf.readUInt16LE(at + 6);
  if (needed !== NEEDED)
    out.push(`version needed ${String(needed)} (the build writes ${String(NEEDED)})`);
  if (buf.readUInt16LE(at + 12) !== DOS_TIME || buf.readUInt16LE(at + 14) !== DOS_DATE)
    out.push("a time stamp other than the build's fixed 1980-01-01 00:00");
  const xlen = buf.readUInt16LE(at + 30);
  if (xlen !== 0) out.push(`an extra field of ${String(xlen)} bytes (the build writes none)`);
  const clen = buf.readUInt16LE(at + 32);
  if (clen !== 0) out.push(`an entry comment of ${String(clen)} bytes (the build writes none)`);
  if (buf.readUInt16LE(at + 34) !== 0) out.push("a disk number other than 0");
  if (buf.readUInt16LE(at + 36) !== 0) out.push("internal attributes (the build writes none)");
  const attr = buf.readUInt32LE(at + 38);
  const want = dir ? DIR_ATTR : FILE_ATTR;
  if (attr !== want)
    out.push(
      `external attributes 0x${attr.toString(16)} — the build writes 0x${want.toString(16)} (${dir ? "a directory, 0755" : "a regular file, 0644"}), never a symlink, a device or a setuid file`,
    );
  if (
    dir &&
    (method !== 0 ||
      buf.readUInt32LE(at + 16) !== 0 ||
      buf.readUInt32LE(at + 20) !== 0 ||
      buf.readUInt32LE(at + 24) !== 0)
  )
    out.push("a directory entry with data");
  return out;
}

/**
 * Read a zip back and vouch for every byte of it: it must be laid out exactly as writeZip writes
 * one. The end record sits at the very end (a single disk, no archive comment) with the central
 * directory right before it, fully parsed; every central record has the writer's fixed fields
 * (centralProblems: versions, the 1980-01-01 stamp, no flags, STORE or DEFLATE, no extra field, no
 * comment, the writer's attributes) and a printable ASCII name listed once. Before anything is
 * inflated, what the entries declare must fit `limits` (the upload's 5,000 files and 200 MB, so a
 * small planted archive cannot make it inflate and hold more), every entry's local header must
 * agree with its central record (no local extra field either), and the entries' records must run
 * contiguous from byte 0 to the central directory (nothing hidden between them, nothing
 * overlapping). Any problem so far ends the read with no entries. Each entry is then inflated to
 * at most its declared size, which it must reach exactly, with its CRC-32.
 * @param {Buffer} buf
 * @param {string} [where]
 * @param {Limits} [limits]
 * @returns {{ entries: ZipEntry[], errors: string[] }}
 */
export function readZip(buf, where = "zip", limits = { files: MAX_FILES, bytes: MAX_BYTES }) {
  /** @type {string[]} */
  const errors = [];
  const refused = () => ({ entries: [], errors });
  /** @param {string} m */
  const fail = (m) => {
    errors.push(`${where}: ${m}`);
    return refused();
  };
  if (buf.length < 22) return fail("too short to be a zip archive");
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === END_SIG) {
      end = i;
      break;
    }
  }
  if (end < 0) return fail("no end-of-central-directory record");
  const commentLength = buf.readUInt16LE(end + 20);
  if (commentLength !== 0)
    errors.push(
      `${where}: an archive comment of ${String(commentLength)} bytes (the build writes none)`,
    );
  if (end + 22 + commentLength !== buf.length)
    errors.push(`${where}: bytes after the end-of-central-directory record`);
  const onDisk = buf.readUInt16LE(end + 8);
  const total = buf.readUInt16LE(end + 10);
  const cdSize = buf.readUInt32LE(end + 12);
  const cdOffset = buf.readUInt32LE(end + 16);
  if (buf.readUInt16LE(end + 4) !== 0 || buf.readUInt16LE(end + 6) !== 0 || onDisk !== total)
    return fail("a multi-disk archive");
  if (cdOffset + cdSize !== end)
    return fail("the central directory does not end where the end record says");

  // 1. the central directory: every record and every field of it
  /** @type {ZipRecord[]} */
  const records = [];
  /** @type {Set<string>} */
  const seen = new Set();
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > end || buf.readUInt32LE(p) !== CENTRAL_SIG)
      return fail(`entry ${String(i + 1)}: no central-directory header where one should be`);
    const at = p;
    const nlen = buf.readUInt16LE(at + 28);
    const next = at + 46 + nlen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (next > end)
      return fail(`entry ${String(i + 1)}: its header runs past the central directory`);
    p = next;
    const nameBytes = buf.subarray(at + 46, at + 46 + nlen);
    if (nlen === 0 || nameBytes.some((b) => b < 0x20 || b > 0x7e)) {
      errors.push(`${where}: entry ${String(i + 1)}: the name is not printable ASCII`);
      continue;
    }
    const name = nameBytes.toString("latin1");
    const label = `${where}: entry ${JSON.stringify(name)}`;
    if (seen.has(name)) {
      errors.push(`${label}: listed twice`);
      continue;
    }
    seen.add(name);
    const dir = name.endsWith("/");
    const bad = centralProblems(buf, at, dir);
    if (bad.length) {
      for (const b of bad) errors.push(`${label}: ${b}`);
      continue;
    }
    records.push({
      name,
      label,
      dir,
      nameBytes,
      method: buf.readUInt16LE(at + 10),
      crc: buf.readUInt32LE(at + 16),
      csize: buf.readUInt32LE(at + 20),
      usize: buf.readUInt32LE(at + 24),
      lho: buf.readUInt32LE(at + 42),
    });
  }
  if (p !== end) errors.push(`${where}: the central directory has bytes after its last entry`);
  if (errors.length) return refused();

  // 2. what the entries declare, before a byte is inflated
  const fileCount = records.filter((r) => !r.dir).length;
  if (fileCount > limits.files)
    return fail(`${String(fileCount)} files (the upload's limit is ${String(limits.files)})`);
  const declared = records.reduce((a, r) => a + r.usize, 0);
  if (declared > limits.bytes)
    return fail(
      `its entries declare ${String(declared)} bytes (the upload's limit is ${String(limits.bytes)} bytes); nothing was inflated`,
    );

  // 3. every local header, and the entries' records end to end
  /** @type {[number, number][]} */
  const spans = [];
  for (const r of records) {
    if (r.lho + 30 > cdOffset || buf.readUInt32LE(r.lho) !== LOCAL_SIG) {
      errors.push(`${r.label}: no local header at its offset`);
      continue;
    }
    const lnlen = buf.readUInt16LE(r.lho + 26);
    const agrees =
      buf.readUInt16LE(r.lho + 4) === NEEDED &&
      buf.readUInt16LE(r.lho + 6) === 0 &&
      buf.readUInt16LE(r.lho + 8) === r.method &&
      buf.readUInt16LE(r.lho + 10) === DOS_TIME &&
      buf.readUInt16LE(r.lho + 12) === DOS_DATE &&
      buf.readUInt32LE(r.lho + 14) === r.crc &&
      buf.readUInt32LE(r.lho + 18) === r.csize &&
      buf.readUInt32LE(r.lho + 22) === r.usize &&
      lnlen === r.nameBytes.length &&
      buf.subarray(r.lho + 30, r.lho + 30 + lnlen).equals(r.nameBytes);
    if (!agrees) {
      errors.push(`${r.label}: the local header does not match the central directory`);
      continue;
    }
    const lxlen = buf.readUInt16LE(r.lho + 28);
    if (lxlen !== 0) {
      errors.push(
        `${r.label}: a local extra field of ${String(lxlen)} bytes (the build writes none)`,
      );
      continue;
    }
    const stop = r.lho + 30 + lnlen + r.csize;
    if (stop > cdOffset) {
      errors.push(`${r.label}: its data runs into the central directory`);
      continue;
    }
    spans.push([r.lho, stop]);
  }
  if (errors.length) return refused(); // a record refused here would show as a gap below as well
  spans.sort((a, b) => a[0] - b[0]);
  let covered = 0;
  for (const [s, e] of spans) {
    if (s !== covered) {
      return fail(
        `${s < covered ? "entries overlap" : "bytes outside any entry"} at offset ${String(Math.min(s, covered))}`,
      );
    }
    covered = e;
  }
  if (covered !== cdOffset) return fail("bytes outside any entry before the central directory");

  // 4. inflate, each entry bounded by its declared size
  /** @type {ZipEntry[]} */
  const entries = [];
  for (const r of records) {
    const start = r.lho + 30 + r.nameBytes.length;
    const raw = buf.subarray(start, start + r.csize);
    /** @type {Buffer} */
    let data;
    if (r.method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(r.usize, 1) });
      } catch {
        errors.push(`${r.label}: does not inflate (or inflates past its stated size)`);
        continue;
      }
    } else data = Buffer.from(raw);
    if (data.length !== r.usize) {
      errors.push(`${r.label}: ${String(data.length)} bytes, its header says ${String(r.usize)}`);
      continue;
    }
    if (crc32(data) !== r.crc) {
      errors.push(`${r.label}: CRC-32 mismatch`);
      continue;
    }
    entries.push({ name: r.name, dir: r.dir, data });
  }
  return { entries, errors };
}

/**
 * A read zip as a bundle: every entry safe and under the one top-level directory
 * espn-fantasy-football/, its manifest present. Paths come back relative to that directory.
 * @param {readonly ZipEntry[]} entries
 * @param {string} [where]
 * @returns {{ files: Map<string, Buffer>, dirs: Set<string>, errors: string[] }}
 */
export function bundleFromZip(entries, where = "zip") {
  const top = `${CHAT_PLUGIN_NAME}/`;
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  /** @type {Set<string>} */
  const dirs = new Set();
  /** @type {string[]} */
  const errors = [];
  for (const e of entries) {
    if (!safePath(e.name, e.dir)) {
      errors.push(`${where}: entry ${JSON.stringify(e.name)}: unsafe path`);
      continue;
    }
    if (e.name === top) continue;
    if (!e.name.startsWith(top)) {
      errors.push(
        `${where}: entry ${JSON.stringify(e.name)} is outside the one top-level directory ${top}`,
      );
      continue;
    }
    const rel = e.name.slice(top.length);
    if (e.dir) dirs.add(rel.slice(0, -1));
    else files.set(rel, e.data);
  }
  if (!entries.some((e) => e.name === `${top}.claude-plugin/plugin.json`))
    errors.push(`${where}: ${top}.claude-plugin/plugin.json is missing`);
  return { files, dirs, errors };
}

/** The files Finder leaves in a folder it has shown (.DS_Store, and AppleDouble ._<name>). */
const FINDER_FILE_RE = /^(?:\.DS_Store|\._.+)$/;

/**
 * A built tree as a bundle: regular files only (a symlink or anything else is an error, never
 * followed), with every directory, empty ones included. Finder's .DS_Store and ._<name> files are
 * skipped: opening the folder to look at it leaves them, and the folder is never uploaded — the
 * zips are, and their reader skips nothing.
 * @param {string} dir
 * @param {string} [where]
 * @returns {{ files: Map<string, Buffer>, dirs: Set<string>, errors: string[] }}
 */
export function readTree(dir, where = "tree") {
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  /** @type {Set<string>} */
  const dirs = new Set();
  /** @type {string[]} */
  const errors = [];
  /** @param {string} d @param {string} rel */
  const visit = (d, rel) => {
    for (const name of readdirSync(d).sort()) {
      const full = path.join(d, name);
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(full);
      if (st.isFile() && FINDER_FILE_RE.test(name)) continue;
      if (st.isSymbolicLink()) errors.push(`${where}: ${r}: symlinks are not allowed`);
      else if (st.isDirectory()) {
        dirs.add(r);
        visit(full, r);
      } else if (st.isFile()) files.set(r, readFileSync(full));
      else errors.push(`${where}: ${r}: not a regular file`);
    }
  };
  visit(dir, "");
  return { files, dirs, errors };
}

/**
 * What differs between what is on disk and what skills/ builds now.
 * @param {ReadonlyMap<string, Buffer>} have
 * @param {ReadonlyMap<string, Buffer>} want
 * @param {string} where
 * @returns {string[]}
 */
function staleness(have, want, where) {
  /** @type {string[]} */
  const out = [];
  for (const [p, b] of want) {
    const h = have.get(p);
    if (h === undefined) out.push(`${where}: ${p}: missing — ${REBUILD}`);
    else if (!h.equals(b))
      out.push(`${where}: ${p}: differs from what skills/ builds now — ${REBUILD}`);
  }
  for (const p of have.keys())
    if (!want.has(p)) out.push(`${where}: ${p}: not in what skills/ builds now — ${REBUILD}`);
  return out;
}

/**
 * Write `data` to `file` through a sibling temp file and a rename.
 * @param {string} file
 * @param {Buffer} data
 */
function writeAtomicBytes(file, data) {
  const tmp = `${file}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, data, { flag: "wx" });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Build both bundles, validate them and their zips, and only then write <out>/espn-fantasy-football/
 * (the full variant, replaced whole) and the two zips. Nothing is written on any error, and never
 * anything under skills/.
 * @param {{ root?: string, out?: string, shortDescriptions?: Readonly<Record<string, string>> }} [opts]
 * @returns {{ errors: string[], written: string[], skills: string[], longest: { full: number, short: number } }}
 */
export function buildChatPlugin(opts = {}) {
  const root = opts.root ?? REPO_ROOT;
  const out = path.resolve(opts.out ?? path.join(root, CHAT_OUT_DIR));
  const longest = { full: 0, short: 0 };
  /** @param {string[]} errors */
  const failed = (errors) => ({ errors, written: [], skills: [], longest });
  if (inside(path.join(root, SKILLS_DIR), out))
    return failed(["--out must be outside skills/ (the chat plugin is a build output)"]);
  const b = chatBundles({
    root,
    ...(opts.shortDescriptions ? { shortDescriptions: opts.shortDescriptions } : {}),
  });
  if (b.errors.length) return failed(b.errors);
  /** @type {string[]} */
  const errors = [];
  /** @type {Record<Variant, Buffer>} */
  const zips = { full: Buffer.alloc(0), short: Buffer.alloc(0) };
  for (const variant of VARIANTS) {
    const files = b[variant];
    errors.push(...validateBundle(files, { variant, where: `${variant} variant` }));
    zips[variant] = bundleZip(files);
    const r = readZip(zips[variant], ZIP_NAMES[variant]);
    errors.push(...r.errors, ...bundleFromZip(r.entries, ZIP_NAMES[variant]).errors);
    for (const [p, data] of files)
      if (p.endsWith("/SKILL.md")) {
        const d = parseFrontmatter(data.toString("utf8")).data["description"];
        longest[variant] = Math.max(
          longest[variant],
          typeof d === "string" ? Buffer.byteLength(d, "utf8") : 0,
        );
      }
  }
  if (errors.length) return failed(errors);
  const tree = path.join(out, CHAT_PLUGIN_NAME);
  try {
    mkdirSync(out, { recursive: true });
    const tmp = path.join(
      out,
      `.${CHAT_PLUGIN_NAME}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      for (const [p, data] of b.full) {
        const f = path.join(tmp, ...p.split("/"));
        mkdirSync(path.dirname(f), { recursive: true });
        writeFileSync(f, data, { flag: "wx" });
      }
      rmSync(tree, { recursive: true, force: true });
      renameSync(tmp, tree);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    for (const variant of VARIANTS)
      writeAtomicBytes(path.join(out, ZIP_NAMES[variant]), zips[variant]);
  } catch (e) {
    return failed([`cannot write ${show(root, out)}: ${errMsg(e)}`]);
  }
  return {
    errors: [],
    written: [tree, ...VARIANTS.map((v) => path.join(out, ZIP_NAMES[v]))].map((p) => show(root, p)),
    skills: b.skills,
    longest,
  };
}

/**
 * lstat, or undefined when nothing is there.
 * @param {string} p
 */
function lstatOrNone(p) {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

/**
 * Validate what is on disk without writing anything: the tree (the full variant's rules; Finder's
 * files in it aside, readTree) and each zip (its variant's rules, its layout, its bytes — a zip
 * over the upload's size is not even read), and that each is what skills/ builds now. `limits`
 * stands in for the upload's 5,000 files and 200 MB (the tests inject smaller ones).
 * @param {{ root?: string, out?: string, limits?: Limits }} [opts]
 * @returns {{ errors: string[], skills: string[] }}
 */
export function checkChatPlugin(opts = {}) {
  const root = opts.root ?? REPO_ROOT;
  const out = path.resolve(opts.out ?? path.join(root, CHAT_OUT_DIR));
  const limits = opts.limits ?? { files: MAX_FILES, bytes: MAX_BYTES };
  const expected = chatBundles({ root });
  /** @type {string[]} */
  const errors = [...expected.errors];
  const fresh = expected.errors.length === 0;
  const treeDir = path.join(out, CHAT_PLUGIN_NAME);
  const treeLabel = show(root, treeDir);
  const treeStat = lstatOrNone(treeDir);
  if (treeStat === undefined) errors.push(`${treeLabel} is missing — ${REBUILD}`);
  else if (!treeStat.isDirectory()) errors.push(`${treeLabel}: not a directory — ${REBUILD}`);
  else {
    const t = readTree(treeDir, treeLabel);
    errors.push(
      ...t.errors,
      ...validateBundle(t.files, { variant: "full", where: treeLabel, dirs: t.dirs, limits }),
    );
    if (fresh) errors.push(...staleness(t.files, expected.full, treeLabel));
  }
  for (const variant of VARIANTS) {
    const file = path.join(out, ZIP_NAMES[variant]);
    const label = show(root, file);
    const st = lstatOrNone(file);
    if (st === undefined) {
      errors.push(`${label} is missing — ${REBUILD}`);
      continue;
    }
    if (!st.isFile()) {
      errors.push(`${label}: not a regular file — ${REBUILD}`);
      continue;
    }
    if (st.size > limits.bytes) {
      errors.push(
        `${label}: ${String(st.size)} bytes (the upload's limit is ${String(limits.bytes)} bytes); not read`,
      );
      continue;
    }
    const z = readZip(readFileSync(file), label, limits);
    if (z.errors.length) {
      errors.push(...z.errors); // an archive it cannot vouch for is read no further
      continue;
    }
    const bundle = bundleFromZip(z.entries, label);
    errors.push(
      ...bundle.errors,
      ...validateBundle(bundle.files, { variant, where: label, dirs: bundle.dirs, limits }),
    );
    if (fresh) errors.push(...staleness(bundle.files, expected[variant], label));
  }
  return { errors, skills: expected.skills };
}

/**
 * CLI entry.
 * @param {string[]} argv
 * @returns {number} exit code
 */
export function main(argv) {
  let check = false;
  /** @type {string | undefined} */
  let root;
  /** @type {string | undefined} */
  let out;
  const usage = "usage: build-chat-plugin.mjs [--check] [--root <dir>] [--out <dir>]";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") check = true;
    else if (a === "--root" && argv[i + 1] !== undefined) root = path.resolve(argv[++i] ?? "");
    else if (a === "--out" && argv[i + 1] !== undefined) out = path.resolve(argv[++i] ?? "");
    else {
      process.stderr.write(`build-chat-plugin: unexpected argument ${String(a)}\n${usage}\n`);
      return 2;
    }
  }
  const o = { ...(root ? { root } : {}), ...(out ? { out } : {}) };
  if (check) {
    const r = checkChatPlugin(o);
    const m = checkMarketplacePlugin(root ? { root } : {});
    for (const e of [...r.errors, ...m.errors]) process.stderr.write(`build-chat-plugin: ${e}\n`);
    if (r.errors.length || m.errors.length) return 1;
    process.stdout.write(
      `build-chat-plugin: OK — the tree and both zips are valid and current (${String(r.skills.length)} Skill(s)); the marketplace copy is current at ${String(m.version)}\n`,
    );
    return 0;
  }
  const r = buildChatPlugin(o);
  for (const e of r.errors) process.stderr.write(`build-chat-plugin: ${e}\n`);
  if (r.errors.length) return 1;
  const m = buildMarketplacePlugin(root ? { root } : {});
  for (const e of m.errors) process.stderr.write(`build-chat-plugin: ${e}\n`);
  if (m.errors.length) return 1;
  process.stdout.write(
    `build-chat-plugin: marketplace copy ${String(m.version)}${m.bumped ? " (bumped: the Skills changed)" : ""}; wrote ${m.written.join(", ")}\n`,
  );
  process.stdout.write(
    `build-chat-plugin: ${String(r.skills.length)} Skill(s); wrote ${r.written.join(", ")}\n` +
      `build-chat-plugin: longest description — full ${String(r.longest.full)} of ${String(DESCRIPTION_CAPS.full)}, short ${String(r.longest.short)} of ${String(DESCRIPTION_CAPS.short)} UTF-8 bytes (characters are never more)\n`,
  );
  return 0;
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)));
