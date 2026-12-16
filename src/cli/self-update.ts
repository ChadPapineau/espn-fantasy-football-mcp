// self-update.ts — `eff self-update [--notify]`: the opt-in job that keeps the runtime clone (the
// checkout Claude Desktop's config and the launchd plists point at) on `main`, hands-off (owner
// decision 2026-12-09, "Both (Recommended)": "~/src updates itself in a safe window with checks and
// rollback"). It changes nothing in ESPN and reads no credential: the only network calls are an
// anonymous `git fetch` of the public repository over https, one keyless GitHub REST read of the
// target commit's workflow runs, and the staged `npm ci` from the registry. New here (no sibling
// counterpart).
//
// The trust root is the canonical repository's `main`: whoever can push a commit there that passes
// its own CI gets that commit built and run as the owner within a day (the build, the smoke and the
// server all run with the owner's rights; the scratch HOME below is hygiene, not a sandbox). The gate
// keeps everyone else out — a fork, a pull request, a branch or a forged fetch — not a push to main.
//
// One run, in order — every external effect goes through the injected `Run` (git, npm, node), fetch
// and clock, so tests never run real git, npm or network:
//   1. Refuse (exit 0, recorded, no notification) unless the package root is the top of a git work
//      tree on branch `main` whose `origin` (as git resolves it, insteadOf included) is the canonical
//      repository over https or ssh, the canonical https URL the fetch uses is not rewritten by an
//      insteadOf rule, certificate verification is on (no NODE_TLS_REJECT_UNAUTHORIZED=0), and no
//      live run holds the lock. A clone left broken by a failed rollback holds every later run until
//      the owner fixes it (the HOLD file says how). An update that was interrupted mid-apply (its
//      APPLYING marker is still there) is rolled back first.
//   2. `git fetch` main from https://github.com/<repo>.git — whatever origin's form — with a scratch
//      HOME and no global or system git configuration, so no credential of the owner's (~/.netrc, a
//      global http.extraHeader or cookie file, a credential helper, an ssh key or agent) goes with
//      it; HEAD == origin/main → up to date, once the swapped-in dist's build stamp agrees with HEAD
//      (a stale stamp holds the job). 3. Fast-forward only: a diverged clone is notified once per
//      target and left alone. Uncommitted or untracked files in the build inputs (src/, the package
//      and npm files, tsconfig) are refused the same way: the staged build lacks them.
//   4. CI gate: for each of ci.yml, docs.yml and secret-scan.yml, the newest push run on main of the
//      target in the canonical repository (its own repository and head repository) must be
//      completed + success (a workflow-level conclusion, so a job that legitimately skips on main —
//      ci.yml's `process (macOS)` — counts as GitHub counts it). Pending, or a GitHub answer that is
//      not usable (rate limit, 5xx, timeout, malformed or oversized JSON) → try again next run.
//      Failed, or missing once the job first saw the target more than CI_MISSING_GRACE_MS ago →
//      notified once. A run of updates that stays pending, unavailable, unfetched or locked for
//      STALL_MS is notified once and turns doctor's row #11 to a warning.
//   5. Stage in a detached worktree under <cache>/self-update/: `npm ci --ignore-scripts`, `npm run
//      build`, smoke (`dist/cli.js version --json`, `help`, and `tests/smoke/run-smoke.mjs` — the
//      stdio smoke in fixture mode — when the tree has it). Failure → nothing in the clone changed.
//      The worktree is always removed.
//   6. Apply, under an O_EXCL APPLYING marker: `git merge --ff-only` (keeps unrelated uncommitted
//      edits; never reset --hard, never stash); the staged node_modules (only when an install input
//      changed: the lockfiles, package.json or .npmrc) and the staged dist, each stamped with the
//      target sha, are copied next to the live
//      ones and swapped in with two renames — no install runs in the live clone, so no registry
//      outage can strand it; dist/chat-plugin is carried over; then the smoke again.
//   7. Any apply failure rolls back with no network: `git reset --keep <old>`, the previous
//      node_modules and dist renamed back (a tree this update added with no predecessor is put
//      aside), smoke; a rollback that fails holds the job and says the fix.
//   8. Success → one notification and the state `eff doctor` reads (row #11).
// Children get a built environment, never the parent's: the local git calls keep the real HOME (the
// owner's global ignore rules) but no credential helper, askpass or ssh agent; the fetch gets the
// isolated one above; npm, node and the smoke get a scratch HOME (wiped at the start of every run,
// so nothing a build left there reaches the next) and no agent. Notifications and logs carry fixed
// vocabulary, step tokens and 7-character shas only (a 40-char hex run would be redacted anyway); a
// child's output is never logged.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsc,
  cpSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type { Clock } from "../domain/clock.js";
import { checkUrl, SELF_UPDATE_HOSTS } from "../http/allowlist.js";
import { DEFAULT_USER_AGENT, REPO_URL, type FetchLike } from "../http/client.js";
import { EXIT } from "./exit.js";
import type { ExecResult } from "./io.js";
import {
  readJobState,
  recordJobIdle,
  recordJobRun,
  stateNumber,
  stateToken,
  updateJobState,
  updateJobStateWith,
  type JobState,
} from "./job-state.js";
import type { Logger } from "./log.js";
import type { Notifier } from "./notify.js";

/** The launchd job's name (src/cli/launchd.ts JOBS) and its job-state run key. */
export const SELF_UPDATE_JOB = "self-update";
/** git (absolute: never resolved through PATH; the Command Line Tools shim on macOS). */
export const GIT = "/usr/bin/git";
/**
 * The configuration every git call carries: no hook and no fsmonitor (nothing the pulled tree ships
 * runs through git), no credential helper (a 401 never reaches the login keychain), an askpass that
 * answers nothing (no prompt, ever) and no submodule recursion (the tree has none; a pulled
 * .gitmodules never makes the job fetch or check out anything else).
 */
export const GIT_CONFIG_ARGS: readonly string[] = Object.freeze([
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "credential.helper=",
  "-c",
  "core.askPass=true",
  "-c",
  "submodule.recurse=false",
  "-c",
  "fetch.recurseSubmodules=false",
]);
/** The branch the runtime clone follows. */
export const SELF_UPDATE_BRANCH = "main";
/** `owner/repo` of the canonical repository (from the public REPO_URL). */
export const CANONICAL_REPO = new URL(REPO_URL).pathname.replace(/^\/+|\/+$/g, "");
/** What the fetch asks, whatever origin's form: the public repository over https, anonymously. */
export const FETCH_URL = `https://github.com/${CANONICAL_REPO}.git`;
/**
 * Added to the fetch's git configuration (on top of GIT_CONFIG_ARGS and the isolated environment of
 * `ChildEnvs.gitNet`): no extra header or cookie file from the clone's own configuration, and
 * certificate verification on whatever it says.
 */
