// uninstall.ts — `eff uninstall [--yes] [--dry-run] [--keep-config] [--export-log <path>]` (plan 03
// L8, §8): (0) when asked, export the recommendation log AND the snapshots as JSON before anything is
// deleted — every league's rows, read straight from store.sqlite AND from every backup copy step 3
// deletes (rows only a backup holds — a store moved aside or started anew — are exported too: Stage C
// finding uninstall-export-skips-backups), each on a read-only connection (so a store that needs a
// migration, or was written by a newer binary, still exports), and an export that cannot be done
// stops the whole uninstall with nothing changed; (1) boot out and delete our
// LaunchAgents and the jobs' log files; (2) delete BOTH the keychain items and session.json —
// always, whichever store config.json records (a stale second copy must never survive — ADV OBJ-05)
// — plus a leftover self-test item, saying that Time Machine may hold copies and that the ESPN
// session itself is NOT invalidated; (3) delete the cache (store, datasets, backups, temp, the
// fixture tools' raw recordings, interrupted-write temp files); (4) ask before deleting the config dir;
// (5) print — never edit — the client-config entry to remove, `claude mcp remove`, the ESPN "log out
// everywhere" pointer and `npm uninstall -g`. Interactive: every destructive step asks y/N on a
// terminal; `--yes` answers yes; without a terminal and without `--yes` nothing changes. Deletion is
// by exact known name or pattern; a directory is removed only when empty afterwards. A config.json
// that cannot be read does not block it: the directories come from the environment alone
// (EFF_CONFIG_DIR / EFF_CACHE_DIR are env-only keys) and what cannot be known is said.
// Ported from sibling @5daa625, adapted (credentials, the export, the per-step questions).
import {
  constants as fsc,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  rmdirSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { selftestItemDeleter } from "../auth/stores.js";
import { removeAllCredentials } from "../auth/uninstall.js";
import { KEYCHAIN_SERVICE } from "../auth/types.js";
import {
  BACKUP_DIR_NAME,
  backupDir,
  CONFIG_FILE_NAME,
  DATASET_DIR_NAME,
  defaultCredentialFilePath,
  ensureSecureDir,
  GATE_KEY_FILE_NAME,
  PathSecurityError,
  resolveAbsolute,
  resolveCacheDir,
  resolveConfigDir,
  RUN_TEMP_DIR_NAME,
  STORE_FILE_NAME,
  storePath,
  type Env,
} from "../config/paths.js";
import { readConfigFile, type ConfigIssue, type LenientConfig } from "../config/schema.js";
import { TUNED_PARAMETERS_FILE_NAME } from "../domain/reclog/tune.js";
import type { StoreFactory } from "../store/types.js";
import { bothCredentialStores } from "./espn-stack.js";
import { EXIT } from "./exit.js";
import { isTty, writeLine, type CliIo } from "./io.js";
import { JOB_STATE_FILE, JOB_STATE_LOCK, NOTIFICATION_LOG_FILE } from "./job-state.js";
import { JOB_NAMES, logDir, removeJobs } from "./launchd.js";
import type { Logger } from "./log.js";
import { privatizeNewFile, resolveBackupDestination } from "./maintenance.js";
import {
  cookieFindings,
  filedWhere,
  gitWorkTreeAt,
  localHandEdit,
  outputLine,
  quotedWord,
  realPathOnceMade,
  removalOf,
  shellWord,
  samePath,
  scanClientConfig,
  scanPlugin,
  whereOf,
  type ClientConfigScan,
  type ClientEntry,
  type PluginInstall,
} from "./client-config.js";
import {
  codeConfigPath,
  desktopConfigPath,
  MARKETPLACE_NAME,
  PLUGIN_ID,
  SERVER_NAME,
} from "./print-config.js";
import { createTerminalPrompt, type TerminalPrompt } from "./prompt.js";
import { workDirOf } from "./self-update.js";
import { openExistingStore } from "./store-access.js";

/** Plain files of ours directly inside the cache dir. */
const CACHE_FILES = [
  STORE_FILE_NAME,
  `${STORE_FILE_NAME}-wal`,
  `${STORE_FILE_NAME}-shm`,
  `${STORE_FILE_NAME}-journal`,
  `${STORE_FILE_NAME}.lock`,
  JOB_STATE_FILE,
  JOB_STATE_LOCK,
  NOTIFICATION_LOG_FILE,
];
/** An interrupted atomic write's temp file (config/paths writeSecureFileAtomic: `<file>.<pid>.<12 hex>.tmp`). */
const atomicTemp = (names: readonly string[]): RegExp =>
  new RegExp(
    `^(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\.\\d{1,10}\\.[0-9a-f]{12}\\.tmp$`,
  );
/** Interrupted-write temp files of ours directly inside the cache dir. */
const CACHE_FILE_PATTERNS: readonly RegExp[] = [
  atomicTemp([JOB_STATE_FILE, NOTIFICATION_LOG_FILE]),
];
/** A run directory under tmp/ (mkdtemp: `<prefix>-XXXXXX`). */
const RUN_TMP_RE = /^[A-Za-z0-9_]{1,80}-[A-Za-z0-9]{6}$/;
/**
 * The fixture tools' raw captures (scripts/record-fixture.ts, scripts/espn-fixture/history.ts):
 * `<cache>/recordings/<YYYY-MM-DD>` and `recordings/history-<YYYY-MM-DD>`, 0700 — they hold REAL
 * names and ids, so they go with the cache.
 */
export const RECORDINGS_DIR_NAME = "recordings";
const RECORDING_RUN_RE = /^(?:history-)?\d{4}-\d{2}-\d{2}$/;

/** One directory of ours inside a purged dir: entries matching `re` go (`tree`: whole private trees). */
export interface PurgeDir {
  readonly name: string;
  readonly re: RegExp;
  /** Matching entries are directories this program made (owned, private): removed with their tree. */
  readonly tree?: boolean;
}

/**
 * Directories of ours inside the cache dir, emptied by pattern (each private: 0700, its files 0600 —
 * `eff doctor` checks and `--fix` repairs them from this same list).
 */
export const CACHE_DIRS: readonly PurgeDir[] = [
  {
    name: DATASET_DIR_NAME,
    re: /^[a-z][a-z0-9_]*__[a-z][a-z0-9_]*(?:\.sqlite(?:-journal|-wal|-shm)?|\..*\.tmp(?:-journal)?)$/,
  },
  {
    name: BACKUP_DIR_NAME,
    re: /^store(?:-\d{4}-\d{2}-\d{2}(?:-\d{1,16})?\.sqlite|\.sqlite\.bak-v\d+(?:-\d+)?)$/,
  },
  { name: RUN_TEMP_DIR_NAME, re: RUN_TMP_RE, tree: true },
  { name: RECORDINGS_DIR_NAME, re: RECORDING_RUN_RE, tree: true },
];
/** Plain files of ours inside the config dir (session.json is removed by the credential step). */
// the human-applied tuned parameters (`eff tune --apply`, plan 10 C9) live in the config dir too
const CONFIG_FILES = [CONFIG_FILE_NAME, GATE_KEY_FILE_NAME, TUNED_PARAMETERS_FILE_NAME];
/** Interrupted-write temp files of ours inside the config dir (session.json's: the file store's delete). */
const CONFIG_FILE_PATTERNS: readonly RegExp[] = [
  atomicTemp([CONFIG_FILE_NAME, TUNED_PARAMETERS_FILE_NAME]),
];

function kind(p: string): "file" | "dir" | "symlink" | "other" | null {
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return "symlink";
    if (st.isFile()) return "file";
    if (st.isDirectory()) return "dir";
    return "other";
  } catch {
    return null;
  }
}

