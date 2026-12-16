#!/usr/bin/env node
// @ts-check
// chat-marketplace.mjs — the chat Skills as a committed marketplace plugin, so the Claude Desktop
// chat updates itself from this repository (the owner's ruling of 2026-12-09: "everything is
// automatically updated and applied from code to chat"). The chat adds a GitHub repository as a
// plugin marketplace (Customize > Plugins > Add > Add marketplace, "Sync automatically"; claude.com
// docs/plugins/overview) and installs a plugin from it; a new version then reaches the account with
// nothing to accept. The chat reads only git-tracked files, so this writes, committed:
//   plugins/espn-fantasy-football-chat/          the full variant of build-chat-plugin's bundle,
//                                                its manifest named espn-fantasy-football-chat
//   plugins/espn-fantasy-football-chat.lock.json { version, content_sha256 }
// and keeps the plugin's entry in .claude-plugin/marketplace.json at the same version.
// Why its own name: one marketplace may not list a name twice (Claude Code's marketplace reference,
// "Duplicate plugin name"), and the repository's own entry is the Claude Code plugin with its local
// server. The account syncs the chat plugin back into Claude Code as
// espn-fantasy-football-chat@synced; `claude plugin disable espn-fantasy-football-chat@synced` keeps
// it out of Claude Code, where the repository's own plugin already carries every Skill.
// Why a lock: the chat and Claude Code fetch a new copy when the version string changes (a version
// pinned in plugin.json "keeps every user on the cached copy until its author changes the string"),
// so the version must move whenever the content does, and only then. The lock records the content's
// digest (the bundle with the manifest's version blanked); a build whose digest differs bumps the
// patch, and `--check` refuses a committed tree, lock or marketplace entry that is not current.
// The unit suite runs the check on this repository, so a Skill change cannot land without its chat
// copy and a new version.
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { CHAT_PLUGIN_NAME, chatBundles, readTree, validateBundle } from "./build-chat-plugin.mjs";
import { REPO_ROOT, errMsg, isRecord } from "./_lib.mjs";

/** The marketplace plugin's name (distinct from the Claude Code plugin's: see the header). */
export const MARKETPLACE_PLUGIN_NAME = "espn-fantasy-football-chat";
/** The committed plugin directory, relative to the repository root. */
export const MARKETPLACE_DIR = `plugins/${MARKETPLACE_PLUGIN_NAME}`;
/** The committed lock, relative to the repository root. */
export const MARKETPLACE_LOCK = `plugins/${MARKETPLACE_PLUGIN_NAME}.lock.json`;
/** The marketplace catalogue, relative to the repository root. */
export const MARKETPLACE_FILE = ".claude-plugin/marketplace.json";
/** The entry's source: a relative path from the marketplace root (it must start with ./). */
export const MARKETPLACE_SOURCE = `./${MARKETPLACE_DIR}`;
/** The first version a lock records. */
export const FIRST_VERSION = "1.0.0";

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const BLANK_VERSION = "0.0.0";
const REBUILD = "run npm run build:chat-plugin";

/**
 * @typedef {{ version: string, content_sha256: string }} Lock
 */

/**
 * The bundle with its manifest renamed and versioned. `files` is build-chat-plugin's full variant.
 * @param {ReadonlyMap<string, Buffer>} files
 * @param {string} version
 * @returns {Map<string, Buffer>}
 */
export function marketplaceBundle(files, version) {
  /** @type {Map<string, Buffer>} */
  const out = new Map();
  for (const [p, b] of files) {
    if (p !== ".claude-plugin/plugin.json") {
      out.set(p, b);
      continue;
    }
    /** @type {unknown} */
    const m = JSON.parse(b.toString("utf8"));
    if (!isRecord(m)) throw new Error(".claude-plugin/plugin.json: not a JSON object");
    if (m["name"] !== CHAT_PLUGIN_NAME)
      throw new Error(`.claude-plugin/plugin.json: name is not "${CHAT_PLUGIN_NAME}"`);
    /** @type {Record<string, unknown>} */
    const renamed = {};
    for (const [k, v] of Object.entries(m))
      renamed[k] = k === "name" ? MARKETPLACE_PLUGIN_NAME : k === "version" ? version : v;
    out.set(p, Buffer.from(`${JSON.stringify(renamed, null, 2)}\n`));
  }
  return out;
}