export const FETCH_CONFIG_ARGS: readonly string[] = Object.freeze([
  "-c",
  "http.extraHeader=",
  "-c",
  "http.cookieFile=",
  "-c",
  "http.sslVerify=true",
]);
/** The workflows whose push run on main must be green (paths in .github/workflows). */
export const REQUIRED_WORKFLOWS: readonly string[] = Object.freeze([
  ".github/workflows/ci.yml",
  ".github/workflows/docs.yml",
  ".github/workflows/secret-scan.yml",
]);
/**
 * A required workflow with no run yet is "pending" while the job first saw the target less than
 * this long ago (its own clock, never the commit's dates, which the author chooses).
 */
export const CI_MISSING_GRACE_MS = 6 * 60 * 60 * 1000;
/**
 * How long a streak of runs that end pending, unavailable, unfetched or locked may last before the
 * job notifies once and doctor's row #11 warns: the clone has stopped following main.
 */
export const STALL_MS = 3 * 24 * 60 * 60 * 1000;
/** The outcomes a stall is made of (each a "try again next run"). */
export const STALL_RESULTS: readonly SelfUpdateResult[] = Object.freeze([
  "locked",
  "ci_pending",
  "ci_unavailable",
  "fetch_failed",
]);
/** One GitHub API request's whole budget (headers and body). */
export const CI_TIMEOUT_MS = 20_000;
/** The largest GitHub API page read. */
export const CI_MAX_BYTES = 2 * 1024 * 1024;
/** Most pages of workflow runs read. */
export const CI_MAX_PAGES = 3;
const CI_PER_PAGE = 100;
/** A lock whose owner cannot be read is broken once it is older than this. */
export const LOCK_STALE_MS = 3 * 60 * 60 * 1000;
/** The longest a child may print (per stream) before it is killed. */
export const RUN_MAX_BUFFER = 8 * 1024 * 1024;
/** Child time limits. */
export const TIMEOUTS = Object.freeze({
  git: 60_000,
  fetch: 180_000,
  npmCi: 15 * 60_000,
  build: 10 * 60_000,
  version: 30_000,
  smoke: 10 * 60_000,
});
/** The build inputs whose uncommitted or untracked files refuse an update. */
export const BUILD_INPUTS: readonly string[] = Object.freeze([
  "src",
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  ".npmrc",
  "tsconfig.json",
  "tsconfig.build.json",
]);
/**
 * What decides the installed node_modules tree (npm ci reads a shrinkwrap before the lockfile, and
 * .npmrc can change what it installs): a change to any of them between HEAD and the target swaps
 * the staged node_modules in.
 */
export const INSTALL_INPUTS: readonly string[] = Object.freeze([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "package.json",
  ".npmrc",
]);
/** The stdio smoke (fixture mode, no network), run when the tree has it. */
export const SMOKE_SCRIPT = path.join("tests", "smoke", "run-smoke.mjs");
/** The hold file a failed rollback (or a stale build stamp) leaves in the work dir. */
export const HOLD_FILE = "HOLD";
/** The marker an apply in progress keeps in the work dir (head, target, tag, lock-changed). */
export const APPLYING_FILE = "APPLYING";
/** The build stamp written into a swapped-in dist/ and node_modules/: the sha they were built from. */
export const STAMP_FILE = ".eff-build-sha";
/** The only top-level entries of the old dist/ a swap keeps (the owner's chat-plugin bundle). */
export const DIST_CARRY_OVER: readonly string[] = Object.freeze(["chat-plugin"]);
/** The live trees a swap replaces. */
const SWAPPED = ["dist", "node_modules"] as const;
type Swapped = (typeof SWAPPED)[number];
const LOCK_FILE = "lock";
const SHA_RE = /^[0-9a-f]{40}$/;
const TAG_RE = /^[0-9a-f]{7}-\d{1,10}-\d{1,16}$/;

/** Every outcome of one run (a fixed-vocabulary token: job-state, doctor, tests). */
export type SelfUpdateResult =
  | "updated"
  | "up_to_date"
  | "locked"
  | "held"
  | "not_git"
  | "wrong_branch"
  | "wrong_origin"
  | "tls_unverified"
  | "no_npm"
  | "fetch_failed"
  | "diverged"
  | "local_source_edits"
  | "ci_pending"
  | "ci_unavailable"
  | "ci_failed"
  | "stage_failed"
  | "merge_refused"
  | "rolled_back"
  | "rollback_failed"
  | "dist_mismatch"
  | "error";

/**
 * Runs a program (argument array, never a shell) in `cwd`. Never rejects: failures are results.
 * `net`: this git call talks to GitHub (the fetch, and the insteadOf check of its URL) and gets the
 * isolated network environment, `ChildEnvs.gitNet`.
 */
export type Run = (
  file: string,
  args: readonly string[],
  opts: { readonly cwd: string; readonly timeoutMs: number; readonly net?: boolean },
) => Promise<ExecResult>;

/** The three built environments (never inherited). */
export interface ChildEnvs {
  /**
   * git on the clone, no network: the real HOME (the owner's global ignore rules decide what the
   * dirty check sees), system PATH, no prompt, no askpass, no ssh agent.
   */
  readonly git: Readonly<Record<string, string>>;
  /**
   * git that talks to GitHub: a scratch HOME (no ~/.netrc), no global or system configuration (no
   * credential helper, extra header, cookie file or proxy of the owner's), no ssh agent or askpass.
   */
  readonly gitNet: Readonly<Record<string, string>>;
  /** npm, node, tsc, the smoke: a scratch HOME, node's directory first on PATH, no agent. */
  readonly tools: Readonly<Record<string, string>>;
}

const safeAbs = (v: string | undefined): v is string =>
  typeof v === "string" && path.isAbsolute(v) && /^[\x21-\x7e]{1,1024}$/.test(v);

/**
 * The environments every child gets — built, never inherited: nothing of the parent's environment
 * (no EFF_*, no ESPN_*, no token, no SSH_AUTH_SOCK, no proxy) reaches git, npm or the smoke but a
 * safe TMPDIR. npm keeps the real npm cache (every tarball in it is checked against the lockfile).
 */
