// doctor.ts — `eff doctor [--json] [--online] [--fix [--yes]] [--ack <check>] [--client-config <p>]
// [--client-log <p>]` (plan 03 L5, §5 rows #1–#25; plan 10 A17b: every row has a passing and a
// failing case; offline mode makes zero network calls and zero keychain-SECRET reads except #7).
// Doctor never creates or migrates the store and never modifies the stored secret or its metadata;
// `--online` records its probe observation in store.sqlite exactly as `espn_check_auth` does (#16).
// `--fix` only creates missing 0700 directories and sets our own files/directories back to
// 0600/0700, after `--yes` or a y/N answer on a terminal; `--ack <check>` is the human
// acknowledgement of an open health check (src/domain/league/types.ts CheckAcknowledger "doctor").
// Ported from sibling @5daa625, adapted (the ESPN rows: credential store, drift, gates, online).
// Row 2's fix for a bad local-scope entry (re-run in its folder with `--scope local`): ported from
// sibling @9b25e8c, adapted (plan 03 §4.2, §5 #2).
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsc,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statfsSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CredentialStoreError } from "../auth/errors.js";
import { fileStoreExistsSync } from "../auth/file.js";
import { validateCookies } from "../auth/format.js";
import { evaluateRegistrationGates } from "../auth/gates.js";
import type { StoredCredential } from "../auth/types.js";
import {
  backupDir,
  ensureSecureDir,
  fileProviderMarks,
  foreignAclEntries,
  insecureAncestors,
  PathSecurityError,
  readSecureFile,
  storePath,
  stripForeignAcl,
  systemAcl,
  type AclAccess,
} from "../config/paths.js";
import {
  ConfigError,
  loadConfigFromProcess,
  tlsVerificationDisabled,
  type LenientConfig,
} from "../config/schema.js";
import type { CheckId } from "../domain/league/types.js";
import { TUNED_PARAMETERS_FILE_NAME } from "../domain/reclog/tune.js";
import { parseDiffs } from "../drift/index.js";
import { MIGRATIONS } from "../store/index.js";
import type { CredentialStateRow, Store, StoreFactory } from "../store/types.js";
import { VERSION } from "../version.js";
import {
  codeSettingsPath,
  cookieFindings,
  duplicateRegistrations,
  filedWhere,
  launchOf,
  MAX_CLIENT_PROJECTS,
  outputLine,
  pluginLoads,
  pluginMayLoad,
  pluginVariables,
  quotedWord,
  removalOf,
  samePath,
  scanClientConfig,
  scanPlugin,
  whereOf,
  type ClientConfigScan,
  type ClientEntry,
  type HeldEntry,
  type PluginInstall,
  type SessionView,
  type StrippedView,
  type UnresolvedView,
} from "./client-config.js";
import { onlineRows } from "./doctor-online.js";
import { DRIFT_REFRESH_TARGET, redViewsOutsideProbe } from "./drift-recheck.js";
import { exitCodeFor, row, type DoctorRow, type RowStatus } from "./doctor-rows.js";
import { bothCredentialStores } from "./espn-stack.js";
import { writeLine, distEntry, type CliIo } from "./io.js";
import {
  jobRunRecords,
  jobStatePath,
  notificationLogPath,
  readJobState,
  stateToken,
} from "./job-state.js";
import {
  installedArgv,
  installedPlists,
  JOB_NAMES,
  LAUNCHCTL,
  labelOf,
  launchctl,
} from "./launchd.js";
import { availableJobs, buildableJobs } from "./install-launchd.js";
import { selfUpdateDoctorLine, selfUpdateFileLines } from "./self-update.js";
import { redactString, SecretRegistry, truncate, type Logger } from "./log.js";
import {
  codeConfigPath,
  desktopConfigPath,
  MARKETPLACE_NAME,
  PLUGIN_ID,
  PLUGIN_SERVER_KEY,
  RUNTIME_LOCATION_FIX,
  SERVER_NAME,
  SIBLING_SERVER_NAME,
} from "./print-config.js";
import { createTerminalPrompt } from "./prompt.js";
import { bootLevel, makeLogger, registerConfigRedaction } from "./runtime.js";
import { candidatePorts, portOwner } from "./setup-page.js";
import {
  freeBytes as freePageBytes,
  liveBytes,
  MAX_STORE_BYTES,
  measureStoreSpace,
  storeSpaceNotes,
} from "./store-space.js";
import { sourceStatuses, configuredSources, sourceStatus } from "./status.js";
import {
  errorText,
  openExistingStore,
  restoreSteps,
  type ExistingStore,
  type StoreOpenReason,
} from "./store-access.js";
import { CACHE_DIRS } from "./uninstall.js";
import { checkSnapshotSet, newestSnapshotSet, previousSnapshotTeams } from "./integrity.js";
import { actionableOf } from "../domain/league/integrity.js";
import { createServer } from "node:net";

export { exitCodeFor, type DoctorRow, type RowStatus } from "./doctor-rows.js";
export {
  MAX_CLIENT_CONFIG_BYTES,
  MAX_CLIENT_PROJECTS,
  isOurs,
  scanClientConfig,
  serverMaps,
  type ClientConfigScan,
} from "./client-config.js";

/** The minimum Node (plan 03 §5 #1). */
export const MIN_NODE = [24, 15, 0] as const;
/** Free space below this warns (plan 03 §5 #5). */
export const MIN_FREE_BYTES = 1024 ** 3;
/** Store size above this warns (plan 03 §5 #5); store-space holds it with prune's reclaim rule. */
export { MAX_STORE_BYTES };
/** How much of a client log's tail is read; lines shown (plan 03 §5 #25: the last 40). */
export const LOG_TAIL_BYTES = 64 * 1024;
export const LOG_TAIL_LINES = 40;
/** A probe older than this is stale (plan 03 §5 #9). */
export const PROBE_MAX_AGE_MS = 36 * 3_600_000;
/** A keychain read slower than this probably waited for a prompt (plan 03 §5 #7 [A-3]). */
export const PROMPT_SUSPECT_MS = 2_000;

/** The `--json` document. */
export interface DoctorReport {
  readonly version: string;
  readonly node: string;
  readonly generated_at: string;
  readonly online: boolean;
  readonly exit_code: number;
  readonly rows: readonly DoctorRow[];
}

/** Doctor options (from argv). */
export interface DoctorOptions {
  readonly json: boolean;
  readonly online: boolean;
  readonly fix: boolean;
  readonly yes: boolean;
  readonly ack?: string | undefined;
  readonly clientConfig?: string | undefined;
  readonly clientLog?: string | undefined;
  /** Test hook for the store factory (never reachable from argv). */
  readonly factory?: StoreFactory;
}

const MIN_TEXT = MIN_NODE.join(".");

