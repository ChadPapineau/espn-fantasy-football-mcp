// self-update.ts — `eff self-update [--notify]`: the opt-in job that keeps the runtime clone (the
// checkout Claude Desktop's config and the launchd plists point at) on `main`, hands-off (owner
// decision 2026-12-09, "Both (Recommended)": "~/src updates itself in a safe window with checks and
// rollback"). It changes nothing in ESPN and reads no credential: the only network calls are `git
// fetch` of the public repository, one keyless GitHub REST read of the target commit's workflow runs,
// and `npm ci` from the registry. New here (no sibling counterpart).
//
// One run, in order — every external effect goes through the injected `Run` (git, npm, node), fetch
// and clock, so tests never run real git, npm or network:
//   1. Refuse (exit 0, recorded, no notification) unless the package root is the top of a git work
//      tree on branch `main` whose `origin` (as git resolves it, insteadOf included) is the canonical
//      repository over https or ssh, and no other run holds the lock. A clone left broken by a failed
//      rollback holds every later run until the owner fixes it (the hold file says how).
//   2. `git fetch` main; HEAD == origin/main → up to date. 3. Fast-forward only: a diverged clone is
//      notified once per target and left alone. Uncommitted edits to the build inputs (src/, the
//      package files, tsconfig) are refused the same way: the staged build would not contain them.
//   4. CI gate: the target's push runs on main of ci.yml, docs.yml and secret-scan.yml must each be
//      completed + success (a workflow-level conclusion, so a job that legitimately skips on main —
//      ci.yml's `process (macOS)` — counts as GitHub counts it). Pending, or a GitHub answer that is
//      not usable (rate limit, 5xx, timeout, malformed or oversized JSON) → try again next run.
//      Failed, or missing once the commit is older than CI_MISSING_GRACE_MS → notified once.
//   5. Stage in a detached worktree under <cache>/self-update/: `npm ci --ignore-scripts`, `npm run
//      build`, smoke (`dist/cli.js version --json`, `help`, and `tests/smoke/run-smoke.mjs` — the
//      stdio smoke in fixture mode — when the tree has it). Failure → nothing in the clone changed.
//      The worktree is always removed.
//   6. Apply: `git merge --ff-only` (keeps unrelated uncommitted edits; never reset --hard, never
//      stash), `npm ci --ignore-scripts` only when package-lock.json changed, then the staged dist
//      is copied next to dist/ and swapped in with two renames (owner-made top-level entries of the
//      old dist, e.g. dist/chat-plugin, are carried over), then the smoke again.
//   7. Any apply failure rolls back: `git reset --keep <old>`, `npm ci` when the lock changed, the
//      previous dist renamed back, smoke; a rollback that fails holds the job and says the fix.
//   8. Success → one notification and the state `eff doctor` reads (row #11).
// Notifications and logs carry fixed vocabulary, step tokens and 7-character shas only (a 40-char
// hex run would be redacted anyway); a child's output is never logged.
import { execFile } from "node:child_process";
import {
  closeSync,
  constants as fsc,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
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
  type JobState,
} from "./job-state.js";
import type { Logger } from "./log.js";
import type { Notifier } from "./notify.js";

/** The launchd job's name (src/cli/launchd.ts JOBS) and its job-state run key. */
export const SELF_UPDATE_JOB = "self-update";
/** git (absolute: never resolved through PATH; the Command Line Tools shim on macOS). */
export const GIT = "/usr/bin/git";
/** The branch the runtime clone follows. */
export const SELF_UPDATE_BRANCH = "main";
/** `owner/repo` of the canonical repository (from the public REPO_URL). */
export const CANONICAL_REPO = new URL(REPO_URL).pathname.replace(/^\/+|\/+$/g, "");
/** The workflows whose push run on main must be green (paths in .github/workflows). */
export const REQUIRED_WORKFLOWS: readonly string[] = Object.freeze([
  ".github/workflows/ci.yml",
  ".github/workflows/docs.yml",
  ".github/workflows/secret-scan.yml",
]);
/** A required workflow with no run yet is "pending" while the commit is younger than this. */
export const CI_MISSING_GRACE_MS = 6 * 60 * 60 * 1000;
/** One GitHub API request's whole budget (headers and body). */
export const CI_TIMEOUT_MS = 20_000;
/** The largest GitHub API page read. */
export const CI_MAX_BYTES = 2 * 1024 * 1024;
/** Most pages of workflow runs read. */
export const CI_MAX_PAGES = 3;
const CI_PER_PAGE = 100;
/** A lock older than this belongs to a crashed run and is broken. */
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
/** The build inputs whose uncommitted edits refuse an update (the staged build would lack them). */
export const BUILD_INPUTS: readonly string[] = Object.freeze([
  "src",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.build.json",
]);
/** The stdio smoke (fixture mode, no network), run when the tree has it. */
export const SMOKE_SCRIPT = path.join("tests", "smoke", "run-smoke.mjs");
/** The hold file a failed rollback leaves in the work dir. */
export const HOLD_FILE = "HOLD";
const LOCK_FILE = "lock";
const DIST_PREFIX = ".eff-dist-";
const SHA_RE = /^[0-9a-f]{40}$/;