export function childEnvs(
  execPath: string,
  home: string,
  scratchHome: string,
  parent: Readonly<Record<string, string | undefined>>,
): ChildEnvs {
  const tmp: Record<string, string> = safeAbs(parent.TMPDIR) ? { TMPDIR: parent.TMPDIR } : {};
  const quiet = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/usr/bin/true",
    SSH_ASKPASS: "/usr/bin/true",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    GIT_CONFIG_NOSYSTEM: "1",
    GCM_INTERACTIVE: "never",
  };
  return {
    git: { ...quiet, HOME: home, ...tmp },
    gitNet: {
      ...quiet,
      HOME: scratchHome,
      XDG_CONFIG_HOME: path.join(scratchHome, ".config"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      ...tmp,
    },
    tools: {
      PATH: [path.dirname(execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      HOME: scratchHome,
      LC_ALL: "C",
      NO_COLOR: "1",
      npm_config_cache: path.join(home, ".npm"),
      npm_config_ignore_scripts: "true",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
      ...tmp,
    },
  };
}

/** The environment one child gets: git's network one only when asked, tools' for every non-git. */
export function envFor(envs: ChildEnvs, file: string, net: boolean): Record<string, string> {
  return file === GIT ? { ...(net ? envs.gitNet : envs.git) } : { ...envs.tools };
}

/** The real `Run`: execFile (no shell), the built environment per program, bounded time and output. */
export function makeRun(envs: ChildEnvs): Run {
  return (file, args, opts) =>
    new Promise((resolve) => {
      const env = envFor(envs, file, opts.net === true);
      execFile(
        file,
        [...args],
        {
          cwd: opts.cwd,
          env,
          shell: false,
          timeout: opts.timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: RUN_MAX_BUFFER,
          encoding: "utf8",
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const code =
            err === null
              ? 0
              : typeof err.code === "number" && err.killed !== true
                ? err.code
                : null;
          resolve({ code, stdout, stderr });
        },
      );
    });
}

/** npm's CLI script inside the running node's install (fnm, nvm, the official .pkg alike). */
export function npmCliFor(execPath: string): string {
  return path.join(
    path.dirname(path.dirname(execPath)),
    "lib",
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
}

/** The scratch HOME npm, node, the smoke and the fetch run with (wiped at the start of every run). */
export function scratchHomeOf(cacheDir: string): string {
  return path.join(workDirOf(cacheDir), "home");
}

/** `<cache>/self-update`. */
export function workDirOf(cacheDir: string): string {
  return path.join(cacheDir, "self-update");
}

/**
 * Whether `url` (as `git remote get-url origin` prints it) is the canonical repository: exactly
 * https://github.com/<repo>[.git][/], ssh://git@github.com/<repo>[.git] or git@github.com:<repo>[.git]
 * (case-insensitive, as GitHub is). Anything else — a lookalike host, a port, embedded credentials,
 * a file path or file:// URL, another owner — is refused.
 */
export function isCanonicalOrigin(url: string): boolean {
  if (typeof url !== "string" || url.length > 512) return false;
  const u = url.toLowerCase();
  const repo = CANONICAL_REPO.toLowerCase();
  const forms = [
    `https://github.com/${repo}`,
    `https://github.com/${repo}.git`,
    `https://github.com/${repo}/`,
    `https://github.com/${repo}.git/`,
    `ssh://git@github.com/${repo}`,
    `ssh://git@github.com/${repo}.git`,
    `git@github.com:${repo}`,
    `git@github.com:${repo}.git`,
  ];
  return forms.includes(u);
}

/** The first 7 hex digits (all a notification or log ever names). */
export function sha7(sha: string): string {
  return /^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 7) : "unknown";
}

// --- the CI gate ------------------------------------------------------------------------------------

/** The CI verdict for one commit. */
export interface CiVerdict {
  readonly state: "green" | "pending" | "failed" | "missing" | "unavailable";
  /** Failed or missing workflows (counts only in notifications). */
  readonly bad: number;
  /** A fixed-vocabulary reason (`http_403`, `timeout`, `malformed`, `ci.yml:failure`…). */
  readonly detail: string;
}

/** The workflow-runs URL of page `page` for `sha` (validated against the self-update allow-list). */
export function ciRunsUrl(sha: string, page: number): string {
  if (!SHA_RE.test(sha)) throw new RangeError("self-update: not a full commit sha");
  const u = new URL(`https://api.github.com/repos/${CANONICAL_REPO}/actions/runs`);
  u.searchParams.set("head_sha", sha);
  u.searchParams.set("event", "push");
  u.searchParams.set("branch", SELF_UPDATE_BRANCH);
  u.searchParams.set("per_page", String(CI_PER_PAGE));
  u.searchParams.set("page", String(page));
  return checkUrl(u.toString(), SELF_UPDATE_HOSTS).toString();
}

type JsonResult = { ok: true; json: unknown } | { ok: false; detail: string };

/**
 * One keyless GET: no cookie, no token, no redirect followed, the body capped while it streams,
 * one timeout over headers and body. Never throws.
 */
export async function getJson(
  fetchFn: FetchLike,
  url: string,
  timeoutMs: number = CI_TIMEOUT_MS,
  maxBytes: number = CI_MAX_BYTES,
): Promise<JsonResult> {
  const ac = new AbortController();
  const timer = setTimeout(() => {
    ac.abort();
  }, timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": DEFAULT_USER_AGENT,
        },
        redirect: "manual",
        credentials: "omit",
        signal: ac.signal,
      });
    } catch {
      return { ok: false, detail: ac.signal.aborted ? "timeout" : "network" };
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, detail: `http_${String(res.status)}` };
    }
    const declared = Number(res.headers.get("content-length") ?? "NaN");
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, detail: "too_large" };
    }
    if (res.body === null) return { ok: false, detail: "malformed" };
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        const value = r.value;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, detail: "too_large" };
        }
        chunks.push(value);
      }
    } catch {
      return { ok: false, detail: ac.signal.aborted ? "timeout" : "network" };
    }
    try {
      return { ok: true, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
    } catch {
      return { ok: false, detail: "malformed" };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** One workflow run as the gate reads it (exported for tests). */
export interface WorkflowRun {
  readonly path: string;
  readonly head_sha: string;
  readonly head_branch: string;
  readonly event: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly repo: string;
  /** `head_repository.full_name`; null when GitHub gives none (such a run never counts). */
  readonly head_repo: string | null;
  /** The run's number in its workflow (newest wins); null when absent (never counts). */
  readonly run_number: number | null;
}

function asRun(x: unknown): WorkflowRun | null {
  if (typeof x !== "object" || x === null) return null;
  const r = x as Record<string, unknown>;
  const repo = (r.repository as Record<string, unknown> | null | undefined)?.full_name;
  const headRepo = (r.head_repository as Record<string, unknown> | null | undefined)?.full_name;
  if (
    typeof r.path !== "string" ||
    typeof r.head_sha !== "string" ||
    typeof r.head_branch !== "string" ||
    typeof r.event !== "string" ||
    typeof r.status !== "string" ||
    !(typeof r.conclusion === "string" || r.conclusion === null) ||
    typeof repo !== "string"
  )
    return null;
  return {
    path: r.path,
    head_sha: r.head_sha,
    head_branch: r.head_branch,
    event: r.event,
    status: r.status,
    conclusion: r.conclusion,
    repo,
    head_repo: typeof headRepo === "string" ? headRepo : null,
    run_number:
      typeof r.run_number === "number" && Number.isSafeInteger(r.run_number) ? r.run_number : null,
  };
}

/**
 * Reduces the runs of `sha` to a verdict (pure; exported for tests). Per required workflow only the
 * newest run counts (the highest run number: GitHub lists one entry per run, carrying its latest
 * attempt, so two entries are two separate push events and an older success never hides a newer
 * failure), and only a push run on main of the canonical repository from the canonical repository,
 * at exactly the workflow's path.
 */
export function ciVerdictOf(runs: readonly WorkflowRun[], sha: string): CiVerdict {
  const failed: string[] = [];
  const missing: string[] = [];
  let pending = 0;
  const canonical = CANONICAL_REPO.toLowerCase();
  for (const wf of REQUIRED_WORKFLOWS) {
    let newest: WorkflowRun | null = null;
    for (const r of runs) {
      if (
        r.head_sha !== sha ||
        r.event !== "push" ||
        r.head_branch !== SELF_UPDATE_BRANCH ||
        r.repo.toLowerCase() !== canonical ||
        r.head_repo?.toLowerCase() !== canonical ||
        r.path !== wf ||
        r.run_number === null
      )
        continue;
      if (newest === null || r.run_number > (newest.run_number ?? 0)) newest = r;
    }
    const name = path.basename(wf);
    if (newest === null) missing.push(`${name}:missing`);
    else if (newest.status !== "completed") pending++;
    else if (newest.conclusion !== "success") {
      const c = newest.conclusion ?? "none";
      failed.push(`${name}:${/^[a-z_]{1,20}$/.test(c) ? c : "other"}`);
    }
  }
  if (failed.length > 0)
    return {
      state: "failed",
      bad: failed.length + missing.length,
      detail: [...failed, ...missing].join(","),
    };
  if (missing.length > 0)
    return { state: "missing", bad: missing.length, detail: missing.join(",") };
  if (pending > 0) return { state: "pending", bad: 0, detail: `${String(pending)}_pending` };
  return { state: "green", bad: 0, detail: "green" };
}

/** Reads the target's workflow runs from GitHub (paginated, bounded) and judges them. */
export async function checkCi(
  fetchFn: FetchLike,
  sha: string,
  timeoutMs: number = CI_TIMEOUT_MS,
): Promise<CiVerdict> {
  const runs: WorkflowRun[] = [];
  for (let page = 1; page <= CI_MAX_PAGES; page++) {
    const r = await getJson(fetchFn, ciRunsUrl(sha, page), timeoutMs);
    if (!r.ok) return { state: "unavailable", bad: 0, detail: r.detail };
    const body = r.json as { total_count?: unknown; workflow_runs?: unknown } | null;
    if (
      typeof body !== "object" ||
      body === null ||
      !Array.isArray(body.workflow_runs) ||
      typeof body.total_count !== "number"
    )
      return { state: "unavailable", bad: 0, detail: "malformed" };
    const items = body.workflow_runs as unknown[];
    for (const x of items) {
      const run = asRun(x);
      if (run === null) return { state: "unavailable", bad: 0, detail: "malformed" };
      runs.push(run);
    }
    if (items.length < CI_PER_PAGE || runs.length >= body.total_count) break;
  }
  return ciVerdictOf(runs, sha);
}

// --- the swaps --------------------------------------------------------------------------------------

/** `<root>/.eff-<name>-<kind>-<tag>`: a swap's sibling (same filesystem, so renames are atomic). */
export function siblingOf(root: string, name: Swapped, kind: string, tag: string): string {
  return path.join(root, `.eff-${name}-${kind}-${tag}`);
}

/** The build stamp of `<root>/<name>` (the sha it was built from), or null. */
export function readStamp(dir: string): string | null {
  try {
    const s = readFileSync(path.join(dir, STAMP_FILE), "utf8").trim();
    return SHA_RE.test(s) ? s : null;
  } catch {
    return null;
  }
}

/**
 * Puts `staged` in place of `<root>/<name>`: copied to a sibling first, the `carry` entries of the
 * old tree copied in (dist/chat-plugin only), stamped with `sha`, then two renames — live → prev,
 * next → live — so a reader sees the old tree or the new one, apart from the instant between the
 * renames. Returns the previous tree's path (null when there was none). On a failure nothing is
 * left half-swapped.
 */
export function swapDir(
  root: string,
  name: Swapped,
  staged: string,
  tag: string,
  sha: string,
  carry: readonly string[] = [],
): string | null {
  const live = path.join(root, name);
  const next = siblingOf(root, name, "next", tag);
  const prev = siblingOf(root, name, "prev", tag);
  rmSync(next, { recursive: true, force: true });
  try {
    cpSync(staged, next, { recursive: true, verbatimSymlinks: true });
    const hadLive = existsSync(live);
    for (const entry of carry) {
      const from = path.join(live, entry);
      if (hadLive && existsSync(from) && !existsSync(path.join(next, entry)))
        cpSync(from, path.join(next, entry), { recursive: true, verbatimSymlinks: true });
    }
    writeFileSync(path.join(next, STAMP_FILE), `${sha}\n`, { mode: 0o644 });
    if (hadLive) renameSync(live, prev);
    try {
      renameSync(next, live);
    } catch (e) {
      if (hadLive) renameSync(prev, live);
      throw e;
    }
    return hadLive ? prev : null;
  } finally {
    rmSync(next, { recursive: true, force: true });
  }
}

/**
 * Undoes a swap of `<root>/<name>` (rollback, or recovery after an interrupted run): the previous
 * tree renamed back when it is there; with none, a tree stamped `target` (one this update put in
 * place of nothing) is put aside, so no new build is left next to the old source.
 */
export function restoreDir(root: string, name: Swapped, tag: string, target: string): void {
  const live = path.join(root, name);
  const prev = siblingOf(root, name, "prev", tag);
  const failed = siblingOf(root, name, "failed", tag);
  if (existsSync(prev)) {
    if (existsSync(live)) renameSync(live, failed);
    renameSync(prev, live);
  } else if (existsSync(live) && readStamp(live) === target) renameSync(live, failed);
  rmSync(failed, { recursive: true, force: true });
}

/** Removes swap debris a crashed run left (never a live tree; a prev kept when its live tree is gone). */
export function cleanSwapDebris(root: string): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of SWAPPED) {
    const hasLive = existsSync(path.join(root, name));
    for (const n of names) {
      if (!n.startsWith(`.eff-${name}-`)) continue;
      if (n.startsWith(`.eff-${name}-prev-`) && !hasLive) continue;
      rmSync(path.join(root, n), { recursive: true, force: true });
    }
  }
}