/**
 * The content digest: every path and its bytes, sorted, the manifest's version blanked — so it
 * changes with the content and never with the version alone.
 * @param {ReadonlyMap<string, Buffer>} files build-chat-plugin's full variant
 * @returns {string}
 */
export function contentDigest(files) {
  const h = createHash("sha256");
  const bundle = marketplaceBundle(files, BLANK_VERSION);
  for (const p of [...bundle.keys()].sort()) {
    const b = bundle.get(p) ?? Buffer.alloc(0);
    h.update(`${p}\0${String(b.length)}\0`);
    h.update(b);
  }
  return h.digest("hex");
}

/**
 * The next patch version.
 * @param {string} v
 * @returns {string}
 */
export function bumpPatch(v) {
  const m = VERSION_RE.exec(v);
  if (!m) throw new Error(`version ${JSON.stringify(v)} is not MAJOR.MINOR.PATCH`);
  return `${m[1] ?? "0"}.${m[2] ?? "0"}.${String(Number(m[3]) + 1)}`;
}

/**
 * Parse a lock's text.
 * @param {string} text
 * @returns {Lock}
 */
export function parseLock(text) {
  /** @type {unknown} */
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`${MARKETPLACE_LOCK}: not valid JSON`);
  }
  if (!isRecord(j)) throw new Error(`${MARKETPLACE_LOCK}: not a JSON object`);
  const keys = Object.keys(j).sort().join(",");
  if (keys !== "content_sha256,version")
    throw new Error(`${MARKETPLACE_LOCK}: keys must be exactly version and content_sha256`);
  const v = j["version"];
  const d = j["content_sha256"];
  if (typeof v !== "string" || !VERSION_RE.test(v))
    throw new Error(`${MARKETPLACE_LOCK}: version must be MAJOR.MINOR.PATCH`);
  if (typeof d !== "string" || !DIGEST_RE.test(d))
    throw new Error(`${MARKETPLACE_LOCK}: content_sha256 must be 64 lowercase hex characters`);
  return { version: v, content_sha256: d };
}

/** @param {Lock} lock */
const lockText = (lock) =>
  `${JSON.stringify({ version: lock.version, content_sha256: lock.content_sha256 }, null, 2)}\n`;

/**
 * The marketplace entry problems for `version`, and the catalogue text with the entry's version set
 * (null when the entry cannot be updated in place).
 * @param {string} text the catalogue's text
 * @param {string} version
 * @returns {{ problems: string[], updated: string | null }}
 */
