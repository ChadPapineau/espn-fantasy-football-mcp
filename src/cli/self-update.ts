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
//   1. The work dir <cache>/self-update must be a private directory of the owner's and the lock must
//      be takable (else exit 1, error). A lock is taken over only when its process is gone, when it
//      predates the last boot, or when its pid cannot be read and it is older than LOCK_STALE_MS —
//      never for its age alone (a run a sleeping Mac suspended is alive). Refuse (exit 0, recorded,
//      no notification) unless the package root is the top of a git work tree on branch `main`
//      whose `origin` (as git resolves it, insteadOf included) is the canonical repository over
//      https or ssh. A HOLD file holds every run (exit 1) until the owner fixes the clone as it says
//      and deletes it. An interrupted apply (its APPLYING marker is still there, bound to this
//      checkout by the hash of its real path; another checkout's is refused and left for it) is
//      finished next: with HEAD unmoved, a tree whose status differs from the one taken just before
//      the merge, or git's index lock, is a fast-forward that stopped part-way (held); an apply that
//      had completed its renames is kept when it passes the smoke now (the new build may have been
//      live for hours, and may have migrated the store) and held when it fails; otherwise it is
//      rolled back as in 7. Then the run refuses when certificate verification is off
//      (NODE_TLS_REJECT_UNAUTHORIZED=0), when the clone's own configuration sends the canonical
//      https URL the fetch uses elsewhere, or when npm is not beside the running node.
//   2. `git fetch` main from https://github.com/<repo>.git — whatever origin's form — with a scratch
//      HOME, no global or system git configuration and the clone's own extra-header, cookie-file
//      and certificate settings overridden for that URL, so no credential of the owner's (~/.netrc,
//      an http.extraHeader or cookie file, a credential helper, an ssh key or agent) goes with it (a
//      proxy or CA file the clone's own configuration sets for github.com still applies); HEAD ==
//      origin/main → up to date, once the swapped-in dist's build stamp agrees with HEAD
//      (a stale stamp holds the job). 3. Fast-forward only: a diverged clone is notified once per
//      target and left alone. Uncommitted or untracked files in the build inputs (src/, the package
//      and npm files, tsconfig) are refused the same way: the staged build lacks them; a locked git
//      index (.git/index.lock) waits for the next run.
//   4. CI gate: for each of ci.yml, docs.yml and secret-scan.yml, the newest push run on main of the
//      target in the canonical repository (its own repository and head repository) must be
//      completed + success (a workflow-level conclusion, so a job that legitimately skips on main —
//      ci.yml's `process (macOS)` — counts as GitHub counts it). Pending, or a GitHub answer that is
//      not usable (rate limit, 5xx, timeout, malformed or oversized JSON) → try again next run.
//      Failed, or missing once the job first saw the target more than CI_MISSING_GRACE_MS ago →
//      notified once. A run of updates that stays pending, unavailable, unfetched, index-locked,
//      locked or blocked by another checkout's marker for STALL_MS is said every run, notified once
//      per streak, and turns doctor's row #11 to a warning.
//   5. Stage in a detached worktree under <cache>/self-update/: `npm ci --ignore-scripts`, `npm run
//      build`, smoke (`dist/cli.js version --json`, `help`, and `tests/smoke/run-smoke.mjs` — the
//      stdio smoke in fixture mode — when the tree has it). Failure → nothing in the clone changed.
//      The worktree is always removed.
//   6. Apply, under an O_EXCL APPLYING marker, once HEAD, the build inputs and git's index lock are
//      checked again (staging took minutes): `git merge --ff-only` (keeps unrelated uncommitted
//      edits; never reset --hard, never stash) — one that fails with HEAD unmoved is "refused,
//      nothing changed" only when the tree's status is what it was before (a quiet retry when git
//      exited and another process's index lock is there), else it stopped part-way and the job is
//      held; one that fails with HEAD at a third commit (someone committed) changed nothing of ours;
//      the staged node_modules (only when an install input changed: the
//      lockfiles, package.json or .npmrc) and the staged dist, each stamped with the target sha, are
//      copied next to the live ones and swapped in with two renames — no install runs in the live
//      clone, so no registry outage can strand it; dist/chat-plugin is carried over; then the smoke.
//   7. Any apply failure rolls back with no network, and only from a state this job made: HEAD at
//      the old commit (the trees only) or at the target (the trees this apply swapped renamed back
//      first — a tree it added with no predecessor is put aside — then `git reset --keep <old>`);
//      HEAD anywhere else is the owner's and is not touched. It must end with a dist/cli.js and node_modules that
//      pass the smoke; anything else holds the job with the fix for where it stopped. The marker is
//      dropped only once the HOLD file is written, so a run that cannot write it is retried.
//   8. Success → one notification and the state `eff doctor` reads (row #11; doctor also reads the
//      HOLD file, the marker and the lock's age from the work dir itself).
// Children get a built environment, never the parent's: the local git calls keep the real HOME (the
// owner's global ignore rules) but no credential helper, askpass or ssh agent; the fetch gets the
// isolated one above; npm, node and the smoke get a scratch HOME (wiped at the start of every run,
// so nothing a build left there reaches the next) and no agent. Notifications and logs carry fixed
// vocabulary, step tokens and 7-character shas only (a 40-char hex run would be redacted anyway); a
// child's output is never logged.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
  fsyncSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureSecureDir,
  PathSecurityError,
  readSecureFile,
  writeSecureFileAtomic,
} from "../config/paths.js";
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
 * `ChildEnvs.gitNet`): no extra header or cookie file, and certificate verification on, both for
 * any URL and for FETCH_URL itself (a URL-scoped `http.<url>.*` key in the clone's own config is
 * more specific than a generic one, so only an override at the same URL beats it). What the clone's
 * own configuration can still set for github.com — a proxy, a CA file — is a stated limit.
 */