/** One purge step: unlink, remove one of our run-temp trees, rmdir if empty — or keep (not ours). */
export type PurgeStep =
  | { readonly path: string; readonly action: "unlink" | "rmtree" | "rmdir" }
  | { readonly path: string; readonly action: "keep"; readonly reason: string };

function isOwnRunDir(p: string): boolean {
  try {
    const st = lstatSync(p);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    return st.isDirectory() && (uid === null || st.uid === uid) && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/**
 * The self-update job's work dir, `<cache>/self-update` (its HOLD file, lock and APPLYING marker,
 * the scratch HOME, a killed run's staging worktree): one private tree of ours, removed whole —
 * kept, and said, when it is not a private directory this program made (a symlink, someone else's,
 * group or other bits). A staging worktree's entry in the clone's .git/worktrees goes at that
 * clone's next `git worktree prune` (git's own gc prunes it too).
 */
export function selfUpdatePurgePlan(cacheDir: string): PurgeStep[] {
  // like purgePlan: never through a cache dir that is itself a symlink or not a directory
  if (kind(cacheDir) !== "dir") return [];
  const dir = workDirOf(cacheDir);
  const k = kind(dir);
  if (k === null) return [];
  if (k === "dir" && isOwnRunDir(dir)) return [{ path: dir, action: "rmtree" }];
  return [{ path: dir, action: "keep", reason: "not a private directory this program made" }];
}

/** What a purge of `dir` would delete (existing entries only), in deletion order. */
export function purgePlan(
  dir: string,
  files: readonly string[],
  dirs: readonly PurgeDir[],
  filePatterns: readonly RegExp[] = [],
): PurgeStep[] {
  const out: PurgeStep[] = [];
  if (kind(dir) !== "dir") return out;
  for (const d of dirs) {
    const sub = path.join(dir, d.name);
    if (kind(sub) !== "dir") continue;
    try {
      ensureSecureDir(sub, { create: false, what: "directory" });
    } catch (e) {
      out.push({
        path: sub,
        action: "keep",
        reason: `not our private directory${e instanceof PathSecurityError ? ` (${e.reason})` : ""}`,
      });
      continue;
    }
    for (const n of readdirSync(sub).sort()) {
      if (!d.re.test(n)) continue;
      const p = path.join(sub, n);
      const k = kind(p);
      if (d.tree !== true) {
        if (k === "file" || k === "symlink") out.push({ path: p, action: "unlink" });
      } else if (k === "dir" && isOwnRunDir(p)) out.push({ path: p, action: "rmtree" });
      else out.push({ path: p, action: "keep", reason: "not a run directory this program made" });
    }
    out.push({ path: sub, action: "rmdir" });
  }
  const names = new Set(files);
  if (filePatterns.length > 0) {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      entries = [];
    }
    for (const n of entries) if (filePatterns.some((re) => re.test(n))) names.add(n);
  }
  for (const f of names) {
    const p = path.join(dir, f);
    const k = kind(p);
    if (k === "file" || k === "symlink") out.push({ path: p, action: "unlink" });
  }
  out.push({ path: dir, action: "rmdir" });
  return out;
}

/** The jobs' log files under ~/Library/Logs (plan 06 §2: one `<job>.log` per job), by exact name. */
export function jobLogPlan(home: string): PurgeStep[] {
  return purgePlan(
    logDir(home),
    JOB_NAMES.map((n) => `${n}.log`),
    [],
  );
}

/** Executes a plan; a non-empty directory (someone else's files) is kept, never forced. */
export function executePurge(plan: readonly PurgeStep[]): { removed: string[]; kept: string[] } {
  const removed: string[] = [];
  const kept: string[] = [];
  for (const s of plan) {
    if (s.action === "keep") continue;
    try {
      if (s.action === "rmdir") rmdirSync(s.path);
      else rmSync(s.path, { recursive: s.action === "rmtree", force: true });
      removed.push(s.path);
    } catch {
      kept.push(s.path);
    }
  }
  return { removed, kept };
}

/** Where a copy install puts the Skills (README: `~/.claude/skills/espn-<name>`). */
export function skillsCopyDir(home: string): string {
  return path.join(home, ".claude", "skills");
}

/**
 * The copy-installed Skill directories present now: `~/.claude/skills/espn-<name>` for each Skill
 * this package ships (`<package>/skills/<name>/SKILL.md`), by exact name — never another Skill.
 */
export function copiedSkillDirs(home: string, packageRoot: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(path.join(packageRoot, "skills"))
      .filter((n) => /^[a-z][a-z0-9-]{0,40}$/.test(n))
      .filter((n) => kind(path.join(packageRoot, "skills", n, "SKILL.md")) === "file")
      .sort();
  } catch {
    names = [];
  }
  return names
    .map((n) => path.join(skillsCopyDir(home), `espn-${n}`))
    .filter((d) => kind(d) === "dir");
}

/** The client registrations uninstall found (`eff doctor` rows #2/#3 read the same ones). */
export interface FoundRegistrations {
  readonly scans: readonly ClientConfigScan[];
  readonly plugin: PluginInstall | null;
}

/** Scans every client registration of this server under `home` (nothing is changed). */
export function findRegistrations(home: string): FoundRegistrations {
  return {
    scans: [
      scanClientConfig("desktop", desktopConfigPath(home)),
      scanClientConfig("code", codeConfigPath(home)),
    ],
    plugin: scanPlugin(home),
  };
}

/**
 * Where the plugin Claude Code runs is (client-config.ts `PluginCopy.root`), for the first step: a
 * folder read in place and the leftover cache copy still there (an absent one is not named:
 * verifier B2), the cache copy of a fetched marketplace, or — for a folder marketplace Claude Code
 * cannot load the plugin from, or one doctor does not follow — the record and why (verifier B1).
 */