export function marketplaceEntry(text, version) {
  /** @type {unknown} */
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return { problems: [`${MARKETPLACE_FILE}: not valid JSON`], updated: null };
  }
  const plugins = isRecord(j) ? j["plugins"] : undefined;
  if (!Array.isArray(plugins))
    return { problems: [`${MARKETPLACE_FILE}: no plugins array`], updated: null };
  const entries = plugins.filter((p) => isRecord(p) && p["name"] === MARKETPLACE_PLUGIN_NAME);
  const want = `{ "name": "${MARKETPLACE_PLUGIN_NAME}", "source": "${MARKETPLACE_SOURCE}", "version": "${version}", … }`;
  if (entries.length !== 1)
    return {
      problems: [
        `${MARKETPLACE_FILE}: ${entries.length === 0 ? `no "${MARKETPLACE_PLUGIN_NAME}" entry` : `${String(entries.length)} "${MARKETPLACE_PLUGIN_NAME}" entries`} — it needs exactly one: ${want}`,
      ],
      updated: null,
    };
  const e = /** @type {Record<string, unknown>} */ (entries[0]);
  /** @type {string[]} */
  const problems = [];
  if (e["source"] !== MARKETPLACE_SOURCE)
    problems.push(
      `${MARKETPLACE_FILE}: "${MARKETPLACE_PLUGIN_NAME}".source must be "${MARKETPLACE_SOURCE}"`,
    );
  if (typeof e["version"] !== "string")
    return {
      problems: [...problems, `${MARKETPLACE_FILE}: "${MARKETPLACE_PLUGIN_NAME}" has no version`],
      updated: null,
    };
  if (e["version"] !== version)
    problems.push(
      `${MARKETPLACE_FILE}: "${MARKETPLACE_PLUGIN_NAME}".version is "${e["version"]}", the lock's is "${version}" — ${REBUILD}`,
    );
  // rewrite only that entry's version string, so the catalogue's own formatting stays
  const nameAt = text.indexOf(`"name": "${MARKETPLACE_PLUGIN_NAME}"`);
  const close = nameAt === -1 ? -1 : text.indexOf("}", nameAt);
  const span = nameAt === -1 || close === -1 ? "" : text.slice(nameAt, close);
  const versionRe = /"version":\s*"[^"]*"/g;
  const hits = span.match(versionRe) ?? [];
  const updated =
    hits.length === 1
      ? `${text.slice(0, nameAt)}${span.replace(versionRe, `"version": "${version}"`)}${text.slice(close)}`
      : null;
  return { problems, updated };
}

/**
 * The committed state wanted now: the bundle at the version the lock (bumped if the content moved)
 * names, and that lock.
 * @param {string} root
 * @returns {{ errors: string[], bundle: Map<string, Buffer>, lock: Lock | null, current: Lock | null }}
 */
function wanted(root) {
  const none = /** @param {string[]} errors */ (errors) => ({
    errors,
    bundle: new Map(),
    lock: null,
    current: null,
  });
  const b = chatBundles({ root });
  if (b.errors.length) return none(b.errors);
  const digest = contentDigest(b.full);
  const lockFile = path.join(root, MARKETPLACE_LOCK);
  /** @type {Lock | null} */
  let current = null;
  if (existsSync(lockFile)) {
    try {
      current = parseLock(readFileSync(lockFile, "utf8"));
    } catch (e) {
      return none([errMsg(e)]);
    }
  }
  /** @type {Lock} */
  const lock =
    current === null
      ? { version: FIRST_VERSION, content_sha256: digest }
      : current.content_sha256 === digest
        ? current
        : { version: bumpPatch(current.version), content_sha256: digest };
  const bundle = marketplaceBundle(b.full, lock.version);
  const v = validateBundle(bundle, {
    variant: "full",
    where: MARKETPLACE_DIR,
    pluginName: MARKETPLACE_PLUGIN_NAME,
  });
  if (v.length) return none(v);
  return { errors: [], bundle, lock, current };
}

/**
 * Write the committed tree (replaced whole), the lock and the marketplace entry's version. Nothing is
 * written on any error.
 * @param {{ root?: string }} [opts]
 * @returns {{ errors: string[], version: string | null, bumped: boolean, written: string[] }}
 */
