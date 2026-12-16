// self-update.test.ts — `eff self-update` (src/cli/self-update.ts), adversarially: every git, npm and
// node call goes to a scripted fake runner that simulates the clone (HEAD, origin/main, the staged
// worktree, the dist swap on real temp dirs); GitHub answers come from a fake fetch. Nothing here runs
// real git, npm or network. Covers the refusals (not a repo, wrong branch, hostile origins, the lock,
// the hold), up to date, diverged, local source edits, every CI verdict (pending, failed, missing, 403,
// malformed, oversized, timeout, redirect), staging failures (clone untouched, worktree removed),
// the merge refusal, rollback (succeeds; fails loudly with the fix), the success path (one
// notification, state recorded, a second run a no-op), the doctor line, and that no child sees a
// token, cookie or the parent's environment.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readJobState,
  readNotifications,
  stateToken,
  updateJobState,
} from "../../src/cli/job-state.js";
import { checkLaunchd } from "../../src/cli/doctor.js";
import { availableJobs } from "../../src/cli/install-launchd.js";
import { JOBS, plistPath, renderPlist } from "../../src/cli/launchd.js";
import { main } from "../../src/cli/main.js";
import { loadRuntime } from "../../src/cli/runtime.js";
import type { Notifier, NotifyResult } from "../../src/cli/notify.js";
import {
  CANONICAL_REPO,
  CI_MISSING_GRACE_MS,
  LOCK_STALE_MS,
  FETCH_CONFIG_ARGS,
  FETCH_URL,
  GIT,
  HOLD_FILE,
  INSTALL_INPUTS,
  REQUIRED_WORKFLOWS,
  SELF_UPDATE_JOB,
  STALL_MS,
  acquireLock,
  checkCi,
  ciRunsUrl,
  ciVerdictOf,
  APPLYING_FILE,
  GIT_CONFIG_ARGS,
  STAMP_FILE,
  childEnvs,
  cleanSwapDebris,
  distStampMismatch,
  envFor,
  readApplyMarker,
  writeApplyMarker,
  getJson,
  isCanonicalOrigin,
  makeRun,
  manualFix,
  npmCliFor,
  pidAlive,
  restoreDir,
  rootHashOf,
  selfUpdateFileLines,
  statusHashOf,
  fixNote,
  runSelfUpdate,
  selfUpdateDoctorLine,
  scratchHomeOf,
  sha7,
  shellPath,
  swapDir,
  workDirOf,
  type Run,
  type SelfUpdateDeps,
  type WorkflowRun,
} from "../../src/cli/self-update.js";
import { SELF_UPDATE_HOSTS, allowListFor } from "../../src/http/allowlist.js";
import { REPO_URL } from "../../src/http/client.js";
import { ESPN_READ_HOST_DEFAULT } from "../../src/config/schema.js";
import { fixedClock } from "../../src/domain/clock.js";
import type { FetchLike } from "../../src/http/client.js";
import { NOW, ROOT, fakeExec, makeIo, sandbox, type Sandbox } from "./helpers.js";

let sb: Sandbox;
afterEach(() => {
  sb.cleanup();
});

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const OTHER = "c".repeat(40);
const ORIGIN = `${REPO_URL}.git`;

interface Call {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly net: boolean;
}

/** `-C <root>` plus the fixed git configuration. */
const PREFIX_LEN = 2 + GIT_CONFIG_ARGS.length;

interface Sim {
  inside?: string;
  top?: string;
  branch?: string;
  origin?: string;
  head?: string;
  target?: string;
  fetchCode?: number;
  ancestor?: number;
  dirty?: string;
  /** An install input (the lockfiles, package.json, .npmrc) differs between HEAD and the target. */
  lockChanged?: boolean;
  /** What `ls-remote --get-url <FETCH_URL>` prints (an insteadOf rule rewrites it). */
  getUrl?: string;
  /** Step keys that exit 1: wt-add, stage-npm-ci, stage-build, stage-smoke, stage-version, merge,
   *  merge-moves (merge exits 1 but HEAD moved to the target), merge-elsewhere (HEAD moved to
   *  another commit), merge-partial (HEAD unmoved, the tree changed), merge-lock (HEAD unmoved,
   *  git exits leaving another process's .git/index.lock), merge-killed (HEAD unmoved, git killed
   *  with its own index.lock left), apply-smoke, reset, rb-smoke; apply-throw: the apply smoke
   *  throws (a kill mid-apply). */
  fail?: readonly string[];
  /** Build produces no dist/cli.js. */
  noEntry?: boolean;
  /** The owner commits while the target is staged (HEAD moves to OTHER during the build). */
  moveHeadWhileStaging?: boolean;
  /** The work dir turns read-only when the rollback's smoke runs (a HOLD file cannot be written). */
  failHoldWrite?: boolean;
}

interface World {
  readonly root: string;
  readonly execPath: string;
  readonly cacheDir: string;
  readonly calls: Call[];
  readonly notes: { level: string; text: string }[];
  readonly state: { head: string; rolledBack: boolean; tree: string };
  readonly fails: Set<string>;
  readonly deps: SelfUpdateDeps;
  readonly out: string[];
  readonly fetchUrls: string[];
  readonly fetchInits: RequestInit[];
}

function runsBody(
  sha: string,
  over: Partial<Record<string, { status: string; conclusion: string | null }>> = {},
  extra: unknown[] = [],
): unknown {
  const runs = REQUIRED_WORKFLOWS.map((p) => {
    const o = over[path.basename(p)] ?? { status: "completed", conclusion: "success" };
    return {
      name: path.basename(p, ".yml"),
      path: p,
      head_sha: sha,
      head_branch: "main",
      event: "push",
      status: o.status,
      conclusion: o.conclusion,
      run_number: 7,
      repository: { full_name: CANONICAL_REPO },
      head_repository: { full_name: CANONICAL_REPO },
    };
  }).filter((r) => over[path.basename(r.path)]?.status !== "absent");
  return { total_count: runs.length + extra.length, workflow_runs: [...runs, ...extra] };
}

const okJson = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function world(sim: Sim = {}, fetchFn?: FetchLike, notify = true): World {
  sb = sandbox({ create: true });
  const root = path.join(sb.dir, "clone");
  mkdirSync(path.join(root, "dist", "chat-plugin"), { recursive: true });
  writeFileSync(path.join(root, "dist", "cli.js"), "old");
  writeFileSync(path.join(root, "dist", "chat-plugin", "plugin.zip"), "owner-made");
  writeFileSync(path.join(root, "dist", "stray.js"), "old top-level");
  mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "old");
  mkdirSync(path.join(root, "tests", "smoke"), { recursive: true });
  writeFileSync(path.join(root, "tests", "smoke", "run-smoke.mjs"), "");
  const nodeDir = path.join(sb.dir, "node");
  const execPath = path.join(nodeDir, "bin", "node");
  mkdirSync(path.dirname(execPath), { recursive: true });
  writeFileSync(execPath, "");
  mkdirSync(path.dirname(npmCliFor(execPath)), { recursive: true });
  writeFileSync(npmCliFor(execPath), "");
  const calls: Call[] = [];
  const notes: { level: string; text: string }[] = [];
  const state = { head: sim.head ?? OLD, rolledBack: false, tree: " M README.md\0" };
  const target = sim.target ?? NEW;
  const fails = new Set(sim.fail ?? []);
  const res = (code: number, stdout = ""): { code: number; stdout: string; stderr: string } => ({
    code,
    stdout,
    stderr: "",
  });
  const run: Run = (file, args, opts) => {
    calls.push({ file, args: [...args], cwd: opts.cwd, net: opts.net === true });
    if (file === GIT) {
      const rest = args.slice(PREFIX_LEN);
      const fetchConf =
        rest.length > FETCH_CONFIG_ARGS.length && FETCH_CONFIG_ARGS.every((x, i) => rest[i] === x);
      const a = fetchConf ? rest.slice(FETCH_CONFIG_ARGS.length) : rest;
      const sub = a.join(" ");
      if (sub === "rev-parse --is-inside-work-tree")
        return Promise.resolve(res(0, `${sim.inside ?? "true"}\n`));
      if (sub === "rev-parse --show-toplevel")
        return Promise.resolve(res(0, `${sim.top ?? root}\n`));
      if (sub === "symbolic-ref --quiet --short HEAD")
        return Promise.resolve(res(0, `${sim.branch ?? "main"}\n`));
      if (sub === "remote get-url origin")
        return Promise.resolve(res(0, `${sim.origin ?? ORIGIN}\n`));
      if (sub === `ls-remote --get-url ${FETCH_URL}`)
        return Promise.resolve(res(0, `${sim.getUrl ?? FETCH_URL}\n`));
      if (a[0] === "fetch") return Promise.resolve(res(sim.fetchCode ?? 0));
      if (sub === "rev-parse --verify --quiet HEAD^{commit}")
        return Promise.resolve(res(0, `${state.head}\n`));
      if (sub === "rev-parse --verify --quiet refs/remotes/origin/main^{commit}")
        return Promise.resolve(res(0, `${target}\n`));
      if (a[0] === "merge-base") return Promise.resolve(res(sim.ancestor ?? 0));
      if (sub === "rev-parse --git-path index.lock")
        return Promise.resolve(res(0, ".git/index.lock\n"));
      // the build-input check names its paths; the apply's whole-tree status does not
      if (a[0] === "status")
        return Promise.resolve(res(0, a.includes("--") ? (sim.dirty ?? "") : state.tree));
      if (a[0] === "worktree" && a[1] === "add") {
        if (fails.has("wt-add")) return Promise.resolve(res(128));
        const wt = a[a.length - 2] ?? "";
        mkdirSync(path.join(wt, "tests", "smoke"), { recursive: true });
        writeFileSync(path.join(wt, "tests", "smoke", "run-smoke.mjs"), "");
        return Promise.resolve(res(0));
      }
      if (a[0] === "worktree") return Promise.resolve(res(0));
      if (a[0] === "diff") return Promise.resolve(res(sim.lockChanged === true ? 1 : 0));
      if (a[0] === "merge") {
        if (fails.has("merge")) return Promise.resolve(res(1));
        if (fails.has("merge-partial")) {
          state.tree = `${state.tree} M src/cli/main.ts\0?? src/cli/new.ts\0`;
          if (sim.failHoldWrite === true) chmodSync(workDirOf(sb.cacheDir), 0o500);
          return Promise.resolve(res(128));
        }
        if (fails.has("merge-lock") || fails.has("merge-killed")) {
          mkdirSync(path.join(root, ".git"), { recursive: true });
          writeFileSync(path.join(root, ".git", "index.lock"), "");
          // exited (another process's lock is left) or killed (its own lock is left)
          return Promise.resolve(
            fails.has("merge-killed") ? { code: null, stdout: "", stderr: "" } : res(128),
          );
        }
        if (fails.has("merge-elsewhere")) {
          state.head = OTHER;
          return Promise.resolve(res(1));
        }
        state.head = target;
        return Promise.resolve(res(fails.has("merge-moves") ? 1 : 0));
      }
      if (a[0] === "reset") {
        if (fails.has("reset")) return Promise.resolve(res(1));
        state.head = a[2] ?? "";
        state.rolledBack = true;
        return Promise.resolve(res(0));
      }
      return Promise.resolve(res(2));
    }
    if (file === execPath) {
      const inStage = opts.cwd !== root;
      const phase = inStage
        ? "stage"
        : state.rolledBack || state.head === (sim.head ?? OLD)
          ? "rb"
          : "apply";
      if (args[0] === npmCliFor(execPath)) {
        if (args[1] === "ci") {
          if (!inStage) return Promise.resolve(res(99)); // never in the live clone
          if (fails.has("stage-npm-ci")) return Promise.resolve(res(1));
          mkdirSync(path.join(opts.cwd, "node_modules", "pkg"), { recursive: true });
          writeFileSync(path.join(opts.cwd, "node_modules", "pkg", "index.js"), "new");
          return Promise.resolve(res(0));
        }
        if (args[1] === "run" && args[2] === "build") {
          if (sim.moveHeadWhileStaging === true) state.head = OTHER;
          if (fails.has("stage-build")) return Promise.resolve(res(2));
          if (sim.noEntry !== true) {
            mkdirSync(path.join(opts.cwd, "dist", "cli"), { recursive: true });
            writeFileSync(path.join(opts.cwd, "dist", "cli.js"), "new");
            writeFileSync(path.join(opts.cwd, "dist", "cli", "self-update.js"), "new");
          }
          return Promise.resolve(res(0));
        }
      }
      const entry = String(args[0]);
      if (entry.endsWith(path.join("dist", "cli.js"))) {
        if (inStage && fails.has("stage-version")) return Promise.resolve(res(0, "not json"));
        if (args[1] === "version")
          return Promise.resolve(res(0, JSON.stringify({ version: "0.1.0" })));
        return Promise.resolve(res(0, "usage"));
      }
      if (entry.endsWith("run-smoke.mjs")) {
        const key = inStage ? "stage-smoke" : phase === "rb" ? "rb-smoke" : "apply-smoke";
        if (key === "apply-smoke" && fails.has("apply-throw"))
          return Promise.reject(new Error("killed"));
        if (key === "rb-smoke" && sim.failHoldWrite === true)
          chmodSync(workDirOf(sb.cacheDir), 0o500);
        return Promise.resolve(res(fails.has(key) ? 1 : 0));
      }
    }
    return Promise.resolve(res(127));
  };
  const fetchUrls: string[] = [];
  const fetchInits: RequestInit[] = [];
  const baseFetch: FetchLike = fetchFn ?? (() => Promise.resolve(okJson(runsBody(target))));
  const notifier: Notifier = {
    failure: () => Promise.resolve("shown" as NotifyResult),
    alarm: (text) => {
      notes.push({ level: "alarm", text });
      return Promise.resolve("shown" as NotifyResult);
    },
    info: (text) => {
      notes.push({ level: "info", text });
      return Promise.resolve("shown" as NotifyResult);
    },
  };
  const out: string[] = [];
  const deps: SelfUpdateDeps = {
    root,
    cacheDir: sb.cacheDir,
    home: sb.dir,
    execPath,
    pid: 4242,
    run,
    fetch: (url, init) => {
      fetchUrls.push(url);
      fetchInits.push(init);
      return baseFetch(url, init);
    },
    clock: fixedClock(NOW),
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    notifier: notify ? notifier : null,
    out: (l) => {
      out.push(l);
      return Promise.resolve();
    },
    ciTimeoutMs: 200,
  };
  return {
    root,
    execPath,
    cacheDir: sb.cacheDir,
    calls,
    notes,
    state,
    fails,
    deps,
    out,
    fetchUrls,
    fetchInits,
  };
}