function pluginWhere(plugin: PluginInstall): string {
  const o = plugin.origin;
  const paths = [
    ...new Set(plugin.copies.flatMap((c) => (c.installPath === null ? [] : [c.installPath]))),
  ];
  const records =
    paths.length === 0
      ? "installed_plugins.json has no record of it"
      : `installed_plugins.json records ${paths.join(", ")}`;
  if (o.kind === "unresolved")
    return `${records}; Claude Code cannot load it — its folder marketplace ${o.marketplaceDir}: ${o.why}`;
  if (o.kind === "unloaded") return `${records}; Claude Code cannot load it — ${o.why}`;
  if (o.kind === "refused")
    return o.registry === true
      ? `${records}; doctor cannot tell what Claude Code runs for it — ${o.why}`
      : `${records}; doctor does not follow its folder marketplace's source — ${o.why}`;
  const roots = [...new Set(plugin.copies.flatMap((c) => (c.root === null ? [] : [c.root])))].join(
    ", ",
  );
  if (o.kind !== "folder") return roots;
  const leftovers = [
    ...new Set(
      plugin.copies
        .flatMap((c) =>
          c.root !== null && c.installPath !== null && !samePath(c.installPath, c.root)
            ? [c.installPath]
            : [],
        )
        .filter((p) => {
          try {
            lstatSync(p);
            return true;
          } catch {
            return false;
          }
        }),
    ),
  ];
  return `${roots}, read in place from its folder marketplace${leftovers.length === 0 ? "" : `; ${leftovers.join(", ")} is a leftover cache copy`}`;
}

/**
 * How to remove a local-scope entry recorded for a path that is not a directory a session can run
 * in (gone, or no directory): `mkdir -p` and `claude mcp remove` there only when no git work tree is
 * at or above it (`gitWorkTreeAt`: Claude Code 2.1.308 files a session under the work tree, so the
 * command would act on that record — V3-3; where doctor cannot tell, a `.git` it cannot check or a
 * path deeper than it walks, neither — VR6-3) and the path, once made, is its own real path (that
 * client keys a session by the real path of its working directory: D-7), else `claude purge` while
 * nothing is at the path (with something there, purge also acts on the other record). A key or
 * directory holding a terminal control gets the hand edit, never a command (D-8).
 */