/** Parses `v24.15.0` / `24.15.0`; null when unparseable. */
export function parseNodeVersion(s: string): [number, number, number] | null {
  const m = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})/.exec(s.trim());
  return m?.[1] === undefined || m[2] === undefined || m[3] === undefined
    ? null
    : [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Whether `v` ≥ MIN_NODE. */
export function nodeAtLeastMin(v: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    const a = v[i] ?? 0;
    const b = MIN_NODE[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

// --- #1 ----------------------------------------------------------------------------------------------

/** Row 1: the running Node and its path. */
export function checkNode(nodeVersion: string, execPath: string): DoctorRow {
  const v = parseNodeVersion(nodeVersion);
  if (v !== null && nodeAtLeastMin(v))
    return row(1, "node", "Node version", "ok", `${nodeVersion} (≥ ${MIN_TEXT}) at ${execPath}`);
  return row(
    1,
    "node",
    "Node version",
    "fail",
    `${nodeVersion} at ${execPath} is below ${MIN_TEXT}`,
    "fnm install 24 && fnm default 24, then `eff print-config` and `eff install-launchd`",
  );
}

// --- #2, #3, #13: client configs ---------------------------------------------------------------------

async function nodeVersionOf(io: CliIo, command: string): Promise<string | null> {
  if (command === io.execPath) return io.nodeVersion;
  const r = await io.exec(command, ["--version"], { timeoutMs: 5_000 });
  return r.code === 0 ? r.stdout.trim().slice(0, 32) : null;
}

/** Whether a file looks like a dataless placeholder (an evicted iCloud file: size > 0, no blocks). */
export function isDataless(file: string): boolean {
  try {
    const st = statSync(file);
    return st.isFile() && st.size > 0 && st.blocks === 0;
  } catch {
    return false;
  }
}

/** The launch shim a `/bin/sh` registration names (plan 09 §4: `<root>/scripts/eff-launch.sh`). */
const SHIM_PATH_RE = /[/\\]scripts[/\\]eff-launch\.sh$/u;

/**
 * Problems of one client-config entry (value-free): hard problems and warnings separately. Every
 * entry here is a registration in a client config — the plugin install is read apart
 * (`scanPlugin`, `pluginCopyProblems`) — so plan 03 §5 #2's rule holds for each: `command` and
 * `args[0]` absolute and existing. A plugin variable is expanded only by a plugin install, so an
 * entry using one cannot start (the final gate, round 2: a `/bin/sh` entry was "entry ok" on
 * `serve` alone, the plugin's own `.mcp.json` copied into a client config included).
 */
export async function entryProblems(
  io: CliIo,
  spec: Record<string, unknown>,
): Promise<{ hard: string[]; soft: string[] }> {
  const hard: string[] = [];
  const soft: string[] = [];
  const command = spec.command;
  const args = Array.isArray(spec.args) ? (spec.args as unknown[]) : [];
  // this package run by name (verifier R-P6): never run — npx is not this server's Node
  if (launchOf(spec).kind === "named") {
    if (typeof command !== "string" || !path.isAbsolute(command))
      hard.push("`command` is not an absolute path (GUI clients have no shell PATH)");
    hard.push(
      "it runs this package by name (npx, npm exec) — doctor cannot tell which install or version that starts: use `eff print-config`'s entry",
    );
    return { hard, soft };
  }
  const variables = pluginVariables(spec);
  if (variables.length > 0) {
    hard.push(
      `uses ${variables.join(", ")}, which only a Claude Code plugin install expands: no client starts this entry (in Claude Code the plugin registers the server itself — README step 5; elsewhere use \`eff print-config\`'s entry)`,
    );
    return { hard, soft };
  }
  if (command === "/bin/sh") {
    // the plugin's shim launched by its absolute path: `/bin/sh <root>/scripts/eff-launch.sh serve`
    const shim = args[0];
    if (typeof shim !== "string" || !path.isAbsolute(shim) || !SHIM_PATH_RE.test(shim))
      hard.push("`args[0]` is not an absolute path to scripts/eff-launch.sh");
    else
      try {
        lstatSync(shim);
      } catch {
        hard.push("`args[0]` does not exist");
      }
    if (!args.includes("serve")) hard.push("`args` does not contain `serve`");
    return { hard, soft };
  }
  if (typeof command !== "string" || !path.isAbsolute(command)) {
    hard.push("`command` is not an absolute path (GUI clients have no shell PATH)");
  } else {
    try {
      accessSync(command, fsc.X_OK);
      const v = await nodeVersionOf(io, command);
      const parsed = v === null ? null : parseNodeVersion(v);
      if (parsed === null) hard.push("`command` did not report a Node version");
      else if (!nodeAtLeastMin(parsed))
        hard.push(`\`command\` is Node ${v ?? "?"}, below ${MIN_TEXT}`);
      if (command !== io.execPath)
        soft.push(
          `config uses ${v ?? "another node"}; you are running v${io.nodeVersion} — re-run \`eff print-config\` and \`eff install-launchd\``,
        );
    } catch {
      hard.push("`command` does not exist or is not executable");
    }
  }
  const entry = args[0];
  if (typeof entry !== "string" || !path.isAbsolute(entry)) {
    hard.push("`args[0]` is not an absolute path to dist/cli.js");
  } else {
    let exists = true;
    try {
      lstatSync(entry);
    } catch {
      exists = false;
      hard.push("`args[0]` does not exist (run `npm run build`?)");
    }
    if (exists) {
      const dir = path.dirname(entry);
      try {
        const marks = fileProviderMarks(dir, io.home, io.xattr, "runtime install");
        if (marks.length > 0)
          hard.push(`${dir} is managed by a file provider (iCloud): ${RUNTIME_LOCATION_FIX}`);
      } catch {
        hard.push(`${dir}: the file-provider check could not run`);
      }
      const root = path.dirname(dir);
      if (isDataless(entry)) hard.push(`${entry} is a dataless (evicted) placeholder`);
      const probe = path.join(root, "node_modules", "zod", "package.json");
      if (isDataless(probe))
        hard.push(`${path.join(root, "node_modules")} holds dataless (evicted) placeholders`);
    }
  }
  if (!args.includes("serve")) hard.push("`args` does not contain `serve`");
  return { hard, soft };
}

/**
 * The node the plugin shim would pick (plan 03 §5 #2; ADV OBJ-12), via `version --json` — the shim
 * of `root` (this install by default; an installed plugin's copy, which is what Claude Code runs).
 */
export async function shimResolution(io: CliIo, root: string = io.packageRoot): Promise<string> {
  const shim = path.join(root, "scripts", "eff-launch.sh");
  const label = root === io.packageRoot ? "plugin shim" : `plugin copy's shim (${root})`;
  try {
    lstatSync(shim);
  } catch {
    return `${label}: not present in this install`;
  }
  const r = await io.exec("/bin/sh", [shim, "version", "--json"], { timeoutMs: 10_000 });
  if (r.code !== 0) {
    // the shim's own fixed text (eff-launch: …), first line only, control characters dropped
    const first = r.stderr.split("\n").find((l) => l.startsWith("eff-launch: ")) ?? "";
    const why = truncate(first.replace(/[\u0000-\u001f\u007f]/g, " ").trim(), 200);
    return `${label} failed${why === "" ? "" : `: ${why}`}`;
  }
  try {
    const v = JSON.parse(r.stdout.trim().split("\n").pop() ?? "") as {
      node?: unknown;
      exec_path?: unknown;
    };
    if (
      typeof v.node === "string" &&
      typeof v.exec_path === "string" &&
      /^\d+\.\d+\.\d+/.test(v.node)
    )
      return `${label} would run node ${v.node} at ${v.exec_path.replace(/[\u0000-\u001f]/g, "")}`;
  } catch {
    // fall through
  }
  return `${label}: ran, but its output was not understood`;
}

/**
 * Problems of the plugin Claude Code runs (`<root>/scripts/eff-launch.sh serve` →
 * `<root>/dist/cli.js`: client-config.ts `PluginCopy.root`): its build and its shim must be there.
 * A cache copy added from GitHub carries no `dist/` (README step 5: the plugin comes from the built
 * clone); a plugin read in place from its folder marketplace (`inFolder`) is built there.
 */
export function pluginCopyProblems(root: string, inFolder = false): string[] {
  const out: string[] = [];
  const has = (rel: string): boolean => {
    try {
      return lstatSync(path.join(root, rel)).isFile();
    } catch {
      return false;
    }
  };
  const what = inFolder ? `the plugin's folder ${root}` : `the plugin copy at ${root}`;
  if (!has(path.join("dist", "cli.js")))
    out.push(
      inFolder
        ? `${what} has no dist/cli.js — Claude Code reads the plugin there: \`npm run build\` in it`
        : `${what} has no dist/cli.js — install the plugin from the built clone (README step 5), not from GitHub`,
    );
  if (!has(path.join("scripts", "eff-launch.sh"))) out.push(`${what} has no scripts/eff-launch.sh`);
  return out;
}

/** Whether anything is at a path (never followed). */
function present(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where the plugin's root comes from, as one detail line (rows #2, #24): a folder read in place
 * and the cache copy installed_plugins.json still records (absent, or kept — which the current
 * Claude Code does not run and an older one may: README Upgrade; verifier B2), a folder marketplace
 * doctor cannot judge (its cache copy is never judged instead: verifier B1), a marketplace Claude
 * Code does not load at all (F1: neither is the cache copy), or a folder plugin with no install
 * record, which Claude Code loads all the same (F2).
 */
function pluginOriginNote(
  plugin: PluginInstall,
  c: PluginInstall["copies"][number],
): string | null {
  const o = plugin.origin;
  if (c.installPath === null)
    return o.kind === "folder"
      ? `installed_plugins.json has no record of the plugin: Claude Code reads it in place from its folder (${o.root}) without one`
      : null;
  const notJudged = `the cache copy ${c.installPath} is not judged: the current Claude Code reads a folder marketplace's plugin in place, never from the cache`;
  switch (o.kind) {
    case "unloaded":
      return `the cache copy ${c.installPath} is not judged: Claude Code cannot load the plugin (row 2)`;
    case "unresolved":
      return notJudged;
    case "refused":
      // known_marketplaces.json itself not judged: whether the marketplace is a folder is not known
      return o.registry === true
        ? `the cache copy ${c.installPath} is not judged: doctor cannot tell what Claude Code runs for the plugin (row 2)`
        : `${notJudged}, and doctor does not follow the plugin's source there (${o.why})`;
    case "folder":
      if (c.root === null || samePath(c.installPath, c.root)) return null;
      return present(c.installPath)
        ? `the current Claude Code reads the plugin in place from ${c.root} and does not run the cache copy ${c.installPath}; if \`claude plugin update\` reports an old copy kept at an unchanged version, your client runs it — reinstall it (README Upgrade)`
        : `installed_plugins.json records ${c.installPath}; nothing is there, and Claude Code reads the plugin from its folder (${c.root}) — nothing to do`;
    case "copied":
      return null;
  }
}

/** "twice", "three times" … (row 2's duplicate message). */
function timesWord(n: number): string {
  return n === 2 ? "twice" : `${countWord(n)} times`;
}
function countWord(n: number): string {
  return (
    ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"][n] ?? String(n)
  );
}

/** The fix that re-adds a folder marketplace Claude Code cannot load the plugin from. */
const UNRESOLVED_PLUGIN_FIX = `add the marketplace and the plugin again from the built runtime clone: \`claude plugin marketplace remove ${MARKETPLACE_NAME}\`, then \`claude plugin marketplace add <the runtime clone>\` and \`claude plugin install ${PLUGIN_ID}\` (README step 5), then restart the client`;
/** The fix for a marketplace Claude Code does not know (F1). */
const UNRECORDED_PLUGIN_FIX =
  "add the marketplace from the built runtime clone: `claude plugin marketplace add <the runtime clone>` (README step 5), then restart the client";
/** The fix for a known_marketplaces.json Claude Code cannot read (F1). */
const UNREADABLE_REGISTRY_FIX =
  "repair or move aside ~/.claude/plugins/known_marketplaces.json (while Claude Code cannot read it, it loads no marketplace plugin), then `claude plugin marketplace add <the runtime clone>` (README step 5) and restart the client";
/** Where Claude Code says whether it loads the plugin (a registry doctor cannot judge: D-1, MK-1). */
const PLUGIN_LIST =
  'see whether Claude Code loads the plugin with `claude plugin list` (its "Read from" line)';
/**
 * The fix for a known_marketplaces.json doctor cannot judge (D-1), in order: Claude Code 2.1.308's
 * `claude plugin marketplace add` reads the file first and fails while it refuses any record, so the
 * record is repaired before the marketplace is added again (V3-4).
 */
const REFUSED_REGISTRY_FIX = `${PLUGIN_LIST}; if it does not, repair the record of ~/.claude/plugins/known_marketplaces.json that row 2's detail names first — until then Claude Code 2.1.308 also refuses \`claude plugin marketplace add\` — and if it still does not load, add the marketplace again from the built runtime clone (\`claude plugin marketplace add <the runtime clone>\`, README step 5); then restart the client`;
/** The most directories one detail line lists ("…" after them). */
const MAX_LISTED_DIRS = 5;
/** Directories as one detail line lists them: the first `MAX_LISTED_DIRS`, then "…". */
function listedDirs(dirs: readonly string[]): string {
  return `${dirs.slice(0, MAX_LISTED_DIRS).join(", ")}${dirs.length > MAX_LISTED_DIRS ? " …" : ""}`;
}
/**
 * Directories a fix step acts on, every one of them (verifier VR6-4: the first five, then "…", left
 * the rest of a step's projects named nowhere, and following the step stripped them).
 */
function allDirs(dirs: readonly string[]): string {
  return dirs.join(", ");
}

/**
 * One doctor line as printed (client-config.ts `outputLine`): the log redaction patterns over it
 * (R-P1, defence), then its terminal controls escaped (D-8: a path, key or name read from a client
 * config, settings file or registry is shown, never acted on) — in that order, so a pattern that
 * needs the whitespace beside a secret still sees it (verifier V5-1).
 */
export function redactedLine(line: string): string {
  return outputLine(line);
}

/**
 * The plugin's server as Claude Code 2.1.308 starts it (the plugin's `.mcp.json`, plan 09 §4), and
 * whether a `claude mcp add` entry runs exactly that command line: Claude Code then drops the
 * plugin's server as its duplicate (B5r: the `[command, ...args]` signature, env aside — R-P4).
 */
function runsPluginLine(e: ClientEntry, root: string | null): boolean {
  if (root === null) return false;
  const want = ["/bin/sh", path.join(root, "scripts", "eff-launch.sh"), "serve"];
  const args = Array.isArray(e.spec.args) ? (e.spec.args as unknown[]) : [];
  const got = [e.spec.command, ...args];
  return got.length === want.length && got.every((w, i) => w === want[i]);
}

/**
 * Row 2: launch configuration paths in every client config found — and the Claude Code plugin, the
 * README's recommended registration (Stage C finding doctor-plugin-install-invisible: a plugin user
 * was told no client launches the server and pointed at `--client code`, the duplicate registration
 * the README forbids). An enabled plugin beside a `claude mcp add` entry of ours is a warning: two
 * servers, every tool listed twice — and its fix is that entry's own `claude mcp remove`. An entry is
 * ours by what it launches (client-config.ts `classifyEntry`): the sibling's server under any key is
 * "also installed (fine)", an entry under this server's key that launches another package is said
 * and left alone, and one whose package cannot be read is said once — none is counted, called
 * "entry ok" or offered for removal (found on the owner's Mac, 2026-11-11). The plugin is judged
 * where Claude Code reads it (`PluginCopy.root`: in place from a folder marketplace); a folder
 * marketplace Claude Code cannot load the plugin from fails, one doctor does not follow warns, and
 * neither is judged by its cache copy (verifier B1). Every client's registrations are counted per
 * view (client-config.ts `duplicateRegistrations`): two `claude mcp add` keys in one Claude Code
 * view, or two keys in Claude Desktop's config, are the duplicate too, the plugin or not (verifier
 * A-F3), and the fix keeps exactly one. As Claude Code 2.1.308 does (refix round 1): a project
 * server the user declined is not started (R-P5a); an ancestor's `.mcp.json` is in the view
 * (R-P5b); an entry running the plugin's own command line makes Claude Code drop the plugin's server
 * (R-P4); the plugin counts only where Claude Code may load it, and a marketplace it does not know
 * or cannot read fails (F1). Refix round 2: one record of known_marketplaces.json that Claude
 * Code's schema refuses fails too, and a source type it does not have warns (V-A); the sessions are
 * the projects Claude Code records, and the fix never leaves one without the server — where every
 * removal would, it names the choice the user makes there (V-B). Refix round 3 (rulings D-1…D-6;
 * verifiers MK, F): a record only Claude Code 2.1.308's field-level schema refuses warns that doctor
 * cannot judge known_marketplaces.json (D-1: another client version may read it), and a plugin from
 * such a registry is no certain server — beside an entry the fix asks `claude plugin list` first
 * (MK-1); a server `/mcp disable` turned off in a project is not started there, the plugin's
 * included, and the fix that keeps the plugin never strips a project that turned it off (F1); a
 * projects key whose directory is gone is no session (F2). Refix round 4 (verifiers V3): uninstalling
 * the plugin is offered as is only where every session keeps a server, else with the sessions it
 * would strip and what gives them one first (V3-1); a plugin whose folder-marketplace source doctor
 * does not follow is no certain server either (V3-2); the registry fix orders its steps (V3-4); a
 * directory doctor cannot stat stays a session, said (V3-5). No word holding more than a path is
 * printed, and every line passes the log redaction patterns (R-P1; a key on the choices line is
 * redacted before it is quoted: F4). Refix round 5 (rulings D-7, D-8; verifier VR4): a recorded
 * directory Claude Code 2.1.308 files under another key is no session — its entries are said once
 * and their removal is a hand edit of their own record, as is one in a directory whose key doctor
 * cannot tell (D-7); every line shows its terminal controls escaped, and a command whose words hold
 * one is never printed (D-8); the plugin doctor cannot judge is followed, once repaired, by the
 * keep-one fix of a plugin Claude Code loads (VR4-1); and uninstalling the plugin turns this
 * server's key back on where the user-scope entry it adds would be off, with the removals planned
 * after those first steps (VR4-2, VR4-3). Refix round 6 (verifiers V5, VR5): each line is redacted
 * before its controls are escaped (V5-1); an entry that is not this server under a key of ours at a
 * narrower scope is what a session there starts, so ours is not counted there and no step relies
 * on it — uninstalling the plugin then adds this server under a key no entry uses, or at local
 * scope there (V5-2, V5-3, U2); a choice the keep rule leaves to the user says what stays beside
 * the entries there (U5) and, outside the projects, which projects it strips (U3); one key is turned
 * back on per project, said per key (U1); and beside a plugin Claude Code cannot load, its re-add is
 * followed by the keep-one fix of a plugin it loads, never "never both" (F1). Refix round 7
 * (verifiers VR6, F): a project server wins its key over the user scope only where it is approved,
 * as in Claude Code 2.1.308's dC (VR6-1, F2), and an entry of a record no session reads overrides
 * nothing (F3); keeping entries only in the projects a choice strips adds in each the keys it starts,
 * only where doctor can tell the record (F1, VR6-2); every directory a fix step acts on is named
 * (VR6-4). Refix round 8 (verifiers VR7): one entry per key starts in a session, so no step relies
 * on one behind another of ours, and an entry running the plugin's line drops it only where that
 * entry starts (VR7-1, VR7-4); a decline or removal is offered instead of `/mcp disable` only where
 * nothing else then starts under that key (VR7-3); and where doctor cannot tell which record a
 * session reads, no step there writes one — `/mcp enable` and `/mcp disable` included — and the
 * line says that step is the user's, each withheld add saying why (VR1, VR2, VR3). Round 9 (ruling
 * D-9): no outside-the-projects alternative removes an entry a project whose key doctor cannot tell
 * still needs (F4); past the records doctor reads, or the registrations its keep rule plans for, it
 * says so and offers no step (F6, F7). Doctor models Claude Code 2.1.308's rules; its known limits
 * are listed in docs/evals/stage-c-backlog.md.
 */
export async function checkLaunchConfig(
  io: CliIo,
  scans: readonly ClientConfigScan[],
  plugin: PluginInstall | null = null,
): Promise<DoctorRow> {
  const r = await launchConfigRow(io, scans, plugin);
  return {
    ...r,
    message: redactedLine(r.message),
    fix: r.fix === null ? null : redactedLine(r.fix),
    details: r.details.map(redactedLine),
  };
}

/** Row 2 before its lines are redacted (`checkLaunchConfig`). */
async function launchConfigRow(
  io: CliIo,
  scans: readonly ClientConfigScan[],
  plugin: PluginInstall | null,
): Promise<DoctorRow> {
  const title = "Launch config paths";
  const details: string[] = [];
  let hard = false;
  let soft = false;
  let pluginHard = false;
  let desktopHard = false;
  let entryHard = false;
  /** A Claude Code local-scope entry has a hard problem: a user-scope replacement would not reach
   * its folder, where the narrower local entry is what Claude Code starts (sibling QA-2-063). */
  let localHard = false;
  let found = 0;
  const codeRegistrations: ClientEntry[] = [];
  /** Every Claude Code registration, declined and absent ones too (the keep rule sees none of
   * those in a view, but `/mcp enable` brings back one turned off: V3-1). */
  const codeAll: ClientEntry[] = [];
  const codeSessions: SessionView[] = [];
  /** Every Claude Code entry that is not a registration of ours: under a key of ours at a narrower
   * scope, it is what a session there starts (V5-2, V5-3). */
  const codeHeld: HeldEntry[] = [];
  /** The `projects` records past those doctor reads (F6): no keep-one step is printed then. */
  let unreadProjects = 0;
  const desktopDuplicates: {
    file: string;
    most: number;
    extra: readonly ClientEntry[];
  }[] = [];
  for (const s of scans) {
    if (s.state === "missing") {
      details.push(`${s.client}: no config at ${s.file}`);
      continue;
    }
    if (s.state === "invalid") {
      details.push(`${s.client}: ${s.file} could not be read as JSON`);
      continue;
    }
    for (const pf of s.projectFiles)
      if (pf.state === "invalid") details.push(`${s.client}: ${pf.file} could not be read as JSON`);
    if (s.siblingInstalled)
      details.push(
        `${s.client}: the sibling's \`${SIBLING_SERVER_NAME}\` server is also installed (fine)`,
      );
    // entries that are not this server: said, never counted, never offered for removal
    for (const n of s.notOurs) {
      const where = whereOf(n.scope, n.dir);
      details.push(
        n.kind === "foreign"
          ? `${where}: the \`${SERVER_NAME}\` key launches another package, not this server — leave it`
          : `${where}: ${n.ownKey ? `the \`${SERVER_NAME}\` key` : "an entry"} launches ${n.target ?? "a command line doctor does not print"}, and doctor cannot tell what it launches (${n.why ?? "?"}) — not counted as this server`,
      );
    }
    // the plugin's own .mcp.json in a copy of the plugin: said, never counted as a registration
    for (const e of s.entries)
      if (e.pluginSource)
        details.push(
          `${whereOf(e.scope, e.dir)}: the plugin's own .mcp.json in a copy of this plugin, not a registration — Claude Code opened in that directory reads it as a project server, which cannot start there (\${CLAUDE_PLUGIN_ROOT} and \${user_config.…} expand only in a plugin install): leave the file, and leave that project server unapproved there (\`disabledMcpjsonServers: ["${SERVER_NAME}"]\` in its .claude/settings.local.json declines it)`,
        );
    if (s.client === "code") {
      codeSessions.push(...s.sessions);
      codeHeld.push(...s.held);
      // past the records doctor reads, a session may start what it does not see: said, and no
      // step that removes an entry, turns one off or uninstalls the plugin is printed (F6)
      if (s.projectCount > MAX_CLIENT_PROJECTS) {
        unreadProjects += s.projectCount - MAX_CLIENT_PROJECTS;
        details.push(
          `${s.client}: ${s.file} records ${String(s.projectCount)} projects and doctor reads the first ${String(MAX_CLIENT_PROJECTS)}: it cannot tell what a session in the other ${String(s.projectCount - MAX_CLIENT_PROJECTS)} starts, so it prints no step that removes an entry, turns one off or uninstalls the plugin`,
        );
      }
    }
    // a project directory doctor cannot stat is still a session: said (V3-5); so is one whose key
    // doctor cannot tell, whose local entries are then removed by hand (D-7 (d))
    for (const v of s.sessions)
      if (v.unchecked !== undefined)
        details.push(
          `${s.client}: doctor cannot check ${v.dir} (${v.unchecked}): it is counted as a session, as Claude Code may still open it`,
        );
      else if (v.keyUnknown !== undefined)
        details.push(
          `${s.client}: doctor cannot tell which record Claude Code 2.1.308 files a session in ${v.dir} under (${v.keyUnknown}): it is counted as a session, its local-scope entries are removed by hand, never with \`claude mcp remove\`, and doctor prints no \`/mcp enable\` or \`/mcp disable\` for it (each writes the record that session is filed under)`,
        );
    // a recorded directory Claude Code 2.1.308 files under another key: its local entries never
    // start — said once per directory (D-7)
    const filed = new Map<string, ClientEntry[]>();
    for (const e of s.entries)
      if (e.filedUnder !== undefined && e.dir !== null && !e.pluginSource)
        filed.set(e.dir, [...(filed.get(e.dir) ?? []), e]);
    for (const [dir, es] of filed) {
      const f = es[0]?.filedUnder;
      if (f === undefined) continue;
      details.push(
        `${whereOf("local", dir)}: ${es.length === 1 ? "" : `${countWord(es.length)} entries `}recorded for ${dir}, which Claude Code 2.1.308 files under ${filedWhere(f)}, so it never starts ${es.length === 1 ? "it" : "them"} — not counted`,
      );
    }
    const registrations = s.entries.filter((e) => !e.pluginSource);
    if (s.client === "code") codeAll.push(...registrations);
    if (registrations.length === 0) {
      details.push(`${s.client}: ${s.file} has no \`${SERVER_NAME}\` entry`);
      continue;
    }
    if (s.client === "desktop") {
      const d = duplicateRegistrations(registrations);
      if (d.most > 1) desktopDuplicates.push({ file: s.file, most: d.most, extra: d.extra });
    }
    for (const e of registrations) {
      const where = whereOf(e.scope, e.dir);
      // a projects key whose directory is gone is no session (F2); one filed under another key
      // was said above, once per directory (D-7)
      if (e.absent) {
        if (e.filedUnder !== undefined) continue;
        details.push(
          e.scope === "local"
            ? `${where}: recorded for ${e.dir ?? "?"}, which ${e.notDirectory === true ? "is not a directory" : "does not exist"} — Claude Code starts it only in a session there, so it is not counted`
            : e.filedBelow === true
              ? `${where}: every project directory Claude Code records at or below ${e.dir ?? "?"} is gone or filed under another key (Claude Code 2.1.308 files a session under its git work tree or real path), so no session doctor models reads it — not counted (a session opened there is doctor's known limit D-2)`
              : `${where}: no project directory Claude Code records at or below ${e.dir ?? "?"} still exists — Claude Code starts it only in a session there, so it is not counted`,
        );
        continue;
      }
      if (e.declined) {
        details.push(
          `${where}: declined in Claude Code's settings (${e.declinedBy.map((k) => `\`${k}\``).join(" or ")}) — Claude Code does not start it, so it is not counted`,
        );
        continue;
      }
      found++;
      if (s.client === "code") codeRegistrations.push(e);
      if (e.name !== SERVER_NAME)
        details.push(
          `${where}: an entry launches this server under another key (expected \`${SERVER_NAME}\`)`,
        );
      const p = await entryProblems(io, e.spec);
      if (p.hard.length === 0 && p.soft.length === 0) details.push(`${where}: entry ok`);
      for (const x of p.hard) details.push(`${where}: ${x}`);
      for (const x of p.soft) details.push(`${where}: warning: ${x}`);
      if (p.hard.length > 0) {
        hard = entryHard = true;
        if (e.scope === "local") localHard = true;
        if (s.client === "desktop") desktopHard = true;
      }
      if (p.soft.length > 0) soft = true;
    }
  }
  const pluginOn = plugin?.enabled === true;
  const origin = plugin?.origin ?? null;
  const inFolder = origin?.kind === "folder";
  let pluginUnresolved = false;
  let pluginRefused = false;
  if (plugin !== null) {
    // a folder marketplace doctor cannot judge: said once; its cache copy is never judged instead
    if (pluginOn && origin?.kind === "unresolved") {
      details.push(
        `code: Claude Code cannot load the plugin — its folder marketplace ${origin.marketplaceDir}: ${origin.why}`,
      );
      pluginUnresolved = pluginHard = hard = true;
    }
    // a marketplace Claude Code does not know, or a registry it cannot read: nothing loads (F1)
    if (pluginOn && origin?.kind === "unloaded") {
      details.push(`code: Claude Code cannot load the plugin — ${origin.why}`);
      pluginUnresolved = pluginHard = hard = true;
    }
    if (pluginOn && origin?.kind === "folder" && origin.declared === true)
      details.push(
        `code: the ${MARKETPLACE_NAME} marketplace is declared in ${codeSettingsPath(io.home)} (extraKnownMarketplaces), not recorded in known_marketplaces.json: Claude Code reads its folder in place all the same`,
      );
    if (pluginOn && origin?.kind === "refused") {
      details.push(`code: doctor cannot tell what Claude Code runs for the plugin — ${origin.why}`);
      pluginRefused = true;
    }
    for (const c of plugin.copies) {
      if (!plugin.enabled) {
        details.push(
          `code: the plugin is installed (${c.root ?? c.installPath ?? "no install record"}) but disabled`,
        );
        continue;
      }
      const note = pluginOriginNote(plugin, c);
      if (c.root === null) {
        if (!pluginUnresolved) found++;
        if (note !== null) details.push(`code: ${note}`);
        continue;
      }
      found++;
      const problems = pluginCopyProblems(c.root, inFolder);
      if (problems.length === 0)
        details.push(
          `code: the plugin registers the server (${c.scope} scope${c.version === null ? "" : `, version ${c.version}`}, ${c.root}${inFolder ? ", read in place from its folder marketplace" : ""})`,
        );
      if (note !== null) details.push(`code: ${note}`);
      for (const x of problems) details.push(`code: ${x}`);
      if (problems.length > 0) pluginHard = hard = true;
      details.push(await shimResolution(io, c.root));
    }
  }
  if (!pluginOn) details.push(await shimResolution(io));
  // the plugin starts a server only where Claude Code may load it (F1) and has not turned it off
  // (`/mcp disable`: F1 of round 3), and Claude Code drops it in a view holding an entry that runs
  // its very command line (R-P4); from a registry doctor cannot judge it is no certain server (MK-1)
  const loads = pluginOn && origin !== null ? pluginLoads(origin) : "no";
  const pluginRuns = loads === "yes";
  const pluginMaybe = loads === "unknown";
  const pluginRoot = plugin?.copies.find((c) => c.root !== null)?.root ?? null;
  // registrations that run beside each other in one client: each removal is its exact command
  const code = duplicateRegistrations(
    codeAll,
    codeSessions,
    pluginRuns || pluginMaybe
      ? { key: PLUGIN_SERVER_KEY, drops: (e) => runsPluginLine(e, pluginRoot) }
      : null,
    codeHeld,
  );
  const counted = new Set(codeRegistrations);
  // the plugin turned off in a project: said wherever the fix weighs it — one Claude Code loads or
  // may load, and one it cannot load yet whose re-add the fix offers (verifier F1)
  if (pluginRuns || pluginMaybe || pluginUnresolved) {
    const offIn = codeSessions.filter((v) => v.disabled.includes(PLUGIN_SERVER_KEY));
    if (offIn.length > 0)
      details.push(
        `code: the plugin is turned off in ${listedDirs(offIn.map((v) => v.dir))} (\`/mcp disable\`: \`disabledMcpServers\` in ~/.claude.json) — Claude Code does not start it there`,
      );
  }
  // a counted entry `/mcp disable` turned off in some projects: said the same way (V3-1); one
  // turned off everywhere it is seen is declined, said above
  for (const o of code.offIn)
    if (counted.has(o.entry))
      details.push(
        `${whereOf(o.entry.scope, o.entry.dir)}: turned off in ${listedDirs(o.dirs)} (\`/mcp disable\`: \`disabledMcpServers\` in ~/.claude.json) — Claude Code does not start it there`,
      );
  // a counted entry whose key another program's entry holds at a narrower scope in some projects:
  // Claude Code starts that one there instead (V5-2, V5-3)
  for (const o of code.overriddenIn)
    if (counted.has(o.entry))
      details.push(
        o.by === "narrower"
          ? `${whereOf(o.entry.scope, o.entry.dir)}: in ${listedDirs(o.dirs)}, an entry that is not this server holds its key at a narrower scope — Claude Code starts that one there instead`
          : `${whereOf(o.entry.scope, o.entry.dir)}: in ${listedDirs(o.dirs)}, it is not approved there (\`enabledMcpjsonServers\`) and an entry that is not this server holds its key at user scope — Claude Code starts that one there instead`,
      );
  // an entry running the plugin's command line drops the plugin only where Claude Code starts it:
  // where another entry holds its key, the plugin starts there (VR7-4)
  if (pluginRuns)
    for (const { entry: e, notIn } of code.withPlugin?.dropping ?? [])
      details.push(
        `${whereOf(e.scope, e.dir)}: runs the plugin's own command line (/bin/sh ${path.join(pluginRoot ?? "", "scripts", "eff-launch.sh")} serve) — Claude Code drops the plugin's server as a duplicate of it, so they are one server${notIn.length === 0 ? "" : ` — except in ${listedDirs(notIn)}, where it does not start, so the plugin starts there`}`,
      );
  const worst =
    pluginRuns && code.withPlugin !== null
      ? code.withPlugin.worst
      : { servers: code.most, keys: code.most, plugin: false };
  // every entry a view starts, once (VR9-3: never one array of every view's entries)
  const liveSet = new Set<ClientEntry>();
  for (const v of code.views) for (const e of v) liveSet.add(e);
  const live = [...liveSet];
  // each removal: its exact command, or the hand edit of its own record where that command would
  // act on another record or show otherwise than it runs (D-7, D-8)
  const commands = (es: readonly ClientEntry[]): string =>
    es
      .map((e) => {
        const r = removalOf(e);
        return "command" in r ? `\`${r.command}\`` : r.byHand;
      })
      .join(", ");
  const entriesWord = (n: number): string => `entr${n === 1 ? "y" : "ies"}`;
  // a key as the choices line names it: through the output redaction first, then quoted (F4, V5-1)
  const named = (es: readonly ClientEntry[]): string =>
    [...new Set(es.map((e) => quotedWord(e.name)))].join(", ");
  // where every removal would strip another session, which entry to keep is the user's (V-B);
  // `/mcp disable` turns off a server of any scope in one project (F1); `u.beside`: what the plan
  // keeps there beside the entries, so each of them goes there (U5: never where the plugin is off)
  /** Where doctor offers no step that writes a session's record (D-7 (d); VR1, VR2). */
  const noStep = (dirs: readonly string[]): string =>
    `doctor cannot tell which record a session in ${allDirs(dirs)} reads (row 2's detail says why), so it offers no step there: \`/mcp\` in a session there shows what it starts`;
  /** Why no local add is offered in directories whose paths hold a terminal control (D-8; VR3). */
  const controlWhy = (n: number): string =>
    `${n === 1 ? "its path holds" : "their paths hold"} a control character, which no command shows as it runs`;
  const choiceOf = (u: UnresolvedView): string => {
    const names = named(u.entries);
    const it = new Set(u.entries.map((e) => e.name)).size === 1 ? "it" : "them";
    if (u.dir === null) {
      if (u.beside !== "plugin") {
        // no local add where doctor cannot tell which record it writes, or the path holds a control
        const unknown = u.noAdd.filter((l) => l.blocked === "key").map((l) => l.dir);
        const control = u.noAdd.filter((l) => l.blocked === "control").map((l) => l.dir);
        const never = [
          ...(unknown.length === 0
            ? []
            : [
                `in ${allDirs(unknown)}, where doctor cannot tell which record that command writes`,
              ]),
          ...(control.length === 0
            ? []
            : [
                `in ${allDirs(control)}, whose ${control.length === 1 ? "path holds" : "paths hold"} a control character, which no command shows as it runs`,
              ]),
        ];
        // the key kept at user scope is one every such project starts, so no alternative removes
        // the only server of a project where no local add is offered (F4); none: no step there
        if (u.keepsAdded === true)
          return `outside the projects Claude Code records, the entry the first step adds and ${names} start, and removing ${it} leaves a project with no server — keep ${it} only in the projects that need ${it} (\`claude mcp add --scope local\` there, then ${it === "it" ? "its" : "their"} \`claude mcp remove --scope user\`)`;
        const keep = u.keepAtUser ?? null;
        if (keep === null)
          return `outside the projects Claude Code records, ${names} all start, and removing any of them leaves a project with no server — which to keep is yours: doctor offers no local add ${never.join(" or ")}, and no one of them starts in each of those, so it offers no step there: \`/mcp\` in a session there shows what it starts`;
        return `outside the projects Claude Code records, ${names} all start, and removing any of them leaves a project with no server — keep ${quotedWord(keep)} at user scope and the others only in the projects that need them (\`claude mcp add --scope local\` there, then their \`claude mcp remove --scope user\`)`;
      }
      // the projects it would strip, every one named: turning the plugin back on anywhere else
      // starts it beside an entry there (U3, VR6-4); keeping the entries there adds in each only
      // the keys it starts (F1), and only where doctor can tell which record that writes (VR6-2);
      // no step at all where it cannot tell the record a session there reads (VR1), and each
      // withheld add says why (VR3)
      const add = u.leaves.filter((l) => l.blocked === null);
      const control = u.leaves.filter((l) => l.blocked === "control").map((l) => l.dir);
      const unknown = u.leaves.filter((l) => l.blocked === "key").map((l) => l.dir);
      const leaves = `removing ${it} leaves ${allDirs(u.leaves.map((l) => l.dir))} (which turn${u.leaves.length === 1 ? "s" : ""} the plugin off) with no server`;
      // a project whose key doctor cannot tell needs the entry: every alternative ends in its
      // removal, so no step at all (F4: "keep it only there …; then `claude mcp remove`" left it
      // with none)
      if (unknown.length > 0)
        return `outside the projects Claude Code records, the plugin and ${names} start, and ${leaves} — ${noStep(unknown)}`;
      const byKeys = new Map<string, string[]>();
      for (const l of add) {
        const ks = l.keys.map(quotedWord).join(", ");
        byKeys.set(ks, [...(byKeys.get(ks) ?? []), l.dir]);
      }
      const under = [...byKeys].map(([ks, ds]) => `${ks} in ${allDirs(ds)}`).join(" and ");
      const enable = `turn the plugin back on there (\`/mcp enable ${PLUGIN_SERVER_KEY}\` in a session in each${add.length === 0 ? `; ${controlWhy(control.length)}, so doctor offers no local entry` : ""})`;
      const keep =
        add.length === 0
          ? ""
          : `, or keep ${it} only there (\`claude mcp add --scope local\` in a terminal there, under ${under}${control.length === 0 ? "" : `, and the plugin turned back on in ${allDirs(control)}, whose ${control.length === 1 ? "path holds" : "paths hold"} a control character, which no command shows as it runs`}; then ${commands(u.entries)})`;
      return `outside the projects Claude Code records, the plugin and ${names} start, and ${leaves} — ${enable}${keep}`;
    }
    // turned off there: `/mcp disable`, which turns the key off whatever holds it; a decline or a
    // removal instead only where nothing else then starts under that key there (VR7-3); and no step
    // at all where doctor cannot tell which record a session there reads (VR1)
    const projectServers = u.entries.filter((e) => e.scope === "project");
    const locals = u.entries.filter((e) => e.scope === "local");
    const declinable = projectServers.filter((e) => u.alone.includes(e));
    const removable = locals.filter((e) => u.alone.includes(e));
    const how =
      u.keyUnknown === true
        ? noStep([u.dir])
        : [
            "`/mcp disable <name>` in a session there",
            ...(declinable.length === 0
              ? []
              : [
                  `${declinable.length === projectServers.length ? "a project server" : named(declinable)} can be declined in ${path.join(u.dir, ".claude", "settings.local.json")} instead, \`disabledMcpjsonServers\``,
                ]),
            ...(removable.length === 0
              ? []
              : [
                  `${removable.length === locals.length ? "a local-scope entry is removed instead" : `${named(removable)} can be removed instead`}${removable.every((e) => "command" in removalOf(e)) ? ", with its own `claude mcp remove --scope local`" : `: ${commands(removable)}`}`,
                ]),
          ].join("; ");
    return u.beside !== null
      ? `in ${u.dir} (${names}, beside ${u.beside === "plugin" ? "the plugin" : "the entry the first step adds"}), removing ${it} leaves another directory with no server — turn ${it} off there (${how})`
      : `in ${u.dir} (${names}), removing any of them leaves another directory with no server — keep one there and turn the others off there (${how})`;
  };
  /** A plan's removals and the user's choices, as one clause (empty: nothing to do). */
  const clause = (
    extra: readonly ClientEntry[],
    unresolved: readonly UnresolvedView[],
    lead: string,
  ): string =>
    [
      ...(extra.length > 0 ? [`${lead} ${entriesWord(extra.length)} (${commands(extra)})`] : []),
      ...unresolved.map(choiceOf),
    ].join("; ");
  /** Without the plugin: the keep rule over the `claude mcp add` entries alone. */
  const planB = clause(code.extra, code.unresolved, "remove the other");
  /** Where `espn-fantasy-football` is another program's, so the entry a step adds takes a spare key. */
  const heldWhy = (heldIn: readonly (string | null)[], hiddenIn: readonly string[]): string =>
    [
      ...(heldIn.includes(null)
        ? [
            `\`${SERVER_NAME}\` at user scope is another program's entry, so \`claude mcp add\` refuses it`,
          ]
        : []),
      ...(heldIn.some((d) => d !== null)
        ? [
            `in ${allDirs(heldIn.flatMap((d) => (d === null ? [] : [d])))} an entry that is not this server holds \`${SERVER_NAME}\` at a narrower scope, which Claude Code starts there instead`,
          ]
        : []),
      // the add would keep another program's pending project server from ever being offered (OQ-4)
      ...(hiddenIn.length > 0
        ? [
            `in ${allDirs(hiddenIn)} a project server that is not this server holds \`${SERVER_NAME}\` and is not approved there, which Claude Code never offers while the user scope holds that key`,
          ]
        : []),
    ].join("; ");
  /**
   * The two ways to keep one beside a plugin Claude Code loads, from a plan made with it: keep the
   * plugin (the entries it makes extra; removing one running its line gives it back), or uninstall
   * it — offered as is only where that leaves every session a server, else with the sessions it
   * would strip and what gives each one first (V3-1, VR4-2, U1, U2, V5-2, V5-3).
   */
  const keepOne = (
    w: NonNullable<typeof code.withPlugin>,
  ): { planA: string; uninstallPlugin: string } => {
    const planA = clause(w.extra, w.unresolved, "remove the `claude mcp add`");
    const strips = w.uninstallStrips;
    const plain = `uninstall the plugin (\`claude plugin uninstall ${PLUGIN_ID}\`)${planB === "" ? "" : ` and ${planB}`}`;
    if (strips.length === 0) return { planA, uninstallPlugin: plain };
    // the plan once the first steps are done: what they add never starts beside another entry of
    // this server (VR4-3)
    const planU = clause(w.uninstallExtra, w.uninstallUnresolved, "remove the other");
    const firstly = `uninstall the plugin (\`claude plugin uninstall ${PLUGIN_ID}\`)${planU === "" ? "" : ` and ${planU}`}`;
    const projects = strips.flatMap((v) => (v.dir === null ? [] : [{ ...v, dir: v.dir }]));
    const where = [
      ...(projects.length > 0 ? [allDirs(projects.map((v) => v.dir))] : []),
      ...(strips.some((v) => v.dir === null)
        ? ["every session outside the projects Claude Code records"]
        : []),
    ].join(" and ");
    const add = w.uninstallAdd;
    const grouped = (pick: (v: StrippedView) => readonly string[]): [string, string[]][] => {
      const by = new Map<string, string[]>();
      for (const v of projects) for (const k of pick(v)) by.set(k, [...(by.get(k) ?? []), v.dir]);
      return [...by];
    };
    // one key turned back on per project, said per key (U1: the union of keys over the union of
    // projects turned a second one on where one was enough)
    const on = grouped((v) => v.off);
    const local = grouped((v) => (v.addLocal === undefined ? [] : [v.addLocal]));
    const bare =
      add === null
        ? projects
            .filter((v) => v.off.length === 0 && v.addLocal === undefined && v.keyUnknown !== true)
            .map((v) => v.dir)
        : [];
    // doctor cannot tell which record a session there reads: that step is the user's (VR2)
    const yours = projects.filter((v) => v.keyUnknown === true).map((v) => v.dir);
    const first = [
      ...(add === null
        ? []
        : [
            add.key === SERVER_NAME
              ? "this server is added at user scope (`eff print-config --client code` prints the command)"
              : `this server is added at user scope under the key \`${add.key}\` (\`eff print-config --client code\` prints the command: give it that key — ${heldWhy(add.heldIn, add.hiddenIn)})`,
          ]),
      ...(on.length > 0
        ? [
            `${on.map(([k, ds], i) => `${quotedWord(k)} ${i === 0 ? "is turned back on in" : "in"} ${allDirs(ds)}`).join(" and ")} (\`/mcp enable <name>\` in a session there)`,
          ]
        : []),
      ...(local.length > 0
        ? [
            `this server is added at local scope ${local.map(([k, ds]) => `under the key \`${k}\` in ${allDirs(ds)}`).join(" and ")} (in a terminal there, the command \`eff print-config --client code\` prints, with \`--scope local\` and that key)`,
          ]
        : []),
      ...(bare.length > 0
        ? [
            `${allDirs(bare)} ${bare.length === 1 ? "starts an entry of its own" : "each start an entry of their own"}`,
          ]
        : []),
      ...(yours.length > 0
        ? [
            `a session in ${allDirs(yours)} starts this server (doctor cannot tell which record a session there reads — row 2's detail says why — so that step is yours: \`/mcp\` in a session there shows what it starts)`,
          ]
        : []),
    ];
    return {
      planA,
      uninstallPlugin: `${firstly} — only once ${first.join(" and ")}: uninstalling it now leaves ${where} with no server`,
    };
  };
  const { planA, uninstallPlugin } =
    code.withPlugin === null ? { planA: "", uninstallPlugin: "" } : keepOne(code.withPlugin);
  const duplicateMessages: string[] = [];
  const duplicateFixes: string[] = [];
  if (worst.servers > 1) {
    const what = worst.plugin
      ? worst.keys === 1
        ? "the plugin AND a `claude mcp add` entry"
        : `the plugin AND ${countWord(worst.keys)} \`claude mcp add\` entries under different keys`
      : `${countWord(worst.keys)} \`claude mcp add\` entries under different keys`;
    duplicateMessages.push(
      `Claude Code registers this server ${timesWord(worst.servers)}: ${what} — ${countWord(worst.servers)} servers, every tool listed ${timesWord(worst.servers)}`,
    );
  }
  // beside a plugin doctor cannot tell Claude Code loads: whether it is a second server is the
  // user's to see (`claude plugin list`), never a removal advised unconditionally (MK-1)
  const maybeBeside = pluginMaybe && code.withPlugin?.beside === true;
  // what doctor cannot judge: known_marketplaces.json itself, or the plugin's source in its folder
  // marketplace's listing (V3-2) — and the repair that makes the plugin certain
  const registryUnjudged = origin?.kind === "refused" && origin.registry === true;
  if (maybeBeside)
    duplicateMessages.push(
      `doctor cannot tell whether Claude Code loads the plugin beside the \`claude mcp add\` ${entriesWord(live.length)}: ${registryUnjudged ? "it cannot judge known_marketplaces.json" : "it does not follow the plugin's source in its folder marketplace"}`,
    );
  // records doctor does not read (F6), or more registrations than the keep rule plans for (F7):
  // no step that removes, turns off or uninstalls
  const unread =
    unreadProjects > 0
      ? `doctor cannot tell what a session in the ${String(unreadProjects)} projects past the first ${String(MAX_CLIENT_PROJECTS)} it reads starts, so it offers no step that removes an entry, turns one off or uninstalls the plugin: \`/mcp\` in a session shows what it starts`
      : code.planned
        ? null
        : `Claude Code holds more registrations of this server (${String(codeAll.length)}), and sessions reading them, than doctor plans a fix for, so it offers no step that removes an entry, turns one off or uninstalls the plugin: \`/mcp\` in a session shows what it starts`;
  if (unread !== null && (worst.servers > 1 || maybeBeside))
    duplicateFixes.push(`keep one: ${unread}`);
  else if (pluginRuns && worst.servers > 1)
    // beside a plugin Claude Code loads, keeping one entry means uninstalling the plugin — even where
    // an entry running its command line makes Claude Code drop it, removing that entry restores it
    duplicateFixes.push(
      `keep one: ${[planA, uninstallPlugin].filter((x) => x !== "").join(", or ")}; then restart the client`,
    );
  else if (maybeBeside)
    duplicateFixes.push(
      // the repair makes the plugin certain, and then the fix is the keep-one fix of a plugin it
      // loads — never "keep only the plugin", which strips a project that turned it off (VR4-1)
      `${PLUGIN_LIST}: if it does, keep one: ${[planA, uninstallPlugin].filter((x) => x !== "").join(", or ")}; if it does not, ${planB === "" ? `keep the ${entriesWord(live.length)}` : `keep one: ${planB}`} — or ${registryUnjudged ? "repair ~/.claude/plugins/known_marketplaces.json as row 2's detail says" : "repair the plugin's source in its marketplace listing as row 2's detail says (the runtime clone's committed listing names it `./`, README step 5)"} so that it loads the plugin, then keep one as for a plugin it loads (above); then restart the client`,
    );
  else if (worst.servers > 1) duplicateFixes.push(`keep one: ${planB}; then restart the client`);
  /** Claude Desktop's duplicates: their own fix, whatever the plugin's state. */
  const desktopFixes: string[] = [];
  for (const d of desktopDuplicates) {
    duplicateMessages.push(
      `Claude Desktop registers this server ${timesWord(d.most)}: ${countWord(d.most)} entries under different keys — ${countWord(d.most)} servers, every tool listed ${timesWord(d.most)}`,
    );
    desktopFixes.push(
      `keep one: remove the ${d.extra.map((e) => `"${e.name}"`).join(", ")} ${entriesWord(d.extra.length)} from ${d.file} (Claude Desktop); then restart it`,
    );
  }
  // where the fix offers uninstalling the plugin once this server is added at user scope under its
  // own key, that entry is off in a stripped project that turned the key off: said (VR4-2), the fix
  // turning it back on there — never where the fix adds no such entry (M1)
  const strips = code.withPlugin?.uninstallStrips ?? [];
  if (
    unread === null &&
    ((pluginRuns && worst.servers > 1) || maybeBeside) &&
    code.withPlugin?.uninstallAdd?.key === SERVER_NAME
  ) {
    const keyOff = strips.flatMap((v) =>
      v.dir !== null && v.off.includes(SERVER_NAME) ? [v.dir] : [],
    );
    if (keyOff.length > 0)
      details.push(
        `code: \`${SERVER_NAME}\` is turned off in ${listedDirs(keyOff)} (\`/mcp disable\`: \`disabledMcpServers\` in ~/.claude.json) — the user-scope entry the fix adds does not start there until it is turned back on`,
      );
  }
  const duplicateFix =
    duplicateFixes.length + desktopFixes.length > 0
      ? [...duplicateFixes, ...desktopFixes].join("; ")
      : null;
  // a plugin Claude Code cannot load beside `claude mcp add` entries: re-adding it is followed by
  // the keep-one fix of a plugin it loads, planned now — never "never both", which kept only the
  // plugin and stripped a project that turns it off (verifier F1) — or the plugin goes and the
  // entries stay (it starts nothing now, so no session loses a server); past the records doctor
  // reads or the registrations it plans for, no uninstall, as row 2 says (VR9-2)
  const reAdd =
    origin?.kind === "unloaded"
      ? origin.registry === "unreadable"
        ? UNREADABLE_REGISTRY_FIX
        : UNRECORDED_PLUGIN_FIX
      : UNRESOLVED_PLUGIN_FIX;
  const asIf =
    pluginUnresolved && live.length > 0
      ? duplicateRegistrations(
          codeAll,
          codeSessions,
          { key: PLUGIN_SERVER_KEY, drops: () => false },
          codeHeld,
        ).withPlugin
      : null;
  const once = asIf !== null && asIf.worst.servers > 1 ? (unread ?? keepOne(asIf).planA) : "";
  const reAddThen = `${reAdd}${once === "" ? "" : `, and once it loads keep one: ${once}`}`;
  const unloadableFix =
    live.length === 0
      ? reAdd
      : unread !== null
        ? reAddThen
        : `${reAddThen} — or \`claude plugin uninstall ${PLUGIN_ID}\` and keep the \`claude mcp add\` ${entriesWord(live.length)} instead${planB === "" ? "" : `: ${planB}`}`;
  if (hard)
    return row(
      2,
      "launch_config",
      title,
      "fail",
      pluginUnresolved && !entryHard
        ? origin?.kind === "unloaded"
          ? origin.registry === "unreadable"
            ? "Claude Code cannot load the plugin: it cannot read known_marketplaces.json"
            : "Claude Code cannot load the plugin: its marketplace is not known to it"
          : "Claude Code cannot load the plugin from its folder marketplace"
        : "a client launches the server with a bad path, Node or location",
      (pluginOn
        ? [
            pluginHard
              ? pluginUnresolved
                ? unloadableFix
                : inFolder
                  ? "build the plugin's folder (`npm run build` there: Claude Code reads the plugin in place) and restart the client"
                  : "install the plugin again from the built clone (README step 5)"
              : null,
            // beside the plugin a `claude mcp add` entry is the duplicate: removed, never repaired
            // (beside one it cannot load, the entries' own keep-one is part of its fix, above)
            pluginUnresolved
              ? desktopFixes.length > 0
                ? desktopFixes.join("; ")
                : null
              : duplicateFix,
            desktopHard
              ? "replace the Claude Desktop entry with the output of `eff print-config --client desktop`"
              : null,
          ]
        : [
            `replace the entry with the output of \`eff print-config --client desktop\` (or --client code)${
              localHard
                ? "; for a local-scope entry run that command in a terminal in its folder with `--scope local` in place of `--scope user`"
                : ""
            }`,
            duplicateFix,
          ]
      )
        .filter((x) => x !== null)
        .join("; "),
      details,
    );
  if (found === 0)
    return row(
      2,
      "launch_config",
      title,
      "warn",
      "no client is configured to launch this server",
      "Claude Code: the plugin (README step 5); Claude Desktop: `eff print-config --client desktop`",
      details,
    );
  if (duplicateFix !== null)
    return row(
      2,
      "launch_config",
      title,
      "warn",
      duplicateMessages.join("; "),
      duplicateFix,
      details,
    );
  if (pluginRefused)
    return origin?.kind === "refused" && origin.registry === true
      ? row(
          2,
          "launch_config",
          title,
          "warn",
          "doctor cannot tell what Claude Code runs for the plugin: it cannot judge known_marketplaces.json",
          REFUSED_REGISTRY_FIX,
          details,
        )
      : row(
          2,
          "launch_config",
          title,
          "warn",
          "doctor cannot tell what Claude Code runs for the plugin: it does not follow the plugin's source in its folder marketplace",
          'see what Claude Code reads with `claude plugin list` (its "Read from" line); README step 5 adds the marketplace from the built runtime clone, whose committed listing names the plugin `./`',
          details,
        );
  if (soft)
    return row(
      2,
      "launch_config",
      title,
      "warn",
      "the client config names another Node binary than this one",
      "re-run `eff print-config` and `eff install-launchd`",
      details,
    );
  return row(
    2,
    "launch_config",
    title,
    "ok",
    `${String(found)} client registration${found === 1 ? "" : "s"} with absolute, existing paths`,
    null,
    details,
  );
}

/**
 * Row 3: no cookie-shaped env value and no ESPN_S2/SWID-named key in any client config — every
 * scope Claude Code keeps (user, local, and the project `.mcp.json` files: Stage C finding
 * doctor-project-scope-mcp-json-unscanned) and Claude Desktop's, its `projects` key included (Desktop
 * never reads it, but a cookie there is plaintext on disk). Never a value: where it is and what.
 */
export function checkClientSecrecy(scans: readonly ClientConfigScan[]): DoctorRow {
  const title = "Client config secrecy";
  const details: string[] = [];
  let any = false;
  for (const s of scans) {
    for (const b of s.envBlocks) {
      any = true;
      const where =
        b.desktopProjects === true
          ? `desktop (projects key ${b.dir ?? "?"}, which Claude Desktop never reads)`
          : b.scope === "desktop"
            ? s.client
            : whereOf(b.scope, b.dir);
      for (const f of cookieFindings(b.env))
        details.push(
          f === "key"
            ? `${where}: an env key named like an ESPN cookie`
            : `${where}: an env value shaped like an ESPN cookie or a member GUID`,
        );
    }
  }
  if (!any) return row(3, "client_secrecy", title, "skip", "no client env block to check");
  if (details.length === 0)
    return row(3, "client_secrecy", title, "ok", "no cookie-shaped value in any client config");
  return row(
    3,
    "client_secrecy",
    title,
    "config",
    "a client config holds a cookie-shaped value — the client config is not a secret store",
    "remove it from the env block (cookies live only in the credential store; `eff setup` puts them there), then restart the client; a project .mcp.json is a file meant to be committed: check its history",
    // a directory read from the client config, through the output redaction as row 2's (V5-4)
    [...new Set(details)].map(redactedLine),
  );
}

/** Row 13: the four registration gates (plan 02 §3.2) and the reach-session warning. */
export function checkWriteFlag(
  config: LenientConfig | null,
  credentialRow: CredentialStateRow | null,
  env: CliIo["env"],
  scans: readonly ClientConfigScan[],
): DoctorRow {
  const title = "Write flag";
  if (config === null) return row(13, "write_flag", title, "skip", "configuration invalid");
  const g = evaluateRegistrationGates({
    writesRequested: config.writesRequested,
    acknowledgement: config.writesAcknowledgement,
    currentAcknowledgementSha256: null,
    teamId: config.teamId,
    teamIdOrigin: config.origins.ESPN_TEAM_ID,
    credentialRow,
    leagueId: config.leagueId ?? "",
  });
  const details = Object.entries(g.gates).map(([k, v]) => `gate ${k}: ${v ? "holds" : "fails"}`);
  const base = "writes: off — the write module is not built (PHASE W; plan 10 §3.W)";
  if (!config.writesRequested) return row(13, "write_flag", title, "ok", base, null, details);
  const signals: string[] = [];
  if ((env.CLAUDECODE ?? "") !== "") signals.push("running under Claude Code (CLAUDECODE is set)");
  for (const s of scans)
    if (s.entries.some((e) => !e.pluginSource) && s.others > 0)
      signals.push(
        `${s.client} config lists ${String(s.others)} other MCP server(s) — another server may give the model shell or file reach`,
      );
  return row(
    13,
    "write_flag",
    title,
    "warn",
    `EFF_ENABLE_WRITES=true is inert: ${base}`,
    "unset EFF_ENABLE_WRITES",
    [...details, ...signals],
  );
}

// --- #4, #5: directories and the store ----------------------------------------------------------------

function refusal(e: unknown): string {
  return e instanceof PathSecurityError ? e.detail : errorText(e);
}

/**
 * What fixes a refused directory or file of ours, by why it was refused: `--fix` tightens a mode bit
 * and removes an ACL entry giving others access on our OWN paths (it creates what is missing); it
 * never follows a symlink and never changes what is not ours. Rows 4 and 5 used to say "--fix
 * tightens our own directory's mode" for every refusal, an ACL's included, which --fix then did not
 * repair (Stage C finding doctor-fix-dirs-inherit-acl).
 */
export function refusalFix(e: unknown): string {
  if (!(e instanceof PathSecurityError))
    return "`eff doctor --fix` never follows a symlink or changes what is not yours: fix it by hand";
  switch (e.reason) {
    case "insecure_mode":
      return "`eff doctor --fix` tightens our own directory's or file's mode";
    case "insecure_acl":
      return "`eff doctor --fix` removes the ACL entries that give others access to our own directory or file";
    case "missing":
      return "`eff setup` (or `eff doctor --fix`) creates it 0700";
    case "symlink":
      return "`eff doctor --fix` never follows a symlink: replace the link with a real directory by hand";
    case "wrong_owner":
      return "it belongs to another user, and `eff doctor --fix` never changes what is not yours: fix its owner by hand";
    case "insecure_ancestor":
      return "a directory above it is writable by others: fix that directory's permissions by hand (`eff doctor --fix` changes only our own paths)";
    case "acl_unverifiable":
      return "its access control list could not be read: check it with `ls -led` and fix it by hand";
    default:
      return "`eff doctor --fix` never follows a symlink or changes what is not yours: fix it by hand";
  }
}

/**
 * The cache's own directories that are there but refused (group/other bits, a symlink, not ours):
 * every store open checks `datasets/`, `eff backup` `backups/`, `eff refresh` `tmp/` — each
 * refusal says "run `eff doctor --fix`", so doctor names it and --fix repairs it (Stage C finding
 * doctor-fix-skips-cache-subdirs). A missing one is fine: what needs it creates it 0700.
 */
export function cacheSubdirRefusals(cacheDir: string): { path: string; error: unknown }[] {
  const out: { path: string; error: unknown }[] = [];
  for (const d of CACHE_DIRS) {
    const sub = path.join(cacheDir, d.name);
    try {
      ensureSecureDir(sub, { create: false, what: `${d.name}/ directory` });
    } catch (e) {
      if (!(e instanceof PathSecurityError && e.reason === "missing"))
        out.push({ path: sub, error: e });
    }
  }
  return out;
}

/** At most this many entries of one run directory's tree are looked at (a bound on a user's tree). */
export const MAX_RUN_TREE_ENTRIES = 2_000;

/**
 * The run directories inside the cache's own tree directories (`tmp/<run>`, `recordings/<run>` —
 * raw captures with real names and ids, a full store copy of an interrupted `backup --to`) that are
 * there but not private (group/other bits, an ACL entry for others): `eff uninstall` and `eff prune`
 * keep such a directory as "not a run directory this program made", so it would outlive both (Stage
 * C finding doctor-fix-run-dirs-unrepaired). A run directory that is a symlink or someone else's is
 * not ours and not listed.
 */
export function cacheRunDirRefusals(
  cacheDir: string,
  acl: AclAccess = systemAcl,
): { path: string; error: unknown }[] {
  const out: { path: string; error: unknown }[] = [];
  for (const d of CACHE_DIRS) {
    if (d.tree !== true) continue;
    const top = path.join(cacheDir, d.name);
    for (const p of ownDirsIn(top, d.re)) {
      try {
        ensureSecureDir(p, { create: false, what: `${d.name}/ run directory`, acl });
      } catch (e) {
        if (!(e instanceof PathSecurityError && e.reason === "insecure_ancestor"))
          out.push({ path: p, error: e });
      }
    }
  }
  return out;
}

/** The directories of ours (real, owned) inside `dir` whose names match `re`. */
function ownDirsIn(dir: string, re: RegExp): string[] {
  try {
    if (!lstatSync(dir).isDirectory()) return [];
    const uid = ownUid();
    return readdirSync(dir)
      .filter((n) => re.test(n))
      .sort()
      .map((n) => path.join(dir, n))
      .filter((p) => {
        try {
          const st = lstatSync(p);
          return st.isDirectory() && (uid === null || st.uid === uid);
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

/** Row 5's detail and fix for a store that could not be opened (never "move a healthy store aside"). */
function openFailure(
  config: LenientConfig,
  reason: StoreOpenReason,
  subdirs: readonly { path: string; error: unknown }[],
  refusedPath: string | undefined,
): { detail: string; fix: string; steps: string[] } {
  const cannot = `store.sqlite could not be opened (${reason})`;
  switch (reason) {
    case "insecure_path": {
      const first = subdirs[0];
      return {
        detail:
          first !== undefined
            ? `${cannot}: a directory of ours is refused (below) — a path rule, not damage to the store`
            : `${cannot}: ${refusedPath ?? "a path of ours"} is refused — a path rule, not damage to the store`,
        fix:
          first !== undefined
            ? refusalFix(first.error)
            : "`eff doctor --fix` tightens our own directories' and files' modes",
        steps: [],
      };
    }
    case "busy":
      return {
        detail: `${cannot}: another process holds it`,
        fix: "retry once the running job or server is done (`eff status` lists the jobs)",
        steps: [],
      };
    case "readonly":
      return {
        detail: `${cannot}: it is not writable by you`,
        fix: "`eff doctor --fix` restores 0600 on our own file; a file owned by someone else needs fixing by hand",
        steps: [],
      };
    case "unsupported_node":
      return { detail: cannot, fix: "upgrade Node (row 1)", steps: [] };
    case "cannot_open":
      return { detail: cannot, fix: "check the cache dir's path and mode (rows 4–5)", steps: [] };
    case "not_a_database":
    case "corrupt":
    case "other":
      return {
        detail: cannot,
        fix: "restore a backup — the steps below (with no backup: do steps 1–2, then `eff refresh all` starts a new, empty store)",
        steps: restoreSteps(config.cacheDir, { kind: "newest" }),
      };
  }
}

function marksOf(io: CliIo, dir: string): string[] {
  try {
    return fileProviderMarks(dir, io.home, io.xattr, "directory").map(
      (m) => `${m.path}: ${m.attr}`,
    );
  } catch {
    return [`${dir}: the file-provider check could not run`];
  }
}

/** Row 4: config dir 0700, ours, no file-provider xattr; warns on a dir override. */
export function checkConfigDir(io: CliIo, config: LenientConfig): DoctorRow {
  const title = "Config dir";
  const details: string[] = [];
  if (config.origins.EFF_CONFIG_DIR === "env" || config.origins.EFF_CACHE_DIR === "env")
    details.push(
      "EFF_CONFIG_DIR/EFF_CACHE_DIR is set: a plugin-launched server uses the default directories — launch from a client config instead (plan 01 D16)",
    );
  try {
    ensureSecureDir(config.configDir, { create: false, what: "config dir" });
  } catch (e) {
    const missing = e instanceof PathSecurityError && e.reason === "missing";
    return row(
      4,
      "config_dir",
      title,
      missing ? "warn" : "fail",
      `${config.configDir}: ${refusal(e)}`,
      refusalFix(e),
      details,
    );
  }
  const marks = marksOf(io, config.configDir);
  if (marks.length > 0)
    return row(
      4,
      "config_dir",
      title,
      "fail",
      `${config.configDir} is managed by a file provider (iCloud)`,
      "use ~/.config (or another non-synced directory) — secrets must never live in a synced folder",
      marks,
    );
  return row(
    4,
    "config_dir",
    title,
    details.length > 0 ? "warn" : "ok",
    `${config.configDir} is 0700 and ours`,
    null,
    details,
  );
}

function existingAncestor(p: string): string {
  let cur = path.resolve(p);
  for (;;) {
    try {
      statSync(cur);
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}

function freeBytes(p: string): number | null {
  try {
    const s = statfsSync(existingAncestor(p));
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

/** `PRAGMA quick_check` on its own read-only connection. */
export function quickCheckFile(file: string): "ok" | "corrupt" | "unreadable" {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare("PRAGMA quick_check").all() as { quick_check?: unknown }[];
    return rows.length === 1 && rows[0]?.quick_check === "ok" ? "ok" : "corrupt";
  } catch {
    return "unreadable";
  } finally {
    db?.close();
  }
}

/** Why a store file of ours is not writable, with the fix for that cause, or null when it is. */
export function storeUnwritable(
  file: string,
): { readonly file: string; readonly code: string; readonly fix: string } | null {
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    let st;
    try {
      st = lstatSync(f);
    } catch {
      continue; // no -wal / -shm right after a checkpoint
    }
    try {
      accessSync(f, fsc.W_OK);
      continue;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "EACCES";
      const fix =
        code === "EROFS"
          ? "the volume holding the cache is mounted read-only: move the cache to a writable volume (EFF_CACHE_DIR)"
          : code === "EPERM"
            ? `the file is locked (an immutable flag): \`chflags nouchg ${f}\`, then \`eff doctor\``
            : (st.mode & 0o200) === 0
              ? `\`eff doctor --fix\` restores 0600 on our own file (or \`chmod 600 ${f}\`)`
              : `an access control list entry denies you write access: \`chmod -N ${f}\` removes it`;
      return { file: f, code, fix };
    }
  }
  return null;
}

/** The store's page counts on its own read-only connection (live bytes vs free pages), or null. */
export function storePages(
  file: string,
): { readonly liveBytes: number; readonly freeBytes: number } | null {
  const space = measureStoreSpace(file);
  return space === null ? null : { liveBytes: liveBytes(space), freeBytes: freePageBytes(space) };
}

/** The backups a restore can take, newest first (names and dates only), for row 5's details. */
export function backupsPresent(cacheDir: string, max = 6): string[] {
  const dir = backupDir(cacheDir);
  const re = CACHE_DIRS.find((d) => d.name === path.basename(dir))?.re;
  if (re === undefined) return [];
  let found: { name: string; at: number }[] = [];
  try {
    found = readdirSync(dir)
      .filter((n) => re.test(n))
      .flatMap((n) => {
        try {
          const st = lstatSync(path.join(dir, n));
          return st.isFile() ? [{ name: n, at: st.mtimeMs }] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.at - a.at);
  } catch {
    // no backups directory (or none readable): there is no backup to take
    found = [];
  }
  if (found.length === 0) return [`no backup in ${dir}`];
  return found
    .slice(0, max)
    .map((f) => `backup: ${path.join(dir, f.name)} (${new Date(f.at).toISOString()})`);
}

/** Row 5: cache dir, free space, store integrity + schema + size, no file-provider xattr. */
export function checkStore(io: CliIo, config: LenientConfig, ex: ExistingStore): DoctorRow {
  const title = "Cache dir + store";
  const details: string[] = [];
  const acc: { status: RowStatus } = { status: "ok" };
  const worse = (s: RowStatus): void => {
    if (s === "fail" || (s === "warn" && acc.status === "ok")) acc.status = s;
  };
  try {
    ensureSecureDir(config.cacheDir, { create: false, what: "cache dir" });
  } catch (e) {
    if (e instanceof PathSecurityError && e.reason === "missing")
      return row(
        5,
        "store",
        title,
        "warn",
        `${config.cacheDir} does not exist yet`,
        "`eff refresh all` (or `eff doctor --fix`) creates it 0700",
      );
    return row(5, "store", title, "fail", `${config.cacheDir}: ${refusal(e)}`, refusalFix(e));
  }
  try {
    accessSync(config.cacheDir, fsc.W_OK | fsc.X_OK);
  } catch {
    return row(
      5,
      "store",
      title,
      "fail",
      `${config.cacheDir} is not writable by you`,
      "`eff doctor --fix` restores 0700 on our own directory",
    );
  }
  const marks = marksOf(io, config.cacheDir);
  if (marks.length > 0)
    return row(
      5,
      "store",
      title,
      "fail",
      `${config.cacheDir} is managed by a file provider (iCloud)`,
      "use ~/.cache (or another non-synced directory)",
      marks,
    );
  const free = freeBytes(config.cacheDir);
  if (free !== null && free < MIN_FREE_BYTES) {
    worse("warn");
    details.push(`free space ${String(Math.round(free / 1024 ** 2))} MB < 1 GB`);
  }
  // the cache's own directories: a refused one fails every store open, `eff backup` or `eff refresh`;
  // a run directory inside tmp/ or recordings/ that is not private outlives uninstall and prune
  const subdirs = [
    ...cacheSubdirRefusals(config.cacheDir),
    ...cacheRunDirRefusals(config.cacheDir),
  ];
  for (const r of subdirs) details.push(`${r.path}: ${refusal(r.error)}`);
  const subdirRow = (): DoctorRow | null => {
    const first = subdirs[0];
    return first === undefined
      ? null
      : row(
          5,
          "store",
          title,
          "fail",
          `${String(subdirs.length)} directory(ies) of ours refused: ${first.path}${subdirs.length > 1 ? " …" : ""}`,
          refusalFix(first.error),
          details,
        );
  };
  const bin = MIGRATIONS.length;
  switch (ex.kind) {
    case "missing":
      return (
        subdirRow() ??
        row(5, "store", title, "warn", "store.sqlite not created yet", "`eff refresh all`", details)
      );
    case "newer":
      return row(
        5,
        "store",
        title,
        "fail",
        `store.sqlite was written by a newer version (v${String(ex.storeVersion)}); this binary supports v${String(bin)}`,
        "upgrade the package — or restore the backup taken before the upgrade: the steps below",
        [
          ...details,
          ...restoreSteps(config.cacheDir, { kind: "pre_migration", binaryVersion: bin }),
          ...backupsPresent(config.cacheDir),
        ],
      );
    case "pending":
      return (
        subdirRow() ??
        row(
          5,
          "store",
          title,
          "warn",
          `schema v${String(ex.storeVersion)}; the next job or server start migrates it to v${String(bin)} (a VACUUM INTO backup is taken first)`,
          null,
          details,
        )
      );
    case "error": {
      const f = openFailure(config, ex.reason, subdirs, ex.path);
      return row(5, "store", title, "fail", f.detail, f.fix, [
        ...details,
        ...f.steps,
        ...(f.steps.length > 0 ? backupsPresent(config.cacheDir) : []),
      ]);
    }
    case "open":
      break;
  }
  const file = storePath(config.cacheDir);
  const stats = ex.store.stats();
  details.push(
    `schema v${String(stats.schema_version)} (binary v${String(bin)}), ${String(Math.round(stats.size_bytes / 1024))} KB`,
  );
  // a store that opens but fails quick_check is the usual way damage shows: the same restore
  // procedure as a store that does not open at all, with the backups to take (Stage C finding
  // doctor-quick-check-corrupt-no-restore-steps: it said only "store problems → see details")
  const qc = quickCheckFile(file);
  if (qc !== "ok")
    return row(
      5,
      "store",
      title,
      "fail",
      `store.sqlite fails quick_check (${qc}): the file is damaged`,
      "restore a backup — the steps below (with no backup: do steps 1–2, then `eff refresh all` starts a new, empty store)",
      [
        ...details,
        `store quick_check: ${qc}`,
        ...restoreSteps(config.cacheDir, { kind: "newest" }),
        ...backupsPresent(config.cacheDir),
      ],
    );
  // writable: every request writes its limiter row first, so a store SQLite opens read-only (mode
  // 0400, an immutable flag, an ACL denying write, a read-only volume) fails every ESPN-backed tool
  // and every job (Stage C finding doctor-store-readonly-reported-ok)
  const unwritable = storeUnwritable(file);
  if (unwritable !== null)
    return row(
      5,
      "store",
      title,
      "fail",
      `${unwritable.file} is not writable by you (${unwritable.code}): every ESPN request and every job fails`,
      unwritable.fix,
      details,
    );
  // the size lines follow the rule prune's reclaim follows (store-space `reclaimDue`): what they say
  // `eff prune` reclaims, it does (Stage C finding store-never-vacuumed)
  const space = measureStoreSpace(file);
  const notes =
    space !== null
      ? storeSpaceNotes(space)
      : stats.size_bytes > MAX_STORE_BYTES
        ? {
            warn: true,
            details: [
              `store holds ${String(Math.round(stats.size_bytes / 1024 ** 2))} MB > 500 MB — \`eff prune\` removes what is past its limits`,
            ],
          }
        : { warn: false, details: [] };
  details.push(...notes.details);
  if (notes.warn) worse("warn");
  // the store opened, but a refused directory of ours still fails `eff backup` or `eff refresh`
  const refused = subdirRow();
  if (refused !== null) return refused;
  const ok = acc.status === "ok";
  return row(
    5,
    "store",
    title,
    acc.status,
    ok ? "store passes quick_check at the binary's schema" : "store problems",
    ok ? null : "see details",
    details,
  );
}

// --- #6, #7, #8: the credential store -----------------------------------------------------------------

const DAY_MS = 86_400_000;

/** What #6 learned, for #7/#8. */
interface CredentialFacts {
  readonly configured: boolean;
}

/** Row 6: presence, one store per install, env conflicts, mode bits; timestamps only. */
export async function checkCredentialPresence(
  io: CliIo,
  config: LenientConfig,
  credentialRow: CredentialStateRow | null,
): Promise<{ row: DoctorRow; facts: CredentialFacts }> {
  const title = "Credential store";
  const details: string[] = [];
  const stores = bothCredentialStores(io, config);
  let filePresent = false;
  try {
    filePresent = fileStoreExistsSync(config.credentialFile);
  } catch {
    filePresent = false;
  }
  // the keychain is consulted only when it is the recorded store or a file copy exists beside it;
  // `unavailable` = the native keyring addon did not load (it holds nothing we wrote, but it is a
  // broken install, never "no credential is stored")
  let keychainPresent: boolean | "error" | "unavailable" | "unchecked" = "unchecked";
  if (config.credentialStore === "keychain" || filePresent) {
    try {
      keychainPresent = await stores.keychain.exists();
    } catch (e) {
      keychainPresent =
        e instanceof CredentialStoreError && e.reason === "unavailable" ? "unavailable" : "error";
    }
  }
  details.push(
    `recorded store: ${config.credentialStore}${config.origins.EFF_CREDENTIAL_STORE === "file" ? " (recorded by eff setup)" : ""}`,
  );
  const keychainText =
    keychainPresent === "unchecked"
      ? "not checked"
      : keychainPresent === "unavailable"
        ? "unavailable (the native keyring addon did not load)"
        : String(keychainPresent);
  details.push(`keychain item: ${keychainText}; session.json: ${String(filePresent)}`);
  const mine =
    credentialRow !== null &&
    config.leagueId !== null &&
    credentialRow.league_id === config.leagueId
      ? credentialRow
      : null;
  if (mine !== null) {
    const storedMs = mine.stored_at === null ? NaN : Date.parse(mine.stored_at);
    if (Number.isFinite(storedMs))
      details.push(
        `storedAt ${mine.stored_at ?? ""} (${String(Math.max(0, Math.floor((io.clock.nowMs() - storedMs) / DAY_MS)))}d)`,
      );
    if (mine.last_accepted_at !== null) details.push(`lastAcceptedAt ${mine.last_accepted_at}`);
    if (mine.last_rejected_at !== null) details.push(`lastRejectedAt ${mine.last_rejected_at}`);
    if (mine.state === "rejected")
      details.push(
        `rejectedSince ${mine.rejected_since ?? "?"}; nextProbeAt ${mine.next_probe_at ?? "unscheduled"}`,
      );
  }
  if (keychainPresent === true && filePresent)
    return {
      row: row(
        6,
        "credential_store",
        title,
        "fail",
        "two stores hold a credential (the keychain item AND session.json) — forbidden",
        "run `eff setup --reset` then `eff setup`",
        details,
      ),
      facts: { configured: true },
    };
  if (config.credentialEnvConflicts.length > 0)
    return {
      row: row(
        6,
        "credential_store",
        title,
        "fail",
        `${config.credentialEnvConflicts.join(", ")} in the environment disagrees with the value eff setup recorded`,
        "remove EFF_CREDENTIAL_STORE/EFF_CREDENTIAL_FILE from the client config env block",
        details,
      ),
      facts: {
        configured: config.credentialStore === "file" ? filePresent : keychainPresent === true,
      },
    };
  if (keychainPresent === "error" && config.credentialStore === "keychain")
    return {
      row: row(
        6,
        "credential_store",
        title,
        "fail",
        "the keychain could not be read",
        "unlock the login keychain, or `eff setup --storage file`",
        details,
      ),
      facts: { configured: false },
    };
  if (keychainPresent === "unavailable" && config.credentialStore === "keychain")
    return {
      row: row(
        6,
        "credential_store",
        title,
        "fail",
        "the keychain is unavailable: the native keyring addon did not load",
        "reinstall the server's dependencies, or `eff setup --storage file`",
        details,
      ),
      facts: { configured: false },
    };
  const configured = config.credentialStore === "file" ? filePresent : keychainPresent === true;
  if (!configured)
    return {
      row: row(
        6,
        "credential_store",
        title,
        "credentials",
        `no credential is stored in the ${config.credentialStore} store`,
        "run `eff setup` in a terminal",
        details,
      ),
      facts: { configured: false },
    };
  if (config.credentialStore === "file") {
    try {
      const st = lstatSync(config.credentialFile);
      if (st.isSymbolicLink() || !st.isFile())
        return {
          row: row(
            6,
            "credential_store",
            title,
            "fail",
            "session.json is not a regular file",
            "run `eff setup --reset` then `eff setup`",
            details,
          ),
          facts: { configured: true },
        };
      if ((st.mode & 0o077) !== 0)
        return {
          row: row(
            6,
            "credential_store",
            title,
            "fail",
            "session.json has group/other permission bits",
            "`eff doctor --fix` (chmod 600)",
            details,
          ),
          facts: { configured: true },
        };
      ensureSecureDir(path.dirname(config.credentialFile), {
        create: false,
        what: "credential directory",
      });
    } catch (e) {
      return {
        row: row(
          6,
          "credential_store",
          title,
          "fail",
          `the credential file location is unsafe: ${refusal(e)}`,
          "`eff doctor --fix`, or move it with `eff setup --storage file`",
          details,
        ),
        facts: { configured: true },
      };
    }
  }
  return {
    row: row(
      6,
      "credential_store",
      title,
      "ok",
      `one store holds the credential (${config.credentialStore})`,
      null,
      details,
    ),
    facts: { configured: true },
  };
}

/** Rows 7 and 8: one read of the secret (the only offline check that touches it), then its format. */
export async function checkCredentialRead(
  io: CliIo,
  config: LenientConfig,
  facts: CredentialFacts,
): Promise<DoctorRow[]> {
  const selftest =
    config.keychainSelftest === null
      ? "never run"
      : `${config.keychainSelftest.outcome}${config.keychainSelftest.at === null ? "" : ` at ${config.keychainSelftest.at}`}`;
  if (!facts.configured)
    return [
      row(7, "credential_read", "Credential readability", "skip", "nothing stored", null, [
        `setup keychain self-test: ${selftest}`,
      ]),
      row(8, "credential_format", "Credential format", "skip", "nothing stored"),
    ];
  const stores = bothCredentialStores(io, config);
  const store = config.credentialStore === "keychain" ? stores.keychain : stores.file;
  const start = Date.now();
  let read: StoredCredential | null = null;
  let error: CredentialStoreError | null = null;
  try {
    read = await store.read();
  } catch (e) {
    error =
      e instanceof CredentialStoreError
        ? e
        : new CredentialStoreError(config.credentialStore, "read_failed");
  }
  const ms = Date.now() - start;
  const details = [`setup keychain self-test: ${selftest}`];
  if (config.credentialStore === "keychain" && ms > PROMPT_SUSPECT_MS)
    details.push(
      `the read took ${String(ms)} ms — a Keychain prompt was probably shown; if it appears on every run, use \`eff setup --storage file\``,
    );
  if (error !== null) {
    const fmt = error.reason === "invalid_format";
    return [
      row(
        7,
        "credential_read",
        "Credential readability",
        fmt ? "ok" : "fail",
        fmt
          ? "read, but the value fails the format rules"
          : `the ${config.credentialStore} store could not be read (${error.reason})`,
        fmt ? null : "run `eff setup` again",
        details,
      ),
      row(
        8,
        "credential_format",
        "Credential format",
        fmt ? "fail" : "skip",
        fmt ? "the stored value fails the format rules" : "not read",
        fmt ? "re-run `eff setup`" : null,
      ),
    ];
  }
  if (read === null)
    return [
      row(
        7,
        "credential_read",
        "Credential readability",
        "credentials",
        "the store holds nothing",
        "run `eff setup` in a terminal",
        details,
      ),
      row(8, "credential_format", "Credential format", "skip", "nothing stored"),
    ];
  const verdict = validateCookies(read.cookies);
  read = null; // discarded (a JavaScript string cannot be zeroed — plan 03 §1.3)
  return [
    row(
      7,
      "credential_read",
      "Credential readability",
      "ok",
      `one read succeeded (${String(ms)} ms); nothing was written`,
      null,
      details,
    ),
    verdict.ok
      ? row(
          8,
          "credential_format",
          "Credential format",
          "ok",
          "SWID and espn_s2 pass the format rules",
        )
      : row(
          8,
          "credential_format",
          "Credential format",
          "fail",
          `${verdict.field} fails the format rules`,
          "re-run `eff setup`",
        ),
  ];
}

// --- #9, #10, #11, #12 ---------------------------------------------------------------------------------

/** Row 9: the last successful probe ≤ 36 h; drift_state not red. */
export function checkDrift(store: Store | null, nowMs: number): DoctorRow {
  const title = "Drift probe";
  if (store === null) return row(9, "drift", title, "skip", "store not open");
  const drift = store.repos.driftState.get();
  const last = store.repos.probeLog.lastSuccess("host");
  if (drift !== null && (drift.status === "red" || drift.status === "host_moved")) {
    const details = parseDiffs(drift.diff_json)
      .filter((d) => d.removed.length > 0)
      .flatMap((d) => d.removed.slice(0, 5).map((p) => `${d.view}: removed ${p}`))
      .slice(0, 15);
    // a red view the daily probe never reads is re-judged only by a read of that view: `eff probe`
    // would go in a circle (Stage C final gate: mPendingTransactions stayed red 16 days)
    const outside = drift.status === "red" ? redViewsOutsideProbe(drift.diff_json) : [];
    return row(
      9,
      "drift",
      title,
      "drift",
      drift.status === "host_moved"
        ? "ESPN_HOST_MOVED"
        : "red: ESPN removed or renamed a key the server reads",
      outside.length > 0
        ? `run \`eff refresh ${DRIFT_REFRESH_TARGET}\` — it re-reads ${outside.join(", ")}, which \`eff probe\` never reads, and clears what ESPN serves again (plan 01 §7)`
        : "run `eff probe` and read the diff (plan 01 §7)",
      details,
    );
  }
  const at = last === null ? NaN : Date.parse(last.at);
  if (!Number.isFinite(at))
    return row(
      9,
      "drift",
      title,
      "warn",
      "no successful probe yet",
      "run `eff probe` (and `eff install-launchd` for the daily run)",
    );
  if (nowMs - at > PROBE_MAX_AGE_MS)
    return row(
      9,
      "drift",
      title,
      "warn",
      `the last successful probe is older than 36 h (${last?.at ?? "?"})`,
      "run `eff probe`; check the launchd job (#11)",
    );
  return row(
    9,
    "drift",
    title,
    "ok",
    `${drift?.status ?? "green"}; last successful probe ${last?.at ?? "?"}`,
  );
}

/** Row 10: every configured dataset's age against its hard limit. */
export function checkDatasets(config: LenientConfig, ex: ExistingStore, nowMs: number): DoctorRow {
  const title = "Datasets";
  if (ex.kind !== "open" && ex.kind !== "missing")
    return row(10, "datasets", title, "skip", "store not open");
  const list =
    ex.kind === "open"
      ? sourceStatuses(ex.store, config, nowMs)
      : configuredSources(config).map((s) =>
          sourceStatus(s, null, null, 0, config.cacheDir, nowMs),
        );
  let status: RowStatus = "ok";
  const details: string[] = [];
  let bad = 0;
  for (const s of list) {
    let st: RowStatus = "ok";
    if (s.state === "never_loaded" || s.state === "expired" || s.state === "file_missing")
      st = s.beyond_hard === "omit" ? "warn" : "fail";
    else if (s.state === "stale") st = "warn";
    if (st !== "ok") bad++;
    if (st === "fail" || (st === "warn" && status === "ok")) status = st;
    details.push(
      `${s.source}: ${s.state}${s.age_s === null ? "" : ` (${String(s.age_s)} s)`}${s.consecutive_failures > 0 ? `, ${String(s.consecutive_failures)} consecutive failure(s)` : ""}`,
    );
  }
  return status === "ok"
    ? row(
        10,
        "datasets",
        title,
        "ok",
        "every dataset is within its freshness limits",
        null,
        details,
      )
    : row(
        10,
        "datasets",
        title,
        status,
        `${String(bad)} dataset(s) stale, expired or never loaded`,
        "`eff refresh all` (or `eff refresh <source>`)",
        details,
      );
}

/** Row 11: launchd jobs installed, loaded, their last run; the waiver-time fallback warning. */
export async function checkLaunchd(
  io: CliIo,
  config: LenientConfig,
  store: Store | null,
): Promise<DoctorRow> {
  const title = "launchd jobs";
  if (io.platform !== "darwin")
    return row(
      11,
      "launchd",
      title,
      "na",
      "launchd is macOS-only; schedule the `eff` jobs with your platform's scheduler",
    );
  if (io.uid === null) return row(11, "launchd", title, "skip", "no user id");
  const installed = installedPlists(io.home);
  const details: string[] = [];
  // plan 06 §1.4 / ADV OBJ-16: waiverProcessHour (read as ET) is the fallback only when
  // waiverNextExecutionDate is absent, with a warning when the two disagree — "absent" is said only
  // when it is (Stage C finding jobs-pool-anchor-cached-past-execution)
  const state = readJobState(config.cacheDir);
  const basis = stateToken(state, "pool.anchor_basis");
  if (basis === "process_days_et")
    details.push(
      stateToken(state, "pool.anchor_field") === "served"
        ? "waiverNextExecutionDate was not ahead even on a fresh read: `snapshot pool` uses waiverProcessHour read as ET for now (unverified — ADV OBJ-16)"
        : "waiverNextExecutionDate is absent: `snapshot pool` uses waiverProcessHour read as ET (unverified — ADV OBJ-16)",
    );
  else if (basis === "last_execution_time")
    details.push(
      "waiverNextExecutionDate is not ahead: `snapshot pool` uses the last run's time of day on the next process day (inferred)",
    );
  else if (basis === "status" && stateToken(state, "pool.anchor_et") === "disagrees")
    details.push(
      "waiverNextExecutionDate disagrees with waiverProcessHour read as ET: `snapshot pool` follows waiverNextExecutionDate (the process hour's zone is unverified — ADV OBJ-16)",
    );
  // the opt-in self-update job: its last result, and what its work dir holds (a HOLD file fails the
  // row whatever the last result says; a hand-typed run counts as much as the job's own)
  let rootReal: string | undefined;
  try {
    rootReal = realpathSync(io.packageRoot);
  } catch {
    rootReal = undefined;
  }
  const selfUpdateFiles = selfUpdateFileLines(config.cacheDir, io.clock.nowMs(), rootReal);
  const selfUpdate = selfUpdateDoctorLine(state, selfUpdateFiles.hold);
  const selfUpdateStatus: RowStatus =
    selfUpdate?.status === "fail" || selfUpdateFiles.status === "fail"
      ? "fail"
      : selfUpdate?.status === "warn" || selfUpdateFiles.status === "warn"
        ? "warn"
        : "ok";
  const selfUpdateLines = [
    ...(selfUpdate === null ? [] : [selfUpdate.line]),
    ...selfUpdateFiles.lines,
  ];
  const selfUpdateHeld = selfUpdateStatus === "fail";
  const heldSummary = "self-update is held: the runtime clone needs a manual fix";
  // a warning that is self-update's alone (every job installed, loaded and green) names it
  const selfUpdateSummary = "self-update needs a look: see its lines below";
  const selfUpdateFix =
    "the self-update lines below say what it found; `node dist/cli.js self-update` in the runtime clone says it again";
  const heldFix =
    "do what ~/.cache/espn-fantasy-football-mcp/self-update/HOLD (or $EFF_CACHE_DIR/self-update/HOLD) says, then delete that file";
  if (installed.length === 0)
    return selfUpdateHeld
      ? row(11, "launchd", title, "fail", heldSummary, heldFix, [...details, ...selfUpdateLines])
      : row(11, "launchd", title, "warn", "no jobs installed", "`eff install-launchd`", [
          ...details,
          ...selfUpdateLines,
        ]);
  let status: RowStatus = "ok";
  let failing = 0;
  let outdated = 0;
  let notLoaded = 0;
  const records = new Map(
    jobRunRecords(readJobState(config.cacheDir), JOB_NAMES).map((r) => [r.job, r] as const),
  );
  for (const { job, file } of installed) {
    const r = await io.exec(LAUNCHCTL, launchctl.print(io.uid, labelOf(job)));
    const loaded = r.code === 0;
    if (!loaded) {
      status = "warn";
      notLoaded++;
    }
    const spec = buildableJobs().find((j) => j.name === job);
    // a plist an older build wrote runs that build's arguments (e.g. the projections snapshot
    // before it carried --notify, the launchd mark its requests are charged by)
    const argv = installedArgv(file);
    if (spec !== undefined && argv !== null && argv.join("\u0000") !== spec.argv.join("\u0000")) {
      outdated++;
      status = "warn";
      details.push(
        `${job}: installed by an older build — it runs \`eff ${argv.join(" ")}\`, this build \`eff ${spec.argv.join(" ")}\``,
      );
    }
    const runs = (spec?.sources ?? [])
      .map((s) => (store === null ? null : store.repos.refreshLog.latest(s)))
      .filter((x) => x !== null)
      .map((x) => `${x.source} ${x.ok ? "ok" : `failed (${x.error ?? "?"})`} at ${x.finished_at}`);
    // the jobs without a dataset source record their runs in job-state.json (plan 06 J2)
    const rec = records.get(job);
    if (rec?.last_run_at != null)
      runs.push(
        rec.ok === true
          ? `ok at ${rec.last_run_at}`
          : `FAILED (${rec.error ?? "?"}) at ${rec.last_run_at}, ${String(rec.consecutive_failures)} in a row`,
      );
    if (rec?.ok === false) {
      failing++;
      status = "warn";
    }
    details.push(
      `${job}: ${loaded ? "loaded" : "NOT loaded"}${runs.length > 0 ? `; last run ${runs.join("; ")}` : ""}`,
    );
  }
  const missing = availableJobs()
    .map((j) => j.name)
    .filter((n) => !installed.some((i) => i.job === n));
  if (missing.length > 0) {
    status = "warn";
    details.push(`not installed: ${missing.join(", ")}`);
  }
  details.push(...selfUpdateLines);
  if (selfUpdateStatus === "fail") status = "fail";
  else if (selfUpdateStatus === "warn" && status === "ok") status = "warn";
  return row(
    11,
    "launchd",
    title,
    status,
    status === "ok"
      ? `${String(installed.length)} job(s) installed and loaded`
      : selfUpdateHeld
        ? heldSummary
        : failing > 0
          ? `${String(failing)} job(s) failed on their last run${missing.length > 0 ? "; some jobs are missing or not loaded" : ""}`
          : outdated > 0
            ? `${String(outdated)} job(s) installed by an older build`
            : missing.length > 0 || notLoaded > 0
              ? "some jobs are missing or not loaded"
              : selfUpdateSummary,
    status === "ok"
      ? null
      : selfUpdateHeld
        ? heldFix
        : failing > 0
          ? "see each job's last error below and its log under ~/Library/Logs/espn-fantasy-football-mcp/; `eff status` lists the runs"
          : outdated > 0 || missing.length > 0 || notLoaded > 0
            ? "`eff install-launchd` (re-running is safe)"
            : selfUpdateFix,
    details,
  );
}

/** Whether `root` is a git checkout with sources (rows 12 and 24 apply). */
export function isCheckout(root: string): boolean {
  try {
    lstatSync(path.join(root, ".git"));
    return lstatSync(path.join(root, "src")).isDirectory();
  } catch {
    return false;
  }
}

/** Row 12: `.npmrc` hardening when run from a checkout. */
export function checkNpmrc(root: string): DoctorRow {
  const title = ".npmrc";
  if (!isCheckout(root)) return row(12, "npmrc", title, "na", "not a checkout (installed package)");
  let text: string | null = null;
  try {
    text = readSecureFile(path.join(root, ".npmrc"), {
      requirePrivate: false,
      maxBytes: 64 * 1024,
      what: ".npmrc",
    });
  } catch {
    text = null;
  }
  const kv = new Map(
    (text ?? "")
      .split("\n")
      .map((l) => l.replace(/[#;].*$/, "").trim())
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()] as const),
  );
  const missing = ["ignore-scripts", "save-exact"].filter((k) => kv.get(k) !== "true");
  if (missing.length === 0)
    return row(12, "npmrc", title, "ok", "ignore-scripts=true, save-exact=true");
  return row(
    12,
    "npmrc",
    title,
    "warn",
    `missing: ${missing.map((k) => `${k}=true`).join(", ")}`,
    "restore the repository's .npmrc",
  );
}

// --- #20 – #25 ------------------------------------------------------------------------------------

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => {
      resolve(false);
    });
    s.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      s.close(() => {
        resolve(true);
      });
    });
  });
}

/** Row 20: EFF_SETUP_PORT free, or the default range has a free port (plan 03 §2.2). */
export async function checkSetupPort(io: CliIo, config: LenientConfig | null): Promise<DoctorRow> {
  const title = "Setup page port";
  const explicit = config?.setupPort ?? null;
  for (const p of candidatePorts(explicit)) {
    if (await canBind(p))
      return row(
        20,
        "setup_port",
        title,
        "ok",
        // (no address in the line: the output redaction would print it as `[ip]`)
        `port ${String(p)} on the loopback interface is free for \`eff setup --page\``,
      );
    if (explicit !== null) {
      const owner = await portOwner(io.exec, p);
      return row(
        20,
        "setup_port",
        title,
        "warn",
        `EFF_SETUP_PORT ${String(p)} is in use${owner === null ? "" : ` by ${owner}`}`,
        "set EFF_SETUP_PORT to a free port, or use `eff setup` (no page)",
      );
    }
  }
  return row(
    20,
    "setup_port",
    title,
    "warn",
    "every port 8790-8799 is in use",
    "set EFF_SETUP_PORT to a free port, or use `eff setup` (no page)",
  );
}

/**
 * Rows 21–23: the open health checks (plan 03 §5, T-08). An ir_invalid check is closed by the
 * nightly roster snapshot the night it reads the user's IR valid again, so an open one is the IR as
 * last read (an event check — scoring, settings — waits for `eff doctor --ack`).
 */
export function checkHealthChecks(store: Store | null): DoctorRow[] {
  const titles = {
    scoring_mismatch: [21, "Scoring golden"],
    settings_changed: [22, "Settings changed"],
    ir_invalid: [23, "IR validity"],
  } as const;
  if (store === null)
    return Object.entries(titles).map(([id, [n, t]]) => row(n, id, t, "skip", "store not open"));
  const open = store.repos.leagueSettings.openChecks().filter((c) => !c.acknowledged);
  return Object.entries(titles).map(([id, [n, t]]) => {
    const hits = open.filter((c) => c.id === id);
    if (hits.length === 0) return row(n, id, t, "ok", "no open check");
    const worst = hits.some((c) => c.status === "fail") ? "fail" : "warn";
    const details = hits.slice(0, 5).map(
      (c) =>
        `raised ${c.raised_at}: ${Object.entries(c.detail)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(", ")}`,
    );
    const fix =
      id === "scoring_mismatch"
        ? "run `onboard`'s self-check (plan 08 §6 step 3d); `eff doctor --ack scoring_mismatch` once reviewed"
        : id === "settings_changed"
          ? "the commissioner changed the league settings: `onboard` explains it; `eff setup --seeding …` or `eff doctor --ack settings_changed`"
          : "move the healthy player out of IR (adds are blocked until then); the nightly roster snapshot closes the check once it reads the IR valid";
    return row(n, id, t, worst, `${String(hits.length)} open check(s)`, fix, details);
  });
}

/** Newest mtime of the files under `dir` (symlinks not followed; bounded walk). */
export function newestMtime(dir: string, budget = { left: 20_000 }): number {
  let newest = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const n of names) {
    if (budget.left-- <= 0) break;
    const p = path.join(dir, n);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) newest = Math.max(newest, newestMtime(p, budget));
    else if (st.isFile()) newest = Math.max(newest, st.mtimeMs);
  }
  return newest;
}

function mtimeOf(file: string): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** The newest mtime of a checkout's sources (`src/` and package.json). */
function newestSourceOf(root: string): number {
  return Math.max(
    newestMtime(path.join(root, "src")),
    mtimeOf(path.join(root, "package.json")) ?? 0,
  );
}

/**
 * Row 24: in a checkout, dist/cli.js newer than every file under src/ and package.json — and the
 * plugin Claude Code actually runs (client-config.ts `PluginCopy.root`) not built before it. A cache
 * copy (a plugin fetched from GitHub, a git URL…, or one whose source could not be read) must be
 * built no earlier than this clone: README says `claude plugin update` at an unchanged version keeps
 * the old copy, which the clone's own check never saw (Stage C finding
 * doctor-plugin-install-invisible). A plugin a folder marketplace lists is read IN PLACE from that
 * folder: it is this clone (the clone's own check is its check) or a folder judged against its own
 * sources, and installed_plugins.json's cache copy is a leftover said once, never failed on (found
 * on the owner's Mac, 2026-11-11: row 24 failed on the leftover while Claude Code ran the folder).
 * A folder marketplace Claude Code cannot load the plugin from, or whose source doctor does not
 * follow, has no copy to judge here (row 2 says which): its cache copy is never judged instead
 * (verifier B1).
 */
export function checkStaleBuild(root: string, plugin: PluginInstall | null = null): DoctorRow {
  const title = "Stale dist/";
  const copies = plugin?.enabled === true ? plugin.copies : [];
  const judged = copies.filter((c): c is typeof c & { root: string } => c.root !== null);
  const inFolder = plugin?.origin.kind === "folder";
  const checkout = isCheckout(root);
  const clone = checkout ? mtimeOf(distEntry(root)) : null;
  const newestSource = checkout ? newestSourceOf(root) : 0;
  const details: string[] = [];
  let staleCopies = 0;
  const staleFolders: string[] = [];
  for (const c of copies) {
    const note = plugin === null ? null : pluginOriginNote(plugin, c);
    if (note !== null) details.push(note);
  }
  for (const c of judged) {
    if (inFolder) {
      if (samePath(c.root, root)) {
        details.push(
          `plugin folder ${c.root}: this clone (the package doctor runs from), read in place by Claude Code — its build is the one checked here`,
        );
        continue;
      }
      const built = mtimeOf(distEntry(c.root));
      if (built === null) {
        staleFolders.push(c.root);
        details.push(`plugin folder ${c.root}: no dist/cli.js`);
      } else if (isCheckout(c.root) && built < newestSourceOf(c.root)) {
        staleFolders.push(c.root);
        details.push(
          `plugin folder ${c.root}: built before its own sources — Claude Code runs the old server`,
        );
      } else details.push(`plugin folder ${c.root}: current`);
      continue;
    }
    const copy = mtimeOf(distEntry(c.root));
    if (copy === null) {
      staleCopies++;
      details.push(`plugin copy ${c.root}: no dist/cli.js`);
    } else if (checkout && copy < Math.max(clone ?? 0, newestSource)) {
      staleCopies++;
      details.push(
        `plugin copy ${c.root}: built before this clone's current build or sources — Claude Code runs the old server`,
      );
    } else details.push(`plugin copy ${c.root}: current`);
  }
  const unique = [...new Set(details)];
  const copyFix = `refresh the plugin's copy: \`claude plugin uninstall ${PLUGIN_ID}\`, then install it again from the built clone (README Upgrade), and restart the client`;
  const folderFix = (dirs: readonly string[]): string =>
    `\`npm run build\` in ${[...new Set(dirs)].join(", ")} — Claude Code reads the plugin there, in place — then restart the client`;
  // after this clone's own build: what makes Claude Code run it
  const pluginFix =
    judged.length === 0
      ? null
      : inFolder
        ? judged.every((c) => samePath(c.root, root))
          ? "restart the client (Claude Code reads the plugin in place from this clone)"
          : null
        : copyFix;
  if (!checkout && copies.length === 0)
    return row(24, "stale_build", title, "na", "not a checkout (installed package)");
  if (!checkout && judged.length === 0)
    return row(
      24,
      "stale_build",
      title,
      "skip",
      `no plugin build to judge: ${plugin !== null && !pluginMayLoad(plugin.origin) ? "Claude Code cannot load the plugin" : "doctor cannot tell what Claude Code runs for the plugin"} (row 2)`,
      null,
      unique,
    );
  if (checkout && clone === null)
    return row(
      24,
      "stale_build",
      title,
      "warn",
      "dist/cli.js does not exist — the package is not built",
      "`npm run build`",
      unique,
    );
  if (checkout && (clone ?? 0) < newestSource)
    return row(
      24,
      "stale_build",
      title,
      "fail",
      "dist/ is older than the sources — the client is launching an old server",
      `\`npm run build\`${pluginFix !== null ? `, then ${pluginFix}` : ""}${staleFolders.length > 0 ? `; ${folderFix(staleFolders)}` : ""}`,
      unique,
    );
  if (staleFolders.length > 0)
    return row(
      24,
      "stale_build",
      title,
      "fail",
      "the plugin folder Claude Code reads is not built from its current sources — Claude Code launches an old server",
      folderFix(staleFolders),
      unique,
    );
  if (staleCopies > 0)
    return row(
      24,
      "stale_build",
      title,
      "fail",
      `${String(staleCopies)} plugin cop${staleCopies === 1 ? "y is" : "ies are"} older than this clone — Claude Code launches an old server`,
      copyFix,
      unique,
    );
  return row(
    24,
    "stale_build",
    title,
    "ok",
    checkout
      ? "dist/ is newer than every source file"
      : inFolder
        ? "the plugin folder is built"
        : "the plugin copy is built",
    null,
    unique,
  );
}

/** The last `maxLines` lines of a file (no symlink), from its last LOG_TAIL_BYTES. */
export function tailLines(file: string, maxLines = LOG_TAIL_LINES): string[] | null {
  let fd: number;
  try {
    fd = openSync(file, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, st.size - len);
    const lines = buf
      .subarray(0, n)
      .toString("utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "");
    if (st.size > len) lines.shift();
    return lines.slice(-maxLines);
  } finally {
    closeSync(fd);
  }
}

/** The default Claude Desktop per-server log (plan 03 §5 #25 [A-9]). */
export function defaultClientLog(home: string): string {
  return path.join(home, "Library", "Logs", "Claude", `mcp-server-${SERVER_NAME}.log`);
}

/**
 * Row 26: the newest stored roster-snapshot set's integrity (roadmap C7 Stage A; src/cli/integrity.ts),
 * zero requests: codes and counts only. `warn` on an actionable hard finding (H3 is held and counted
 * only) — ESPN's data, which the install cannot fix; `skip` without a store or a snapshot.
 */
export function checkSnapshotIntegrity(
  store: Store | null,
  config: Pick<LenientConfig, "leagueId" | "season"> | null,
): DoctorRow {
  const title = "Snapshot integrity";
  if (store === null || config === null)
    return row(26, "snapshot_integrity", title, "skip", "store not open");
  try {
    const set = newestSnapshotSet(store.repos.rosterSnapshots);
    if (set === null)
      return row(26, "snapshot_integrity", title, "skip", "no roster snapshot stored yet");
    const settings =
      config.leagueId === null
        ? null
        : store.repos.leagueSettings.latest(config.leagueId, config.season);
    // no league size (the stored settings hold none): the previous run's team set stands in
    const r = checkSnapshotSet(set, {
      slots: settings?.slots ?? null,
      settingsFetchedAt: settings?.fetched_at ?? null,
      otherTeamSets: {
        previous_snapshot: previousSnapshotTeams(store.repos.rosterSnapshots, set),
      },
    });
    const act = actionableOf(r.report);
    const where = `week ${String(r.week)} snapshot taken ${r.taken_at}`;
    if (act.length === 0)
      return row(26, "snapshot_integrity", title, "ok", `${where}: no hard finding`);
    return row(
      26,
      "snapshot_integrity",
      title,
      "warn",
      `${where}: ${act.map((f) => `${f.code} x${String(f.count)}`).join(", ")}`,
      "`eff integrity` lists the codes and player ids; a fault that the next nightly snapshot repeats is in ESPN's data, not this install",
    );
  } catch (e) {
    return row(
      26,
      "snapshot_integrity",
      title,
      "skip",
      `could not read the snapshots: ${errorText(e)}`,
    );
  }
}

const LOG_BAD_RE = /error|exception|fail|EACCES|ENOENT|not found|exited|disconnect/i;

/** Row 25: the client's MCP-log tail for this server, redacted (registered values + patterns). */
export function checkClientLog(file: string, secrets: SecretRegistry): DoctorRow {
  const title = "Client MCP log tail";
  const lines = tailLines(file);
  if (lines === null)
    return row(
      25,
      "client_log",
      title,
      "skip",
      `no client log at ${file}`,
      "pass --client-log <path> if your client logs elsewhere",
    );
  const shown = lines.map((l) =>
    truncate(redactString(l, secrets).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " "), 240),
  );
  const bad = shown.some((l) => LOG_BAD_RE.test(l));
  return row(
    25,
    "client_log",
    title,
    bad ? "warn" : "ok",
    bad
      ? "the client log shows errors or exits for this server (the last lines below)"
      : `last ${String(shown.length)} line(s) show no errors`,
    bad ? "the lines name the failure; the rows above name the fix" : null,
    shown,
  );
}

// --- --fix and --ack ---------------------------------------------------------------------------------

/** One repair `--fix` may apply. */
export interface Fix {
  readonly description: string;
  apply(): void;
}

function ownUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** Whether `p` carries an ACL entry giving others access (false when it cannot be read: not ours to touch). */
function hasForeignAcl(p: string, acl: AclAccess): boolean {
  try {
    return foreignAclEntries(p, "path", acl).length > 0;
  } catch {
    return false;
  }
}

/** The ACL repair of one of our own paths: removes every entry that gives others access. */
function aclFix(p: string, what: string, acl: AclAccess): Fix | null {
  if (!hasForeignAcl(p, acl)) return null;
  return {
    description: `remove the ACL entries that give others access to ${p} (chmod -N)`,
    apply: () => {
      stripForeignAcl(p, what, acl);
    },
  };
}

/**
 * The repairs of one directory of ours: created when missing (`create`) through ensureSecureDir —
 * which removes an ACL entry the parent passed down to every directory it made, so the new directory
 * is the 0700 one every later check accepts (Stage C finding doctor-fix-dirs-inherit-acl: a plain
 * mkdir kept the inherited entry and every command then refused the directory --fix had made); an
 * existing one gets its mode back to 0700 and its foreign ACL entries removed. Never a symlink,
 * something that is not a directory, or a directory of another user.
 */
function dirFixes(dir: string, what: string, create: boolean, acl: AclAccess): Fix[] {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    if (!create || insecureAncestors(dir).length > 0) return [];
    return [
      {
        description: `create ${what} ${dir} (0700)`,
        apply: () => {
          ensureSecureDir(dir, { create: true, what, acl });
        },
      },
    ];
  }
  const uid = ownUid();
  if (st.isSymbolicLink() || !st.isDirectory() || (uid !== null && st.uid !== uid)) return [];
  const out: Fix[] = [];
  if ((st.mode & 0o077) !== 0 || (st.mode & 0o700) !== 0o700)
    out.push({
      description: `chmod 700 ${dir}`,
      apply: () => {
        chmodSync(dir, 0o700);
      },
    });
  const a = aclFix(dir, what, acl);
  if (a !== null) out.push(a);
  return out;
}

/** The repairs of one private file of ours: mode 0600, foreign ACL entries removed. */
function fileFixes(file: string, acl: AclAccess): Fix[] {
  try {
    const st = lstatSync(file);
    const uid = ownUid();
    if (!st.isFile() || (uid !== null && st.uid !== uid)) return [];
    const out: Fix[] = [];
    if ((st.mode & 0o077) !== 0 || (st.mode & 0o600) !== 0o600)
      out.push({
        description: `chmod 600 ${file}`,
        apply: () => {
          chmodSync(file, 0o600);
        },
      });
    const a = aclFix(file, "file", acl);
    if (a !== null) out.push(a);
    return out;
  } catch {
    return []; // not there
  }
}

/**
 * The repair of one run directory of ours inside tmp/ or recordings/ that is not private: its whole
 * tree (bounded by MAX_RUN_TREE_ENTRIES) back to directories 0700 and files 0600, every foreign ACL
 * entry removed — never through a symlink, never a path of another user — so `eff uninstall` and
 * `eff prune` recognise it as a run directory this program made (Stage C finding
 * doctor-fix-run-dirs-unrepaired: only the top-level directories were repaired).
 */
function runTreeFix(root: string, acl: AclAccess): Fix | null {
  const uid = ownUid();
  const paths: { p: string; dir: boolean }[] = [];
  const walk = (p: string): void => {
    if (paths.length >= MAX_RUN_TREE_ENTRIES) return;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || (uid !== null && st.uid !== uid)) return;
    if (st.isDirectory()) {
      paths.push({ p, dir: true });
      let names: string[] = [];
      try {
        names = readdirSync(p).sort();
      } catch {
        names = [];
      }
      for (const n of names) walk(path.join(p, n));
    } else if (st.isFile()) paths.push({ p, dir: false });
  };
  walk(root);
  const modeBad = (x: { p: string; dir: boolean }): boolean => {
    try {
      const m = lstatSync(x.p).mode;
      return (m & 0o077) !== 0 || (m & (x.dir ? 0o700 : 0o600)) !== (x.dir ? 0o700 : 0o600);
    } catch {
      return false;
    }
  };
  const stripAll = hasForeignAcl(root, acl);
  const todo = paths.filter((x) => modeBad(x) || (stripAll && hasForeignAcl(x.p, acl)));
  if (todo.length === 0) return null;
  return {
    description: `repair the run directory ${root} (${String(todo.length)} path(s) to 0700/0600${stripAll ? ", ACL entries for others removed" : ""})`,
    apply: () => {
      for (const x of todo) {
        if (modeBad(x)) chmodSync(x.p, x.dir ? 0o700 : 0o600);
        if (stripAll && hasForeignAcl(x.p, acl)) stripForeignAcl(x.p, "run directory", acl);
      }
    },
  };
}

/** Our files inside one of the cache's own directories (only when it is a real directory). */
function ownFilesIn(dir: string, re: RegExp): string[] {
  try {
    if (!lstatSync(dir).isDirectory()) return [];
    return readdirSync(dir)
      .filter((n) => re.test(n))
      .sort()
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

/**
 * The repairs `--fix` would make (never on a symlink or something we do not own): the config and
 * cache dirs (created when missing, through ensureSecureDir), the cache's own directories —
 * `datasets/`, `backups/`, `tmp/`, `recordings/`, which every store open, `eff backup`, `eff refresh`
 * and the fixture tools refuse while group/other bits are set (never created here: what needs one
 * makes it) — and the run directories inside `tmp/` and `recordings/`, whole; our private files: the
 * credential file, the store with its -wal/-shm, the jobs' state and notification log, the tuned
 * parameters and the backups (each written 0600). Each also loses an ACL entry giving others access
 * (rows 4 and 5 refuse one as `insecure_acl`). A tree copied or restored with default modes is
 * repaired whole (Stage C findings doctor-fix-skips-cache-subdirs, doctor-fix-dirs-inherit-acl,
 * doctor-fix-run-dirs-unrepaired).
 */
export function plannedFixes(config: LenientConfig, acl: AclAccess = systemAcl): Fix[] {
  const store = storePath(config.cacheDir);
  const backups = CACHE_DIRS.find((d) => d.name === path.basename(backupDir(config.cacheDir)));
  const out: (Fix | null)[] = [
    ...dirFixes(config.configDir, "config dir", true, acl),
    ...dirFixes(config.cacheDir, "cache dir", true, acl),
    ...CACHE_DIRS.flatMap((d) =>
      dirFixes(path.join(config.cacheDir, d.name), `${d.name}/ dir`, false, acl),
    ),
    ...CACHE_DIRS.filter((d) => d.tree === true).flatMap((d) =>
      ownDirsIn(path.join(config.cacheDir, d.name), d.re).map((p) => runTreeFix(p, acl)),
    ),
    ...fileFixes(config.credentialFile, acl),
    ...fileFixes(path.join(config.configDir, TUNED_PARAMETERS_FILE_NAME), acl),
    ...fileFixes(store, acl),
    ...fileFixes(`${store}-wal`, acl),
    ...fileFixes(`${store}-shm`, acl),
    ...fileFixes(jobStatePath(config.cacheDir), acl),
    ...fileFixes(notificationLogPath(config.cacheDir), acl),
    ...(backups === undefined
      ? []
      : ownFilesIn(backupDir(config.cacheDir), backups.re).flatMap((f) => fileFixes(f, acl))),
  ];
  return out.filter((f): f is Fix => f !== null);
}

// --- the run -------------------------------------------------------------------------------------

/** Runs every row; the store (if opened) is closed before returning. */
export async function runDoctor(io: CliIo, opts: DoctorOptions): Promise<DoctorReport> {
  const rows: DoctorRow[] = [];
  let config: LenientConfig | null = null;
  let log: Logger = makeLogger(io, bootLevel(io.env));
  const secrets = new SecretRegistry();
  try {
    config = loadConfigFromProcess(
      {
        env: io.env,
        home: io.home,
        repoRoot: io.packageRoot,
        nowMs: io.clock.nowMs(),
        xattr: io.xattr,
      },
      { requireLeagueId: false },
    );
    log = makeLogger(io, config.logLevel);
    registerConfigRedaction(log, config);
    if (config.leagueId !== null) secrets.addIdentifier("league", config.leagueId);
    if (config.probeLeagueId !== null) secrets.addIdentifier("league", config.probeLeagueId);
    // certificate verification off: every ESPN request is refused (plan 02 T2; Stage C finding
    // espn-tls-verify-disabled-unguarded) — a configuration finding, worse than a missing id
    const tlsOff = tlsVerificationDisabled(io.env);
    rows.push(
      row(
        0,
        "config",
        "Configuration",
        tlsOff ? "config" : config.leagueId === null ? "warn" : "ok",
        tlsOff
          ? "certificate verification is off (NODE_TLS_REJECT_UNAUTHORIZED=0): no ESPN request is sent"
          : config.leagueId === null
            ? "resolves, but ESPN_LEAGUE_ID is not set"
            : "configuration resolves",
        tlsOff
          ? "unset NODE_TLS_REJECT_UNAUTHORIZED in this shell and in the MCP client's env block (a proxy's CA belongs in NODE_EXTRA_CA_CERTS)"
          : config.leagueId === null
            ? "set ESPN_LEAGUE_ID (env or config.json)"
            : null,
        [...config.warnings],
      ),
    );
  } catch (e) {
    const issues =
      e instanceof ConfigError ? e.issues.map((i) => `${i.key}: ${i.reason}`) : [errorText(e)];
    rows.push(
      row(
        0,
        "config",
        "Configuration",
        "config",
        "the configuration is invalid",
        "fix the named keys (env or <config>/config.json)",
        issues,
      ),
    );
  }

  if (config !== null && opts.fix) {
    const fixes = plannedFixes(config);
    if (fixes.length > 0) {
      let go = opts.yes;
      if (!go) {
        const prompt = createTerminalPrompt({ stdin: io.stdin, out: io.stderr });
        try {
          go =
            (io.stdin as { isTTY?: boolean }).isTTY === true &&
            (await prompt.confirm(
              `Apply ${String(fixes.length)} fix(es): ${fixes.map((f) => f.description).join("; ")}?`,
            ));
        } finally {
          prompt.close();
        }
      }
      for (const f of fixes) {
        if (!go) {
          await writeLine(io.stderr, `eff doctor: not applied (add --yes): ${f.description}`);
          continue;
        }
        try {
          f.apply();
          await writeLine(io.stderr, `eff doctor: fixed: ${f.description}`);
        } catch (e) {
          await writeLine(io.stderr, `eff doctor: could not ${f.description}: ${errorText(e)}`);
        }
      }
    }
  }

  rows.push(checkNode(io.nodeVersion, io.execPath));
  const scans = [
    scanClientConfig("desktop", opts.clientConfig ?? desktopConfigPath(io.home)),
    scanClientConfig("code", codeConfigPath(io.home)),
  ];
  const plugin = scanPlugin(io.home);
  rows.push(await checkLaunchConfig(io, scans, plugin));
  rows.push(checkClientSecrecy(scans));

  let ex: ExistingStore = { kind: "missing" };
  try {
    let credRow: CredentialStateRow | null = null;
    if (config !== null) {
      rows.push(checkConfigDir(io, config));
      ex = openExistingStore(config, io.clock, log, opts.factory);
      rows.push(checkStore(io, config, ex));
      if (ex.kind === "open") {
        try {
          credRow = ex.store.repos.credentialState.get();
        } catch {
          credRow = null;
        }
        if (opts.ack !== undefined) {
          const at = io.clock.nowIso();
          const n = ex.store.repos.leagueSettings.acknowledgeChecks(
            opts.ack as CheckId,
            at,
            "doctor",
            at,
          );
          await writeLine(
            io.stderr,
            `eff doctor: acknowledged ${String(n)} open ${opts.ack} check(s)`,
          );
        }
      }
      const presence = await checkCredentialPresence(io, config, credRow);
      rows.push(presence.row);
      rows.push(...(await checkCredentialRead(io, config, presence.facts)));
    } else {
      for (const [n, id, t] of [
        [4, "config_dir", "Config dir"],
        [5, "store", "Cache dir + store"],
        [6, "credential_store", "Credential store"],
        [7, "credential_read", "Credential readability"],
        [8, "credential_format", "Credential format"],
      ] as const)
        rows.push(row(n, id, t, "skip", "configuration invalid"));
    }
    const store = ex.kind === "open" ? ex.store : null;
    const now = io.clock.nowMs();
    rows.push(checkDrift(store, now));
    rows.push(
      config === null
        ? row(10, "datasets", "Datasets", "skip", "configuration invalid")
        : checkDatasets(config, ex, now),
    );
    rows.push(
      config === null
        ? row(11, "launchd", "launchd jobs", "skip", "configuration invalid")
        : await checkLaunchd(io, config, store),
    );
    rows.push(checkNpmrc(io.packageRoot));
    rows.push(checkWriteFlag(config, credRow, io.env, scans));
    if (!opts.online || config === null) {
      const why = config === null ? "configuration invalid" : "offline (use --online)";
      for (const [n, id, t] of [
        [14, "clock_skew", "Clock skew (online)"],
        [15, "host_probe", "API host / shape probe (online)"],
        [16, "credential_validity", "Credential validity (online)"],
        [17, "league_reachability", "League reachability (online)"],
        [18, "own_team", "Own team (online)"],
        [19, "sources_online", "Sources (online)"],
      ] as const)
        rows.push(row(n, id, t, "skip", why));
    } else {
      rows.push(...(await onlineRows(io, config, store, log)));
    }
    rows.push(await checkSetupPort(io, config));
    rows.push(...checkHealthChecks(store));
    rows.push(checkStaleBuild(io.packageRoot, plugin));
    rows.push(checkClientLog(opts.clientLog ?? defaultClientLog(io.home), secrets));
    rows.push(checkSnapshotIntegrity(store, config));
  } finally {
    if (ex.kind === "open") ex.store.close();
  }
  return {
    version: VERSION,
    node: io.nodeVersion,
    generated_at: io.clock.nowIso(),
    online: opts.online,
    exit_code: exitCodeFor(rows),
    // every row as printed, text and --json: the output redaction, then terminal controls escaped
    // (D-8; verifier V5-4: a path read from a client config or registry is printed by rows 3 and 24
    // too, so D-6's pseudonymizing holds for every row, not row 2 alone)
    rows: rows.map((r) => ({
      ...r,
      message: outputLine(r.message),
      fix: r.fix === null ? null : outputLine(r.fix),
      details: r.details.map(outputLine),
    })),
  };
}

const MARK: Record<RowStatus, string> = {
  ok: " ok ",
  warn: "warn",
  fail: "FAIL",
  config: "CONF",
  credentials: "CRED",
  drift: "DRFT",
  na: " -- ",
  skip: "skip",
};

/** The terminal rendering. */
export function renderDoctor(r: DoctorReport): string[] {
  const out = [
    `eff doctor — espn-fantasy-football-mcp ${r.version}, node ${r.node}${r.online ? " (online)" : ""}`,
  ];
  for (const x of r.rows) {
    out.push(
      `[${MARK[x.status]}] ${x.n === 0 ? "  " : String(x.n).padStart(2)} ${x.title} — ${x.message}`,
    );
    for (const d of x.details) out.push(`           ${d}`);
    if (x.fix !== null && x.status !== "ok") out.push(`           → ${x.fix}`);
  }
  const worst =
    [
      "no failures",
      "failures above",
      "configuration problem",
      "credentials problem",
      "drift detected",
    ][r.exit_code] ?? "failures above";
  out.push(`exit ${String(r.exit_code)}: ${worst}`);
  return out;
}

/** `eff doctor`. */
export async function doctor(io: CliIo, opts: DoctorOptions): Promise<number> {
  const report = await runDoctor(io, opts);
  if (opts.json) await writeLine(io.stdout, JSON.stringify(report, null, 2));
  else for (const l of renderDoctor(report)) await writeLine(io.stdout, l);
  return report.exit_code;
}