/** A marker of `w`'s own clone (the hash of its real path), as an apply in progress writes it. */
const markerOf = (
  w: World,
  over: Partial<{
    head: string;
    target: string;
    tag: string;
    nm: boolean;
    root: string;
    status: string;
  }> = {},
): { head: string; target: string; tag: string; root: string; nm: boolean; status: string } => ({
  head: OLD,
  target: NEW,
  tag: "bbbbbbb-1-2",
  root: rootHashOf(realpathSync(w.root)),
  nm: false,
  status: statusHashOf(w.state.tree),
  ...over,
});
const workOf = (w: World): string => {
  mkdirSync(workDirOf(w.cacheDir), { recursive: true, mode: 0o700 });
  return workDirOf(w.cacheDir);
};
const holdText = (w: World): string =>
  readFileSync(path.join(workDirOf(w.cacheDir), HOLD_FILE), "utf8");

const distText = (w: World): string => readFileSync(path.join(w.root, "dist", "cli.js"), "utf8");
const result = (w: World): string | null =>
  stateToken(readJobState(w.cacheDir), "selfupdate.result");
const gitSubs = (w: World): string[] =>
  w.calls.filter((c) => c.file === GIT).map((c) => c.args.slice(PREFIX_LEN).join(" "));
const stageDirs = (w: World): string[] =>
  existsSync(workDirOf(w.cacheDir))
    ? readdirSync(workDirOf(w.cacheDir)).filter((n) => n.startsWith("stage-"))
    : [];
const debris = (w: World): string[] => readdirSync(w.root).filter((n) => n.startsWith(".eff-"));
const nmText = (w: World): string =>
  readFileSync(path.join(w.root, "node_modules", "pkg", "index.js"), "utf8");
const marker = (w: World): string => path.join(workDirOf(w.cacheDir), APPLYING_FILE);

describe("isCanonicalOrigin", () => {
  it("accepts exactly the canonical https and ssh forms", () => {
    sb = sandbox();
    for (const u of [
      REPO_URL,
      `${REPO_URL}.git`,
      `${REPO_URL}/`,
      `ssh://git@github.com/${CANONICAL_REPO}.git`,
      `git@github.com:${CANONICAL_REPO}.git`,
      `git@github.com:${CANONICAL_REPO}`,
      REPO_URL.toUpperCase(),
    ])
      expect(isCanonicalOrigin(u), u).toBe(true);
  });
  it("refuses lookalikes, credentials, ports, file paths and other owners", () => {
    sb = sandbox();
    const [owner, repo] = CANONICAL_REPO.split("/") as [string, string];
    for (const u of [
      "",
      `https://github.com.evil.example/${CANONICAL_REPO}`,
      `https://evil-github.com/${CANONICAL_REPO}`,
      `https://gitHub.com@evil.example/${CANONICAL_REPO}`,
      `https://user:tok@github.com/${CANONICAL_REPO}.git`,
      `https://x-access-token:ghp_${"a".repeat(36)}@github.com/${CANONICAL_REPO}`,
      `https://github.com:8443/${CANONICAL_REPO}`,
      `http://github.com/${CANONICAL_REPO}`,
      `git://github.com/${CANONICAL_REPO}`,
      `file:///tmp/${repo}`,
      `/tmp/${repo}`,
      `../${repo}`,
      `https://github.com/someone-else/${repo}`,
      `https://github.com/${owner}/${repo}-fork`,
      `https://github.com/${CANONICAL_REPO}/../../evil/repo`,
      `ssh://git@github.com:22/${CANONICAL_REPO}`,
      `git@evil.example:${CANONICAL_REPO}`,
      `${REPO_URL}\n`,
      `${REPO_URL} `,
      `${REPO_URL}${"/".repeat(600)}`,
    ])
      expect(isCanonicalOrigin(u), u).toBe(false);
  });
});

describe("refusals (exit 0, recorded, no notification)", () => {
  it("not a git work tree / not its top / wrong branch / hostile origin", async () => {
    for (const [sim, want] of [
      [{ inside: "false" }, "not_git"],
      [{ top: "/somewhere/else" }, "not_git"],
      [{ branch: "build/phase-1" }, "wrong_branch"],
      [{ origin: `https://user:tok@github.com/${CANONICAL_REPO}.git` }, "wrong_origin"],
      [{ origin: "file:///tmp/evil" }, "wrong_origin"],
      [{ origin: `https://github.com.evil.example/${CANONICAL_REPO}` }, "wrong_origin"],
    ] as const) {
      const w = world(sim);
      const r = await runSelfUpdate(w.deps);
      expect(r, JSON.stringify(sim)).toEqual({ result: want, code: 0 });
      expect(result(w)).toBe(want);
      expect(w.notes).toEqual([]);
      expect(gitSubs(w).some((s) => s.startsWith("fetch"))).toBe(false);
      expect(w.fetchUrls).toEqual([]);
      sb.cleanup();
    }
    sb = sandbox();
  });
  it("no npm next to the running node", async () => {
    const w = world();
    const r = await runSelfUpdate({
      ...w.deps,
      execPath: path.join(sb.dir, "elsewhere", "bin", "node"),
    });
    expect(r.result).toBe("no_npm");
    expect(r.code).toBe(0);
  });
  it("a lock a live run holds → exit 0, nothing run; a dead owner's lock is broken", async () => {
    const w = world();
    mkdirSync(workDirOf(w.cacheDir), { recursive: true, mode: 0o700 });
    const lock = path.join(workDirOf(w.cacheDir), "lock");
    writeFileSync(lock, "777\n");
    const alive = (pid: number): boolean => pid === 777;
    expect(await runSelfUpdate({ ...w.deps, isAlive: alive })).toEqual({
      result: "locked",
      code: 0,
    });
    expect(w.calls).toEqual([]);
    expect(readFileSync(lock, "utf8")).toBe("777\n");
    // the owner died: broken, the run proceeds, the lock is released afterwards
    expect((await runSelfUpdate({ ...w.deps, isAlive: () => false })).result).toBe("updated");
    expect(existsSync(lock)).toBe(false);
    expect(readdirSync(workDirOf(w.cacheDir)).filter((n) => n.startsWith("lock"))).toEqual([]);
  });
  it("a lock from before the last boot is broken even when its pid looks alive (a reused pid); a live run's lock from after the boot holds however old (a Mac asleep mid-run) — this narrows a90a01f's age rule, under which a second run broke a suspended run's lock", async () => {
    const w = world();
    mkdirSync(workDirOf(w.cacheDir), { recursive: true, mode: 0o700 });
    const lock = path.join(workDirOf(w.cacheDir), "lock");
    writeFileSync(lock, "777\n");
    const old = (Date.now() - LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(lock, old, old);
    // the Mac booted before the lock was written: pid 777 may be a run suspended by sleep — it holds
    const bootBefore = Date.now() - 2 * LOCK_STALE_MS;
    expect(
      (await runSelfUpdate({ ...w.deps, isAlive: () => true, bootTimeMs: bootBefore })).result,
    ).toBe("locked");
    expect(readFileSync(lock, "utf8")).toBe("777\n");
    expect(w.calls).toEqual([]);
    // the Mac booted after it: no process from before the boot is alive, whatever pid 777 is now
    const bootAfter = Date.now() - 60_000;
    expect(
      (await runSelfUpdate({ ...w.deps, isAlive: () => true, bootTimeMs: bootAfter })).result,
    ).toBe("updated");
    expect(existsSync(lock)).toBe(false);
  });
  it("acquireLock: exclusive, 0600 with our pid, released only while still ours", () => {
    sb = sandbox({ create: true });
    const lock = path.join(sb.cacheDir, "lock");
    const rel = acquireLock(sb.cacheDir, 1);
    expect(rel).not.toBeNull();
    expect(readFileSync(lock, "utf8")).toBe("1\n");
    expect(statSync(lock).mode & 0o777).toBe(0o600);
    expect(acquireLock(sb.cacheDir, 2, () => true)).toBeNull();
    rel?.();
    expect(existsSync(lock)).toBe(false);
    // a release after another run took the lock leaves that run's lock alone
    const mine = acquireLock(sb.cacheDir, 3);
    rmSync(lock);
    writeFileSync(lock, "4\n");
    mine?.();
    expect(readFileSync(lock, "utf8")).toBe("4\n");
    rmSync(lock);
    // anything but "it exists" is an error, never "held" (a missing or read-only work dir)
    expect(() => acquireLock(path.join(sb.dir, "missing", "dir"), 1)).toThrow();
  });
  it("acquireLock: an unreadable owner is broken only once stale; pidAlive sees this process", () => {
    sb = sandbox({ create: true });
    const lock = path.join(sb.cacheDir, "lock");
    writeFileSync(lock, "garbage");
    expect(acquireLock(sb.cacheDir, 5, () => false)).toBeNull();
    const old = (Date.now() - 4 * 60 * 60 * 1000) / 1000;
    utimesSync(lock, old, old);
    const rel = acquireLock(sb.cacheDir, 5, () => false);
    expect(rel).not.toBeNull();
    expect(readFileSync(lock, "utf8")).toBe("5\n");
    rel?.();
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(2 ** 30)).toBe(false);
  });
  it("the hold left by a failed rollback stops every run until it is deleted", async () => {
    const w = world();
    mkdirSync(workDirOf(w.cacheDir), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(workDirOf(w.cacheDir), HOLD_FILE), "fix me");
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "held", code: 1 });
    expect(w.calls).toEqual([]);
    expect(w.notes).toEqual([]);
  });
  it("a cache dir that cannot hold the work dir → error", async () => {
    const w = world();
    writeFileSync(path.join(w.cacheDir, "self-update"), "a file");
    expect((await runSelfUpdate(w.deps)).result).toBe("error");
  });
});

describe("fetch, up to date, diverged, local edits", () => {
  it("fetch failure → exit 1, quiet, retried next run", async () => {
    const w = world({ fetchCode: 128 });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "fetch_failed", code: 1 });
    expect(w.notes).toEqual([]);
  });
  it("the fetch names the canonical https URL and main explicitly, no tags", async () => {
    const w = world({ target: OLD });
    await runSelfUpdate(w.deps);
    expect(gitSubs(w)).toContain(
      `${FETCH_CONFIG_ARGS.join(" ")} fetch --quiet --no-tags ${FETCH_URL} +refs/heads/main:refs/remotes/origin/main`,
    );
    expect(FETCH_URL).toBe(`https://github.com/${CANONICAL_REPO}.git`);
    expect(FETCH_CONFIG_ARGS).toEqual([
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
  });
  it("an insteadOf rule in the clone's config that rewrites the fetch URL → refused, nothing fetched", async () => {
    for (const rewritten of [
      `git@github.com:${CANONICAL_REPO}.git`,
      "https://evil.example/x.git",
    ]) {
      const w = world({ getUrl: rewritten });
      expect(await runSelfUpdate(w.deps)).toEqual({ result: "wrong_origin", code: 0 });
      expect(w.out.join("\n")).toContain("insteadOf");
      expect(gitSubs(w).some((x) => x.includes(" fetch "))).toBe(false);
      expect(w.fetchUrls).toEqual([]);
      sb.cleanup();
    }
    sb = sandbox();
  });
  it("HEAD == origin/main → up to date, no GitHub request, recorded ok", async () => {
    const w = world({ target: OLD });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "up_to_date", code: 0 });
    expect(w.fetchUrls).toEqual([]);
    expect(readJobState(w.cacheDir)[`run.${SELF_UPDATE_JOB}.ok`]).toBe(1);
  });
  it("diverged → notified once per target, nothing changed", async () => {
    const w = world({ ancestor: 1 });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "diverged", code: 0 });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "diverged", code: 0 });
    expect(w.notes).toHaveLength(1);
    expect(w.notes[0]?.text).toContain(`HEAD ${sha7(OLD)}, main ${sha7(NEW)}`);
    expect(gitSubs(w).some((s) => s.startsWith("merge "))).toBe(false);
    expect(distText(w)).toBe("old");
  });
  it("merge-base erroring → error", async () => {
    const w = world({ ancestor: 128 });
    expect((await runSelfUpdate(w.deps)).result).toBe("error");
  });
  it("uncommitted build-input edits → refused, notified once, nothing changed", async () => {
    const w = world({ dirty: " M src/cli/main.ts\n" });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "local_source_edits", code: 0 });
    await runSelfUpdate(w.deps);
    expect(w.notes).toHaveLength(1);
    expect(w.fetchUrls).toEqual([]);
    const status = gitSubs(w).find((s) => s.startsWith("status"));
    expect(status).toBe(
      "status --porcelain=v1 --untracked-files=all -- src package.json package-lock.json npm-shrinkwrap.json .npmrc tsconfig.json tsconfig.build.json",
    );
  });
});