// A purge deletes every record of the path whole — its twin with or without a trailing slash too —
// so none is offered where one of them holds an entry that is not this server's, or where it may
// delete the record of the path's real path (verifier VR8-5: the hand edit then), and each purge
// offered names the records it deletes.
function goneRemoval(who: string, e: ClientEntry, dir: string, notDirectory: boolean): string {
  const what = notDirectory ? "is not a directory" : "does not exist";
  const r = removalOf(e);
  if ("byHand" in r)
    return `${who}: recorded for ${dir}, which ${what}, so never started — to remove it: ${r.byHand}`;
  const d = shellWord(dir);
  const tree = gitWorkTreeAt(dir);
  const real = tree === null ? realPathOnceMade(dir) : null;
  /** The other record a command there would act on, as said, or null: the path's own. */
  const other =
    typeof tree === "string"
      ? { at: tree, said: `the git work tree at ${tree}`, why: null }
      : tree !== null
        ? // a walk doctor could not finish: never "no work tree" (VR6-3)
          { at: null, said: null, why: tree.unknown }
        : real === dir
          ? null
          : real === null
            ? { at: null, said: null, why: null }
            : { at: real, said: `its real path ${real}`, why: null };
  // the records the purge deletes whole: never offered where one holds an entry that is not this
  // server's, or where it may delete the record of the path's real path too (VR8-5); named where
  // there is more than this one
  const purge = e.purges ?? { records: [dir], unsafe: null };
  const named =
    purge.records.length > 1
      ? `: ${purge.records.map((h) => `projects[${quotedWord(h)}]`).join(", ")}`
      : "";
  const byHand =
    purge.unsafe === null
      ? null
      : `${who}: recorded for ${dir}, which ${what}, so never started — to remove it: ${localHandEdit(e, `claude purge ${d} ${purge.unsafe}`)}`;
  if (!notDirectory) {
    if (other === null)
      return `${who}: recorded for ${dir}, which does not exist, so never started — to remove it: mkdir -p ${d} && ${r.command}${purge.unsafe === null ? ` (or claude purge ${d}, which deletes all of Claude Code's state for that directory${named})` : ` — never claude purge ${d}: it ${purge.unsafe}`}`;
    if (byHand !== null) return byHand;
    const why =
      other.at === null
        ? `uninstall cannot tell which record Claude Code would file a session there under${other.why === null ? "" : ` (${other.why})`}, so \`claude mcp remove\` there, or \`claude purge\` once it exists, may act on another record`
        : `Claude Code files a session there under ${other.said}, so \`claude mcp remove\` there, or \`claude purge\` once it exists, acts on ${other.at}'s record`;
    return `${who}: recorded for ${dir}, which does not exist, so never started — to remove it: claude purge ${d} while ${dir} does not exist (it deletes all of Claude Code's state for that directory${named}); never make ${dir} first: ${why}`;
  }
  if (byHand !== null) return byHand;
  if (other === null)
    return `${who}: recorded for ${dir}, which is not a directory, so never started — to remove it: claude purge ${d} (it deletes all of Claude Code's state for that path${named}; \`claude mcp remove\` cannot run there)`;
  return `${who}: recorded for ${dir}, which is not a directory, so never started — to remove it: move ${dir} aside, then claude purge ${d} while nothing is there, then move it back${named === "" ? "" : ` (it deletes all of Claude Code's state for that path${named})`}; with ${dir} there, claude purge ${other.said === null ? "may also act on another record" : `also acts on the record of ${other.said}`}`;
}

const COOKIE_NOTE =
  "its env block holds an ESPN cookie (a key named ESPN_S2/SWID or a cookie-shaped value): removing the entry takes it out of that file — the file's backups and history may keep it, and logging out at espn.com is the only way to try to end the session";
/** The same, for the plugin's own file (its entry stays: only the env key holding the cookie goes). */
const PLUGIN_FILE_COOKIE_NOTE =
  "its env block holds an ESPN cookie (a key named ESPN_S2/SWID or a cookie-shaped value): delete that env key from the file, never the entry — a file meant to be committed, so check its history; logging out at espn.com is the only way to try to end the session";

/**
 * The manual steps uninstall prints and never performs (plan 03 §8 steps 5–6; L8 "prints what it
 * will not touch"): every client registration — the Claude Code plugin first (the README's route: it
 * registers the server itself, and every session would start it and create the cache again), then
 * each `claude mcp add` entry FOUND, with the command for its scope (user; local — `claude mcp add`'s
 * default, removed from its project directory; project — `.mcp.json`, a file meant to be committed),
 * entries under another key included, and Claude Desktop's entry; an env block holding a cookie is
 * said. With nothing found, the generic user-scope and Desktop steps stand (Stage C findings
 * uninstall-steps-omit-plugin, uninstall-local-scope-registration-unnamed) — unless this server's
 * key there launches another package or what uninstall cannot tell is this server (client-config.ts
 * `classifyEntry`; verifier A-F1: `uv run server.py` under this key got the generic remove): that one
 * is left, and an entry whose package cannot be read is said without a remove command, so
 * uninstall never steers the user to remove another project's server (found on the owner's Mac,
 * 2026-11-11: the sibling's Yahoo server was counted as a registration of this one). The plugin is
 * named where Claude Code reads it (in place from a folder marketplace; for one it cannot load,
 * the record and why). Then the copy-installed Skills, the ESPN session, the backups and the global
 * package.
 */
export function manualSteps(
  home: string,
  copiedSkills: readonly string[] = [],
  found: FoundRegistrations = { scans: [], plugin: null },
): string[] {
  // every line passes the log redaction patterns (verifier R-P1: defence in depth — no word holding
  // more than a path is printed in the first place), then shows its terminal controls escaped (D-8:
  // what a client config, settings file or registry holds is shown, never acted on) — in that
  // order, so a pattern that needs the whitespace beside a secret still sees it (V5-1)
  return stepLines(home, copiedSkills, found).map(outputLine);
}

function stepLines(
  home: string,
  copiedSkills: readonly string[],
  found: FoundRegistrations,
): string[] {
  const out: string[] = [
    `Claude Code with the plugin: claude plugin uninstall ${PLUGIN_ID}, then claude plugin marketplace remove ${MARKETPLACE_NAME} — until then every Claude Code session starts the server, which creates the cache again.${found.plugin === null ? "" : ` It is installed here (${pluginWhere(found.plugin)}${found.plugin.enabled ? "" : "; disabled"}).`} The plugin's league id and season settings live in Claude Code's settings: remove them there if the uninstall leaves them.`,
  ];
  const codeAll = found.scans.filter((x) => x.client === "code").flatMap((x) => x.entries);
  // the plugin's own .mcp.json in a copy of the plugin is no registration: removing its entry
  // deletes the plugin's server from that copy (client-config.ts `pluginSource`)
  const code = codeAll.filter((e) => !e.pluginSource);
  const pluginFiles = codeAll.filter((e) => e.pluginSource);
  const desktop = found.scans.filter((x) => x.client === "desktop").flatMap((x) => x.entries);
  const cookieIn = (e: { file: string; dir: string | null; name: string }): boolean =>
    found.scans.some((x) =>
      x.envBlocks.some(
        (b) =>
          b.ours &&
          b.file === e.file &&
          b.dir === e.dir &&
          b.name === e.name &&
          cookieFindings(b.env).length > 0,
      ),
    );
  const notOurs = (client: "desktop" | "code", kind: "foreign" | "undetermined") =>
    found.scans
      .filter((x) => x.client === client)
      .flatMap((x) => x.notOurs.filter((n) => n.kind === kind));
  // this server's own key held by an entry that is not this server (another package, or one
  // uninstall cannot tell): the generic step would remove it, so it is replaced (verifier A-F1)
  const ownKeyUndetermined = (client: "desktop" | "code") =>
    notOurs(client, "undetermined").filter((n) => n.ownKey);
  const foreignCode = notOurs("code", "foreign");
  const heldCode = ownKeyUndetermined("code");
  if (code.length === 0)
    out.push(
      foreignCode.length === 0 && heldCode.length === 0
        ? `Claude Code without the plugin: claude mcp remove --scope user ${SERVER_NAME} (entries live in ${codeConfigPath(home)}; a local-scope entry is removed from its project directory with --scope local)`
        : [
            "Claude Code without the plugin: no `claude mcp add` entry of this server was found.",
            foreignCode.length === 0
              ? null
              : `The "${SERVER_NAME}" key in ${foreignCode.map((n) => whereOf(n.scope, n.dir)).join(", ")} launches another package, not this server: leave it (never run \`claude mcp remove ${SERVER_NAME}\` there).`,
            heldCode.length === 0
              ? null
              : `The "${SERVER_NAME}" key in ${heldCode.map((n) => whereOf(n.scope, n.dir)).join(", ")} launches what uninstall cannot tell is this server (said below): never run a generic \`claude mcp remove ${SERVER_NAME}\` there.`,
          ]
            .filter((x) => x !== null)
            .join(" "),
    );
  for (const e of code) {
    const where =
      e.scope === "project"
        ? `project scope, ${path.join(e.dir ?? ".", ".mcp.json")} — a file meant to be committed`
        : e.scope === "local"
          ? `local scope, project ${e.dir ?? "?"}`
          : `user scope, ${e.file}`;
    const who = `Claude Code (${where})${e.name === SERVER_NAME ? "" : ` registers this server under the key "${e.name}"`}`;
    // a local-scope entry of a projects key whose directory is gone: `claude mcp remove` needs a
    // session there, so the directory is made first (F2) — unless Claude Code 2.1.308 would file
    // that session under a git work tree above it, whose record the command would then change
    // (V3-3); `claude purge` touches only the path's own record while nothing is there, and also
    // the work tree's once it exists. A path that is no directory gets no `mkdir -p` (V3-5). One of
    // a directory that exists but is filed under another key never starts, and its removal is the
    // hand edit of its own record — `claude mcp remove` there, or `claude purge` of it, would act
    // on the other (D-7); so is one whose key doctor cannot tell, or holding a control (D-8).
    const r = removalOf(e);
    const removal = "command" in r ? r.command : r.byHand;
    const gone = e.absent && e.scope === "local" ? e.dir : null;
    out.push(
      e.filedUnder !== undefined
        ? `${who}: recorded for ${e.dir ?? "?"}, which Claude Code 2.1.308 files under ${filedWhere(e.filedUnder)}, so never started — removing it is optional: ${removal}`
        : gone !== null
          ? goneRemoval(who, e, gone, e.notDirectory === true)
          : e.declined
            ? `${who}, declined in Claude Code's settings (${e.declinedBy.join(" or ")}), so never started — removing it is optional: ${removal}`
            : `${who}: ${removal}`,
    );
    if (cookieIn(e)) out.push(`  ${COOKIE_NOTE}`);
  }
  for (const e of pluginFiles) {
    out.push(
      `${path.join(e.dir ?? ".", ".mcp.json")} is the plugin's own .mcp.json in a copy of this plugin, not a registration: leave it — removing its entry deletes the plugin's server from that copy; the plugin itself is removed by the first step.`,
    );
    if (cookieIn(e)) out.push(`  ${PLUGIN_FILE_COOKIE_NOTE}`);
  }
  const foreignDesktop = notOurs("desktop", "foreign");
  const heldDesktop = ownKeyUndetermined("desktop");
  if (desktop.length === 0)
    out.push(
      foreignDesktop.length === 0 && heldDesktop.length === 0
        ? `Remove the "${SERVER_NAME}" entry from ${desktopConfigPath(home)} (Claude Desktop), then restart it; Skills you uploaded to Claude Desktop as zips are removed in its settings.`
        : [
            foreignDesktop.length === 0
              ? null
              : `The "${SERVER_NAME}" entry in ${foreignDesktop.map((n) => n.file).join(", ")} (Claude Desktop) launches another package, not this server: leave it.`,
            heldDesktop.length === 0
              ? null
              : `The "${SERVER_NAME}" entry in ${heldDesktop.map((n) => n.file).join(", ")} (Claude Desktop) launches what uninstall cannot tell is this server (said below): check it before removing it.`,
            "Skills you uploaded to Claude Desktop as zips are removed in its settings.",
          ]
            .filter((x) => x !== null)
            .join(" "),
    );
  for (const e of desktop) {
    out.push(
      `Remove the "${e.name}" entry from ${e.file} (Claude Desktop), then restart it; Skills you uploaded to Claude Desktop as zips are removed in its settings.`,
    );
    if (cookieIn(e)) out.push(`  ${COOKIE_NOTE}`);
  }
  // an entry whose package cannot be read: said, never given a remove command
  for (const n of [...notOurs("code", "undetermined"), ...notOurs("desktop", "undetermined")]) {
    const where = n.scope === "desktop" ? `${n.file} (Claude Desktop)` : whereOf(n.scope, n.dir);
    out.push(
      `${n.ownKey ? `The "${SERVER_NAME}" key in` : "An entry in"} ${where} launches ${n.target ?? "a command line uninstall does not print"}, and uninstall cannot tell what it launches (${n.why ?? "?"}): it is not removed here — check what it is before removing anything.`,
    );
  }
  // another server's env block holding an ESPN cookie: said (value-free), never edited. A block under
  // Claude Desktop's `projects` key (which Desktop never reads, so no entry there is a registration
  // with its own step) is said whoever's entry it is, once per project record, with COOKIE_NOTE when
  // an entry of ours there holds the cookie (as for a registration of ours)
  const withCookie = found.scans
    .flatMap((x) => x.envBlocks)
    .filter((b) => cookieFindings(b.env).length > 0);
  const projectsLine = (b: { file: string; dir: string | null }): string =>
    `An entry under the projects key of ${b.file} (project ${b.dir ?? "?"}), which Claude Desktop never reads, holds an ESPN cookie-shaped value in its env block: remove it there.`;
  const oursUnderProjects = new Set(
    withCookie.filter((b) => b.desktopProjects === true && b.ours).map(projectsLine),
  );
  const saidUnderProjects = new Set<string>();
  for (const b of withCookie)
    if (b.desktopProjects === true) {
      const line = projectsLine(b);
      if (saidUnderProjects.has(line)) continue;
      saidUnderProjects.add(line);
      out.push(line);
      if (oursUnderProjects.has(line)) out.push(`  ${COOKIE_NOTE}`);
    } else if (!b.ours)
      out.push(
        `Another MCP server's entry in ${b.file}${b.dir === null ? "" : ` (project ${b.dir})`} holds an ESPN cookie-shaped value in its env block: remove it there.`,
      );
  out.push(
    copiedSkills.length > 0
      ? `Delete the Skills copied into ${skillsCopyDir(home)}: ${copiedSkills.map((d) => path.basename(d)).join(", ")}`
      : `A copy install of the Skills lives in ${skillsCopyDir(home)} as espn-<name> directories: none of ours is there now.`,
    "The ESPN session itself is NOT invalidated: log out at espn.com (account settings) to attempt that — whether it works is unverified.",
    "Time Machine or other backups may still hold copies of the keychain, session.json and the store.",
    "If installed globally: npm uninstall -g espn-fantasy-football-mcp",
  );
  return out;
}

/**
 * The tables `--export-log` writes (plan 03 §8 step 3: "recommendation log and snapshots"): the
 * never-rebuildable recommendation log with its scored outcomes, and the snapshot corpus — roster,
 * pool and pre-week scoreboard snapshots and ESPN's projection snapshots (plan 06 §1.3, T-07). A
 * table this store does not have (an older schema) is exported empty and counted as absent.
 */
export const EXPORT_TABLES = [
  "recommendation_log",
  "recommendation_outcome",
  "roster_snapshot",
  "pool_snapshot",
  "scoreboard_snapshot",
  "espn_projection",
] as const;

/** One exported table's row count, or null when the store has no such table. */
export type ExportCounts = Readonly<Record<(typeof EXPORT_TABLES)[number], number | null>>;

/** A backup copy the export could not read (its name, and the underlying failure). */
export class ExportSourceError extends Error {
  readonly file: string;
  readonly reason: unknown;
  constructor(file: string, reason: unknown) {
    super("export: a backup copy could not be read");
    this.name = "ExportSourceError";
    this.file = file;
    this.reason = reason;
  }
}

/** What an export wrote: the live store's tables, and the rows only each backup copy held. */
export interface ExportSummary {
  /** Null when there was no live store.sqlite. */
  readonly store: ExportCounts | null;
  /** Per backup, newest first: the rows exported from it (those no newer source held). */
  readonly backups: readonly { readonly file: string; readonly rows: ExportCounts }[];
}

/** A stored row as JSON: `<x>_json` columns parsed under `<x>`, bytes as base64. */
function exportRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k.endsWith("_json") && typeof v === "string") {
      try {
        out[k.slice(0, -5)] = JSON.parse(v) as unknown;
        continue;
      } catch {
        // not JSON after all: kept verbatim under its column name
      }
    }
    out[k] = v instanceof Uint8Array ? { base64: Buffer.from(v).toString("base64") } : v;
  }
  return out;
}