/** Whether the swapped-in dist's stamp disagrees with HEAD (a stamp older than dist/cli.js is the
 *  owner's own rebuild and is ignored; no stamp → nothing to check; no dist/cli.js → broken). */
export function distStampMismatch(root: string, head: string): boolean {
  const dist = path.join(root, "dist");
  if (!existsSync(dist)) return false;
  let entry;
  try {
    entry = statSync(path.join(dist, "cli.js"));
  } catch {
    return true;
  }
  let stamp;
  try {
    stamp = statSync(path.join(dist, STAMP_FILE));
  } catch {
    return false;
  }
  if (entry.mtimeMs > stamp.mtimeMs + 1000) return false;
  return readStamp(dist) !== head;
}

// --- the lock ---------------------------------------------------------------------------------------

/** Whether a process is alive (EPERM: alive, not ours). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readPid(file: string): number | null {
  const n = Number.parseInt(readFileSync(file, "utf8").slice(0, 32).trim(), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Takes `<work>/lock` (O_EXCL, 0600, our pid). A held lock is broken only when its owner is dead
 * (or, unreadable, older than LOCK_STALE_MS) — by renaming it to a unique name first, then checking
 * the renamed file is still the dead owner's (a live lock taken by mistake is linked back). The
 * release removes the file only while it is still ours (same inode, same pid). null when held.
 */