/** Every outcome of one run (a fixed-vocabulary token: job-state, doctor, tests). */
export type SelfUpdateResult =
  | "updated"
  | "up_to_date"
  | "locked"
  | "held"
  | "not_git"
  | "wrong_branch"
  | "wrong_origin"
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
  | "error";

/** Runs a program (argument array, never a shell) in `cwd`. Never rejects: failures are results. */
export type Run = (
  file: string,
  args: readonly string[],
  opts: { readonly cwd: string; readonly timeoutMs: number },
) => Promise<ExecResult>;

/**
 * The environment every child gets — built, never inherited: PATH = the running node's directory
 * (npm's scripts reach `node` through it) then the system directories; HOME; a safe TMPDIR and
 * SSH_AUTH_SOCK passed through; git never prompts; npm runs no lifecycle script. Nothing else of the
 * parent's environment — no EFF_*, no ESPN_*, no token — reaches git, npm or the smoke.
 */
export function childEnv(
  execPath: string,
  home: string,
  parent: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: [path.dirname(execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: home,
    LC_ALL: "C",
    NO_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    GCM_INTERACTIVE: "never",
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
  const safePath = (v: string | undefined): v is string =>
    typeof v === "string" && path.isAbsolute(v) && /^[\x21-\x7e]{1,1024}$/.test(v);
  if (safePath(parent.TMPDIR)) env.TMPDIR = parent.TMPDIR;
  if (safePath(parent.SSH_AUTH_SOCK)) env.SSH_AUTH_SOCK = parent.SSH_AUTH_SOCK;
  return env;
}

/** The real `Run`: execFile (no shell), the built environment, bounded time and output. */
export function makeRun(env: Readonly<Record<string, string>>): Run {
  return (file, args, opts) =>
    new Promise((resolve) => {
      execFile(
        file,
        [...args],
        {
          cwd: opts.cwd,
          env: { ...env },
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

interface WorkflowRun {
  readonly path: string;
  readonly head_sha: string;
  readonly head_branch: string;
  readonly event: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly repo: string;
}

function asRun(x: unknown): WorkflowRun | null {
  if (typeof x !== "object" || x === null) return null;
  const r = x as Record<string, unknown>;
  const repo = (r.repository as Record<string, unknown> | null | undefined)?.full_name;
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
  };
}

/** Reduces the runs of `sha` to a verdict (pure; exported for tests). */
export function ciVerdictOf(runs: readonly WorkflowRun[], sha: string): CiVerdict {
  const failed: string[] = [];
  const missing: string[] = [];
  let pending = 0;
  for (const wf of REQUIRED_WORKFLOWS) {
    const mine = runs.filter(
      (r) =>
        r.head_sha === sha &&
        r.event === "push" &&
        r.head_branch === SELF_UPDATE_BRANCH &&
        r.repo.toLowerCase() === CANONICAL_REPO.toLowerCase() &&
        (r.path === wf || r.path.startsWith(`${wf}@`)),
    );
    const name = path.basename(wf);
    if (mine.some((r) => r.status === "completed" && r.conclusion === "success")) continue;
    if (mine.some((r) => r.status !== "completed")) pending++;
    else if (mine.length > 0) {
      const c = mine[0]?.conclusion ?? "none";
      failed.push(`${name}:${/^[a-z_]{1,20}$/.test(c) ? c : "other"}`);
    } else missing.push(`${name}:missing`);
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

// --- the dist swap ----------------------------------------------------------------------------------

/**
 * Puts `staged` in place of `<root>/dist`: copied to a sibling first (same filesystem), the old
 * dist's top-level entries the build does not produce carried over (an owner-made dist/chat-plugin
 * survives), then two renames — dist → prev, next → dist — so a reader sees the old tree or the new
 * one, apart from the instant between the renames. Returns the previous dist's new path (null when
 * there was none). On a failure nothing is left half-swapped.
 */
export function swapDist(root: string, staged: string, tag: string): string | null {
  const dist = path.join(root, "dist");
  const next = path.join(root, `${DIST_PREFIX}next-${tag}`);
  const prev = path.join(root, `${DIST_PREFIX}prev-${tag}`);
  rmSync(next, { recursive: true, force: true });
  try {
    cpSync(staged, next, { recursive: true, verbatimSymlinks: true });
    const hadDist = existsSync(dist);
    if (hadDist)
      for (const name of readdirSync(dist))
        if (!existsSync(path.join(next, name)))
          cpSync(path.join(dist, name), path.join(next, name), {
            recursive: true,
            verbatimSymlinks: true,
          });
    if (hadDist) renameSync(dist, prev);
    try {
      renameSync(next, dist);
    } catch (e) {
      if (hadDist) renameSync(prev, dist);
      throw e;
    }
    return hadDist ? prev : null;
  } finally {
    rmSync(next, { recursive: true, force: true });
  }
}

/** Puts the previous dist back (rollback). */
export function restoreDist(root: string, prev: string | null, tag: string): void {
  if (prev === null) return;
  const dist = path.join(root, "dist");
  const failed = path.join(root, `${DIST_PREFIX}failed-${tag}`);
  if (existsSync(dist)) renameSync(dist, failed);
  renameSync(prev, dist);
  rmSync(failed, { recursive: true, force: true });
}

/** Removes swap debris a crashed run left next to dist/ (never dist/ itself). */
export function cleanDistDebris(root: string): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const hasDist = existsSync(path.join(root, "dist"));
  for (const n of names) {
    if (!n.startsWith(DIST_PREFIX)) continue;
    // a prev copy is the only good dist when dist/ itself is gone: leave it for the owner
    if (n.startsWith(`${DIST_PREFIX}prev-`) && !hasDist) continue;
    rmSync(path.join(root, n), { recursive: true, force: true });
  }
}

// --- the lock ---------------------------------------------------------------------------------------

/** Takes `<work>/lock` (O_EXCL; a lock older than LOCK_STALE_MS is broken). null when held. */
export function acquireLock(workDir: string, pid: number): (() => void) | null {
  const file = path.join(workDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
      try {
        writeSync(fd, `${String(pid)}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        rmSync(file, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      let stale = false;
      try {
        stale = Date.now() - statSync(file).mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = true;
      }
      if (!stale) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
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
}

/** What one run ended with. */
export interface SelfUpdateOutcome {
  readonly result: SelfUpdateResult;
  readonly code: number;
}

/** `<cache>/self-update`. */
export function workDirOf(cacheDir: string): string {
  return path.join(cacheDir, "self-update");
}

/** `~/…` for a path under home (what a printed fix shows). */
function tilde(p: string, home: string): string {
  return p === home || p.startsWith(`${home}${path.sep}`) ? `~${p.slice(home.length)}` : p;
}

/** The manual fix a failed rollback prints. */
export function manualFix(root: string, home: string, old: string): string {
  return `cd ${tilde(root, home)} && git reset --keep ${sha7(old)} && npm ci --ignore-scripts && npm run build`;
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
    await d.out(
      `eff self-update: held — a failed rollback needs a manual fix (see ${tilde(hold, d.home)}); delete that file once fixed`,
    );
    return finish(d, "held", EXIT.error, {});
  }
  const release = acquireLock(work, d.pid);
  if (release === null) {
    await d.out("eff self-update: another run holds the lock — nothing to do");
    return finish(d, "locked", EXIT.ok, {});
  }
  try {
    return await locked(d, work, hold);
  } catch (e) {
    d.log.error("self_update.unexpected", { error: e instanceof Error ? e.name : "error" });
    return finish(d, "error", EXIT.error, {});
  } finally {
    release();
  }
}

/** Records the outcome and returns it. */
function finish(
  d: SelfUpdateDeps,
  result: SelfUpdateResult,
  code: number,
  shas: { readonly head?: string; readonly target?: string },
): SelfUpdateOutcome {
  const now = d.clock.nowMs();
  updateJobState(d.cacheDir, {
    "selfupdate.result": result,
    "selfupdate.at": now,
    "selfupdate.head": shas.head === undefined ? null : sha7(shas.head),
    "selfupdate.target": shas.target === undefined ? null : sha7(shas.target),
    ...(result === "updated" ? { "selfupdate.updated_at": now } : {}),
  });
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

const PREFIX = "eff self-update:";

async function locked(d: SelfUpdateDeps, work: string, hold: string): Promise<SelfUpdateOutcome> {
  const git = (args: readonly string[], timeoutMs: number = TIMEOUTS.git): Promise<ExecResult> =>
    d.run(
      GIT,
      ["-C", d.root, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      {
        cwd: d.root,
        timeoutMs,
      },
    );
  const line = (s: string): string => s.replace(/\r?\n$/, "");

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
    await d.out(`${PREFIX} refused — the package root is not the top of a git work tree`);
    return finish(d, "not_git", EXIT.ok, {});
  }
  const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch.code !== 0 || line(branch.stdout) !== SELF_UPDATE_BRANCH) {
    await d.out(`${PREFIX} refused — the clone is not on branch ${SELF_UPDATE_BRANCH}`);
    return finish(d, "wrong_branch", EXIT.ok, {});
  }
  const origin = await git(["remote", "get-url", "origin"]);
  if (origin.code !== 0 || !isCanonicalOrigin(line(origin.stdout))) {
    await d.out(`${PREFIX} refused — origin is not the canonical repository (${REPO_URL})`);
    return finish(d, "wrong_origin", EXIT.ok, {});
  }
  const npmCli = npmCliFor(d.execPath);
  if (!path.isAbsolute(d.execPath) || !existsSync(npmCli)) {
    await d.out(`${PREFIX} refused — npm was not found next to the running node`);
    return finish(d, "no_npm", EXIT.ok, {});
  }
  const npm = (cwd: string, args: readonly string[], timeoutMs: number): Promise<ExecResult> =>
    d.run(d.execPath, [npmCli, ...args], { cwd, timeoutMs });

  // 2. fetch
  const fetched = await git(
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "origin",
      `+refs/heads/${SELF_UPDATE_BRANCH}:refs/remotes/origin/${SELF_UPDATE_BRANCH}`,
    ],
    TIMEOUTS.fetch,
  );
  const headR = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const head = line(headR.stdout);
  if (headR.code !== 0 || !SHA_RE.test(head)) return finish(d, "error", EXIT.error, {});
  if (fetched.code !== 0) {
    await d.out(
      `${PREFIX} git fetch failed (exit ${String(fetched.code ?? "killed")}) — will retry next run`,
    );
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
    await d.out(`${PREFIX} up to date at ${sha7(head)}`);
    return finish(d, "up_to_date", EXIT.ok, shas);
  }

  // 3. fast-forward only; no uncommitted build inputs
  const anc = await git(["merge-base", "--is-ancestor", head, target]);
  if (anc.code === 1) {
    await d.out(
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
    "--untracked-files=no",
    "--",
    ...BUILD_INPUTS,
  ]);
  if (dirty.code !== 0 || dirty.stdout.trim() !== "") {
    await d.out(
      `${PREFIX} uncommitted edits to the build inputs (${BUILD_INPUTS.join(", ")}) — ${sha7(target)} not applied`,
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
  const ci = await checkCi(d.fetch, target, d.ciTimeoutMs);
  let ciState = ci.state;
  if (ciState === "missing") {
    const ct = await git(["show", "-s", "--format=%ct", target]);
    const at = Number(line(ct.stdout)) * 1000;
    if (ct.code === 0 && Number.isFinite(at) && d.clock.nowMs() - at < CI_MISSING_GRACE_MS)
      ciState = "pending";
  }
  if (ciState === "pending") {
    await d.out(`${PREFIX} CI for ${sha7(target)} is not finished — will retry next run`);
    return finish(d, "ci_pending", EXIT.ok, shas);
  }
  if (ciState === "unavailable") {
    await d.out(`${PREFIX} GitHub's CI status is unavailable (${ci.detail}) — will retry next run`);
    return finish(d, "ci_unavailable", EXIT.ok, shas);
  }
  if (ciState !== "green") {
    await d.out(`${PREFIX} CI is not green for ${sha7(target)} (${ci.detail}) — not updated`);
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
  cleanDistDebris(d.root);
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
  try {
    const stageFail = async (step: string): Promise<SelfUpdateOutcome> => {
      await d.out(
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
    if (
      (
        await npm(
          wt,
          ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"],
          TIMEOUTS.npmCi,
        )
      ).code !== 0
    )
      return await stageFail("npm_ci");
    if ((await npm(wt, ["run", "build", "--ignore-scripts"], TIMEOUTS.build)).code !== 0)
      return await stageFail("build");
    if (!existsSync(path.join(wt, "dist", "cli.js")) || !(await smoke(wt)))
      return await stageFail("smoke");

    // 6. apply
    const lockDiff = await git(["diff", "--quiet", head, target, "--", "package-lock.json"]);
    const lockChanged = lockDiff.code !== 0;
    const merged = await git(["merge", "--ff-only", "--quiet", target]);
    const afterMerge = line(
      (await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).stdout,
    );
    if (merged.code !== 0 && afterMerge === head) {
      await d.out(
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
    let prev: string | null = null;
    let swapped = false;
    let failedAt: string | null = merged.code !== 0 ? "merge" : null;
    if (failedAt === null && lockChanged) {
      if (
        (
          await npm(
            d.root,
            ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"],
            TIMEOUTS.npmCi,
          )
        ).code !== 0
      )
        failedAt = "npm_ci";
    }
    if (failedAt === null) {
      try {
        prev = swapDist(d.root, path.join(wt, "dist"), tag);
        swapped = true;
      } catch {
        failedAt = "dist_swap";
      }
    }
    if (failedAt === null && !(await smoke(d.root))) failedAt = "smoke";
    if (failedAt === null) {
      if (prev !== null) rmSync(prev, { recursive: true, force: true });
      await d.out(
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

    // 7. roll back
    let rbFailedAt: string | null = null;
    const now = line((await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).stdout);
    if (now !== head && (await git(["reset", "--keep", head])).code !== 0) rbFailedAt = "reset";
    if (rbFailedAt === null && lockChanged) {
      if (
        (
          await npm(
            d.root,
            ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"],
            TIMEOUTS.npmCi,
          )
        ).code !== 0
      )
        rbFailedAt = "npm_ci";
    }
    if (rbFailedAt === null && swapped) {
      try {
        restoreDist(d.root, prev, tag);
      } catch {
        rbFailedAt = "dist_restore";
      }
    }
    if (rbFailedAt === null && !(await smoke(d.root))) rbFailedAt = "smoke";
    if (rbFailedAt === null) {
      await d.out(`${PREFIX} ${sha7(target)} failed at ${failedAt}; rolled back to ${sha7(head)}`);
      await notifyOnce(
        d,
        `rolled_back_${failedAt}`,
        target,
        `${PREFIX} ${sha7(target)} failed at ${failedAt}; rolled back to ${sha7(head)}`,
        "alarm",
      );
      return finish(d, "rolled_back", EXIT.error, shas);
    }
    const fix = manualFix(d.root, d.home, head);
    try {
      writeFileSync(
        hold,
        `self-update rolled back ${sha7(target)} (failed at ${failedAt}) and the rollback failed at ${rbFailedAt}.\nFix, in a terminal:\n  ${fix}\nthen delete this file.\n`,
        { mode: 0o600 },
      );
    } catch {
      // the alarm below still says it
    }
    await d.out(
      `${PREFIX} ROLLBACK FAILED at ${rbFailedAt} (update failed at ${failedAt}). Fix: ${fix}`,
    );
    if (d.notifier !== null)
      await d.notifier.alarm(
        `${PREFIX} ROLLBACK FAILED at ${rbFailedAt}; in the runtime clone run: git reset --keep ${sha7(head)} && npm ci --ignore-scripts && npm run build`,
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
  if (result === "rollback_failed" || result === "held")
    return {
      status: "fail",
      line: `${line} — a failed rollback holds the job: fix the clone as ${HOLD_FILE} in the work dir says, then delete it`,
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