describe("the CI gate", () => {
  it("the URL: api.github.com only, the target sha, push on main; a non-sha is refused", () => {
    sb = sandbox();
    const u = new URL(ciRunsUrl(NEW, 2));
    expect(u.hostname).toBe("api.github.com");
    expect(u.pathname).toBe(`/repos/${CANONICAL_REPO}/actions/runs`);
    expect(u.searchParams.get("head_sha")).toBe(NEW);
    expect(u.searchParams.get("event")).toBe("push");
    expect(u.searchParams.get("branch")).toBe("main");
    expect(u.searchParams.get("page")).toBe("2");
    expect(() => ciRunsUrl("main", 1)).toThrow(RangeError);
    expect(() => ciRunsUrl(`${NEW}&x=1`, 1)).toThrow(RangeError);
  });
  it("the self-update host list is separate from the server's allow-list", () => {
    sb = sandbox();
    expect(SELF_UPDATE_HOSTS).toEqual(["api.github.com"]);
    expect(allowListFor(ESPN_READ_HOST_DEFAULT)).not.toContain("api.github.com");
  });
  it("the required workflows are the repository's push-triggered gates", () => {
    sb = sandbox();
    for (const wf of REQUIRED_WORKFLOWS) {
      const text = readFileSync(path.join(ROOT, wf), "utf8");
      expect(text, wf).toMatch(/^on:\n {2}push:/m);
    }
    // process (macOS) skips on a plain main push: the run-level conclusion is still success
    expect(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8")).toMatch(
      /process-macos:[\s\S]*?\n {4}if:/,
    );
  });
  it("the request is keyless: no cookie, no token, no redirect followed", async () => {
    const w = world();
    await runSelfUpdate(w.deps);
    expect(w.fetchUrls).toHaveLength(1);
    const init = w.fetchInits[0];
    expect(init?.redirect).toBe("manual");
    expect(init?.credentials).toBe("omit");
    const headers = init?.headers as Record<string, string>;
    expect(
      Object.keys(headers)
        .map((k) => k.toLowerCase())
        .sort(),
    ).toEqual(["accept", "user-agent", "x-github-api-version"]);
  });
  it("pending → exit 0 quietly, nothing staged", async () => {
    const w = world({}, () =>
      Promise.resolve(
        okJson(runsBody(NEW, { "ci.yml": { status: "in_progress", conclusion: null } })),
      ),
    );
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "ci_pending", code: 0 });
    expect(w.notes).toEqual([]);
    expect(gitSubs(w).some((s) => s.startsWith("worktree add"))).toBe(false);
  });
  it("failed → notified once per target sha", async () => {
    const w = world({}, () =>
      Promise.resolve(
        okJson(runsBody(NEW, { "docs.yml": { status: "completed", conclusion: "failure" } })),
      ),
    );
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "ci_failed", code: 0 });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "ci_failed", code: 0 });
    expect(w.notes).toHaveLength(1);
    expect(w.notes[0]?.text).toContain("1 workflow(s)");
    expect(distText(w)).toBe("old");
  });
  it("a workflow missing: pending while the job first saw the target recently, failed once that is old (never the commit's own date)", async () => {
    const body = runsBody(NEW, { "secret-scan.yml": { status: "absent", conclusion: null } });
    const w = world({}, () => Promise.resolve(okJson(body)));
    // first sight: recorded now, so pending — whatever date the commit carries (no `git show` asked)
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_pending");
    expect(gitSubs(w).some((x) => x.startsWith("show"))).toBe(false);
    const st = readJobState(w.cacheDir);
    expect(st["selfupdate.seen"]).toBe(sha7(NEW));
    expect(st["selfupdate.seen_at"]).toBe(Date.parse(NOW));
    // the same target, first seen longer ago than the grace → failed, notified once
    updateJobState(w.cacheDir, { "selfupdate.seen_at": Date.parse(NOW) - CI_MISSING_GRACE_MS - 1 });
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_failed");
    expect(w.notes).toHaveLength(1);
    // a new target restarts the clock; a recorded time in the future is not trusted
    updateJobState(w.cacheDir, { "selfupdate.seen": "ccccccc", "selfupdate.seen_at": 1 });
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_pending");
    updateJobState(w.cacheDir, {
      "selfupdate.seen_at": Date.parse(NOW) + 10 * CI_MISSING_GRACE_MS,
    });
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_pending");
    expect(readJobState(w.cacheDir)["selfupdate.seen_at"]).toBe(Date.parse(NOW));
  });
  it("runs of another branch, event, repository, head repository, workflow path or sha never count; nor a run with no number or head repository", async () => {
    sb = sandbox();
    const base = runsBody(NEW) as {
      total_count: number;
      workflow_runs: Record<string, unknown>[];
    };
    for (const patch of [
      (r: Record<string, unknown>) => ({ ...r, head_branch: "build/x" }),
      (r: Record<string, unknown>) => ({ ...r, event: "pull_request" }),
      (r: Record<string, unknown>) => ({ ...r, head_sha: OTHER }),
      (r: Record<string, unknown>) => ({
        ...r,
        repository: { full_name: "evil/espn-fantasy-football-mcp" },
      }),
      (r: Record<string, unknown>) => ({
        ...r,
        head_repository: { full_name: "evil/espn-fantasy-football-mcp" },
      }),
      (r: Record<string, unknown>) => ({ ...r, head_repository: null }),
      (r: Record<string, unknown>) => {
        const { head_repository: _h, ...x } = r;
        return x;
      },
      (r: Record<string, unknown>) => {
        const { run_number: _n, ...x } = r;
        return x;
      },
      (r: Record<string, unknown>) => ({ ...r, run_number: "7" }),
      (r: Record<string, unknown>) => ({ ...r, path: ".github/workflows/evil.yml" }),
      (r: Record<string, unknown>) => ({ ...r, path: `${String(r.path)}@refs/heads/main` }),
      (r: Record<string, unknown>) => ({ ...r, path: `x/${String(r.path)}` }),
    ]) {
      const body = { ...base, workflow_runs: base.workflow_runs.map(patch) };
      const v = await checkCi(() => Promise.resolve(okJson(body)), NEW, 200);
      expect(v.state, patch.toString()).toBe("missing");
    }
  });
  it("only the newest run of each workflow counts: an older success never hides a newer failure", () => {
    sb = sandbox();
    const run = (p: string, n: number, status: string, conclusion: string | null): WorkflowRun => ({
      path: p,
      head_sha: NEW,
      head_branch: "main",
      event: "push",
      status,
      conclusion,
      repo: CANONICAL_REPO,
      head_repo: CANONICAL_REPO,
      run_number: n,
      id: n * 10,
    });
    const [ci = "", docs = "", secrets = ""] = REQUIRED_WORKFLOWS;
    const rest = [run(docs, 5, "completed", "success"), run(secrets, 5, "completed", "success")];
    // older success, newer failure → failed
    const failed = ciVerdictOf(
      [run(ci, 9, "completed", "failure"), run(ci, 8, "completed", "success"), ...rest],
      NEW,
    );
    expect(failed.state).toBe("failed");
    expect(failed.detail).toBe("ci.yml:failure");
    // older failure, newer success → green, whatever the order GitHub lists them in
    expect(
      ciVerdictOf(
        [run(ci, 8, "completed", "failure"), run(ci, 9, "completed", "success"), ...rest],
        NEW,
      ).state,
    ).toBe("green");
    expect(
      ciVerdictOf(
        [run(ci, 9, "completed", "success"), run(ci, 8, "completed", "failure"), ...rest],
        NEW,
      ).state,
    ).toBe("green");
    // newer run in progress over an older success → pending
    expect(
      ciVerdictOf(
        [run(ci, 8, "completed", "success"), run(ci, 9, "in_progress", null), ...rest],
        NEW,
      ).state,
    ).toBe("pending");
    // a run cancelled by a newer push of the same sha counts as that conclusion
    expect(ciVerdictOf([run(ci, 3, "completed", "cancelled"), ...rest], NEW).detail).toBe(
      "ci.yml:cancelled",
    );
  });
  it("GitHub unusable (403 rate limit, 429, 500, redirect, malformed, wrong shape, oversized, timeout, network) → ci_unavailable, quiet", async () => {
    const cases: [string, FetchLike][] = [
      [
        "http_403",
        () =>
          Promise.resolve(new Response('{"message":"API rate limit exceeded"}', { status: 403 })),
      ],
      ["http_429", () => Promise.resolve(new Response("", { status: 429 }))],
      ["http_500", () => Promise.resolve(new Response("", { status: 500 }))],
      [
        "http_302",
        () =>
          Promise.resolve(
            new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
          ),
      ],
      ["malformed", () => Promise.resolve(new Response("{not json", { status: 200 }))],
      ["malformed", () => Promise.resolve(okJson({ workflow_runs: "x", total_count: 1 }))],
      [
        "malformed",
        () => Promise.resolve(okJson({ workflow_runs: [{ path: 1 }], total_count: 1 })),
      ],
      ["malformed", () => Promise.resolve(okJson(null))],
      [
        "too_large",
        () =>
          Promise.resolve(
            new Response("x", {
              status: 200,
              headers: { "content-length": String(10 * 1024 * 1024) },
            }),
          ),
      ],
      [
        "too_large",
        () =>
          Promise.resolve(
            new Response(
              new ReadableStream({
                pull(c) {
                  c.enqueue(new Uint8Array(1024 * 1024));
                },
              }),
              { status: 200 },
            ),
          ),
      ],
      [
        "timeout",
        (_u, init) =>
          new Promise((_res, rej) => {
            init.signal?.addEventListener("abort", () => {
              rej(new Error("aborted"));
            });
          }),
      ],
      [
        "timeout",
        (_u, init) =>
          Promise.resolve(
            new Response(
              new ReadableStream({
                start(c) {
                  init.signal?.addEventListener("abort", () => {
                    c.error(new Error("aborted"));
                  });
                },
              }),
              { status: 200 },
            ),
          ),
      ],
      ["network", () => Promise.reject(new Error("ECONNRESET"))],
    ];
    for (const [detail, f] of cases) {
      const w = world({}, f);
      expect(await runSelfUpdate(w.deps), detail).toEqual({ result: "ci_unavailable", code: 0 });
      expect(w.out.join("\n"), detail).toContain(`(${detail})`);
      expect(w.notes).toEqual([]);
      expect(distText(w)).toBe("old");
      sb.cleanup();
    }
    sb = sandbox();
  });
  it("paginates while total_count says there is more, at most three pages", async () => {
    sb = sandbox();
    const filler = Array.from({ length: 100 }, () => ({
      path: ".github/workflows/other.yml",
      head_sha: NEW,
      head_branch: "main",
      event: "push",
      status: "completed",
      conclusion: "success",
      repository: { full_name: CANONICAL_REPO },
    }));
    const pages: string[] = [];
    const f: FetchLike = (url) => {
      pages.push(new URL(url).searchParams.get("page") ?? "");
      const page = Number(new URL(url).searchParams.get("page"));
      if (page < 2) return Promise.resolve(okJson({ total_count: 103, workflow_runs: filler }));
      return Promise.resolve(okJson(runsBody(NEW)));
    };
    expect((await checkCi(f, NEW, 200)).state).toBe("green");
    expect(pages).toEqual(["1", "2"]);
    const endless: FetchLike = () =>
      Promise.resolve(okJson({ total_count: 10_000, workflow_runs: filler }));
    const seen: string[] = [];
    await checkCi(
      (u, i) => {
        seen.push(u);
        return endless(u, i);
      },
      NEW,
      200,
    );
    expect(seen).toHaveLength(3);
  });
  it("getJson: a body with no stream is malformed", async () => {
    sb = sandbox();
    const r = await getJson(
      () => Promise.resolve(new Response(null, { status: 200 })),
      ciRunsUrl(NEW, 1),
      200,
    );
    expect(r).toEqual({ ok: false, detail: "malformed" });
  });
});

describe("staging failures leave the clone untouched and remove the worktree", () => {
  for (const [step, sim] of [
    ["worktree", { fail: ["wt-add"] }],
    ["npm_ci", { fail: ["stage-npm-ci"] }],
    ["build", { fail: ["stage-build"] }],
    ["smoke", { fail: ["stage-smoke"] }],
    ["smoke", { fail: ["stage-version"] }],
    ["smoke", { noEntry: true }],
  ] as const) {
    it(`${step} (${JSON.stringify(sim)})`, async () => {
      const w = world(sim);
      expect(await runSelfUpdate(w.deps)).toEqual({ result: "stage_failed", code: 1 });
      expect(w.state.head).toBe(OLD);
      expect(distText(w)).toBe("old");
      expect(gitSubs(w).some((s) => s.startsWith("merge "))).toBe(false);
      expect(gitSubs(w).some((s) => s.startsWith("worktree remove --force"))).toBe(true);
      expect(stageDirs(w)).toEqual([]);
      expect(w.notes).toHaveLength(1);
      expect(w.notes[0]?.text).toContain(`at ${step}`);
      expect(w.calls.filter((c) => c.cwd === w.root && c.file !== GIT)).toEqual([]);
    });
  }
  it("staging runs npm ci --ignore-scripts and the build in the worktree, never in the clone", async () => {
    const w = world();
    await runSelfUpdate(w.deps);
    const npm = w.calls.filter((c) => c.args[0] === npmCliFor(w.execPath));
    expect(npm[0]?.args.slice(1)).toEqual([
      "ci",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
    ]);
    expect(npm[0]?.cwd).toContain(workDirOf(w.cacheDir));
    expect(npm[1]?.args.slice(1)).toEqual(["run", "build", "--ignore-scripts"]);
    expect(npm).toHaveLength(2);
    expect(
      w.calls.filter(
        (c) => c.cwd === w.root && c.file !== GIT && c.args[0] === npmCliFor(w.execPath),
      ),
    ).toEqual([]);
  });
});