export function acquireLock(
  workDir: string,
  pid: number,
  isAlive: (pid: number) => boolean = pidAlive,
): (() => void) | null {
  const file = path.join(workDir, LOCK_FILE);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
      let ino: number;
      try {
        writeSync(fd, `${String(pid)}\n`);
        ino = fstatSync(fd).ino;
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if (lstatSync(file).ino === ino && readPid(file) === pid) rmSync(file, { force: true });
        } catch {
          // gone or unreadable: not ours to remove
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      let owner: number | null;
      let mtimeMs: number;
      try {
        owner = readPid(file);
        mtimeMs = lstatSync(file).mtimeMs;
      } catch {
        continue; // released in between: try again
      }
      const dead = owner !== null ? !isAlive(owner) : Date.now() - mtimeMs > LOCK_STALE_MS;
      if (!dead) return null;
      const aside = `${file}.stale-${randomBytes(6).toString("hex")}`;
      try {
        renameSync(file, aside);
      } catch {
        continue; // another run broke it first
      }
      let took: number | null = null;
      try {
        took = readPid(aside);
      } catch {
        took = null;
      }
      if (took !== owner) {
        // a live run's fresh lock was renamed: give it back (link fails if a new lock exists)
        try {
          linkSync(aside, file);
        } catch {
          // a newer lock is in place: leave it
        }
        rmSync(aside, { force: true });
        return null;
      }
      rmSync(aside, { force: true });
    }
  }
  return null;
}

// --- the apply marker -------------------------------------------------------------------------------

/** What an apply in progress records. */
export interface ApplyMarker {
  readonly head: string;
  readonly target: string;
  readonly tag: string;
}

/** Writes `<work>/APPLYING` (O_EXCL, 0600). Throws if one exists. */
export function writeApplyMarker(workDir: string, m: ApplyMarker): void {
  const fd = openSync(
    path.join(workDir, APPLYING_FILE),
    fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, `${m.head} ${m.target} ${m.tag}\n`);
  } finally {
    closeSync(fd);
  }
}

/** Reads `<work>/APPLYING`: null when absent, "malformed" when it cannot be trusted. */
export function readApplyMarker(workDir: string): ApplyMarker | "malformed" | null {
  const file = path.join(workDir, APPLYING_FILE);
  if (!existsSync(file)) return null;
  try {
    const [head, target, tag, ...rest] = readFileSync(file, "utf8").slice(0, 256).trim().split(" ");
    if (
      rest.length > 0 ||
      head === undefined ||
      !SHA_RE.test(head) ||
      target === undefined ||
      !SHA_RE.test(target) ||
      tag === undefined ||
      !TAG_RE.test(tag)
    )
      return "malformed";
    return { head, target, tag };
  } catch {
    return "malformed";
  }
}

// --- one run ----------------------------------------------------------------------------------------

/** Everything one run touches (tests inject all of it). */
export interface SelfUpdateDeps {
  /** The runtime clone (the package root `dist/cli.js` lives under). */
  readonly root: string;
  /** The cache dir (job-state; the work dir is `<cache>/self-update`). */
  readonly cacheDir: string;
  readonly home: string;
  /** The running node (npm is found inside its install; the smoke runs with it). */
  readonly execPath: string;
  readonly pid: number;
  readonly run: Run;
  readonly fetch: FetchLike;
  readonly clock: Clock;
  readonly log: Pick<Logger, "info" | "warn" | "error">;
  /** null: no notification (a hand-typed run without --notify). */
  readonly notifier: Notifier | null;
  /** One stdout line. */
  readonly out: (line: string) => Promise<void>;
  /** The GitHub request budget (tests shorten it). */
  readonly ciTimeoutMs?: number;
  /** Whether a lock owner is alive (tests inject it). */
  readonly isAlive?: (pid: number) => boolean;
  /**
   * Whether certificate verification is off in this process (NODE_TLS_REJECT_UNAUTHORIZED=0, which
   * Node's fetch honours): the run refuses, since an impostor could then answer for GitHub's CI
   * status. main.ts reads it from the environment; launchd's plists never carry it.
   */
  readonly tlsUnverified?: boolean;
}

/** What one run ended with. */
export interface SelfUpdateOutcome {
  readonly result: SelfUpdateResult;
  readonly code: number;
}

/** `~/…` for a path under home (what a printed fix shows). */
function tilde(p: string, home: string): string {
  return p === home || p.startsWith(`${home}${path.sep}`) ? `~${p.slice(home.length)}` : p;
}

/**
 * A path as one POSIX shell word, for a fix the owner pastes into a terminal: `~/…` under home (the
 * tilde left unquoted so the shell expands it), the rest single-quoted when it holds anything but
 * plain path characters.
 */
export function shellPath(p: string, home: string): string {
  const plain = /^[A-Za-z0-9._/+-]+$/;
  const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  if (p === home) return "~";
  if (p.startsWith(`${home}${path.sep}`)) {
    const rest = p.slice(home.length + 1);
    return `~/${plain.test(rest) ? rest : q(rest)}`;
  }
  return plain.test(p) ? p : q(p);
}

/** The manual fix a held job prints. */
export function manualFix(root: string, home: string, old: string): string {
  return `cd ${shellPath(root, home)} && git reset --keep ${sha7(old)} && npm ci --ignore-scripts && npm run build`;
}

/** Empties the scratch HOME: nothing a build or a smoke left there reaches the next run. */
function resetScratchHome(cacheDir: string): void {
  const scratch = scratchHomeOf(cacheDir);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
}

/** Runs one self-update. Never throws. */
export async function runSelfUpdate(d: SelfUpdateDeps): Promise<SelfUpdateOutcome> {
  const work = workDirOf(d.cacheDir);
  try {
    mkdirSync(work, { recursive: true, mode: 0o700 });
  } catch {
    return finish(d, "error", EXIT.error, {});
  }
  const hold = path.join(work, HOLD_FILE);
  if (existsSync(hold)) {
    await say(
      d,
      `${PREFIX} held — the runtime clone needs a manual fix (see ${tilde(hold, d.home)}); delete that file once fixed`,
    );
    return finish(d, "held", EXIT.error, {});
  }
  const release = acquireLock(work, d.pid, d.isAlive);
  if (release === null) {
    await say(d, `${PREFIX} another run holds the lock — nothing to do`);
    await noteStall(d, "locked", "");
    return finish(d, "locked", EXIT.ok, {});
  }
  try {
    resetScratchHome(d.cacheDir);
    return await locked(d, work, hold);
  } catch (e) {
    try {
      d.log.error("self_update.unexpected", { error: e instanceof Error ? e.name : "error" });
    } catch {
      // never throws
    }
    return finish(d, "error", EXIT.error, {});
  } finally {
    release();
  }
}

/** A stdout line that never throws. */
async function say(d: SelfUpdateDeps, text: string): Promise<void> {
  try {
    await d.out(text);
  } catch {
    // the outcome is recorded either way
  }
}