/**
 * Buffered writes to a NEW 0600 file (O_EXCL, never follows a symlink), private before a byte is
 * written (an ACL entry of its directory removed and checked — Stage C finding
 * paths-export-destination-acl-inherited); removed on failure.
 */
function newPrivateWriter(dest: string): { write(s: string): void; close(): void; abort(): void } {
  const fd = openSync(dest, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
  try {
    privatizeNewFile(fd, dest);
  } catch (e) {
    closeSync(fd);
    rmSync(dest, { force: true });
    throw e;
  }
  let buf: string[] = [];
  let size = 0;
  const flush = (): void => {
    const b = Buffer.from(buf.join(""), "utf8");
    let off = 0;
    while (off < b.length) off += writeSync(fd, b, off, b.length - off);
    buf = [];
    size = 0;
  };
  return {
    write: (s) => {
      buf.push(s);
      size += s.length;
      if (size >= 64 * 1024) flush();
    },
    close: () => {
      flush();
      fsyncSync(fd);
      closeSync(fd);
    },
    abort: () => {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
      rmSync(dest, { force: true });
    },
  };
}

/** The export tables a store file has, and its schema version (null when it has none). */
function describeStore(db: DatabaseSync): { present: Set<string>; schemaVersion: unknown } {
  const present = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: unknown;
      }[]
    )
      .map((r) => r.name)
      .filter((n): n is string => typeof n === "string"),
  );
  let schemaVersion: unknown = null;
  try {
    schemaVersion =
      (
        db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as
          { v?: unknown } | undefined
      )?.v ?? null;
  } catch {
    schemaVersion = null;
  }
  return { present, schemaVersion };
}

/**
 * Exports the recommendation log and the snapshots of EVERY league as JSON (plan 03 §8 step 3) to a
 * NEW 0600 file, streaming row by row: the live store's tables at the top level (each table empty and
 * counted null when the store lacks it — or when there is no store.sqlite), then, under `backups`,
 * each backup copy's rows that no newer source held, newest copy first. The purge deletes those
 * copies (the weekly `eff backup` files and the pre-migration ones — full VACUUM INTO copies of the
 * log and the snapshots): rows that live only there — a store moved aside or started anew — were
 * deleted unexported (Stage C finding uninstall-export-skips-backups). Two rows are the same row
 * when every column is equal. Every file is read on its own read-only connection, never through a
 * migration: a store whose migration is pending, or one written by a newer binary, exports its
 * tables as they are. Throws when a file cannot be read or the export cannot be written (the partial
 * file is removed) — the caller then changes nothing.
 */