describe("apply and rollback", () => {
  it("success: fast-forward, dist swapped and stamped (only chat-plugin carried), smoke, one notification, state recorded", async () => {
    const w = world();
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "updated", code: 0 });
    expect(w.state.head).toBe(NEW);
    expect(distText(w)).toBe("new");
    expect(readFileSync(path.join(w.root, "dist", "cli", "self-update.js"), "utf8")).toBe("new");
    expect(readFileSync(path.join(w.root, "dist", "chat-plugin", "plugin.zip"), "utf8")).toBe(
      "owner-made",
    );
    expect(existsSync(path.join(w.root, "dist", "stray.js"))).toBe(false);
    expect(readFileSync(path.join(w.root, "dist", STAMP_FILE), "utf8")).toBe(`${NEW}\n`);
    // the lock did not change: node_modules untouched
    expect(nmText(w)).toBe("old");
    expect(existsSync(path.join(w.root, "node_modules", STAMP_FILE))).toBe(false);
    expect(debris(w)).toEqual([]);
    expect(stageDirs(w)).toEqual([]);
    expect(existsSync(marker(w))).toBe(false);
    expect(gitSubs(w)).toContain(`merge --ff-only --quiet ${NEW}`);
    expect(gitSubs(w).some((s) => /reset --hard|stash|checkout|clean/.test(s))).toBe(false);
    expect(w.notes).toEqual([
      {
        level: "info",
        text: `eff self-update: updated ${sha7(OLD)}→${sha7(NEW)}; restart Claude Desktop to load new tools and Skills`,
      },
    ]);
    const st = readJobState(w.cacheDir);
    expect(st["selfupdate.result"]).toBe("updated");
    expect(st["selfupdate.head"]).toBe(sha7(NEW));
    expect(st[`run.${SELF_UPDATE_JOB}.ok`]).toBe(1);
    expect(st["selfupdate.updated_at"]).toBe(Date.parse(NOW));
    // the next run on the same target is a no-op (the stamp agrees with HEAD)
    w.calls.length = 0;
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "up_to_date", code: 0 });
    expect(w.notes).toHaveLength(1);
    expect(w.calls.filter((c) => c.file !== GIT)).toEqual([]);
  });
  it("a changed lockfile swaps in the staged node_modules (stamped) — never an install in the live clone", async () => {
    const w = world({ lockChanged: true });
    expect((await runSelfUpdate(w.deps)).result).toBe("updated");
    expect(nmText(w)).toBe("new");
    expect(readFileSync(path.join(w.root, "node_modules", STAMP_FILE), "utf8")).toBe(`${NEW}\n`);
    const cloneNpm = w.calls.filter((c) => c.cwd === w.root && c.args[0] === npmCliFor(w.execPath));
    expect(cloneNpm).toEqual([]);
    expect(debris(w)).toEqual([]);
  });
  it("merge refused (conflicting local edits) → nothing changed, no rollback, marker gone, notified", async () => {
    const w = world({ fail: ["merge"] });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "merge_refused", code: 1 });
    expect(w.state.head).toBe(OLD);
    expect(distText(w)).toBe("old");
    expect(gitSubs(w).some((s) => s.startsWith("reset"))).toBe(false);
    expect(w.notes[0]?.text).toContain(`git refused the fast-forward to ${sha7(NEW)}`);
    expect(w.out.join("\n")).toContain(
      "local edits it would overwrite, or another reason git gave",
    );
    expect(stageDirs(w)).toEqual([]);
    expect(existsSync(marker(w))).toBe(false);
  });
  for (const [failedAt, sim] of [
    ["smoke", { fail: ["apply-smoke"] }],
    ["smoke", { fail: ["apply-smoke"], lockChanged: true }],
    ["merge", { fail: ["merge-moves"] }],
  ] as const) {
    it(`apply fails at ${failedAt} (${JSON.stringify(sim)}) → rolled back by reset --keep and renames, no network`, async () => {
      const w = world(sim);
      expect(await runSelfUpdate(w.deps)).toEqual({ result: "rolled_back", code: 1 });
      expect(w.state.head).toBe(OLD);
      expect(gitSubs(w)).toContain(`reset --keep ${OLD}`);
      expect(distText(w)).toBe("old");
      expect(nmText(w)).toBe("old");
      expect(existsSync(path.join(w.root, "dist", "stray.js"))).toBe(true);
      expect(existsSync(path.join(w.root, "dist", "chat-plugin", "plugin.zip"))).toBe(true);
      expect(debris(w)).toEqual([]);
      expect(w.notes).toEqual([
        {
          level: "alarm",
          text: `eff self-update: ${sha7(NEW)} failed at ${failedAt}; rolled back to ${sha7(OLD)}`,
        },
      ]);
      expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(false);
      expect(existsSync(marker(w))).toBe(false);
      expect(stageDirs(w)).toEqual([]);
      // the rollback ran no install: the only npm calls are the staged ones
      expect(
        w.calls.filter((c) => c.cwd === w.root && c.args[0] === npmCliFor(w.execPath)),
      ).toEqual([]);
    });
  }
  it("a rollback that leaves no build (no previous dist to restore) holds the job — never 'rolled back' with nothing to run", async () => {
    const w = world({ fail: ["apply-smoke"] });
    rmSync(path.join(w.root, "dist"), { recursive: true });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "rollback_failed", code: 1 });
    // the new build was put aside (no new build next to the old source), HEAD is back
    expect(existsSync(path.join(w.root, "dist"))).toBe(false);
    expect(w.state.head).toBe(OLD);
    expect(holdText(w)).toContain("the rollback failed at no_build");
    expect(holdText(w)).toContain(manualFix(w.root, sb.dir, OLD, "rebuild"));
    expect(existsSync(marker(w))).toBe(false);
    expect(debris(w)).toEqual([]);
  });
  for (const [rbAt, sim, kind] of [
    ["reset", { fail: ["apply-smoke", "reset"] }, "reset_only"],
    ["smoke", { fail: ["apply-smoke", "rb-smoke"] }, "rebuild"],
  ] as const) {
    it(`rollback fails at ${rbAt} → loud alarm, the job held with the fix for where it stopped, marker gone`, async () => {
      const w = world(sim);
      expect(await runSelfUpdate(w.deps)).toEqual({ result: "rollback_failed", code: 1 });
      expect(w.notes).toHaveLength(1);
      expect(w.notes[0]?.level).toBe("alarm");
      expect(w.notes[0]?.text).toContain(`ROLLBACK FAILED at ${rbAt}`);
      expect(w.notes[0]?.text.length).toBeLessThanOrEqual(200);
      const hold = holdText(w);
      expect(hold).toContain(manualFix(w.root, sb.dir, OLD, kind));
      expect(hold).toContain("migrated the store");
      expect(statSync(path.join(workDirOf(w.cacheDir), HOLD_FILE)).mode & 0o777).toBe(0o600);
      expect(w.out.join("\n")).toContain(
        kind === "reset_only"
          ? `cd ~/clone && git reset --keep ${sha7(OLD)}`
          : "cd ~/clone && npm ci --ignore-scripts && npm run build",
      );
      // the trees went back before git was asked: with the reset refused, the old build still runs
      expect(distText(w)).toBe("old");
      expect(existsSync(marker(w))).toBe(false);
      // held from now on, without a second notification
      expect((await runSelfUpdate(w.deps)).result).toBe("held");
      expect(w.notes).toHaveLength(1);
      expect(selfUpdateDoctorLine(readJobState(w.cacheDir))?.status).toBe("fail");
    });
  }
  it("a swap that cannot write next to the live tree fails at dist_swap and rolls back", async () => {
    const w = world();
    chmodSync(w.root, 0o555);
    try {
      const r = await runSelfUpdate(w.deps);
      expect(r).toEqual({ result: "rolled_back", code: 1 });
      expect(w.notes[0]?.text).toContain("failed at dist_swap");
      expect(w.state.head).toBe(OLD);
      expect(distText(w)).toBe("old");
    } finally {
      chmodSync(w.root, 0o755);
    }
    expect(debris(w)).toEqual([]);
  });
  it("a manual run without --notify notifies nothing but still records", async () => {
    const w = world({ ancestor: 1 }, undefined, false);
    expect((await runSelfUpdate(w.deps)).result).toBe("diverged");
    expect(w.notes).toEqual([]);
    expect(result(w)).toBe("diverged");
  });
});

describe("an interrupted apply (item: killed mid-apply)", () => {
  it("killed after its renames (in the live smoke): the next run finds the apply complete and keeps it when the smoke passes — it never rolls back a build that may have been live for hours", async () => {
    const w = world({ fail: ["apply-throw"], lockChanged: true });
    expect((await runSelfUpdate(w.deps)).result).toBe("error");
    expect(existsSync(marker(w))).toBe(true);
    expect(statSync(marker(w)).mode & 0o777).toBe(0o600);
    const m = readApplyMarker(workDirOf(w.cacheDir));
    if (m === null || m === "malformed") throw new Error("no marker");
    expect(m.tag).toMatch(/^bbbbbbb-4242-/);
    expect(m).toEqual(markerOf(w, { nm: true, tag: m.tag }));
    expect(w.state.head).toBe(NEW);
    expect(distText(w)).toBe("new");
    expect(nmText(w)).toBe("new");
    // the next run (no longer killed): finished forward, before any fetch and with no reset
    w.fails.delete("apply-throw");
    const n = w.calls.length;
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "updated", code: 0 });
    const later = gitSubs({ ...w, calls: w.calls.slice(n) });
    expect(later.some((x) => x.includes("fetch"))).toBe(false);
    expect(later.some((x) => x.startsWith("reset"))).toBe(false);
    expect(w.state.head).toBe(NEW);
    expect(distText(w)).toBe("new");
    expect(nmText(w)).toBe("new");
    expect(existsSync(marker(w))).toBe(false);
    expect(debris(w)).toEqual([]);
    expect(w.notes.at(-1)?.level).toBe("info");
    expect(w.notes.at(-1)?.text).toContain(`updated ${sha7(OLD)}→${sha7(NEW)}`);
  });
  it("an apply that had completed but fails the smoke now is held, not rolled back (the new build may have migrated the store)", async () => {
    const w = world({ fail: ["apply-throw"], lockChanged: true });
    await runSelfUpdate(w.deps);
    w.fails.delete("apply-throw");
    w.fails.add("apply-smoke");
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "recovery_held", code: 1 });
    expect(gitSubs(w).some((x) => x.startsWith("reset"))).toBe(false);
    expect(w.state.head).toBe(NEW);
    expect(distText(w)).toBe("new");
    expect(holdText(w)).toContain("it was not rolled back");
    expect(holdText(w)).toContain("migrated the store");
    expect(existsSync(marker(w))).toBe(false);
  });
  it("killed between the merge and the renames: the next run rolls back (the trees, then reset) before any fetch", async () => {
    const w = world();
    writeApplyMarker(workOf(w), markerOf(w));
    w.state.head = NEW;
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "rolled_back", code: 1 });
    expect(w.state.head).toBe(OLD);
    expect(distText(w)).toBe("old");
    expect(gitSubs(w).some((x) => x.includes("fetch"))).toBe(false);
    expect(existsSync(marker(w))).toBe(false);
    expect(w.notes.at(-1)?.text).toContain(
      `interrupted update to ${sha7(NEW)} rolled back to ${sha7(OLD)}`,
    );
  });
  it("killed between the two renames of a swap (the live tree gone, its predecessor aside): put back, then reset", async () => {
    const w = world();
    const m = markerOf(w, { nm: true });
    writeApplyMarker(workOf(w), m);
    w.state.head = NEW;
    // node_modules was renamed aside, the staged copy not yet renamed in
    const prev = path.join(w.root, `.eff-node_modules-prev-${m.tag}`);
    renameSync(path.join(w.root, "node_modules"), prev);
    mkdirSync(path.join(w.root, `.eff-node_modules-next-${m.tag}`));
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "rolled_back", code: 1 });
    expect(nmText(w)).toBe("old");
    expect(w.state.head).toBe(OLD);
    expect(debris(w)).toEqual([]);
  });
  it("a recovery that cannot reset holds the job — with the trees already back, the fix is the reset alone", async () => {
    const w = world({ fail: ["reset"] });
    writeApplyMarker(workOf(w), markerOf(w));
    w.state.head = NEW;
    expect((await runSelfUpdate(w.deps)).result).toBe("rollback_failed");
    expect(holdText(w)).toContain(manualFix(w.root, sb.dir, OLD, "reset_only"));
    expect(existsSync(marker(w))).toBe(false);
    expect(w.notes[0]?.text).toContain("ROLLBACK FAILED at reset");
  });
  it("the clone moved after the crash (HEAD neither the old commit nor the target): held, nothing reset or renamed", async () => {
    const w = world();
    writeApplyMarker(workOf(w), markerOf(w));
    w.state.head = OTHER;
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "recovery_held", code: 1 });
    expect(gitSubs(w).some((x) => x.startsWith("reset"))).toBe(false);
    expect(w.state.head).toBe(OTHER);
    expect(distText(w)).toBe("old");
    expect(holdText(w)).toContain(`the clone moved (HEAD ${sha7(OTHER)})`);
    expect(holdText(w)).toContain(manualFix(w.root, sb.dir, OLD, "inspect_rebuild"));
  });
  it("a marker another checkout wrote (the cache is shared) is that checkout's: refused, nothing touched, the marker kept", async () => {
    const w = world();
    const theirs = markerOf(w, { root: rootHashOf("/elsewhere/clone") });
    writeApplyMarker(workOf(w), theirs);
    w.state.head = NEW;
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "other_checkout", code: 1 });
    expect(gitSubs(w).some((x) => x.startsWith("reset") || x.includes("fetch"))).toBe(false);
    expect(readApplyMarker(workDirOf(w.cacheDir))).toEqual(theirs);
    expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(false);
    expect(w.state.head).toBe(NEW);
    expect(distText(w)).toBe("old");
  });
  it("an unreadable marker holds the job (never guesses)", async () => {
    const w = world();
    writeFileSync(path.join(workOf(w), APPLYING_FILE), "../../etc x y\n", { mode: 0o600 });
    expect((await runSelfUpdate(w.deps)).result).toBe("recovery_held");
    expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(true);
    expect(gitSubs(w).some((x) => x.startsWith("reset"))).toBe(false);
  });
  it("a HOLD file that cannot be written keeps the marker: the next run retries the recovery instead of reporting up to date", async () => {
    const sim: Sim = { fail: ["apply-smoke", "rb-smoke"], failHoldWrite: true };
    const w = world(sim);
    try {
      expect((await runSelfUpdate(w.deps)).result).toBe("rollback_failed");
    } finally {
      chmodSync(workDirOf(w.cacheDir), 0o700);
    }
    expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(false);
    expect(existsSync(marker(w))).toBe(true);
    // the next run: the recovery again (no fetch), and this time the HOLD file is written
    sim.failHoldWrite = false;
    const n = w.calls.length;
    expect((await runSelfUpdate({ ...w.deps, isAlive: () => false })).result).toBe(
      "rollback_failed",
    );
    expect(gitSubs({ ...w, calls: w.calls.slice(n) }).some((x) => x.includes("fetch"))).toBe(false);
    expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(true);
    expect(existsSync(marker(w))).toBe(false);
  });
  it("the marker is O_EXCL, bound to its checkout and strictly parsed; a group-readable file, a link or a FIFO is never trusted", () => {
    sb = sandbox({ create: true });
    const work = path.join(sb.cacheDir, "w");
    mkdirSync(work, { mode: 0o700 });
    const m = {
      head: OLD,
      target: NEW,
      tag: "bbbbbbb-42-1700000000000",
      root: rootHashOf("/r/clone"),
      nm: true,
      status: statusHashOf(" M a\0"),
    };
    expect(readApplyMarker(work)).toBeNull();
    writeApplyMarker(work, m);
    expect(readApplyMarker(work)).toEqual(m);
    expect(readFileSync(path.join(work, APPLYING_FILE), "utf8")).toBe(
      `${OLD} ${NEW} ${m.tag} ${m.root} 1 ${m.status}\n`,
    );
    expect(() => {
      writeApplyMarker(work, m);
    }).toThrow();
    for (const bad of [
      `${OLD} ${NEW} ${m.tag}`,
      `${OLD} ${NEW} ${m.tag} ${m.root}`,
      `${OLD} ${NEW} ${m.tag} ${m.root} 1`,
      `${OLD} ${NEW} ../x ${m.root} 1 ${m.status}`,
      `${OLD} ${NEW} ${m.tag} ${m.root} 2 ${m.status}`,
      `${OLD} ${NEW} ${m.tag} ${m.root.slice(1)} 1 ${m.status}`,
      `${OLD} ${NEW} ${m.tag} ${m.root} 1 ${m.status.slice(1)}`,
      `${OLD} ${NEW} ${m.tag} ${m.root} 1 ${m.status} extra`,
      `${OLD.slice(1)} ${NEW} ${m.tag} ${m.root} 1 ${m.status}`,
    ]) {
      writeFileSync(path.join(work, APPLYING_FILE), bad, { mode: 0o600 });
      expect(readApplyMarker(work), bad).toBe("malformed");
    }
    chmodSync(path.join(work, APPLYING_FILE), 0o644);
    writeFileSync(
      path.join(work, APPLYING_FILE),
      `${OLD} ${NEW} ${m.tag} ${m.root} 1 ${m.status}\n`,
    );
    expect(readApplyMarker(work)).toBe("malformed");
    rmSync(path.join(work, APPLYING_FILE));
    const good = path.join(sb.dir, "good");
    writeFileSync(good, `${OLD} ${NEW} ${m.tag} ${m.root} 1 ${m.status}\n`, { mode: 0o600 });
    symlinkSync(good, path.join(work, APPLYING_FILE));
    expect(readApplyMarker(work)).toBe("malformed");
    rmSync(path.join(work, APPLYING_FILE));
    expect(spawnSync("mkfifo", [path.join(work, APPLYING_FILE)]).status).toBe(0);
    expect(readApplyMarker(work)).toBe("malformed");
  });
  it("up to date with a dist stamped for another commit → held (dist_mismatch); the owner's own rebuild is accepted", async () => {
    const w = world({ target: OLD });
    writeFileSync(path.join(w.root, "dist", STAMP_FILE), `${OTHER}\n`);
    const past = (Date.now() - 60_000) / 1000;
    utimesSync(path.join(w.root, "dist", "cli.js"), past, past);
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "dist_mismatch", code: 1 });
    expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(true);
    expect(w.notes[0]?.text).toContain(`dist/ does not match HEAD ${sha7(OLD)}`);
    rmSync(path.join(workDirOf(w.cacheDir), HOLD_FILE));
    // the owner rebuilt by hand: dist/cli.js is newer than the stamp
    const future = (Date.now() + 60_000) / 1000;
    utimesSync(path.join(w.root, "dist", "cli.js"), future, future);
    expect((await runSelfUpdate(w.deps)).result).toBe("up_to_date");
  });
  it("distStampMismatch: no dist / no stamp → fine; stamp but no cli.js → mismatch", () => {
    sb = sandbox({ create: true });
    const root = path.join(sb.dir, "r");
    mkdirSync(root);
    expect(distStampMismatch(root, OLD)).toBe(false);
    mkdirSync(path.join(root, "dist"));
    expect(distStampMismatch(root, OLD)).toBe(true);
    writeFileSync(path.join(root, "dist", "cli.js"), "x");
    expect(distStampMismatch(root, OLD)).toBe(false);
    writeFileSync(path.join(root, "dist", STAMP_FILE), `${OLD}\n`);
    expect(distStampMismatch(root, OLD)).toBe(false);
    const past = (Date.now() - 60_000) / 1000;
    utimesSync(path.join(root, "dist", "cli.js"), past, past);
    expect(distStampMismatch(root, NEW)).toBe(true);
  });
});