export const FETCH_CONFIG_ARGS: readonly string[] = Object.freeze([
  "-c",
  "http.extraHeader=",
  "-c",
  "http.cookieFile=",
  "-c",
  "http.sslVerify=true",
  "-c",
  `http.${FETCH_URL}.extraHeader=`,
  "-c",
  `http.${FETCH_URL}.cookieFile=`,
  "-c",
  `http.${FETCH_URL}.sslVerify=true`,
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
  "git_busy",
  "other_checkout",
  "ci_pending",
  "ci_unavailable",
  "fetch_failed",
]);
/** The outcomes that leave the HOLD file (a held job: doctor's row #11 fails), with what each says. */
export const HELD_RESULTS: Readonly<Record<string, string>> = Object.freeze({
  held: "the job is held",
  rollback_failed: "a rollback could not restore the runtime clone",
  recovery_held: "an interrupted update needs a manual check of the runtime clone",
  merge_stopped: "a fast-forward stopped part-way in the runtime clone",
  dist_mismatch: "dist/ was built from another commit than HEAD",
});
/** One GitHub API request's whole budget (headers and body). */
export const CI_TIMEOUT_MS = 20_000;
/** The largest GitHub API page read. */
export const CI_MAX_BYTES = 2 * 1024 * 1024;
/** Most pages of workflow runs read. */
export const CI_MAX_PAGES = 3;
const CI_PER_PAGE = 100;
/**
 * A lock whose pid cannot be read is broken once it is older than this (a live run writes its pid
 * at once). A lock with a pid is broken only when that process is gone or the lock predates the
 * last boot — never for its age alone: the clock it is measured by runs on while a Mac sleeps, and
 * a run suspended mid-apply is still alive.
 */
export const LOCK_STALE_MS = 3 * 60 * 60 * 1000;
/** A lock written less than this before the boot time `os.uptime` gives is not called pre-boot. */
const BOOT_SLACK_MS = 5_000;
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
/**
 * The marker an apply in progress keeps in the work dir: head, target, tag, the checkout's hash
 * (sha256 of its real path), whether node_modules is swapped, and the sha256 of the tree's status
 * just before the merge (so a recovery can tell a fast-forward that stopped part-way).
 */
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
const ROOT_HASH_RE = /^[0-9a-f]{64}$/;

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
  | "git_busy"
  | "other_checkout"
  | "diverged"
  | "local_source_edits"
  | "ci_pending"
  | "ci_unavailable"
  | "ci_failed"
  | "stage_failed"
  | "merge_refused"
  | "rolled_back"
  | "rollback_failed"
  | "recovery_held"
  | "merge_stopped"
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
    // a partial clone's on-demand fetches would go out with the local calls' configuration
    GIT_NO_LAZY_FETCH: "1",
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
  /** The run's id (breaks a tie between two entries with one number); null when absent. */
  readonly id: number | null;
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
    id: typeof r.id === "number" && Number.isSafeInteger(r.id) ? r.id : null,
  };
}

/**
 * Whether run `a` is newer than `b`: the higher run number; on a tie (the same run listed twice),
 * the higher id; on a full tie, the one that is not a success — never the one that hides a failure.
 */