export function exportStoreData(
  storeFile: string | null,
  backups: readonly string[],
  dest: string,
  nowIso: string,
): ExportSummary {
  const seen = new Map<string, Set<string>>(EXPORT_TABLES.map((t) => [t, new Set<string>()]));
  /** Writes `table`'s rows no earlier source held; returns how many it wrote. */
  const rows = (
    db: DatabaseSync,
    table: (typeof EXPORT_TABLES)[number],
    out: { write(s: string): void },
    indent: string,
  ): number => {
    const known = seen.get(table) ?? new Set<string>();
    let n = 0;
    for (const row of db.prepare(`SELECT * FROM "${table}"`).iterate()) {
      const text = JSON.stringify(exportRow(row));
      const key = createHash("sha256").update(text).digest("base64");
      if (known.has(key)) continue;
      known.add(key);
      out.write(`${n === 0 ? `\n${indent}  ` : `,\n${indent}  `}${text}`);
      n++;
    }
    if (n > 0) out.write(`\n${indent}`);
    return n;
  };
  const open = (file: string): DatabaseSync =>
    new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
  const none = Object.fromEntries(EXPORT_TABLES.map((t) => [t, null])) as ExportCounts;
  const w = newPrivateWriter(dest);
  try {
    let store: ExportCounts | null = null;
    w.write(`{\n  "exported_at": ${JSON.stringify(nowIso)}`);
    if (storeFile === null) {
      w.write(`,\n  "schema_version": null,\n  "rows": ${JSON.stringify(none)}`);
      for (const t of EXPORT_TABLES) w.write(`,\n  ${JSON.stringify(t)}: []`);
    } else {
      const db = open(storeFile);
      try {
        const { present, schemaVersion } = describeStore(db);
        const counts = {} as Record<(typeof EXPORT_TABLES)[number], number | null>;
        for (const t of EXPORT_TABLES)
          counts[t] = present.has(t)
            ? Number((db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: unknown }).n)
            : null;
        w.write(
          `,\n  "schema_version": ${JSON.stringify(schemaVersion)},\n  "rows": ${JSON.stringify(counts)}`,
        );
        for (const t of EXPORT_TABLES) {
          w.write(`,\n  ${JSON.stringify(t)}: [`);
          if (present.has(t)) rows(db, t, w, "  ");
          w.write("]");
        }
        store = counts;
      } finally {
        db.close();
      }
    }
    const done: { file: string; rows: ExportCounts }[] = [];
    w.write(`,\n  "backups": [`);
    for (const file of backups) {
      const name = path.basename(file);
      let db: DatabaseSync | null = null;
      try {
        db = open(file);
        const { present, schemaVersion } = describeStore(db);
        w.write(
          `${done.length === 0 ? "\n    " : ",\n    "}{\n      "file": ${JSON.stringify(name)},\n      "schema_version": ${JSON.stringify(schemaVersion)}`,
        );
        const counts = {} as Record<(typeof EXPORT_TABLES)[number], number | null>;
        for (const t of EXPORT_TABLES) {
          w.write(`,\n      ${JSON.stringify(t)}: [`);
          counts[t] = present.has(t) ? rows(db, t, w, "      ") : null;
          w.write("]");
        }
        w.write(`,\n      "rows": ${JSON.stringify(counts)}\n    }`);
        done.push({ file: name, rows: counts });
      } catch (e) {
        // a SQLite failure here is the backup's (the export file is written with fs, not SQLite):
        // name it, so the owner knows which copy blocks the uninstall
        if ((e as { code?: unknown } | null)?.code === "ERR_SQLITE_ERROR")
          throw new ExportSourceError(name, e);
        throw e;
      } finally {
        db?.close();
      }
    }
    w.write(done.length === 0 ? "]" : "\n  ]");
    w.write("\n}\n");
    w.close();
    return { store, backups: done };
  } catch (e) {
    w.abort();
    throw e;
  }
}

/**
 * The store copies the cache purge would delete — our backups (`backups/store-<date>.sqlite`,
 * `backups/store.sqlite.bak-v<N>`), regular files only (a symlink's target is not deleted) — newest
 * first, so a row is attributed to the newest copy that holds it.
 */
export function backupsToExport(plan: readonly PurgeStep[], backupsDir: string): string[] {
  return plan
    .filter(
      (p) =>
        p.action === "unlink" && path.dirname(p.path) === backupsDir && kind(p.path) === "file",
    )
    .map((p) => {
      let at = 0;
      try {
        at = lstatSync(p.path).mtimeMs;
      } catch {
        at = 0;
      }
      return { file: p.path, at };
    })
    .sort((a, b) => b.at - a.at || b.file.localeCompare(a.file))
    .map((b) => b.file);
}

/** The config uninstall needs (the dirs, the credential file and what the store opener reads). */
export type UninstallConfig = Pick<
  LenientConfig,
  "cacheDir" | "configDir" | "credentialFile" | "weatherSource" | "fixtureRecord"
> & {
  /**
   * Where `credentialFile` came from (`file`: the path config.json records — plan 03 §3, which wins
   * over the environment; `env`; `default`). A recorded file that is still there after the
   * credential step keeps config.json, its only record (plan 03 §8 step 2; plan 02 §8 #21).
   */
  readonly origins?: Readonly<Partial<Record<"EFF_CREDENTIAL_FILE", string>>>;
  /** Set when the configuration could not be loaded: its issues (key + fixed reason, never a value). */
  readonly unreadableConfig?: readonly ConfigIssue[];
  /**
   * config.json itself could not be read (not JSON, not an object, its EFF_CREDENTIAL_FILE unusable):
   * a credential file it may record is unknown, so config.json is kept for the owner to read.
   */
  readonly configFileUnreadable?: boolean;
};

/** What config.json says about the credential file (never a value besides the path it records). */
interface ConfigFileRecord {
  /** `parsed` (a JSON object), `missing`, or `unreadable` (not JSON, not an object, refused). */
  readonly state: "parsed" | "missing" | "unreadable";
  /** The EFF_CREDENTIAL_FILE it records, resolved; null when it records none. */
  readonly file: string | null;
  /** It records one that cannot be used (not a string, not an absolute path): unknown. */
  readonly unusable: boolean;
}

/**
 * Reads config.json's EFF_CREDENTIAL_FILE record directly (plan 03 §3: the recorded path is
 * authoritative), whatever else the file or the environment gets wrong: a value of the wrong type
 * elsewhere, a credential-shaped value (the file then holds a secret and is deleted anyway), an
 * environment typo or a location refusal never hide where the cookie file lives (Stage C finding
 * uninstall-fallback-ignores-recorded-credential-file).
 */