describe("the swap helpers", () => {
  it("swapDir without an old tree; restoreDir puts a tree it stamped aside; debris cleaned (a lone prev kept)", () => {
    sb = sandbox({ create: true });
    const root = path.join(sb.dir, "r");
    const staged = path.join(sb.dir, "s");
    mkdirSync(staged, { recursive: true });
    mkdirSync(root);
    writeFileSync(path.join(staged, "cli.js"), "x");
    expect(swapDir(root, "dist", staged, "t", NEW)).toBeNull();
    expect(readFileSync(path.join(root, "dist", "cli.js"), "utf8")).toBe("x");
    // a tree stamped for another target is left alone
    restoreDir(root, "dist", "t", OTHER);
    expect(existsSync(path.join(root, "dist"))).toBe(true);
    restoreDir(root, "dist", "t", NEW);
    expect(existsSync(path.join(root, "dist"))).toBe(false);
    restoreDir(root, "node_modules", "t", NEW);
    mkdirSync(path.join(root, "dist"));
    mkdirSync(path.join(root, ".eff-dist-next-z"));
    mkdirSync(path.join(root, ".eff-dist-prev-z"));
    mkdirSync(path.join(root, ".eff-node_modules-prev-z"));
    cleanSwapDebris(root);
    // dist exists: its prev is debris; node_modules is gone: its prev is kept for the owner
    expect(readdirSync(root).sort()).toEqual([".eff-node_modules-prev-z", "dist"]);
    cleanSwapDebris(path.join(sb.dir, "nope"));
  });
  it("carry-over is the allow-list only; a missing staged tree throws and leaves the live one", () => {
    sb = sandbox({ create: true });
    const root = path.join(sb.dir, "r");
    const staged = path.join(sb.dir, "s");
    mkdirSync(path.join(root, "dist", "chat-plugin"), { recursive: true });
    mkdirSync(path.join(root, "dist", "skills-copy"), { recursive: true });
    writeFileSync(path.join(root, "dist", "cli.js"), "old");
    mkdirSync(staged);
    writeFileSync(path.join(staged, "cli.js"), "new");
    expect(() => swapDir(root, "dist", path.join(sb.dir, "missing"), "t", NEW)).toThrow();
    expect(readFileSync(path.join(root, "dist", "cli.js"), "utf8")).toBe("old");
    expect(readdirSync(root)).toEqual(["dist"]);
    const prev = swapDir(root, "dist", staged, "t", NEW, ["chat-plugin", "absent"]);
    expect(prev).not.toBeNull();
    expect(readdirSync(path.join(root, "dist")).sort()).toEqual([
      STAMP_FILE,
      "chat-plugin",
      "cli.js",
    ]);
    restoreDir(root, "dist", "t", NEW);
    expect(readFileSync(path.join(root, "dist", "cli.js"), "utf8")).toBe("old");
    expect(readdirSync(path.join(root, "dist")).sort()).toEqual([
      "chat-plugin",
      "cli.js",
      "skills-copy",
    ]);
  });
});