/** Records the outcome and returns it. Never throws: a lost record never changes the outcome. */
function finish(
  d: SelfUpdateDeps,
  result: SelfUpdateResult,
  code: number,
  shas: { readonly head?: string; readonly target?: string },
): SelfUpdateOutcome {
  try {
    const now = d.clock.nowMs();
    const stalling = STALL_RESULTS.includes(result);
    updateJobStateWith(d.cacheDir, (s) => ({
      "selfupdate.result": result,
      "selfupdate.at": now,
      "selfupdate.head": shas.head === undefined ? null : sha7(shas.head),
      "selfupdate.target": shas.target === undefined ? null : sha7(shas.target),
      // when the current run of retry outcomes began (cleared by any other outcome)
      "selfupdate.stalled_since": stalling
        ? (stateNumber(s, "selfupdate.stalled_since") ?? now)
        : null,
      ...(result === "updated" ? { "selfupdate.updated_at": now } : {}),
    }));
    if (result === "updated" || result === "up_to_date")
      recordJobRun(d.cacheDir, SELF_UPDATE_JOB, now, { ok: true });
    else if (result === "locked" || result === "ci_pending" || result === "ci_unavailable")
      recordJobIdle(d.cacheDir, SELF_UPDATE_JOB, now);
    else recordJobRun(d.cacheDir, SELF_UPDATE_JOB, now, { ok: false, error: result });
    d.log.info("self_update.done", {
      result,
      code,
      ...(shas.head === undefined ? {} : { head: sha7(shas.head) }),
      ...(shas.target === undefined ? {} : { target: sha7(shas.target) }),
    });
  } catch {
    // the outcome stands
  }
  return { result, code };
}

/** Notifies once per (kind, target). */
async function notifyOnce(
  d: SelfUpdateDeps,
  kind: string,
  target: string,
  text: string,
  level: "info" | "alarm",
): Promise<void> {
  if (d.notifier === null) return;
  const key = `${kind}.${sha7(target)}`;
  if (stateToken(readJobState(d.cacheDir), "selfupdate.notified") === key) return;
  await d.notifier[level](text);
  updateJobState(d.cacheDir, { "selfupdate.notified": key });
}

/**
 * Says so, and notifies once per target, when the runs since `selfupdate.stalled_since` have all
 * ended in a retry outcome for STALL_MS or more (the clone has stopped following main and nothing
 * else would say it: those outcomes are quiet). Never throws.
 */
async function noteStall(
  d: SelfUpdateDeps,
  result: SelfUpdateResult,
  target: string,
): Promise<void> {
  try {
    const since = stateNumber(readJobState(d.cacheDir), "selfupdate.stalled_since");
    const now = d.clock.nowMs();
    if (since === null || now - since < STALL_MS) return;
    const days = String(Math.floor((now - since) / 86_400_000));
    await say(d, `${PREFIX} the clone has not followed ${SELF_UPDATE_BRANCH} for ${days} days`);
    await notifyOnce(
      d,
      "stalled",
      target,
      `${PREFIX} the runtime clone has not updated for ${days} days (last: ${result}); see \`eff doctor\``,
      "alarm",
    );
  } catch {
    // the outcome stands
  }
}

/**
 * When this job first saw `target` as main's head, by its own clock (recorded at first sight), so
 * the missing-run grace never rests on a date the commit's author chose.
 */
function firstSeenAt(d: SelfUpdateDeps, target: string): number {
  const now = d.clock.nowMs();
  let at = now;
  updateJobStateWith(d.cacheDir, (s) => {
    const seenAt = stateNumber(s, "selfupdate.seen_at");
    if (stateToken(s, "selfupdate.seen") === sha7(target) && seenAt !== null && seenAt <= now) {
      at = seenAt;
      return {};
    }
    return { "selfupdate.seen": sha7(target), "selfupdate.seen_at": now };
  });
  return at;
}

const PREFIX = "eff self-update:";