export function configFileRecord(configDir: string, home: string): ConfigFileRecord {
  let raw: unknown;
  try {
    raw = readConfigFile(configDir);
  } catch {
    // not JSON, a symlink, too large: what it records is unknown
    return { state: "unreadable", file: null, unusable: true };
  }
  if (raw === undefined) return { state: "missing", file: null, unusable: false };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { state: "unreadable", file: null, unusable: true };
  const rec = raw as Readonly<Record<string, unknown>>;
  if (!Object.prototype.hasOwnProperty.call(rec, "EFF_CREDENTIAL_FILE"))
    return { state: "parsed", file: null, unusable: false };
  const v = rec.EFF_CREDENTIAL_FILE;
  if (typeof v !== "string") return { state: "parsed", file: null, unusable: true };
  if (v.trim() === "") return { state: "parsed", file: null, unusable: false };
  try {
    return {
      state: "parsed",
      file: resolveAbsolute(v.trim(), home, "EFF_CREDENTIAL_FILE"),
      unusable: false,
    };
  } catch {
    return { state: "parsed", file: null, unusable: true };
  }
}

/**
 * The config of an uninstall whose configuration cannot be loaded (an environment typo, a location
 * refusal, a config.json value of the wrong type, a config.json that is not JSON): the directories
 * come from the environment alone — EFF_CONFIG_DIR / EFF_CACHE_DIR are env-only keys — and the
 * credential file is the one config.json RECORDS when it can be read (plan 03 §3), else
 * EFF_CREDENTIAL_FILE when set, else the default. Before, the record was never read, so a
 * custom-path cookie file survived the uninstall while config.json, its only record, was deleted
 * (Stage C finding uninstall-fallback-ignores-recorded-credential-file). Throws (a usage error
 * upstream) only when the environment's own directory values are invalid.
 */
export function fallbackUninstallConfig(
  env: Env,
  home: string,
  issues: readonly ConfigIssue[],
): UninstallConfig {
  const configDir = resolveConfigDir(env, home);
  const record = configFileRecord(configDir, home);
  const fromEnv = env.EFF_CREDENTIAL_FILE?.trim();
  let envFile: string | null = null;
  if (fromEnv !== undefined && fromEnv !== "") {
    try {
      envFile = resolveAbsolute(fromEnv, home, "EFF_CREDENTIAL_FILE");
    } catch {
      envFile = null;
    }
  }
  const credentialFile = record.file ?? envFile ?? defaultCredentialFilePath(configDir);
  const origin = record.file !== null ? "file" : envFile !== null ? "env" : "default";
  return {
    configDir,
    cacheDir: resolveCacheDir(env, home),
    credentialFile,
    weatherSource: "open-meteo",
    fixtureRecord: false,
    origins: { EFF_CREDENTIAL_FILE: origin },
    unreadableConfig: issues,
    configFileUnreadable: record.state === "unreadable" || record.unusable,
  };
}

/** A value-free reason an export failed (a SQLite code name, a filesystem code, or the error name). */
function exportFailure(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z_]{2,40}$/.test(code)) {
    const errcode = (e as { errcode?: unknown }).errcode;
    return typeof errcode === "number" ? `${code} ${String(errcode & 0xff)}` : code;
  }
  return e instanceof Error && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "error";
}

/** Options of `eff uninstall`. */
export interface UninstallOptions {
  readonly yes: boolean;
  readonly dryRun: boolean;
  readonly keepConfig: boolean;
  readonly exportLog: string | undefined;
  /** Test hooks (never reachable from argv). */
  readonly prompt?: TerminalPrompt;
  readonly factory?: StoreFactory;
}