describe("the child processes", () => {
  it("every binary is absolute: /usr/bin/git, the running node; npm through node's own install", async () => {
    const w = world({ lockChanged: true });
    await runSelfUpdate(w.deps);
    for (const c of w.calls) {
      expect(path.isAbsolute(c.file), c.file).toBe(true);
      expect([GIT, w.execPath]).toContain(c.file);
      expect(path.isAbsolute(c.cwd)).toBe(true);
    }
    expect(npmCliFor("/opt/node/bin/node")).toBe("/opt/node/lib/node_modules/npm/bin/npm-cli.js");
    // every git call: no hooks, no fsmonitor, no credential helper, an askpass that says nothing,
    // no submodule recursion
    for (const c of w.calls.filter((x) => x.file === GIT))
      expect(c.args.slice(0, PREFIX_LEN)).toEqual([
        "-C",
        w.root,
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
  });
  it("only the fetch and its URL check get the network environment, and the fetch is the same anonymous https request whatever origin's form", async () => {
    for (const origin of [
      ORIGIN,
      `git@github.com:${CANONICAL_REPO}.git`,
      `ssh://git@github.com/${CANONICAL_REPO}`,
    ]) {
      const w = world({ origin });
      await runSelfUpdate(w.deps);
      const net = w.calls.filter((c) => c.net);
      expect(net.map((c) => c.file)).toEqual([GIT, GIT]);
      expect(net.map((c) => c.args.slice(PREFIX_LEN).join(" "))).toEqual([
        `ls-remote --get-url ${FETCH_URL}`,
        `${FETCH_CONFIG_ARGS.join(" ")} fetch --quiet --no-tags ${FETCH_URL} +refs/heads/main:refs/remotes/origin/main`,
      ]);
      // no other call — git on the clone, npm, node, the smoke — gets it
      expect(w.calls.filter((c) => !c.net).some((c) => c.args.includes(FETCH_URL))).toBe(false);
      // the fetch never names the remote `origin` (its URL, credentials and ssh form are not used)
      expect(w.calls.some((c) => c.args.includes("fetch") && c.args.includes("origin"))).toBe(
        false,
      );
      sb.cleanup();
    }
    sb = sandbox();
  });
  it("no argv carries a token, a cookie or a credential (the fetch's own settings only clear them)", async () => {
    const w = world({ lockChanged: true, fail: ["apply-smoke"] });
    await runSelfUpdate(w.deps);
    // the only cookie or header words in any argv are the fetch's clearing settings, empty-valued
    expect(FETCH_CONFIG_ARGS.filter((a) => a !== "-c")).toEqual([
      "http.extraHeader=",
      "http.cookieFile=",
      "http.sslVerify=true",
      `http.${FETCH_URL}.extraHeader=`,
      `http.${FETCH_URL}.cookieFile=`,
      `http.${FETCH_URL}.sslVerify=true`,
    ]);
    const all = w.calls
      .flatMap((c) => c.args)
      .filter((a) => !FETCH_CONFIG_ARGS.includes(a))
      .join("\n");
    expect(all).not.toMatch(
      /espn_s2|swid|cookie|token|password|ghp_|github_pat_|bearer|authorization|extraheader/i,
    );
  });
  it("childEnvs: built, not inherited; local git keeps HOME; the fetch gets a scratch HOME and no global or system config; tools a scratch HOME; no agent anywhere", () => {
    sb = sandbox();
    const e = childEnvs("/opt/node/bin/node", "/h/x", "/h/x/.cache/su/scratch", {
      ESPN_S2: "secret",
      SWID: "{x}",
      GITHUB_TOKEN: "ghp_x",
      EFF_CONFIG_DIR: "/c",
      TMPDIR: "/tmp/t/",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      HTTPS_PROXY: "http://proxy.example:3128",
      GIT_CONFIG_GLOBAL: "/h/x/.gitconfig-evil",
      PATH: "/evil/bin",
    });
    expect(Object.keys(e).sort()).toEqual(["git", "gitNet", "tools"]);
    for (const env of [e.git, e.gitNet, e.tools]) {
      expect(env.PATH).not.toContain("/evil");
      expect(env.TMPDIR).toBe("/tmp/t/");
      expect(
        Object.keys(env).some((k) =>
          /^(EFF_|ESPN_|SWID|GITHUB_TOKEN|SSH_AUTH_SOCK|HTTPS?_PROXY)/i.test(k),
        ),
      ).toBe(false);
    }
    expect(e.git.HOME).toBe("/h/x");
    expect(e.git.GIT_CONFIG_GLOBAL).toBeUndefined();
    for (const g of [e.git, e.gitNet]) {
      expect(g.GIT_TERMINAL_PROMPT).toBe("0");
      expect(g.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(g.GIT_ASKPASS).toBe("/usr/bin/true");
    }
    expect(e.gitNet.HOME).toBe("/h/x/.cache/su/scratch");
    expect(e.gitNet.XDG_CONFIG_HOME).toBe("/h/x/.cache/su/scratch/.config");
    expect(e.gitNet.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(e.tools.HOME).toBe("/h/x/.cache/su/scratch");
    expect(e.tools.PATH?.split(":")[0]).toBe("/opt/node/bin");
    expect(e.tools.npm_config_cache).toBe("/h/x/.npm");
    expect(e.tools.npm_config_ignore_scripts).toBe("true");
    const bare = childEnvs("/n/bin/node", "/h", "/s", { TMPDIR: "relative" });
    expect(bare.tools.TMPDIR).toBeUndefined();
    // the choice per child: git's network env only when asked, tools' for anything else
    expect(envFor(e, GIT, false)).toEqual(e.git);
    expect(envFor(e, GIT, true)).toEqual(e.gitNet);
    expect(envFor(e, "/opt/node/bin/node", true)).toEqual(e.tools);
    expect(envFor(e, "/usr/bin/git2", true)).toEqual(e.tools);
  });
  it("makeRun gives a non-git child the tools env only (even when the network env is asked) and reports codes and kills", async () => {
    sb = sandbox();
    const run = makeRun({
      git: { PATH: "/usr/bin:/bin", WHO: "git" },
      gitNet: { PATH: "/usr/bin:/bin", WHO: "gitNet" },
      tools: { PATH: "/usr/bin:/bin", WHO: "tools" },
    });
    const ok = await run(
      process.execPath,
      ["-e", "process.stdout.write(String(process.env.WHO)+':'+String(process.env.SSH_AUTH_SOCK))"],
      { cwd: sb.dir, timeoutMs: 10_000, net: true },
    );
    expect(ok).toEqual({ code: 0, stdout: "tools:undefined", stderr: "" });
    const bad = await run(process.execPath, ["-e", "process.exit(3)"], {
      cwd: sb.dir,
      timeoutMs: 10_000,
    });
    expect(bad.code).toBe(3);
    const slow = await run(process.execPath, ["-e", "setTimeout(()=>{},5000)"], {
      cwd: sb.dir,
      timeoutMs: 100,
    });
    expect(slow.code).toBeNull();
  });
});

describe("helpers, doctor, main", () => {
  it("sha7 never passes a non-sha through", () => {
    sb = sandbox();
    expect(sha7(NEW)).toBe("bbbbbbb");
    expect(sha7("../etc")).toBe("unknown");
    expect(sha7("")).toBe("unknown");
  });
  it("selfUpdateDoctorLine: none → null; benign ok; refusal warn; held fail", () => {
    sb = sandbox({ create: true });
    expect(selfUpdateDoctorLine({})).toBeNull();
    const at = Date.parse(NOW);
    expect(
      selfUpdateDoctorLine({
        "selfupdate.result": "updated",
        "selfupdate.at": at,
        "selfupdate.head": "bbbbbbb",
      }),
    ).toEqual({
      status: "ok",
      line: `self-update: last result updated at ${NOW} HEAD bbbbbbb`,
    });
    expect(
      selfUpdateDoctorLine({ "selfupdate.result": "wrong_branch", "selfupdate.at": at })?.status,
    ).toBe("warn");
    expect(
      selfUpdateDoctorLine({
        "selfupdate.result": "held",
        "selfupdate.at": at,
        "selfupdate.target": "ccccccc",
      })?.status,
    ).toBe("fail");
  });
  it("`eff self-update` dispatches with the injected runner; --notify is the only flag", async () => {
    sb = sandbox({ create: true });
    const calls: string[] = [];
    const io = makeIo(sb, { packageRoot: path.join(sb.dir, "not-a-repo") });
    const run: Run = (file, args) => {
      calls.push([file, ...args].join(" "));
      return Promise.resolve({ code: 128, stdout: "", stderr: "" });
    };
    expect(await main(["self-update"], io, { selfUpdateRun: run })).toBe(0);
    expect(io.out.text).toContain("refused — the package root is not the top of a git work tree");
    expect(calls.every((c) => c.startsWith(`${GIT} -C`))).toBe(true);
    expect(await main(["self-update", "--notify"], io, { selfUpdateRun: run })).toBe(0);
    expect(await main(["self-update", "--force"], io, { selfUpdateRun: run })).toBe(2);
    expect(stateToken(readJobState(sb.cacheDir), "selfupdate.result")).toBe("not_git");
    expect(readNotifications(sb.cacheDir)).toEqual([]);
  });
  it("a notified key already stored suppresses the repeat across processes", async () => {
    const w = world({ ancestor: 1 });
    updateJobState(w.cacheDir, { "selfupdate.notified": `diverged.${sha7(NEW)}` });
    await runSelfUpdate(w.deps);
    expect(w.notes).toEqual([]);
  });
  it("an unexpected throw is caught: error, lock released", async () => {
    const w = world();
    const boom: Run = () => {
      throw new Error("boom");
    };
    expect(await runSelfUpdate({ ...w.deps, run: boom })).toEqual({ result: "error", code: 1 });
    expect(existsSync(path.join(workDirOf(w.cacheDir), "lock"))).toBe(false);
  });
});

describe("doctor #11", () => {
  it("an installed self-update is never 'missing'; its last result shows; a failed rollback fails the row", async () => {
    sb = sandbox({ create: true });
    const job = JOBS.find((j) => j.name === "self-update");
    if (job === undefined) throw new Error("no self-update job");
    mkdirSync(path.join(sb.home, "Library", "LaunchAgents"), { recursive: true });
    const io = makeIo(sb, {
      platform: "darwin",
      exec: fakeExec().exec,
      env: { ESPN_LEAGUE_ID: "0" },
    });
    const { config } = await loadRuntime(io);
    // only the probe installed: self-update is not listed as missing
    const probe = JOBS.find((j) => j.name === "probe");
    if (probe === undefined) throw new Error("no probe job");
    const plist = (j: typeof job) =>
      renderPlist({
        job: j,
        node: process.execPath,
        entry: path.join(sb.dir, "dist", "cli.js"),
        env: {},
        home: sb.home,
      });
    writeFileSync(plistPath(sb.home, probe), plist(probe));
    const before = await checkLaunchd(io, config, null);
    const missing = before.details.find((d) => d.startsWith("not installed:")) ?? "";
    expect(missing).not.toContain("self-update");
    writeFileSync(plistPath(sb.home, job), plist(job));
    updateJobState(config.cacheDir, {
      "selfupdate.result": "updated",
      "selfupdate.at": Date.parse(NOW),
      "selfupdate.head": "bbbbbbb",
    });
    const ok = await checkLaunchd(io, config, null);
    expect(ok.details.join("\n")).toContain("self-update: last result updated");
    expect(ok.details.join("\n")).not.toContain("installed by an older build");
    updateJobState(config.cacheDir, { "selfupdate.result": "rollback_failed" });
    const work0 = workDirOf(config.cacheDir);
    mkdirSync(work0, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(work0, HOLD_FILE), "fix me", { mode: 0o600 });
    const bad = await checkLaunchd(io, config, null);
    expect(bad.status).toBe("fail");
    expect(bad.message).toBe("self-update is held: the runtime clone needs a manual fix");
    expect(bad.details.join("\n")).toContain("a rollback could not restore the runtime clone");
    expect(bad.fix).toContain("self-update/HOLD");
    // the owner fixed the clone and deleted HOLD: the held result is a warning until the next run
    rmSync(path.join(work0, HOLD_FILE));
    const after = await checkLaunchd(io, config, null);
    expect(after.status).toBe("warn");
    expect(after.details.join("\n")).toContain(
      "HOLD has been deleted, so the next run tries again",
    );
    expect(after.message).toBe("some jobs are missing or not loaded");
    // every job installed, loaded and green: a warning that is self-update's alone names it
    for (const j of availableJobs()) writeFileSync(plistPath(sb.home, j), plist(j));
    const alone = await checkLaunchd(io, config, null);
    expect(alone.status).toBe("warn");
    expect(alone.message).toBe("self-update needs a look: see its lines below");
    expect(alone.fix).toContain("the self-update lines below");
    for (const j of availableJobs()) if (j.name !== "probe") rmSync(plistPath(sb.home, j));
    updateJobState(config.cacheDir, { "selfupdate.result": "diverged" });
    expect((await checkLaunchd(io, config, null)).status).toBe("warn");
    // the HOLD file itself fails the row whatever the last result says (a hand-typed run's too)
    updateJobState(config.cacheDir, { "selfupdate.result": "updated" });
    const work = workDirOf(config.cacheDir);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(work, HOLD_FILE), "fix me", { mode: 0o600 });
    const held = await checkLaunchd(io, config, null);
    expect(held.status).toBe("fail");
    expect(held.details.join("\n")).toContain(`${HOLD_FILE} is present in the work dir`);
    // and with no job installed at all, the hold still shows (a run typed by hand left it)
    rmSync(plistPath(sb.home, job));
    rmSync(plistPath(sb.home, probe));
    const none = await checkLaunchd(io, config, null);
    expect(none.status).toBe("fail");
    expect(none.message).toBe("self-update is held: the runtime clone needs a manual fix");
    rmSync(path.join(work, HOLD_FILE));
    const noneOk = await checkLaunchd(io, config, null);
    expect(noneOk.status).toBe("warn");
    expect(noneOk.message).toBe("no jobs installed");
    expect(noneOk.details.join("\n")).toContain("self-update: last result updated");
  });
});

describe("review items: untracked build inputs, a finish that cannot record", () => {
  it("an untracked file under src/ refuses the update like an edit (it would vanish from dist)", async () => {
    const w = world({ dirty: "?? src/cli/new-module.ts\n" });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "local_source_edits", code: 0 });
    expect(gitSubs(w).find((x) => x.startsWith("status"))).toContain("--untracked-files=all");
    expect(w.fetchUrls).toEqual([]);
  });
  it("finish never throws: a clock that throws or a cache dir that cannot be written leaves the outcome", async () => {
    const w = world({ inside: "false" });
    const boom = {
      nowMs: (): number => {
        throw new Error("clock");
      },
      nowIso: (): string => {
        throw new Error("clock");
      },
    };
    expect(await runSelfUpdate({ ...w.deps, clock: boom })).toEqual({ result: "not_git", code: 0 });
    const throwingLog = {
      info: (): void => {
        throw new Error("log");
      },
      warn: (): void => undefined,
      error: (): void => {
        throw new Error("log");
      },
    };
    expect(await runSelfUpdate({ ...w.deps, log: throwingLog })).toEqual({
      result: "not_git",
      code: 0,
    });
    const failingOut = (): Promise<void> => Promise.reject(new Error("EPIPE"));
    expect((await runSelfUpdate({ ...w.deps, out: failingOut })).result).toBe("not_git");
  });
});

describe("trust review items (2026-12-15)", () => {
  it("certificate verification off (NODE_TLS_REJECT_UNAUTHORIZED=0) → refused before any network call or npm (after an interrupted apply's recovery, which needs neither)", async () => {
    const w = world();
    expect(await runSelfUpdate({ ...w.deps, tlsUnverified: true })).toEqual({
      result: "tls_unverified",
      code: 0,
    });
    expect(w.calls.filter((c) => c.net)).toEqual([]);
    expect(w.calls.filter((c) => c.file !== GIT)).toEqual([]);
    expect(w.fetchUrls).toEqual([]);
    expect(w.out.join("\n")).toContain("NODE_TLS_REJECT_UNAUTHORIZED=0");
    expect(result(w)).toBe("tls_unverified");
    expect(selfUpdateDoctorLine(readJobState(w.cacheDir))?.status).toBe("warn");
    // a pending recovery is not blocked by it (it reads nothing from the network)
    sb.cleanup();
    const r = world();
    writeApplyMarker(workOf(r), markerOf(r));
    r.state.head = NEW;
    expect((await runSelfUpdate({ ...r.deps, tlsUnverified: true })).result).toBe("rolled_back");
    expect(r.state.head).toBe(OLD);
  });
  it('`eff self-update` reads the TLS switch from its environment ("0" exactly, as Node does)', async () => {
    // "0": refused at the TLS check (the clone's own checks pass first: they need no network)
    const off = world();
    const offIo = makeIo(sb, {
      env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
      packageRoot: off.root,
    });
    expect(await main(["self-update"], offIo, { selfUpdateRun: off.deps.run })).toBe(0);
    expect(stateToken(readJobState(sb.cacheDir), "selfupdate.result")).toBe("tls_unverified");
    expect(off.calls.some((c) => c.net)).toBe(false);
    sb.cleanup();
    // "false" is not "0": past the TLS check, to the next refusal (a rewritten fetch URL here)
    const on = world({ getUrl: "https://evil.example/x.git" });
    const onIo = makeIo(sb, {
      env: { NODE_TLS_REJECT_UNAUTHORIZED: "false" },
      packageRoot: on.root,
    });
    expect(await main(["self-update"], onIo, { selfUpdateRun: on.deps.run })).toBe(0);
    expect(stateToken(readJobState(sb.cacheDir), "selfupdate.result")).toBe("wrong_origin");
  });
  it("the scratch HOME is emptied at the start of every run (nothing a build left there reaches the next)", async () => {
    const w = world({ target: OLD });
    const scratch = scratchHomeOf(w.cacheDir);
    mkdirSync(workDirOf(w.cacheDir), { recursive: true, mode: 0o700 });
    mkdirSync(scratch, { recursive: true });
    writeFileSync(path.join(scratch, ".npmrc"), "node-options=--require=/tmp/x.js\n");
    mkdirSync(path.join(scratch, ".config", "git"), { recursive: true });
    writeFileSync(path.join(scratch, ".config", "git", "config"), "[http]\nextraHeader = x\n");
    expect((await runSelfUpdate(w.deps)).result).toBe("up_to_date");
    expect(readdirSync(scratch)).toEqual([]);
    expect(statSync(scratch).mode & 0o777).toBe(0o700);
  });
  it("a run that cannot empty the scratch HOME stops with error before any call, lock released", async () => {
    const w = world();
    const scratch = scratchHomeOf(w.cacheDir);
    mkdirSync(workDirOf(w.cacheDir), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(scratch, "sub"), { recursive: true });
    chmodSync(scratch, 0o500);
    try {
      expect((await runSelfUpdate(w.deps)).result).toBe("error");
    } finally {
      chmodSync(scratch, 0o700);
    }
    expect(w.calls).toEqual([]);
    expect(existsSync(path.join(workDirOf(w.cacheDir), "lock"))).toBe(false);
  });
  it("node_modules is swapped when any install input changed (the lockfiles, package.json, .npmrc), with no external diff or textconv", async () => {
    const w = world();
    await runSelfUpdate(w.deps);
    expect(INSTALL_INPUTS).toEqual([
      "package-lock.json",
      "npm-shrinkwrap.json",
      "package.json",
      ".npmrc",
    ]);
    expect(gitSubs(w)).toContain(
      `diff --quiet --no-ext-diff --no-textconv ${OLD} ${NEW} -- ${INSTALL_INPUTS.join(" ")}`,
    );
    // unchanged inputs: the live node_modules stays; changed: the staged one is swapped in
    expect(nmText(w)).toBe("old");
    sb.cleanup();
    const c = world({ lockChanged: true });
    expect((await runSelfUpdate(c.deps)).result).toBe("updated");
    expect(nmText(c)).toBe("new");
  });
  it("shellPath and the printed fix: ~ under home left unquoted, anything else quoted as one word", () => {
    sb = sandbox();
    expect(shellPath("/h/x/src/espn-fantasy-football-mcp", "/h/x")).toBe(
      "~/src/espn-fantasy-football-mcp",
    );
    expect(shellPath("/h/x", "/h/x")).toBe("~");
    expect(shellPath("/h/x/my src/it's", "/h/x")).toBe("~/'my src/it'\\''s'");
    expect(shellPath("/opt/eff clone", "/h/x")).toBe("'/opt/eff clone'");
    expect(shellPath("/opt/x;echo pwned $(id)", "/h/x")).toBe("'/opt/x;echo pwned $(id)'");
    expect(shellPath("/h/xy/src", "/h/x")).toBe("/h/xy/src");
    expect(manualFix("/h/x/my src", "/h/x", OLD)).toBe(
      `cd ~/'my src' && git reset --keep ${sha7(OLD)} && npm ci --ignore-scripts && npm run build`,
    );
  });
  it("a stall — retry outcomes for STALL_MS — is said every run, notified once, and turns doctor #11 to warn; any other outcome clears it", async () => {
    const unavailable: FetchLike = () => Promise.resolve(new Response("", { status: 503 }));
    const w = world({}, unavailable);
    const at = Date.parse(NOW);
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_unavailable");
    expect(readJobState(w.cacheDir)["selfupdate.stalled_since"]).toBe(at);
    expect(w.notes).toEqual([]);
    expect(selfUpdateDoctorLine(readJobState(w.cacheDir))?.status).toBe("ok");
    // the streak began longer ago than STALL_MS: said, notified once, doctor warns
    updateJobState(w.cacheDir, { "selfupdate.stalled_since": at - STALL_MS });
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_unavailable");
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_unavailable");
    expect(w.notes).toHaveLength(1);
    expect(w.notes[0]?.text).toContain("has not updated for 3 days (last: ci_unavailable)");
    expect(w.out.filter((l) => l.includes("has not followed main for 3 days"))).toHaveLength(2);
    expect(readJobState(w.cacheDir)["selfupdate.stalled_since"]).toBe(at - STALL_MS);
    const line = selfUpdateDoctorLine(readJobState(w.cacheDir));
    expect(line?.status).toBe("warn");
    expect(line?.line).toContain("no update for 3 days");
    // a lock held all along is a stall too
    updateJobState(w.cacheDir, { "selfupdate.result": "locked" });
    expect(selfUpdateDoctorLine(readJobState(w.cacheDir))?.status).toBe("warn");
    // any other outcome ends the streak
    sb.cleanup();
    const v = world({ target: OLD });
    updateJobState(v.cacheDir, { "selfupdate.stalled_since": at - STALL_MS });
    expect((await runSelfUpdate(v.deps)).result).toBe("up_to_date");
    expect(readJobState(v.cacheDir)["selfupdate.stalled_since"]).toBeUndefined();
  });
  it("a fetch that keeps failing and a lock held for STALL_MS notify once too", async () => {
    const w = world({ fetchCode: 128 });
    updateJobState(w.cacheDir, { "selfupdate.stalled_since": Date.parse(NOW) - STALL_MS - 1 });
    expect((await runSelfUpdate(w.deps)).result).toBe("fetch_failed");
    expect(w.notes.map((n) => n.text)).toEqual([
      expect.stringContaining("has not updated for 3 days (last: fetch_failed)"),
    ]);
    sb.cleanup();
    const l = world();
    mkdirSync(workDirOf(l.cacheDir), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(workDirOf(l.cacheDir), "lock"), "1\n");
    updateJobState(l.cacheDir, { "selfupdate.stalled_since": Date.parse(NOW) - STALL_MS });
    expect((await runSelfUpdate({ ...l.deps, isAlive: () => true })).result).toBe("locked");
    expect(l.notes.map((n) => n.text)).toEqual([
      expect.stringContaining("has not updated for 3 days (last: locked)"),
    ]);
  });
});

describe("failure-path review items (2026-12-15)", () => {
  it("HEAD moved while the target was staged (the owner committed): nothing applied, no marker, no reset", async () => {
    const w = world({ moveHeadWhileStaging: true });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "merge_refused", code: 0 });
    expect(gitSubs(w).some((x) => x.startsWith("merge ") || x.startsWith("reset"))).toBe(false);
    expect(w.state.head).toBe(OTHER);
    expect(distText(w)).toBe("old");
    expect(existsSync(marker(w))).toBe(false);
  });
  it("build inputs edited while the target was staged: nothing applied", async () => {
    const w = world();
    let statusCalls = 0;
    const run: Run = (file, args, opts) => {
      const rest = args.slice(PREFIX_LEN);
      if (file === GIT && rest[0] === "status" && rest.includes("--")) {
        statusCalls++;
        if (statusCalls > 1)
          return Promise.resolve({ code: 0, stdout: " M src/cli/main.ts\n", stderr: "" });
      }
      return w.deps.run(file, args, opts);
    };
    expect(await runSelfUpdate({ ...w.deps, run })).toEqual({
      result: "local_source_edits",
      code: 0,
    });
    expect(gitSubs(w).some((x) => x.startsWith("merge "))).toBe(false);
    expect(existsSync(marker(w))).toBe(false);
  });
  it("a merge that fails with HEAD at a third commit (someone committed in that instant): nothing of ours changed — no reset, no hold, the marker gone", async () => {
    const w = world({ fail: ["merge-elsewhere"] });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "merge_refused", code: 0 });
    expect(gitSubs(w).some((x) => x.startsWith("reset"))).toBe(false);
    expect(w.state.head).toBe(OTHER);
    expect(distText(w)).toBe("old");
    expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(false);
    expect(existsSync(marker(w))).toBe(false);
    expect(w.notes).toEqual([]);
  });
  it("a fast-forward that stopped part-way (HEAD unmoved, the tree changed) is held, not called 'nothing changed'", async () => {
    const w = world({ fail: ["merge-partial"] });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "merge_stopped", code: 1 });
    expect(holdText(w)).toContain(`stopped part-way (HEAD is still ${sha7(OLD)})`);
    expect(holdText(w)).toContain(manualFix(w.root, sb.dir, OLD, "merge_stopped", NEW));
    expect(manualFix(w.root, sb.dir, OLD, "merge_stopped", NEW)).toBe(
      `cd ~/clone && git status && git diff --name-only --diff-filter=A HEAD ${sha7(NEW)}`,
    );
    expect(holdText(w)).toContain(fixNote("merge_stopped", OLD) ?? "none");
    expect(gitSubs(w).some((x) => x.startsWith("reset"))).toBe(false);
    expect(existsSync(marker(w))).toBe(false);
    expect(w.notes.map((n) => n.level)).toEqual(["alarm"]);
    expect(selfUpdateDoctorLine(readJobState(w.cacheDir))?.line).toContain(
      "a fast-forward stopped part-way",
    );
  });
  it("git exited with HEAD unmoved and the tree unchanged but another process's index lock there: a quiet git_busy, nothing changed — a killed merge that left its own lock is held", async () => {
    const w = world({ fail: ["merge-lock"] });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "git_busy", code: 0 });
    expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(false);
    expect(existsSync(marker(w))).toBe(false);
    expect(w.notes).toEqual([]);
    expect(w.out.join("\n")).toContain("another git process held the clone's index");
    sb.cleanup();
    const k = world({ fail: ["merge-killed"] });
    expect(await runSelfUpdate(k.deps)).toEqual({ result: "merge_stopped", code: 1 });
    expect(holdText(k)).toContain("git's index is locked");
    expect(holdText(k)).toContain(".git/index.lock");
  });
  it("the owner's own uncommitted edits elsewhere in the tree do not read as a stopped fast-forward", async () => {
    const w = world({ fail: ["merge"] });
    expect(w.state.tree).not.toBe("");
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "merge_refused", code: 1 });
    expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(false);
  });
  it("git's index already locked → git_busy before any staging or GitHub request, a quiet retry", async () => {
    const w = world();
    mkdirSync(path.join(w.root, ".git"), { recursive: true });
    writeFileSync(path.join(w.root, ".git", "index.lock"), "");
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "git_busy", code: 0 });
    expect(w.fetchUrls).toEqual([]);
    expect(gitSubs(w).some((x) => x.startsWith("worktree add"))).toBe(false);
    expect(w.notes).toEqual([]);
    expect(readJobState(w.cacheDir)["selfupdate.stalled_since"]).toBe(Date.parse(NOW));
    expect(selfUpdateDoctorLine(readJobState(w.cacheDir))?.status).toBe("ok");
  });
  it("a lock that cannot be created for another reason (a read-only work dir) is an error, never 'locked'", async () => {
    const w = world();
    const work = workOf(w);
    chmodSync(work, 0o500);
    try {
      expect(await runSelfUpdate(w.deps)).toEqual({ result: "error", code: 1 });
    } finally {
      chmodSync(work, 0o700);
    }
    expect(w.out.join("\n")).toContain("cannot take the lock");
    expect(w.calls).toEqual([]);
  });
  it("a work dir that is not a private directory of ours (group bits, a symlink) refuses the run", async () => {
    const w = world();
    mkdirSync(workDirOf(w.cacheDir), { mode: 0o700 });
    chmodSync(workDirOf(w.cacheDir), 0o755);
    expect((await runSelfUpdate(w.deps)).result).toBe("error");
    expect(w.out.join("\n")).toContain("is not a private directory of yours");
    expect(w.calls).toEqual([]);
    rmSync(workDirOf(w.cacheDir), { recursive: true });
    const elsewhere = path.join(sb.dir, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, workDirOf(w.cacheDir));
    expect((await runSelfUpdate(w.deps)).result).toBe("error");
    expect(readdirSync(elsewhere)).toEqual([]);
  });
  it("a FIFO or a symlink at the lock path never blocks or is followed: no owner read, broken only once stale", () => {
    sb = sandbox({ create: true });
    const work = path.join(sb.cacheDir, "w");
    mkdirSync(work, { mode: 0o700 });
    const lock = path.join(work, "lock");
    expect(spawnSync("mkfifo", [lock]).status).toBe(0);
    expect(acquireLock(work, 5, () => true)).toBeNull();
    const old = (Date.now() - LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(lock, old, old);
    const rel = acquireLock(work, 5, () => true);
    expect(rel).not.toBeNull();
    expect(readFileSync(lock, "utf8")).toBe("5\n");
    rel?.();
    const elsewhere = path.join(sb.dir, "t");
    writeFileSync(elsewhere, "777\n");
    symlinkSync(elsewhere, lock);
    expect(acquireLock(work, 6, () => false)).toBeNull();
    expect(readFileSync(elsewhere, "utf8")).toBe("777\n");
  });
  it("a fresh lock another run takes between our look and our rename is given back, never removed", () => {
    sb = sandbox({ create: true });
    const work = path.join(sb.cacheDir, "w");
    mkdirSync(work, { mode: 0o700 });
    const lock = path.join(work, "lock");
    writeFileSync(lock, "777\n");
    const racer = (): boolean => {
      // 777 is judged dead — and right then another run replaces the lock with its own
      rmSync(lock);
      writeFileSync(lock, "888\n");
      return false;
    };
    expect(acquireLock(work, 5, racer)).toBeNull();
    expect(readFileSync(lock, "utf8")).toBe("888\n");
    expect(readdirSync(work).filter((n) => n.startsWith("lock.stale"))).toEqual([]);
  });
  it("the up-to-date path sweeps swap debris a killed run left (no marker: nothing to finish)", async () => {
    const w = world({ target: OLD });
    mkdirSync(path.join(w.root, ".eff-dist-prev-bbbbbbb-1-2"));
    mkdirSync(path.join(w.root, ".eff-node_modules-next-bbbbbbb-1-2"));
    expect((await runSelfUpdate(w.deps)).result).toBe("up_to_date");
    expect(debris(w)).toEqual([]);
  });
  it("doctor reads the work dir itself: HOLD fails whatever the last result; a marker and an old lock warn; files are named, never paths", () => {
    sb = sandbox({ create: true });
    const work = workDirOf(sb.cacheDir);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    const now = Date.parse(NOW);
    expect(selfUpdateFileLines(sb.cacheDir, now)).toEqual({ status: "ok", lines: [], hold: false });
    writeFileSync(path.join(work, APPLYING_FILE), "x");
    expect(selfUpdateFileLines(sb.cacheDir, now).status).toBe("warn");
    writeFileSync(path.join(work, "lock"), "1\n");
    expect(selfUpdateFileLines(sb.cacheDir, now).lines).toHaveLength(1);
    const old = (now - LOCK_STALE_MS - 1000) / 1000;
    utimesSync(path.join(work, "lock"), old, old);
    expect(selfUpdateFileLines(sb.cacheDir, now).lines).toHaveLength(2);
    writeFileSync(path.join(work, HOLD_FILE), "fix");
    const v = selfUpdateFileLines(sb.cacheDir, now);
    expect(v.status).toBe("fail");
    expect(v.hold).toBe(true);
    expect(v.lines).toHaveLength(3);
    expect(v.lines.join("\n")).toContain(
      "a run takes it over only once its process is gone or after a reboot",
    );
    expect(v.lines.join("\n")).not.toContain(sb.dir);
  });
  it("selfUpdateDoctorLine words each held result for what it is", () => {
    sb = sandbox();
    const at = Date.parse(NOW);
    const say = (result: string): string =>
      selfUpdateDoctorLine({ "selfupdate.result": result, "selfupdate.at": at })?.line ?? "";
    expect(say("dist_mismatch")).toContain("dist/ was built from another commit than HEAD");
    expect(say("held")).toContain("the job is held");
    expect(say("merge_stopped")).toContain("a fast-forward stopped part-way");
    expect(say("recovery_held")).toContain("an interrupted update needs a manual check");
    expect(say("rollback_failed")).toContain("a rollback could not restore the runtime clone");
    for (const r of ["dist_mismatch", "held", "merge_stopped", "recovery_held", "rollback_failed"])
      expect(selfUpdateDoctorLine({ "selfupdate.result": r, "selfupdate.at": at })?.status, r).toBe(
        "fail",
      );
    expect(
      selfUpdateDoctorLine({ "selfupdate.result": "other_checkout", "selfupdate.at": at })?.status,
    ).toBe("warn");
  });
});