async function locked(d: SelfUpdateDeps, work: string, hold: string): Promise<SelfUpdateOutcome> {
  const git = (
    args: readonly string[],
    timeoutMs: number = TIMEOUTS.git,
    net = false,
  ): Promise<ExecResult> =>
    d.run(GIT, ["-C", d.root, ...GIT_CONFIG_ARGS, ...args], { cwd: d.root, timeoutMs, net });
  const line = (s: string): string => s.replace(/\r?\n$/, "");
  const headNow = async (): Promise<string> =>
    line((await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).stdout);
  const marker = path.join(work, APPLYING_FILE);
  const dropMarker = (): void => {
    rmSync(marker, { force: true });
  };

  // 1. the clone itself (and a process that verifies certificates)
  if (d.tlsUnverified === true) {
    await say(
      d,
      `${PREFIX} refused — NODE_TLS_REJECT_UNAUTHORIZED=0 turns certificate verification off for this process; unset it`,
    );
    return finish(d, "tls_unverified", EXIT.ok, {});
  }
  const inside = await git(["rev-parse", "--is-inside-work-tree"]);
  const top = await git(["rev-parse", "--show-toplevel"]);
  let rootReal: string;
  try {
    rootReal = realpathSync(d.root);
  } catch {
    rootReal = d.root;
  }
  if (
    inside.code !== 0 ||
    line(inside.stdout) !== "true" ||
    top.code !== 0 ||
    line(top.stdout) !== rootReal
  ) {
    await say(d, `${PREFIX} refused — the package root is not the top of a git work tree`);
    return finish(d, "not_git", EXIT.ok, {});
  }
  const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch.code !== 0 || line(branch.stdout) !== SELF_UPDATE_BRANCH) {
    await say(d, `${PREFIX} refused — the clone is not on branch ${SELF_UPDATE_BRANCH}`);
    return finish(d, "wrong_branch", EXIT.ok, {});
  }
  const origin = await git(["remote", "get-url", "origin"]);
  const originUrl = line(origin.stdout);
  if (origin.code !== 0 || !isCanonicalOrigin(originUrl)) {
    await say(d, `${PREFIX} refused — origin is not the canonical repository (${REPO_URL})`);
    return finish(d, "wrong_origin", EXIT.ok, {});
  }
  // the fetch names its URL itself; an insteadOf rule in the clone's own configuration (the only
  // configuration the fetch reads) must not send it anywhere else
  const fetchUrl = await git(["ls-remote", "--get-url", FETCH_URL], TIMEOUTS.git, true);
  if (fetchUrl.code !== 0 || line(fetchUrl.stdout) !== FETCH_URL) {
    await say(
      d,
      `${PREFIX} refused — a url.<base>.insteadOf rule in the clone's git configuration rewrites ${FETCH_URL}`,
    );
    return finish(d, "wrong_origin", EXIT.ok, {});
  }
  const npmCli = npmCliFor(d.execPath);
  if (!path.isAbsolute(d.execPath) || !existsSync(npmCli)) {
    await say(d, `${PREFIX} refused — npm was not found next to the running node`);
    return finish(d, "no_npm", EXIT.ok, {});
  }
  const npm = (cwd: string, args: readonly string[], timeoutMs: number): Promise<ExecResult> =>
    d.run(d.execPath, [npmCli, ...args], { cwd, timeoutMs });
  const smoke = async (dir: string): Promise<boolean> => {
    const entry = path.join(dir, "dist", "cli.js");
    const v = await d.run(d.execPath, [entry, "version", "--json"], {
      cwd: dir,
      timeoutMs: TIMEOUTS.version,
    });
    let version: unknown = null;
    try {
      version = (JSON.parse(v.stdout) as { version?: unknown }).version;
    } catch {
      version = null;
    }
    if (v.code !== 0 || typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version))
      return false;
    const h = await d.run(d.execPath, [entry, "help"], { cwd: dir, timeoutMs: TIMEOUTS.version });
    if (h.code !== 0) return false;
    const script = path.join(dir, SMOKE_SCRIPT);
    if (!existsSync(script)) return true;
    const s = await d.run(d.execPath, [script], { cwd: dir, timeoutMs: TIMEOUTS.smoke });
    return s.code === 0;
  };
  /** Rolls back to `old` with no network; the failed step, or null when the clone is back. */
  const rollback = async (m: ApplyMarker): Promise<string | null> => {
    const now = await headNow();
    if (now !== m.head && (await git(["reset", "--keep", m.head])).code !== 0) return "reset";
    for (const name of ["node_modules", "dist"] as const) {
      try {
        restoreDir(d.root, name, m.tag, m.target);
      } catch {
        return `${name}_restore`;
      }
    }
    if (existsSync(path.join(d.root, "dist", "cli.js")) && !(await smoke(d.root))) return "smoke";
    return null;
  };
  /** Holds the job: the HOLD file with the fix, a stdout line and one alarm (never deduplicated). */
  const holdJob = async (why: string, head: string, alarm: string): Promise<void> => {
    const fix = manualFix(d.root, d.home, head);
    try {
      writeFileSync(hold, `${why}\nFix, in a terminal:\n  ${fix}\nthen delete this file.\n`, {
        mode: 0o600,
      });
    } catch {
      // the alarm below still says it
    }
    dropMarker();
    await say(d, `${PREFIX} ${why}. Fix: ${fix}`);
    if (d.notifier !== null) await d.notifier.alarm(alarm);
  };

  // an interrupted apply is rolled back before anything else
  const pending = readApplyMarker(work);
  if (pending !== null) {
    if (pending === "malformed") {
      const now = await headNow();
      await holdJob(
        "an interrupted update left an unreadable APPLYING marker",
        now,
        `${PREFIX} an interrupted update needs a manual check of the runtime clone (see \`eff doctor\`)`,
      );
      return finish(d, "rollback_failed", EXIT.error, { head: now });
    }
    const rbAt = await rollback(pending);
    if (rbAt === null) {
      dropMarker();
      cleanSwapDebris(d.root);
      await say(
        d,
        `${PREFIX} an interrupted update to ${sha7(pending.target)} was rolled back to ${sha7(pending.head)}`,
      );
      if (d.notifier !== null)
        await d.notifier.alarm(
          `${PREFIX} interrupted update to ${sha7(pending.target)} rolled back to ${sha7(pending.head)}`,
        );
      return finish(d, "rolled_back", EXIT.error, pending);
    }
    await holdJob(
      `an interrupted update to ${sha7(pending.target)} could not be rolled back (failed at ${rbAt})`,
      pending.head,
      `${PREFIX} ROLLBACK FAILED at ${rbAt}; in the runtime clone run: git reset --keep ${sha7(pending.head)} && npm ci --ignore-scripts && npm run build`,
    );
    return finish(d, "rollback_failed", EXIT.error, pending);
  }

  // 2. fetch: anonymous https, the isolated environment, no header or cookie from the clone's config
  const fetched = await git(
    [
      ...FETCH_CONFIG_ARGS,
      "fetch",
      "--quiet",
      "--no-tags",
      FETCH_URL,
      `+refs/heads/${SELF_UPDATE_BRANCH}:refs/remotes/origin/${SELF_UPDATE_BRANCH}`,
    ],
    TIMEOUTS.fetch,
    true,
  );
  const head = await headNow();
  if (!SHA_RE.test(head)) return finish(d, "error", EXIT.error, {});
  if (fetched.code !== 0) {
    await say(
      d,
      `${PREFIX} git fetch failed (exit ${String(fetched.code ?? "killed")}) — will retry next run`,
    );
    await noteStall(d, "fetch_failed", head);
    return finish(d, "fetch_failed", EXIT.error, { head });
  }
  const targetR = await git([
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/remotes/origin/${SELF_UPDATE_BRANCH}^{commit}`,
  ]);
  const target = line(targetR.stdout);
  if (targetR.code !== 0 || !SHA_RE.test(target)) return finish(d, "error", EXIT.error, { head });
  const shas = { head, target };
  if (head === target) {
    if (distStampMismatch(d.root, head)) {
      await holdJob(
        `dist/ was built from another commit than HEAD ${sha7(head)}`,
        head,
        `${PREFIX} dist/ does not match HEAD ${sha7(head)}; in the runtime clone run: npm ci --ignore-scripts && npm run build`,
      );
      return finish(d, "dist_mismatch", EXIT.error, shas);
    }
    await say(d, `${PREFIX} up to date at ${sha7(head)}`);
    return finish(d, "up_to_date", EXIT.ok, shas);
  }

  // 3. fast-forward only; no uncommitted or untracked build inputs
  const anc = await git(["merge-base", "--is-ancestor", head, target]);
  if (anc.code === 1) {
    await say(
      d,
      `${PREFIX} the clone has diverged from ${SELF_UPDATE_BRANCH} (HEAD ${sha7(head)}, ${SELF_UPDATE_BRANCH} ${sha7(target)}) — not updated`,
    );
    await notifyOnce(
      d,
      "diverged",
      target,
      `${PREFIX} runtime clone diverged from main (HEAD ${sha7(head)}, main ${sha7(target)}); not updated`,
      "alarm",
    );
    return finish(d, "diverged", EXIT.ok, shas);
  }
  if (anc.code !== 0) return finish(d, "error", EXIT.error, shas);
  const dirty = await git([
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--",
    ...BUILD_INPUTS,
  ]);
  if (dirty.code !== 0 || dirty.stdout.trim() !== "") {
    await say(
      d,
      `${PREFIX} uncommitted or untracked files in the build inputs (${BUILD_INPUTS.join(", ")}) — ${sha7(target)} not applied`,
    );
    await notifyOnce(
      d,
      "local_source_edits",
      target,
      `${PREFIX} local source edits in the runtime clone; ${sha7(target)} not applied`,
      "alarm",
    );
    return finish(d, "local_source_edits", EXIT.ok, shas);
  }

  // 4. CI
  const seenAt = firstSeenAt(d, target);
  const ci = await checkCi(d.fetch, target, d.ciTimeoutMs);
  let ciState = ci.state;
  if (ciState === "missing" && d.clock.nowMs() - seenAt < CI_MISSING_GRACE_MS) ciState = "pending";
  if (ciState === "pending") {
    await say(d, `${PREFIX} CI for ${sha7(target)} is not finished — will retry next run`);
    await noteStall(d, "ci_pending", target);
    return finish(d, "ci_pending", EXIT.ok, shas);
  }
  if (ciState === "unavailable") {
    await say(
      d,
      `${PREFIX} GitHub's CI status is unavailable (${ci.detail}) — will retry next run`,
    );
    await noteStall(d, "ci_unavailable", target);
    return finish(d, "ci_unavailable", EXIT.ok, shas);
  }
  if (ciState !== "green") {
    await say(d, `${PREFIX} CI is not green for ${sha7(target)} (${ci.detail}) — not updated`);
    await notifyOnce(
      d,
      "ci_failed",
      target,
      `${PREFIX} CI not green for ${sha7(target)} (${String(ci.bad)} workflow(s) failed or missing); not updated`,
      "alarm",
    );
    return finish(d, "ci_failed", EXIT.ok, shas);
  }

  // 5. stage
  const tag = `${sha7(target)}-${String(d.pid)}-${String(d.clock.nowMs())}`;
  const wt = path.join(work, `stage-${tag}`);
  for (const n of readdirSync(work))
    if (n.startsWith("stage-")) rmSync(path.join(work, n), { recursive: true, force: true });
  await git(["worktree", "prune"]);
  cleanSwapDebris(d.root);
  try {
    const stageFail = async (step: string): Promise<SelfUpdateOutcome> => {
      await say(
        d,
        `${PREFIX} staging ${sha7(target)} failed at ${step} — nothing in the clone changed`,
      );
      await notifyOnce(
        d,
        `stage_${step}`,
        target,
        `${PREFIX} ${sha7(target)} failed staging at ${step}; nothing changed`,
        "alarm",
      );
      return finish(d, "stage_failed", EXIT.error, shas);
    };
    const added = await git(["worktree", "add", "--detach", "--quiet", wt, target]);
    if (added.code !== 0) return await stageFail("worktree");
    const ci1 = await npm(
      wt,
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"],
      TIMEOUTS.npmCi,
    );
    if (ci1.code !== 0 || !existsSync(path.join(wt, "node_modules")))
      return await stageFail("npm_ci");
    if ((await npm(wt, ["run", "build", "--ignore-scripts"], TIMEOUTS.build)).code !== 0)
      return await stageFail("build");
    if (!existsSync(path.join(wt, "dist", "cli.js")) || !(await smoke(wt)))
      return await stageFail("smoke");

    // 6. apply, under the marker
    const installDiff = await git([
      "diff",
      "--quiet",
      "--no-ext-diff",
      "--no-textconv",
      head,
      target,
      "--",
      ...INSTALL_INPUTS,
    ]);
    const installChanged = installDiff.code !== 0;
    const m: ApplyMarker = { head, target, tag };
    try {
      writeApplyMarker(work, m);
    } catch {
      return await stageFail("marker");
    }
    const merged = await git(["merge", "--ff-only", "--quiet", target]);
    if (merged.code !== 0 && (await headNow()) === head) {
      dropMarker();
      await say(
        d,
        `${PREFIX} git refused the fast-forward (local edits conflict with ${sha7(target)}) — nothing changed`,
      );
      await notifyOnce(
        d,
        "merge_refused",
        target,
        `${PREFIX} local edits conflict with ${sha7(target)}; nothing changed`,
        "alarm",
      );
      return finish(d, "merge_refused", EXIT.error, shas);
    }
    let failedAt: string | null = merged.code !== 0 ? "merge" : null;
    if (failedAt === null && installChanged) {
      try {
        swapDir(d.root, "node_modules", path.join(wt, "node_modules"), tag, target);
      } catch {
        failedAt = "node_modules_swap";
      }
    }
    if (failedAt === null) {
      try {
        swapDir(d.root, "dist", path.join(wt, "dist"), tag, target, DIST_CARRY_OVER);
      } catch {
        failedAt = "dist_swap";
      }
    }
    if (failedAt === null && !(await smoke(d.root))) failedAt = "smoke";
    if (failedAt === null) {
      // the marker goes first: a crash after it leaves only debris, never a rollback of a good update
      dropMarker();
      cleanSwapDebris(d.root);
      await say(
        d,
        `${PREFIX} updated ${sha7(head)} → ${sha7(target)}; restart Claude Desktop to load new tools and Skills`,
      );
      await notifyOnce(
        d,
        "updated",
        target,
        `${PREFIX} updated ${sha7(head)}→${sha7(target)}; restart Claude Desktop to load new tools and Skills`,
        "info",
      );
      return finish(d, "updated", EXIT.ok, { head: target, target });
    }

    // 7. roll back (renames and git only: no network)
    const rbAt = await rollback(m);
    if (rbAt === null) {
      dropMarker();
      cleanSwapDebris(d.root);
      await say(d, `${PREFIX} ${sha7(target)} failed at ${failedAt}; rolled back to ${sha7(head)}`);
      await notifyOnce(
        d,
        `rolled_back_${failedAt}`,
        target,
        `${PREFIX} ${sha7(target)} failed at ${failedAt}; rolled back to ${sha7(head)}`,
        "alarm",
      );
      return finish(d, "rolled_back", EXIT.error, shas);
    }
    const now = await headNow();
    await holdJob(
      `self-update rolled back ${sha7(target)} (failed at ${failedAt}) and the rollback failed at ${rbAt}`,
      head,
      `${PREFIX} ROLLBACK FAILED at ${rbAt}; in the runtime clone run: git reset --keep ${sha7(head)} && npm ci --ignore-scripts && npm run build`,
    );
    return finish(d, "rollback_failed", EXIT.error, { head: now, target });
  } finally {
    await git(["worktree", "remove", "--force", wt]);
    rmSync(wt, { recursive: true, force: true });
    await git(["worktree", "prune"]);
  }
}