export function buildMarketplacePlugin(opts = {}) {
  const root = opts.root ?? REPO_ROOT;
  const w = wanted(root);
  if (w.errors.length || w.lock === null)
    return { errors: w.errors, version: null, bumped: false, written: [] };
  const catalogueFile = path.join(root, MARKETPLACE_FILE);
  let catalogue = "";
  try {
    catalogue = readFileSync(catalogueFile, "utf8");
  } catch (e) {
    return {
      errors: [`${MARKETPLACE_FILE}: cannot read it: ${errMsg(e)}`],
      version: null,
      bumped: false,
      written: [],
    };
  }
  const entry = marketplaceEntry(catalogue, w.lock.version);
  const fatal = entry.problems.filter((p) => !p.includes(REBUILD));
  if (fatal.length || entry.updated === null)
    return {
      errors: fatal.length ? fatal : [`${MARKETPLACE_FILE}: cannot set the entry's version`],
      version: null,
      bumped: false,
      written: [],
    };
  const dir = path.join(root, MARKETPLACE_DIR);
  const tmp = path.join(
    root,
    "plugins",
    `.${MARKETPLACE_PLUGIN_NAME}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    mkdirSync(path.dirname(dir), { recursive: true });
    try {
      for (const [p, data] of w.bundle) {
        const f = path.join(tmp, ...p.split("/"));
        mkdirSync(path.dirname(f), { recursive: true });
        writeFileSync(f, data, { flag: "wx" });
      }
      rmSync(dir, { recursive: true, force: true });
      renameSync(tmp, dir);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    writeFileSync(path.join(root, MARKETPLACE_LOCK), lockText(w.lock));
    if (entry.updated !== catalogue) writeFileSync(catalogueFile, entry.updated);
  } catch (e) {
    return {
      errors: [`cannot write ${MARKETPLACE_DIR}: ${errMsg(e)}`],
      version: null,
      bumped: false,
      written: [],
    };
  }
  return {
    errors: [],
    version: w.lock.version,
    bumped: w.current !== null && w.current.version !== w.lock.version,
    written: [MARKETPLACE_DIR, MARKETPLACE_LOCK, MARKETPLACE_FILE],
  };
}

/**
 * Check the committed tree, lock and marketplace entry without writing anything.
 * @param {{ root?: string }} [opts]
 * @returns {{ errors: string[], version: string | null }}
 */
export function checkMarketplacePlugin(opts = {}) {
  const root = opts.root ?? REPO_ROOT;
  const w = wanted(root);
  if (w.errors.length || w.lock === null) return { errors: w.errors, version: null };
  /** @type {string[]} */
  const errors = [];
  if (w.current === null) errors.push(`${MARKETPLACE_LOCK} is missing — ${REBUILD}`);
  else if (w.current.content_sha256 !== w.lock.content_sha256)
    errors.push(
      `${MARKETPLACE_LOCK}: the chat Skills changed since version ${w.current.version} — ${REBUILD} (it bumps the version)`,
    );
  else if (readFileSync(path.join(root, MARKETPLACE_LOCK), "utf8") !== lockText(w.current))
    errors.push(`${MARKETPLACE_LOCK}: not in its canonical form — ${REBUILD}`);
  const dir = path.join(root, MARKETPLACE_DIR);
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    st = undefined;
  }
  if (st === undefined) errors.push(`${MARKETPLACE_DIR} is missing — ${REBUILD}`);
  else if (!st.isDirectory()) errors.push(`${MARKETPLACE_DIR}: not a directory — ${REBUILD}`);
  else if (w.current !== null && w.current.content_sha256 === w.lock.content_sha256) {
    const t = readTree(dir, MARKETPLACE_DIR);
    errors.push(...t.errors);
    for (const [p, b] of w.bundle) {
      const have = t.files.get(p);
      if (have === undefined) errors.push(`${MARKETPLACE_DIR}/${p}: missing — ${REBUILD}`);
      else if (!have.equals(b))
        errors.push(`${MARKETPLACE_DIR}/${p}: differs from what skills/ builds now — ${REBUILD}`);
    }
    for (const p of t.files.keys())
      if (!w.bundle.has(p))
        errors.push(`${MARKETPLACE_DIR}/${p}: not in what skills/ builds now — ${REBUILD}`);
  }
  try {
    const entry = marketplaceEntry(
      readFileSync(path.join(root, MARKETPLACE_FILE), "utf8"),
      (w.current ?? w.lock).version,
    );
    errors.push(...entry.problems);
  } catch (e) {
    errors.push(`${MARKETPLACE_FILE}: cannot read it: ${errMsg(e)}`);
  }
  return { errors, version: (w.current ?? w.lock).version };
}