describe("verification round items (2026-12-16)", () => {
  it("a recovery with HEAD where it was reads the tree: a status unlike the one before the merge, or git's index lock, is a fast-forward that stopped part-way — held, never 'rolled back'", async () => {
    // the tree changed since the marker's status was taken (a killed fast-forward's files)
    const w = world();
    writeApplyMarker(workOf(w), markerOf(w, { status: statusHashOf(" M README.md\0") }));
    w.state.tree = " M README.md\0 M src/cli/main.ts\0?? src/cli/new.ts\0";
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "merge_stopped", code: 1 });
    expect(holdText(w)).toContain("an interrupted fast-forward to bbbbbbb left the tree changed");
    expect(holdText(w)).toContain(manualFix(w.root, sb.dir, OLD, "merge_stopped", NEW));
    expect(gitSubs(w).some((x) => x.includes("fetch") || x.startsWith("reset"))).toBe(false);
    // git's index lock left by a killed merge, the tree as it was
    sb.cleanup();
    const l = world();
    writeApplyMarker(workOf(l), markerOf(l));
    mkdirSync(path.join(l.root, ".git"), { recursive: true });
    writeFileSync(path.join(l.root, ".git", "index.lock"), "");
    expect(await runSelfUpdate(l.deps)).toEqual({ result: "merge_stopped", code: 1 });
    expect(holdText(l)).toContain("git's index is locked");
    // the tree as it was and no lock: the merge never ran — the trees only, rolled back
    sb.cleanup();
    const c = world();
    writeApplyMarker(workOf(c), markerOf(c));
    expect(await runSelfUpdate(c.deps)).toEqual({ result: "rolled_back", code: 1 });
    expect(gitSubs(c).some((x) => x.startsWith("reset"))).toBe(false);
    expect(existsSync(marker(c))).toBe(false);
  });
  it("a merge_stopped hold whose HOLD file could not be written keeps the marker, and the next run's recovery finds the partial fast-forward again", async () => {
    const sim: Sim = { fail: ["merge-partial"], failHoldWrite: true };
    const w = world(sim);
    try {
      expect((await runSelfUpdate(w.deps)).result).toBe("merge_stopped");
    } finally {
      chmodSync(workDirOf(w.cacheDir), 0o700);
    }
    expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(false);
    expect(existsSync(marker(w))).toBe(true);
    sim.failHoldWrite = false;
    const n = w.calls.length;
    expect((await runSelfUpdate({ ...w.deps, isAlive: () => false })).result).toBe("merge_stopped");
    expect(gitSubs({ ...w, calls: w.calls.slice(n) }).some((x) => x.includes("fetch"))).toBe(false);
    expect(holdText(w)).toContain("left the tree changed");
    expect(existsSync(marker(w))).toBe(false);
  });
  it("the swap siblings beside the clone never change git's view of the tree (real git, the repository's own .gitignore)", () => {
    sb = sandbox({ create: true });
    const repo = path.join(sb.dir, "repo");
    mkdirSync(repo);
    const git = (...a: string[]): string =>
      spawnSync(GIT, ["-C", repo, ...a], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", HOME: sb.dir, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
      }).stdout;
    git("init", "--quiet");
    writeFileSync(path.join(repo, ".gitignore"), readFileSync(path.join(ROOT, ".gitignore")));
    const before = git("status", "--porcelain=v1", "-z", "--untracked-files=all");
    for (const d of [
      ".eff-dist-prev-bbbbbbb-1-2",
      ".eff-dist-next-bbbbbbb-1-2",
      ".eff-node_modules-failed-bbbbbbb-1-2",
      "dist",
      "node_modules",
    ]) {
      mkdirSync(path.join(repo, d));
      writeFileSync(path.join(repo, d, "f.js"), "x");
    }
    expect(git("status", "--porcelain=v1", "-z", "--untracked-files=all")).toBe(before);
    expect(statusHashOf(git("status", "--porcelain=v1", "-z", "--untracked-files=all"))).toBe(
      statusHashOf(before),
    );
    // a real change does show (the check is not vacuous)
    mkdirSync(path.join(repo, "src"));
    writeFileSync(path.join(repo, "src", "x.ts"), "x");
    expect(git("status", "--porcelain=v1", "-z", "--untracked-files=all")).not.toBe(before);
  });
  it("a rollback puts back only the trees the apply swapped: node_modules is left alone when it was not swapped", async () => {
    const w = world();
    writeApplyMarker(workOf(w), markerOf(w, { nm: false }));
    w.state.head = NEW;
    // a node_modules stamped with the target by an earlier apply, with no predecessor beside it
    writeFileSync(path.join(w.root, "node_modules", STAMP_FILE), `${NEW}\n`);
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "rolled_back", code: 1 });
    expect(nmText(w)).toBe("old");
    expect(existsSync(path.join(w.root, "node_modules"))).toBe(true);
  });
  it("one swap-debris entry that cannot be removed never turns a run into an error", async () => {
    const w = world({ target: OLD });
    const stuck = path.join(w.root, ".eff-dist-prev-bbbbbbb-1-2", "locked");
    mkdirSync(stuck, { recursive: true });
    writeFileSync(path.join(stuck, "f.js"), "x");
    chmodSync(stuck, 0o555);
    mkdirSync(path.join(w.root, ".eff-node_modules-next-bbbbbbb-1-2"));
    try {
      expect((await runSelfUpdate(w.deps)).result).toBe("up_to_date");
      expect(existsSync(path.join(w.root, ".eff-node_modules-next-bbbbbbb-1-2"))).toBe(false);
    } finally {
      chmodSync(stuck, 0o755);
    }
  });
  it("a marker of another checkout: refused, said with the way out, a stall; doctor names it for what it is", async () => {
    const w = world();
    const theirs = markerOf(w, { root: rootHashOf("/elsewhere/clone") });
    writeApplyMarker(workOf(w), theirs);
    expect((await runSelfUpdate(w.deps)).result).toBe("other_checkout");
    expect(w.out.join("\n")).toContain("or delete that file if the checkout is gone");
    expect(readJobState(w.cacheDir)["selfupdate.stalled_since"]).toBe(Date.parse(NOW));
    const lines = selfUpdateFileLines(w.cacheDir, Date.parse(NOW), realpathSync(w.root)).lines;
    expect(lines.join("\n")).toContain("of another checkout is in the work dir");
    const own = selfUpdateFileLines(w.cacheDir, Date.parse(NOW), "/elsewhere/clone").lines;
    expect(own.join("\n")).toContain(
      "a run in progress, or an interrupted one the next run finishes",
    );
  });
  it("a stall is notified once per streak, whatever mix of retry outcomes it is made of; a young one is silent", async () => {
    const at = Date.parse(NOW);
    const unavailable: FetchLike = () => Promise.resolve(new Response("", { status: 503 }));
    const sim: Sim = {};
    const w = world(sim, unavailable);
    // young: silent, however many runs
    updateJobState(w.cacheDir, { "selfupdate.stalled_since": at - STALL_MS + 60_000 });
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_unavailable");
    expect(w.notes).toEqual([]);
    expect(w.out.some((l) => l.includes("has not followed main"))).toBe(false);
    // old: a mix of ci_unavailable, fetch_failed and locked — one alarm in all
    updateJobState(w.cacheDir, { "selfupdate.stalled_since": at - STALL_MS });
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_unavailable");
    sim.fetchCode = 128;
    expect((await runSelfUpdate(w.deps)).result).toBe("fetch_failed");
    sim.fetchCode = 0;
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_unavailable");
    writeFileSync(path.join(workDirOf(w.cacheDir), "lock"), "777\n");
    expect((await runSelfUpdate({ ...w.deps, isAlive: () => true })).result).toBe("locked");
    expect(w.notes).toHaveLength(1);
    expect(w.notes[0]?.text).toContain("has not updated for 3 days (last: ci_unavailable)");
  });
  it("a streak start recorded in the future (a clock set ahead) is not trusted", async () => {
    const at = Date.parse(NOW);
    const w = world({}, () => Promise.resolve(new Response("", { status: 503 })));
    updateJobState(w.cacheDir, { "selfupdate.stalled_since": at + 10 * STALL_MS });
    expect((await runSelfUpdate(w.deps)).result).toBe("ci_unavailable");
    expect(readJobState(w.cacheDir)["selfupdate.stalled_since"]).toBe(at);
  });
  it("a run that finds the lock held leaves the live run's scratch HOME alone", async () => {
    const w = world();
    const scratch = scratchHomeOf(w.cacheDir);
    mkdirSync(scratch, { recursive: true, mode: 0o700 });
    chmodSync(workDirOf(w.cacheDir), 0o700);
    writeFileSync(path.join(scratch, "in-use"), "x");
    writeFileSync(path.join(workDirOf(w.cacheDir), "lock"), "777\n");
    expect((await runSelfUpdate({ ...w.deps, isAlive: () => true })).result).toBe("locked");
    expect(readdirSync(scratch)).toEqual(["in-use"]);
  });
  it("two entries for one run number: the higher id wins, and a full tie never lets a success hide a failure", () => {
    sb = sandbox();
    const run = (
      id: number,
      conclusion: string,
      runNumber = 7,
    ): Parameters<typeof ciVerdictOf>[0][number] => ({
      path: REQUIRED_WORKFLOWS[0] ?? "",
      head_sha: NEW,
      head_branch: "main",
      event: "push",
      status: "completed",
      conclusion,
      repo: CANONICAL_REPO,
      head_repo: CANONICAL_REPO,
      run_number: runNumber,
      id,
    });
    const rest = REQUIRED_WORKFLOWS.slice(1).map((p) => ({
      ...run(1, "success"),
      path: p,
    }));
    expect(ciVerdictOf([run(5, "success"), run(6, "failure"), ...rest], NEW).state).toBe("failed");
    expect(ciVerdictOf([run(6, "failure"), run(5, "success"), ...rest], NEW).state).toBe("failed");
    expect(ciVerdictOf([run(6, "success"), run(5, "failure"), ...rest], NEW).state).toBe("green");
    expect(ciVerdictOf([run(5, "success"), run(5, "failure"), ...rest], NEW).state).toBe("failed");
    expect(ciVerdictOf([run(5, "failure"), run(5, "success"), ...rest], NEW).state).toBe("failed");
  });
  it("shellPath never uses ~ for an empty or root HOME, and a relative path never reads as an option", () => {
    sb = sandbox();
    expect(shellPath("/opt/clone", "")).toBe("/opt/clone");
    expect(shellPath("/opt/clone", "/")).toBe("/opt/clone");
    expect(shellPath("-rf", "/h/x")).toBe("./-rf");
    expect(shellPath("a b", "/h/x")).toBe("'./a b'");
  });
  it("a work dir refused names why and never advises removing it (it may hold HOLD and the marker)", async () => {
    const w = world();
    mkdirSync(workDirOf(w.cacheDir), { mode: 0o700 });
    chmodSync(workDirOf(w.cacheDir), 0o755);
    expect((await runSelfUpdate(w.deps)).result).toBe("error");
    const said = w.out.join("\n");
    expect(said).toMatch(/is not a private directory of yours \([a-z_]+\)/);
    expect(said).not.toMatch(/remove/i);
  });
  it("no git call may fetch on demand from a partial clone's promisor", () => {
    sb = sandbox();
    const e = childEnvs("/opt/node/bin/node", "/h/x", "/h/x/.cache/su/scratch", {});
    expect(e.git.GIT_NO_LAZY_FETCH).toBe("1");
    expect(e.gitNet.GIT_NO_LAZY_FETCH).toBe("1");
  });
  it("an apply that had completed but fails its smoke now: the hold gives the way forward and the way back, naming the previous build kept beside the clone", async () => {
    const w = world({ fail: ["apply-throw"], lockChanged: true });
    await runSelfUpdate(w.deps);
    const m = readApplyMarker(workDirOf(w.cacheDir));
    if (m === null || m === "malformed") throw new Error("no marker");
    w.fails.delete("apply-throw");
    w.fails.add("apply-smoke");
    expect((await runSelfUpdate(w.deps)).result).toBe("recovery_held");
    const hold = holdText(w);
    expect(hold).toContain(manualFix(w.root, sb.dir, OLD, "rebuild"));
    expect(hold).toContain(
      `git reset --keep ${sha7(OLD)} && npm ci --ignore-scripts && npm run build`,
    );
    expect(hold).toContain(`.eff-dist-prev-${m.tag} and .eff-node_modules-prev-${m.tag}`);
    expect(existsSync(path.join(w.root, `.eff-dist-prev-${m.tag}`))).toBe(true);
    // no fix line carries prose after its commands
    for (const kind of [
      "reset_rebuild",
      "reset_only",
      "rebuild",
      "inspect_rebuild",
      "merge_stopped",
    ] as const)
      expect(manualFix(w.root, sb.dir, OLD, kind, NEW)).toMatch(/^cd ~\/clone( && [a-z][^—]*)+$/);
  });
});