/** `eff uninstall`. */
export async function uninstall(
  io: CliIo,
  config: UninstallConfig,
  log: Logger,
  opts: UninstallOptions,
): Promise<number> {
  const out = (l: string): Promise<void> => writeLine(io.stdout, l);
  const exportDest =
    opts.exportLog === undefined
      ? null
      : resolveBackupDestination(opts.exportLog, io.home, io.packageRoot, io.xattr);
  const cachePlan = [
    ...selfUpdatePurgePlan(config.cacheDir),
    ...purgePlan(config.cacheDir, CACHE_FILES, CACHE_DIRS, CACHE_FILE_PATTERNS),
  ];
  const configPlan = opts.keepConfig
    ? []
    : purgePlan(config.configDir, CONFIG_FILES, [], CONFIG_FILE_PATTERNS);
  const interactive = isTty(io.stdin);
  if (!opts.yes && !opts.dryRun && !interactive) {
    await writeLine(
      io.stderr,
      "eff uninstall: deletes your credentials and data; run it in a terminal (it asks each step) or pass --yes. Nothing was changed.",
    );
    return EXIT.usage;
  }
  const prompt =
    opts.yes || opts.dryRun
      ? null
      : (opts.prompt ?? createTerminalPrompt({ stdin: io.stdin, out: io.stdout }));
  const ask = async (q: string): Promise<boolean> =>
    opts.yes || (prompt !== null && (await prompt.confirm(q)));
  const prefix = opts.dryRun ? "would " : "";
  let failed = false;
  try {
    const recordedFile = config.origins?.EFF_CREDENTIAL_FILE === "file";
    if (config.unreadableConfig !== undefined) {
      const issues = config.unreadableConfig.map((i) => `${i.key}: ${i.reason}`).join("; ");
      if (config.configFileUnreadable === true) {
        await out(
          `config.json could not be read (${issues}): uninstall continues with the directories from the environment.`,
        );
        await out(
          `  The credential file it removes is ${config.credentialFile} (${config.origins?.EFF_CREDENTIAL_FILE === "env" ? "EFF_CREDENTIAL_FILE" : "the default"}); another one recorded in that config.json cannot be known here, so config.json is kept: read it, delete the credential file it names (if any), then delete config.json yourself.`,
        );
      } else {
        await out(
          `the configuration could not be loaded (${issues}): uninstall continues with the directories from the environment.`,
        );
        await out(
          `  The credential file it removes is ${config.credentialFile} (${recordedFile ? "recorded in config.json" : config.origins?.EFF_CREDENTIAL_FILE === "env" ? "EFF_CREDENTIAL_FILE" : "the default"}).`,
        );
      }
    }

    // 0. the export comes first: when it cannot be written, NOTHING is changed (plan 03 §8 step 3 —
    // the recommendation log cannot be rebuilt). It covers every store copy step 3 deletes: the
    // live store and the backups (whose rows may exist nowhere else)
    if (exportDest !== null) {
      const file = storePath(config.cacheDir);
      const live = kind(file) === null ? null : file;
      const backups = backupsToExport(cachePlan, backupDir(config.cacheDir));
      const copies = `${String(backups.length)} backup cop${backups.length === 1 ? "y" : "ies"}`;
      if (live === null && backups.length === 0)
        await out("no store.sqlite and no backup — nothing recorded to export");
      else if (opts.dryRun)
        await out(
          `would export the recommendation log and snapshots (${live === null ? "no store.sqlite; " : "store.sqlite and "}${copies}) to ${exportDest}`,
        );
      else {
        try {
          const r = exportStoreData(live, backups, exportDest, io.clock.nowIso());
          const tally = (c: ExportCounts | null, t: (typeof EXPORT_TABLES)[number]): number =>
            c?.[t] ?? 0;
          const line = (c: (t: (typeof EXPORT_TABLES)[number]) => number): string =>
            `${String(c("recommendation_log"))} recommendation(s) (${String(c("recommendation_outcome"))} scored), ${String(c("roster_snapshot"))} roster, ${String(c("pool_snapshot"))} pool and ${String(c("scoreboard_snapshot"))} scoreboard snapshot(s) and ${String(c("espn_projection"))} ESPN projection row(s)`;
          if (live === null) await out(`no store.sqlite — exporting what only the backups hold`);
          else await out(`exported ${line((t) => tally(r.store, t))} to ${exportDest}`);
          if (r.backups.length > 0)
            await out(
              `${live === null ? "exported" : "  plus, found only in"} ${line((t) => r.backups.reduce((a, b) => a + tally(b.rows, t), 0))}${live === null ? ` from ${copies} to ${exportDest}` : ` (${copies}, under "backups")`}`,
            );
        } catch (e) {
          await writeLine(
            io.stderr,
            e instanceof ExportSourceError
              ? `eff uninstall: the export failed: backup ${e.file} cannot be read (${exportFailure(e.reason)}) — nothing was changed; move it out of ${backupDir(config.cacheDir)} if it is not needed, or uninstall without --export-log`
              : `eff uninstall: the export failed (${exportFailure(e)}) — nothing was changed`,
          );
          return EXIT.error;
        }
      }
    }

    // 1. launchd: the jobs, then their log files
    if (io.platform === "darwin" && io.uid !== null) {
      const steps = await removeJobs({
        home: io.home,
        uid: io.uid,
        exec: io.exec,
        dryRun: opts.dryRun,
      });
      for (const s of steps)
        await out(`${prefix}${s.kind === "remove" ? "remove" : "launchctl"} ${s.detail}`);
      if (steps.length === 0) await out("no launchd jobs of ours are installed");
    } else await out("launchd: not available on this platform — nothing to boot out");
    const logs = jobLogPlan(io.home).filter((p) => p.action !== "keep");
    if (opts.dryRun)
      for (const p of logs)
        await out(`would delete ${p.path}${p.action === "rmdir" ? " (if empty)" : ""}`);
    else if (logs.length > 0) {
      const r = executePurge(logs);
      for (const p of r.removed) await out(`deleted ${p}`);
      for (const p of r.kept) await out(`kept (not empty or not removable) ${p}`);
    }

    // 2. credentials — both stores, always
    if (opts.dryRun)
      await out(
        "would delete the keychain items (espn_s2, SWID, meta) AND session.json, plus any self-test item",
      );
    else if (await ask("Delete the stored ESPN cookies (keychain items AND session.json)?")) {
      const stores = bothCredentialStores(io, config);
      // the credential_state row only: no league's records are read here
      const ex = openExistingStore({ ...config, leagueId: null }, io.clock, log, opts.factory);
      try {
        const existed = kind(config.credentialFile) !== null;
        const r = await removeAllCredentials({
          keychain: stores.keychain,
          file: stores.file,
          deleteSelftestItem: selftestItemDeleter(KEYCHAIN_SERVICE, io.loadKeyring),
          credentialState: ex.kind === "open" ? ex.store.repos.credentialState : null,
        });
        // what was actually deleted: `removed` only when a file was there and is gone now
        const left = kind(config.credentialFile) !== null;
        const fileText = left ? `${r.file} (still there)` : existed ? "removed" : "absent";
        await out(
          `credentials: keychain ${r.keychain}, session.json ${fileText}, self-test item ${r.selftestItem}, state ${r.credentialState}`,
        );
        await out(`  credential file: ${config.credentialFile}`);
        if (!r.ok || left) failed = true;
      } finally {
        if (ex.kind === "open") ex.store.close();
      }
    } else await out("kept the stored cookies");

    // 3. the cache (already exported when asked — step 0)
    const deleting = cachePlan.filter((p) => p.action !== "keep");
    if (opts.dryRun) {
      for (const p of deleting)
        await out(`would delete ${p.path}${p.action === "rmdir" ? " (if empty)" : ""}`);
    } else if (
      deleting.length > 0 &&
      (await ask(
        `Delete the cache ${config.cacheDir} (store with the recommendation log, datasets, backups, raw recordings)?`,
      ))
    ) {
      const r = executePurge(deleting);
      for (const p of r.removed) await out(`deleted ${p}`);
      for (const p of r.kept) await out(`kept (not empty or not removable) ${p}`);
    } else if (deleting.length > 0) await out(`kept your data: ${config.cacheDir}`);
    for (const p of cachePlan)
      if (p.action === "keep") await out(`kept (not ours: ${p.reason}) ${p.path}`);

    // 4. the config dir. config.json is the only record of a credential file at a custom path
    // (plan 03 §3): never deleted while that file is still there, nor when it could not be read (a
    // file it may name is unknown) — Stage C finding uninstall-fallback-ignores-recorded-credential-file
    const configJson = path.join(config.configDir, CONFIG_FILE_NAME);
    const keepConfigJson =
      config.configFileUnreadable === true
        ? "it could not be read, so a credential file it may record is unknown — read it, then delete it yourself"
        : recordedFile && kind(config.credentialFile) !== null
          ? `it records where the credential file ${config.credentialFile} lives, and that file is still there`
          : null;
    const cfgDeleting = configPlan.filter(
      (p) => p.action !== "keep" && !(keepConfigJson !== null && p.path === configJson),
    );
    if (!opts.keepConfig && keepConfigJson !== null && kind(configJson) !== null)
      await out(`${opts.dryRun ? "would keep" : "kept"} ${configJson}: ${keepConfigJson}`);
    if (opts.keepConfig) await out(`kept your config: ${config.configDir}`);
    else if (opts.dryRun)
      for (const p of cfgDeleting)
        await out(`would delete ${p.path}${p.action === "rmdir" ? " (if empty)" : ""}`);
    else if (
      cfgDeleting.length > 0 &&
      (await ask(`Delete the config ${config.configDir} (config.json)?`))
    ) {
      const r = executePurge(cfgDeleting);
      for (const p of r.removed) await out(`deleted ${p}`);
      for (const p of r.kept) await out(`kept (not empty or not removable) ${p}`);
    } else if (cfgDeleting.length > 0) await out(`kept your config: ${config.configDir}`);

    // 5–6. what uninstall never does itself
    await out("");
    await out("Not done automatically (do these yourself):");
    for (const s of manualSteps(
      io.home,
      copiedSkillDirs(io.home, io.packageRoot),
      findRegistrations(io.home),
    ))
      await out(s.startsWith("  ") ? `    ${s.trimStart()}` : `  - ${s}`);
    return failed ? EXIT.error : EXIT.ok;
  } finally {
    prompt?.close();
  }
}