function newerRun(a: WorkflowRun, b: WorkflowRun): boolean {
  const an = a.run_number ?? 0;
  const bn = b.run_number ?? 0;
  if (an !== bn) return an > bn;
  const ai = a.id ?? 0;
  const bi = b.id ?? 0;
  if (ai !== bi) return ai > bi;
  return b.conclusion === "success" && a.conclusion !== "success";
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
      if (newest === null || newerRun(r, newest)) newest = r;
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
      try {
        rmSync(path.join(root, n), { recursive: true, force: true });
      } catch {
        // one entry that cannot go never turns a run into an error; the next sweep tries again
      }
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

/**
 * The pid in a lock file, read without following a link or blocking on a FIFO (a regular file
 * only); null when it is absent, unreadable or holds no pid.
 */
function readPid(file: string): number | null {
  let text: string | null;
  try {
    text = readSecureFile(file, { requirePrivate: false, maxBytes: 64, what: "self-update lock" });
  } catch {
    return null;
  }
  const n = Number.parseInt((text ?? "").slice(0, 32).trim(), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** When this Mac last booted, by the wall clock (`os.uptime` counts from kern.boottime, sleep included). */
export function bootTimeMs(nowMs: number = Date.now()): number {
  return nowMs - os.uptime() * 1000;
}

/**
 * Takes `<work>/lock` (O_EXCL, 0600, our pid). A held lock is broken when its owner is dead, when it
 * predates the last boot (`bootMs`: its pid may since belong to another process), or when its pid
 * cannot be read and it is older than LOCK_STALE_MS — never for its age alone, since a run a sleeping
 * Mac suspended is alive. Breaking renames it to a unique name first, then checks the renamed file is
 * still the one judged (a fresh lock another run took in between is linked back). The release
 * removes the file only while it is still ours (same inode, same pid). null when held; an error other
 * than "it exists" (a read-only or full disk, a work dir that is not ours) throws.
 */
export function acquireLock(
  workDir: string,
  pid: number,
  isAlive: (pid: number) => boolean = pidAlive,
  bootMs: number = bootTimeMs(),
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
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let mtimeMs: number;
      try {
        mtimeMs = lstatSync(file).mtimeMs;
      } catch {
        continue; // released in between: try again
      }
      const owner = readPid(file);
      const dead =
        // every process that could have written it is gone (a reused pid cannot fool this)
        mtimeMs < bootMs - BOOT_SLACK_MS ||
        (owner === null ? Date.now() - mtimeMs > LOCK_STALE_MS : !isAlive(owner));
      if (!dead) return null;
      const aside = `${file}.stale-${randomBytes(6).toString("hex")}`;
      try {
        renameSync(file, aside);
      } catch {
        continue; // another run broke it first
      }
      const took = readPid(aside);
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
  /** The sha256 of the checkout's real path (`rootHashOf`): a marker is only ever its own clone's. */
  readonly root: string;
  /** Whether this apply swaps node_modules (an install input changed). */
  readonly nm: boolean;
  /** The sha256 of `git status --porcelain=v1 -z --untracked-files=all` just before the merge. */
  readonly status: string;
}

/** The sha256 (hex) of a checkout's real path: what binds a marker to its clone, with no path in it. */
export function rootHashOf(rootReal: string): string {
  return createHash("sha256").update(rootReal, "utf8").digest("hex");
}

/** The sha256 (hex) of a tree status (what the marker keeps of the status before the merge). */
export function statusHashOf(status: string): string {
  return createHash("sha256").update(status, "utf8").digest("hex");
}

/**
 * Writes `<work>/APPLYING` (O_EXCL, O_NOFOLLOW, 0600, fsynced). Throws if one exists; a write that
 * fails after the create removes the file again (an empty marker would read as malformed).
 */
export function writeApplyMarker(workDir: string, m: ApplyMarker): void {
  const file = path.join(workDir, APPLYING_FILE);
  const fd = openSync(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${m.head} ${m.target} ${m.tag} ${m.root} ${m.nm ? "1" : "0"} ${m.status}\n`);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(file, { force: true });
    throw e;
  }
  closeSync(fd);
}

/**
 * Reads `<work>/APPLYING` (no link followed, a regular private file only): null when absent,
 * "malformed" when it cannot be trusted.
 */
export function readApplyMarker(workDir: string): ApplyMarker | "malformed" | null {
  const file = path.join(workDir, APPLYING_FILE);
  let text: string | null;
  try {
    text = readSecureFile(file, { requirePrivate: true, maxBytes: 512, what: "APPLYING marker" });
  } catch {
    return "malformed";
  }
  if (text === null) return null;
  const [head, target, tag, root, nm, status, ...rest] = text.trim().split(" ");
  if (
    rest.length > 0 ||
    head === undefined ||
    !SHA_RE.test(head) ||
    target === undefined ||
    !SHA_RE.test(target) ||
    tag === undefined ||
    !TAG_RE.test(tag) ||
    root === undefined ||
    !ROOT_HASH_RE.test(root) ||
    (nm !== "0" && nm !== "1") ||
    status === undefined ||
    !ROOT_HASH_RE.test(status)
  )
    return "malformed";
  return { head, target, tag, root, nm: nm === "1", status };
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
  /** When this Mac last booted, ms (tests inject it; default `bootTimeMs()`). */
  readonly bootTimeMs?: number;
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
  // a relative path would never be printed, but a leading "-" must not read as an option
  const word = path.isAbsolute(p) ? p : `./${p}`;
  // `~` only for a real home: an empty or root HOME would turn /opt/x into ~/opt/x
  if (path.isAbsolute(home) && home !== path.sep && path.isAbsolute(p)) {
    if (p === home) return "~";
    if (p.startsWith(`${home}${path.sep}`)) {
      const rest = p.slice(home.length + 1);
      return `~/${plain.test(rest) ? rest : q(rest)}`;
    }
  }
  return plain.test(word) ? word : q(word);
}

/** Which manual fix a hold prints (what the clone needs from where the job stopped). */
export type FixKind =
  /** HEAD at the old commit, the trees to rebuild (the default). */
  | "reset_rebuild"
  /** The trees are back; only HEAD is still at the target. */
  | "reset_only"
  /** HEAD is where it should be; the trees need a rebuild. */
  | "rebuild"
  /** The clone moved away from both commits: look first (then the note: rebuild). */
  | "inspect_rebuild"
  /** A fast-forward stopped part-way: list what it changed and added (then the note: restore). */
  | "merge_stopped";

/**
 * The manual fix a held job prints: one command line, nothing but commands, so it can be pasted
 * whole (`old` is the commit to go back to; `target` the one a stopped fast-forward was going to).
 * What to do with what it shows is `fixNote`'s, on its own line.
 */
export function manualFix(
  root: string,
  home: string,
  old: string,
  kind: FixKind = "reset_rebuild",
  target?: string,
): string {
  const cd = `cd ${shellPath(root, home)}`;
  const rebuild = "npm ci --ignore-scripts && npm run build";
  switch (kind) {
    case "reset_only":
      return `${cd} && git reset --keep ${sha7(old)}`;
    case "rebuild":
      return `${cd} && ${rebuild}`;
    case "inspect_rebuild":
      return `${cd} && git status && git log -3 --oneline`;
    case "merge_stopped":
      return `${cd} && git status && git diff --name-only --diff-filter=A HEAD ${sha7(target ?? old)}`;
    default:
      return `${cd} && git reset --keep ${sha7(old)} && ${rebuild}`;
  }
}

/** The line that goes with a fix that is only a look (prose, never pasted). */
export function fixNote(kind: FixKind, old: string): string | null {
  switch (kind) {
    case "inspect_rebuild":
      return "Put the clone where you want it on main, then run: npm ci --ignore-scripts && npm run build";
    case "merge_stopped":
      return `HEAD is still ${sha7(old)}. Restore each changed file with: git restore --source=HEAD --staged --worktree -- <file>; delete the files the second command lists (the ones the fast-forward added); delete .git/index.lock only if no git process is running.`;
    default:
      return null;
  }
}

/** lstat, or null when there is nothing there (a dangling symlink is something). */
function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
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
    // a private directory of ours: no symlink, no group or other bits, no foreign ACL entry
    ensureSecureDir(work, { create: true, what: "self-update work dir" });
  } catch (e) {
    // never "remove it": it may hold the HOLD file and an interrupted update's marker
    const reason =
      e instanceof PathSecurityError && /^[a-z_]{1,32}$/.test(e.reason) ? e.reason : "unreadable";
    await say(
      d,
      `${PREFIX} refused — ${tilde(work, d.home)} is not a private directory of yours (${reason}): make it yours and chmod 700 it`,
    );
    return finish(d, "error", EXIT.error, {});
  }
  const hold = path.join(work, HOLD_FILE);
  if (lstatOrNull(hold) !== null) {
    await say(
      d,
      `${PREFIX} held — the runtime clone needs a manual fix (see ${tilde(hold, d.home)}); delete that file once fixed`,
    );
    return finish(d, "held", EXIT.error, {});
  }
  let release: (() => void) | null;
  try {
    release = acquireLock(work, d.pid, d.isAlive, d.bootTimeMs ?? bootTimeMs());
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    await say(
      d,
      `${PREFIX} cannot take the lock in ${tilde(work, d.home)} (${typeof code === "string" && /^E[A-Z]{1,12}$/.test(code) ? code : "error"})`,
    );
    return finish(d, "error", EXIT.error, {});
  }
  if (release === null) {
    await say(d, `${PREFIX} another run holds the lock — nothing to do`);
    await noteStall(d, "locked");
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

/** A stall's start: the recorded one unless it is missing or in the future. */
function stallStart(recorded: number | null, now: number): number {
  return recorded !== null && recorded <= now ? recorded : now;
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
      // when the current run of retry outcomes began (cleared by any other outcome; a recorded
      // start in the future — a clock set ahead — is not trusted)
      "selfupdate.stalled_since": stalling
        ? stallStart(stateNumber(s, "selfupdate.stalled_since"), now)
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
async function noteStall(d: SelfUpdateDeps, result: SelfUpdateResult): Promise<void> {
  try {
    const st = readJobState(d.cacheDir);
    const now = d.clock.nowMs();
    const recorded = stateNumber(st, "selfupdate.stalled_since");
    if (recorded === null) return;
    const since = stallStart(recorded, now);
    if (now - since < STALL_MS) return;
    const days = String(Math.floor((now - since) / 86_400_000));
    await say(d, `${PREFIX} the clone has not followed ${SELF_UPDATE_BRANCH} for ${days} days`);
    // once per streak, whatever mix of retry outcomes it is made of (its own key: the streak's start)
    if (d.notifier === null || stateNumber(st, "selfupdate.stall_notified") === since) return;
    await d.notifier.alarm(
      `${PREFIX} the runtime clone has not updated for ${days} days (last: ${result}); see \`eff doctor\``,
    );
    updateJobState(d.cacheDir, { "selfupdate.stall_notified": since });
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

  // 1. the clone itself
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
  const built = (): boolean =>
    existsSync(path.join(d.root, "dist", "cli.js")) &&
    existsSync(path.join(d.root, "node_modules"));
  /** Whether git's index lock is there (another git process, or one a kill left behind). */
  const indexLocked = async (): Promise<boolean> => {
    const r = await git(["rev-parse", "--git-path", "index.lock"]);
    const p = line(r.stdout);
    return existsSync(
      r.code === 0 && p !== "" ? path.resolve(d.root, p) : path.join(d.root, ".git", "index.lock"),
    );
  };
  /** The whole tree's status (tracked and untracked, ignored files left out), NUL-separated. */
  const treeStatus = (): Promise<ExecResult> =>
    git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  /**
   * Puts the clone back at `m.head` with no network, and only from a state this job made: HEAD at
   * m.head (the merge never ran: the trees only, no git call) or at m.target (the trees first, by
   * rename, then `reset --keep`). Any other HEAD is someone else's work: nothing is touched. Only
   * the trees this apply swapped are put back (node_modules only when it was). Ends with a build in
   * place that passes the smoke, or names the step that failed.
   */
  const rollback = async (m: ApplyMarker): Promise<string | null> => {
    const now = await headNow();
    if (now !== m.head && now !== m.target) return "head_moved";
    for (const name of m.nm ? (["node_modules", "dist"] as const) : (["dist"] as const)) {
      try {
        restoreDir(d.root, name, m.tag, m.target);
      } catch {
        return `${name}_restore`;
      }
    }
    if (now === m.target && (await git(["reset", "--keep", m.head])).code !== 0) return "reset";
    if (!built()) return "no_build";
    if (!(await smoke(d.root))) return "smoke";
    return null;
  };
  /** The fix for a rollback that stopped at `at` (the trees go back before git, so a failed reset needs no rebuild). */
  const rollbackFix = (at: string, m: ApplyMarker): { fix: string; note: string | null } => {
    const kind: FixKind =
      at === "reset"
        ? "reset_only"
        : at === "no_build" || at === "smoke"
          ? "rebuild"
          : at === "head_moved"
            ? "inspect_rebuild"
            : "reset_rebuild";
    return { fix: manualFix(d.root, d.home, m.head, kind), note: fixNote(kind, m.head) };
  };
  /**
   * Holds the job: the HOLD file with the fix (written atomically, 0600), a stdout line and one
   * alarm (never deduplicated). The fix is a command line only; `note` says what to do with what it
   * shows, on its own line. The APPLYING marker is dropped only once the HOLD file is written: with
   * no HOLD (a full disk), the marker stays and the next run tries the recovery again.
   */
  const holdJob = async (
    result: SelfUpdateResult,
    why: string,
    fix: { fix: string; note: string | null },
    alarm: string,
    shas: { readonly head?: string; readonly target?: string },
  ): Promise<SelfUpdateOutcome> => {
    const store =
      result === "rollback_failed" || result === "recovery_held"
        ? "If a newer build already ran, it may have migrated the store, and an older build refuses a newer store: `eff doctor` row 5 says so; then update forward instead of back.\n"
        : "";
    let written = false;
    try {
      writeSecureFileAtomic(
        hold,
        `${why}\nFix, in a terminal:\n  ${fix.fix}\n${fix.note === null ? "" : `${fix.note}\n`}${store}then delete this file.\n`,
        "self-update hold file",
      );
      written = true;
    } catch {
      written = false;
    }
    if (written) dropMarker();
    await say(d, `${PREFIX} ${why}. Fix: ${fix.fix}${fix.note === null ? "" : ` (${fix.note})`}`);
    if (d.notifier !== null) await d.notifier.alarm(alarm);
    return finish(d, result, EXIT.error, shas);
  };
  const fixOf = (
    kind: FixKind,
    old: string,
    target?: string,
  ): { fix: string; note: string | null } => ({
    fix: manualFix(d.root, d.home, old, kind, target),
    note: fixNote(kind, old),
  });

  // an interrupted apply is finished — forward when it had completed, else back — before anything
  // else (the network, npm and the TLS switch are not needed for it), and only by the checkout
  // that started it
  const pending = readApplyMarker(work);
  if (pending !== null) {
    if (pending !== "malformed" && pending.root !== rootHashOf(rootReal)) {
      await say(
        d,
        `${PREFIX} refused — an interrupted update of another checkout is pending (${APPLYING_FILE} in ${tilde(work, d.home)}); run eff self-update from that checkout, or delete that file if the checkout is gone`,
      );
      await noteStall(d, "other_checkout");
      return finish(d, "other_checkout", EXIT.error, {});
    }
    const now = await headNow();
    if (pending === "malformed")
      return await holdJob(
        "recovery_held",
        "an interrupted update left an APPLYING marker that cannot be trusted",
        fixOf("inspect_rebuild", now),
        `${PREFIX} an interrupted update needs a manual check of the runtime clone (see \`eff doctor\`)`,
        SHA_RE.test(now) ? { head: now } : {},
      );
    if (now === pending.head) {
      // HEAD never moved: a fast-forward killed mid-checkout leaves its files (and git's index
      // lock) behind with HEAD where it was — the tree's status then differs from the one taken
      // just before the merge
      const st = await treeStatus();
      const lockLeft = await indexLocked();
      if (st.code !== 0 || lockLeft || statusHashOf(st.stdout) !== pending.status)
        return await holdJob(
          "merge_stopped",
          `an interrupted fast-forward to ${sha7(pending.target)} left the tree changed (HEAD is still ${sha7(pending.head)})${lockLeft ? "; git's index is locked" : ""}`,
          fixOf("merge_stopped", pending.head, pending.target),
          `${PREFIX} an interrupted fast-forward left the runtime clone changed; it needs a manual fix (see \`eff doctor\`)`,
          pending,
        );
    }
    const completed =
      now === pending.target &&
      readStamp(path.join(d.root, "dist")) === pending.target &&
      (!pending.nm || readStamp(path.join(d.root, "node_modules")) === pending.target);
    if (completed) {
      // the apply had finished its renames: the new build may have been live for hours (and may
      // have migrated the store), so it is kept when it passes the smoke now, and never rolled back
      if (await smoke(d.root)) {
        dropMarker();
        cleanSwapDebris(d.root);
        await say(
          d,
          `${PREFIX} an interrupted update to ${sha7(pending.target)} had completed; it passes the smoke and stays`,
        );
        await notifyOnce(
          d,
          "updated",
          pending.target,
          `${PREFIX} updated ${sha7(pending.head)}→${sha7(pending.target)}; restart Claude Desktop to load new tools and Skills`,
          "info",
        );
        return finish(d, "updated", EXIT.ok, { head: pending.target, target: pending.target });
      }
      return await holdJob(
        "recovery_held",
        `an interrupted update to ${sha7(pending.target)} had completed but fails the smoke now; it was not rolled back`,
        {
          fix: manualFix(d.root, d.home, pending.head, "rebuild"),
          note: `That rebuilds ${sha7(pending.target)} where it is. To go back instead — only if \`eff doctor\` row 5 shows the store was not migrated by the new build — run: git reset --keep ${sha7(pending.head)} && npm ci --ignore-scripts && npm run build (the previous build is still beside the clone as .eff-dist-prev-${pending.tag}${pending.nm ? ` and .eff-node_modules-prev-${pending.tag}` : ""}).`,
        },
        `${PREFIX} the update to ${sha7(pending.target)} fails its smoke; the runtime clone needs a manual check (see \`eff doctor\`)`,
        pending,
      );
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
    if (rbAt === "head_moved")
      return await holdJob(
        "recovery_held",
        `the clone moved (HEAD ${sha7(now)}) after an update from ${sha7(pending.head)} to ${sha7(pending.target)} was interrupted; nothing was reset`,
        rollbackFix(rbAt, pending),
        `${PREFIX} an interrupted update needs a manual check of the runtime clone (see \`eff doctor\`)`,
        SHA_RE.test(now) ? { head: now, target: pending.target } : { target: pending.target },
      );
    return await holdJob(
      "rollback_failed",
      `an interrupted update to ${sha7(pending.target)} could not be rolled back (failed at ${rbAt})`,
      rollbackFix(rbAt, pending),
      `${PREFIX} ROLLBACK FAILED at ${rbAt}; the runtime clone needs a manual fix (see \`eff doctor\`)`,
      pending,
    );
  }

  // a process that verifies certificates (Node's fetch reads GitHub's CI status with it)
  if (d.tlsUnverified === true) {
    await say(
      d,
      `${PREFIX} refused — NODE_TLS_REJECT_UNAUTHORIZED=0 turns certificate verification off for this process; unset it`,
    );
    return finish(d, "tls_unverified", EXIT.ok, {});
  }
  // the fetch names its URL itself; an insteadOf rule in the clone's own configuration (the only
  // configuration the fetch reads) must not send it anywhere else
  const fetchUrl = await git(["ls-remote", "--get-url", FETCH_URL], TIMEOUTS.git, true);
  if (fetchUrl.code !== 0 || line(fetchUrl.stdout) !== FETCH_URL) {
    await say(
      d,
      `${PREFIX} refused — the clone's git configuration sends ${FETCH_URL} elsewhere (an insteadOf rule or a remote section for it), or git could not resolve it`,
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
    await noteStall(d, "fetch_failed");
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
    if (distStampMismatch(d.root, head))
      return await holdJob(
        "dist_mismatch",
        `dist/ was built from another commit than HEAD ${sha7(head)}`,
        fixOf("rebuild", head),
        `${PREFIX} dist/ does not match HEAD ${sha7(head)}; in the runtime clone run: npm ci --ignore-scripts && npm run build`,
        shas,
      );
    // what a run killed after its renames left behind (no marker: nothing to finish)
    cleanSwapDebris(d.root);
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

  if (await indexLocked()) {
    await say(
      d,
      `${PREFIX} git's index is locked in the clone (another git process, or a .git/index.lock one left behind) — will retry next run`,
    );
    await noteStall(d, "git_busy");
    return finish(d, "git_busy", EXIT.ok, shas);
  }

  // 4. CI
  const seenAt = firstSeenAt(d, target);
  const ci = await checkCi(d.fetch, target, d.ciTimeoutMs);
  let ciState = ci.state;
  if (ciState === "missing" && d.clock.nowMs() - seenAt < CI_MISSING_GRACE_MS) ciState = "pending";
  if (ciState === "pending") {
    await say(d, `${PREFIX} CI for ${sha7(target)} is not finished — will retry next run`);
    await noteStall(d, "ci_pending");
    return finish(d, "ci_pending", EXIT.ok, shas);
  }
  if (ciState === "unavailable") {
    await say(
      d,
      `${PREFIX} GitHub's CI status is unavailable (${ci.detail}) — will retry next run`,
    );
    await noteStall(d, "ci_unavailable");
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

    // 6. apply, under the marker. Staging took minutes: the clone is checked again first, and the
    // tree's status is taken so a fast-forward that fails can be told from one that stopped part-way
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
    if ((await headNow()) !== head) {
      await say(d, `${PREFIX} HEAD moved while ${sha7(target)} was staged — nothing changed`);
      return finish(d, "merge_refused", EXIT.ok, shas);
    }
    const dirtyNow = await git([
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--",
      ...BUILD_INPUTS,
    ]);
    if (dirtyNow.code !== 0 || dirtyNow.stdout.trim() !== "") {
      await say(
        d,
        `${PREFIX} build inputs changed while ${sha7(target)} was staged — nothing changed`,
      );
      return finish(d, "local_source_edits", EXIT.ok, shas);
    }
    if (await indexLocked()) {
      await say(d, `${PREFIX} git's index is locked in the clone — will retry next run`);
      await noteStall(d, "git_busy");
      return finish(d, "git_busy", EXIT.ok, shas);
    }
    const before = await treeStatus();
    if (before.code !== 0) return finish(d, "error", EXIT.error, shas);
    const m: ApplyMarker = {
      head,
      target,
      tag,
      root: rootHashOf(rootReal),
      nm: installChanged,
      status: statusHashOf(before.stdout),
    };
    try {
      writeApplyMarker(work, m);
    } catch {
      return await stageFail("marker");
    }
    const merged = await git(["merge", "--ff-only", "--quiet", target]);
    let failedAt: string | null = null;
    if (merged.code !== 0) {
      const now = await headNow();
      if (now === head) {
        const after = await treeStatus();
        const lockLeft = await indexLocked();
        const unchanged = after.code === 0 && after.stdout === before.stdout;
        if (unchanged && !lockLeft) {
          dropMarker();
          await say(
            d,
            `${PREFIX} git refused the fast-forward to ${sha7(target)} (local edits it would overwrite, or another reason git gave) — nothing changed`,
          );
          await notifyOnce(
            d,
            "merge_refused",
            target,
            `${PREFIX} git refused the fast-forward to ${sha7(target)}; nothing changed`,
            "alarm",
          );
          return finish(d, "merge_refused", EXIT.error, shas);
        }
        if (unchanged && merged.code !== null) {
          // git exited (it was not killed), so it released its own index lock: the lock there now
          // is another process's, and nothing of ours changed — a quiet retry
          dropMarker();
          await say(
            d,
            `${PREFIX} another git process held the clone's index during the fast-forward — nothing changed, will retry next run`,
          );
          await noteStall(d, "git_busy");
          return finish(d, "git_busy", EXIT.ok, shas);
        }
        // HEAD did not move but the tree did (or a killed merge left git's index locked): a
        // fast-forward that stopped part-way. Its files are the owner's to look at; nothing guesses.
        return await holdJob(
          "merge_stopped",
          `the fast-forward to ${sha7(target)} stopped part-way (HEAD is still ${sha7(head)})${lockLeft ? "; git's index is locked" : ""}`,
          fixOf("merge_stopped", head, target),
          `${PREFIX} the fast-forward to ${sha7(target)} stopped part-way; the runtime clone needs a manual fix (see \`eff doctor\`)`,
          shas,
        );
      }
      if (now !== target) {
        // HEAD at a third commit: a --ff-only merge only ever moves HEAD to the target, so someone
        // else moved it (an owner's commit in the instant before the merge), and no tree was swapped
        dropMarker();
        await say(
          d,
          `${PREFIX} HEAD moved during the fast-forward to ${sha7(target)} — nothing changed`,
        );
        return finish(d, "merge_refused", EXIT.ok, shas);
      }
      failedAt = "merge";
    }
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
    return await holdJob(
      "rollback_failed",
      rbAt === "head_moved"
        ? `${sha7(target)} failed at ${failedAt} and the clone moved (HEAD ${sha7(now)}) during the apply; nothing was reset`
        : `self-update rolled back ${sha7(target)} (failed at ${failedAt}) and the rollback failed at ${rbAt}`,
      rollbackFix(rbAt, m),
      `${PREFIX} ROLLBACK FAILED at ${rbAt}; the runtime clone needs a manual fix (see \`eff doctor\`)`,
      SHA_RE.test(now) ? { head: now, target } : { target },
    );
  } finally {
    // cleanup never changes the outcome: what it cannot remove, the next run's stage sweeps
    await git(["worktree", "remove", "--force", wt]);
    try {
      rmSync(wt, { recursive: true, force: true });
    } catch {
      // left for the next run
    }
    await git(["worktree", "prune"]);
  }
}

// --- doctor -----------------------------------------------------------------------------------------

/**
 * The doctor #11 view of the last self-update (null when none ever ran). `holdPresent`: whether the
 * HOLD file is there now — a held outcome whose HOLD file the owner has since deleted is a warning
 * (the next run tries again), not a failure.
 */
export function selfUpdateDoctorLine(
  state: JobState,
  holdPresent?: boolean,
): { readonly status: "ok" | "warn" | "fail"; readonly line: string } | null {
  const result = stateToken(state, "selfupdate.result");
  const at = stateNumber(state, "selfupdate.at");
  if (result === null || at === null) return null;
  const when = new Date(at).toISOString();
  const head = stateToken(state, "selfupdate.head");
  const target = stateToken(state, "selfupdate.target");
  const shas = `${head === null ? "" : ` HEAD ${head}`}${target === null ? "" : ` main ${target}`}`;
  const line = `self-update: last result ${result} at ${when}${shas}`;
  const held = HELD_RESULTS[result];
  if (held !== undefined)
    return holdPresent === false
      ? {
          status: "warn",
          line: `${line} — ${held}; ${HOLD_FILE} has been deleted, so the next run tries again`,
        }
      : {
          status: "fail",
          line: `${line} — ${held}: do what ${HOLD_FILE} in the work dir says, then delete it`,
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
    "git_busy",
    "ci_pending",
    "ci_unavailable",
  ];
  return { status: benign.includes(result) ? "ok" : "warn", line };
}

/**
 * What doctor #11 reads from the work dir itself, not from the last result: the HOLD file (a held
 * job, whatever job-state says — fail), an APPLYING marker (warn: this checkout's — a run in
 * progress, or an interrupted one the next run finishes — or another checkout's, which only that
 * checkout's run can finish) and a lock older than LOCK_STALE_MS (warn). Each line names a file,
 * never a path. `rootReal`: the real path of the checkout doctor runs from.
 */
export function selfUpdateFileLines(
  cacheDir: string,
  nowMs: number,
  rootReal?: string,
): {
  readonly status: "ok" | "warn" | "fail";
  readonly lines: readonly string[];
  readonly hold: boolean;
} {
  const work = workDirOf(cacheDir);
  const lines: string[] = [];
  let status: "ok" | "warn" | "fail" = "ok";
  const st = (name: string): Stats | null => lstatOrNull(path.join(work, name));
  const hold = st(HOLD_FILE) !== null;
  if (hold) {
    status = "fail";
    lines.push(
      `self-update: ${HOLD_FILE} is present in the work dir — every run is held until the clone is fixed as it says and it is deleted`,
    );
  }
  if (st(APPLYING_FILE) !== null) {
    if (status === "ok") status = "warn";
    let m: ApplyMarker | "malformed" | null;
    try {
      m = readApplyMarker(work);
    } catch {
      m = "malformed";
    }
    lines.push(
      m !== null && m !== "malformed" && rootReal !== undefined && m.root !== rootHashOf(rootReal)
        ? `self-update: an ${APPLYING_FILE} marker of another checkout is in the work dir — run eff self-update from that checkout, or delete it if that checkout is gone`
        : `self-update: an ${APPLYING_FILE} marker is in the work dir — a run in progress, or an interrupted one the next run finishes`,
    );
  }
  const lock = st(LOCK_FILE);
  if (lock !== null && nowMs - lock.mtimeMs > LOCK_STALE_MS) {
    if (status === "ok") status = "warn";
    lines.push(
      `self-update: a lock older than ${String(LOCK_STALE_MS / 3_600_000)} h is in the work dir — a run still going (a Mac that slept mid-run) or one that died; a run takes it over only once its process is gone or after a reboot`,
    );
  }
  return { status, lines, hold };
}