// --- doctor -----------------------------------------------------------------------------------------

/** The doctor #11 view of the last self-update (null when none ever ran). */
export function selfUpdateDoctorLine(
  state: JobState,
): { readonly status: "ok" | "warn" | "fail"; readonly line: string } | null {
  const result = stateToken(state, "selfupdate.result");
  const at = stateNumber(state, "selfupdate.at");
  if (result === null || at === null) return null;
  const when = new Date(at).toISOString();
  const head = stateToken(state, "selfupdate.head");
  const target = stateToken(state, "selfupdate.target");
  const shas = `${head === null ? "" : ` HEAD ${head}`}${target === null ? "" : ` main ${target}`}`;
  const line = `self-update: last result ${result} at ${when}${shas}`;
  if (result === "rollback_failed" || result === "held" || result === "dist_mismatch")
    return {
      status: "fail",
      line: `${line} — the job is held: fix the clone as ${HOLD_FILE} in the work dir says, then delete it`,
    };
  const since = stateNumber(state, "selfupdate.stalled_since");
  if (
    since !== null &&
    (STALL_RESULTS as readonly string[]).includes(result) &&
    at - since >= STALL_MS
  )
    return {
      status: "warn",
      line: `${line} — no update for ${String(Math.floor((at - since) / 86_400_000))} days: the clone has stopped following ${SELF_UPDATE_BRANCH}`,
    };
  const benign: readonly string[] = [
    "updated",
    "up_to_date",
    "locked",
    "ci_pending",
    "ci_unavailable",
  ];
  return { status: benign.includes(result) ? "ok" : "warn", line };
}