describe("pins from the verifiers' mutation runs (2026-12-16)", () => {
  it("a stall that ends and a new one that grows old: the new streak alarms again", async () => {
    const at = Date.parse(NOW);
    const sim: Sim = { fetchCode: 128 };
    const w = world(sim);
    updateJobState(w.cacheDir, { "selfupdate.stalled_since": at - STALL_MS });
    expect((await runSelfUpdate(w.deps)).result).toBe("fetch_failed");
    expect(w.notes).toHaveLength(1);
    // any other outcome ends the streak (a refusal here)
    sim.branch = "build/x";
    expect((await runSelfUpdate(w.deps)).result).toBe("wrong_branch");
    expect(readJobState(w.cacheDir)["selfupdate.stalled_since"]).toBeUndefined();
    // a new streak: young, silent; then old, one alarm more
    sim.branch = "main";
    expect((await runSelfUpdate(w.deps)).result).toBe("fetch_failed");
    expect(w.notes).toHaveLength(1);
    updateJobState(w.cacheDir, { "selfupdate.stalled_since": at - STALL_MS - 1000 });
    expect((await runSelfUpdate(w.deps)).result).toBe("fetch_failed");
    expect(w.notes).toHaveLength(2);
  });
  it("an interrupted apply is finished before the npm check: with no npm beside node, the clone is still put back first", async () => {
    const w = world();
    writeApplyMarker(workOf(w), markerOf(w));
    w.state.head = NEW;
    rmSync(npmCliFor(w.execPath));
    expect((await runSelfUpdate(w.deps)).result).toBe("rolled_back");
    expect(w.state.head).toBe(OLD);
    expect(existsSync(marker(w))).toBe(false);
    // the refusal comes on the next run
    expect((await runSelfUpdate(w.deps)).result).toBe("no_npm");
  });
  it("the fetch-URL refusal says what it found, not only insteadOf", async () => {
    const w = world({ getUrl: "https://evil.example/x.git" });
    expect((await runSelfUpdate(w.deps)).result).toBe("wrong_origin");
    expect(w.out.join("\n")).toContain(
      `the clone's git configuration sends ${FETCH_URL} elsewhere (an insteadOf rule or a remote section for it), or git could not resolve it`,
    );
  });
  it("shellPath: with HOME at the root, the root itself is never printed as ~", () => {
    sb = sandbox();
    expect(shellPath("/", "/")).toBe("/");
    expect(shellPath("/opt", "/")).toBe("/opt");
  });
});
