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
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readJobState,
  readNotifications,
  stateToken,
  updateJobState,
} from "../../src/cli/job-state.js";
import { checkLaunchd } from "../../src/cli/doctor.js";
import { JOBS, plistPath, renderPlist } from "../../src/cli/launchd.js";
import { main } from "../../src/cli/main.js";
import { loadRuntime } from "../../src/cli/runtime.js";
import type { Notifier, NotifyResult } from "../../src/cli/notify.js";
import {
  CANONICAL_REPO,
  CI_MISSING_GRACE_MS,
  GIT,
  HOLD_FILE,
  REQUIRED_WORKFLOWS,
  SELF_UPDATE_JOB,
  acquireLock,
  checkCi,
  ciRunsUrl,
  ciVerdictOf,
  childEnv,
  cleanDistDebris,
  getJson,
  isCanonicalOrigin,
  makeRun,
  manualFix,
  npmCliFor,
  restoreDist,
  runSelfUpdate,
  selfUpdateDoctorLine,
  sha7,
  swapDist,
  workDirOf,
  type Run,
  type SelfUpdateDeps,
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
}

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
  lockChanged?: boolean;
  /** Step keys that exit 1: wt-add, stage-npm-ci, stage-build, stage-smoke, stage-version, merge,
   *  merge-moves (merge exits 1 but HEAD moved), apply-npm-ci, apply-smoke, reset, rb-npm-ci, rb-smoke. */
  fail?: readonly string[];
  /** Build produces no dist/cli.js. */
  noEntry?: boolean;
  commitAgeMs?: number;
}

interface World {
  readonly root: string;
  readonly execPath: string;
  readonly cacheDir: string;
  readonly calls: Call[];
  readonly notes: { level: string; text: string }[];
  readonly state: { head: string; rolledBack: boolean };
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
      repository: { full_name: CANONICAL_REPO },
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
  const state = { head: sim.head ?? OLD, rolledBack: false };
  const target = sim.target ?? NEW;
  const fails = new Set(sim.fail ?? []);
  const res = (code: number, stdout = ""): { code: number; stdout: string; stderr: string } => ({
    code,
    stdout,
    stderr: "",
  });
  const run: Run = (file, args, opts) => {
    calls.push({ file, args: [...args], cwd: opts.cwd });
    if (file === GIT) {
      const a = args.slice(6);
      const sub = a.join(" ");
      if (sub === "rev-parse --is-inside-work-tree")
        return Promise.resolve(res(0, `${sim.inside ?? "true"}\n`));
      if (sub === "rev-parse --show-toplevel")
        return Promise.resolve(res(0, `${sim.top ?? root}\n`));
      if (sub === "symbolic-ref --quiet --short HEAD")
        return Promise.resolve(res(0, `${sim.branch ?? "main"}\n`));
      if (sub === "remote get-url origin")
        return Promise.resolve(res(0, `${sim.origin ?? ORIGIN}\n`));
      if (a[0] === "fetch") return Promise.resolve(res(sim.fetchCode ?? 0));
      if (sub === "rev-parse --verify --quiet HEAD^{commit}")
        return Promise.resolve(res(0, `${state.head}\n`));
      if (sub === "rev-parse --verify --quiet refs/remotes/origin/main^{commit}")
        return Promise.resolve(res(0, `${target}\n`));
      if (a[0] === "merge-base") return Promise.resolve(res(sim.ancestor ?? 0));
      if (a[0] === "status") return Promise.resolve(res(0, sim.dirty ?? ""));
      if (a[0] === "show") {
        const at = Date.parse(NOW) - (sim.commitAgeMs ?? CI_MISSING_GRACE_MS * 2);
        return Promise.resolve(res(0, `${String(Math.floor(at / 1000))}\n`));
      }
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
          const key = inStage ? "stage-npm-ci" : phase === "rb" ? "rb-npm-ci" : "apply-npm-ci";
          if (phase === "rb") state.rolledBack = true;
          return Promise.resolve(res(fails.has(key) ? 1 : 0));
        }
        if (args[1] === "run" && args[2] === "build") {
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
    deps,
    out,
    fetchUrls,
    fetchInits,
  };
}

const distText = (w: World): string => readFileSync(path.join(w.root, "dist", "cli.js"), "utf8");
const result = (w: World): string | null =>
  stateToken(readJobState(w.cacheDir), "selfupdate.result");
const gitSubs = (w: World): string[] =>
  w.calls.filter((c) => c.file === GIT).map((c) => c.args.slice(6).join(" "));
const stageDirs = (w: World): string[] =>
  existsSync(workDirOf(w.cacheDir))
    ? readdirSync(workDirOf(w.cacheDir)).filter((n) => n.startsWith("stage-"))
    : [];
const debris = (w: World): string[] =>
  readdirSync(w.root).filter((n) => n.startsWith(".eff-dist-"));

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
  it("a lock another run holds → exit 0, nothing run; a stale lock is broken", async () => {
    const w = world();
    mkdirSync(workDirOf(w.cacheDir), { recursive: true });
    const lock = path.join(workDirOf(w.cacheDir), "lock");
    writeFileSync(lock, "1\n");
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "locked", code: 0 });
    expect(w.calls).toEqual([]);
    expect(existsSync(lock)).toBe(true);
    const old = (Date.now() - 4 * 60 * 60 * 1000) / 1000;
    utimesSync(lock, old, old);
    expect((await runSelfUpdate(w.deps)).result).toBe("updated");
    expect(existsSync(lock)).toBe(false);
  });
  it("acquireLock: exclusive, released, refuses a work dir that cannot hold it", () => {
    sb = sandbox({ create: true });
    const rel = acquireLock(sb.cacheDir, 1);
    expect(rel).not.toBeNull();
    expect(acquireLock(sb.cacheDir, 2)).toBeNull();
    rel?.();
    expect(acquireLock(sb.cacheDir, 3)).not.toBeNull();
    expect(acquireLock(path.join(sb.dir, "missing", "dir"), 1)).toBeNull();
  });
  it("the hold left by a failed rollback stops every run until it is deleted", async () => {
    const w = world();
    mkdirSync(workDirOf(w.cacheDir), { recursive: true });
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
  it("the fetch names main explicitly, no tags", async () => {
    const w = world({ target: OLD });
    await runSelfUpdate(w.deps);
    expect(gitSubs(w)).toContain(
      "fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main",
    );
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
      "status --porcelain=v1 --untracked-files=no -- src package.json package-lock.json tsconfig.json tsconfig.build.json",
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
  it("a workflow missing: pending while the commit is young, failed once it is old", async () => {
    const body = runsBody(NEW, { "secret-scan.yml": { status: "absent", conclusion: null } });
    const young = world({ commitAgeMs: 60_000 }, () => Promise.resolve(okJson(body)));
    expect((await runSelfUpdate(young.deps)).result).toBe("ci_pending");
    sb.cleanup();
    const old = world({}, () => Promise.resolve(okJson(body)));
    expect((await runSelfUpdate(old.deps)).result).toBe("ci_failed");
    expect(old.notes).toHaveLength(1);
  });
  it("runs of another branch, event, repository, workflow or sha never count", async () => {
    sb = sandbox();
    const base = runsBody(NEW) as { total_count: number; workflow_runs: object[] };
    for (const patch of [
      { head_branch: "build/x" },
      { event: "pull_request" },
      { head_sha: OTHER },
      { repository: { full_name: "evil/espn-fantasy-football-mcp" } },
      { path: ".github/workflows/evil.yml" },
    ]) {
      const body = { ...base, workflow_runs: base.workflow_runs.map((r) => ({ ...r, ...patch })) };
      const v = await checkCi(() => Promise.resolve(okJson(body)), NEW, 200);
      expect(v.state, JSON.stringify(patch)).toBe("missing");
    }
  });
  it("a failure beside a success of the same workflow counts as green (a re-run passed)", () => {
    sb = sandbox();
    const ok = (p: string, conclusion: string) => ({
      path: p,
      head_sha: NEW,
      head_branch: "main",
      event: "push",
      status: "completed",
      conclusion,
      repo: CANONICAL_REPO,
    });
    const runs = [
      ...REQUIRED_WORKFLOWS.map((p) => ok(p, "success")),
      ok(REQUIRED_WORKFLOWS[0] ?? "", "failure"),
    ];
    expect(ciVerdictOf(runs, NEW).state).toBe("green");
    expect(
      ciVerdictOf([ok(`${REQUIRED_WORKFLOWS[0] ?? ""}@refs/heads/main`, "cancelled")], NEW).detail,
    ).toContain("ci.yml:cancelled");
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
    expect(npm).toHaveLength(2); // the lock did not change: no npm ci in the clone
  });
});

describe("apply and rollback", () => {
  it("success: fast-forward, dist swapped (owner entries kept), smoke, one notification, state recorded", async () => {
    const w = world();
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "updated", code: 0 });
    expect(w.state.head).toBe(NEW);
    expect(distText(w)).toBe("new");
    expect(readFileSync(path.join(w.root, "dist", "cli", "self-update.js"), "utf8")).toBe("new");
    expect(readFileSync(path.join(w.root, "dist", "chat-plugin", "plugin.zip"), "utf8")).toBe(
      "owner-made",
    );
    expect(debris(w)).toEqual([]);
    expect(stageDirs(w)).toEqual([]);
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
    // the next run on the same target is a no-op
    w.calls.length = 0;
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "up_to_date", code: 0 });
    expect(w.notes).toHaveLength(1);
    expect(w.calls.filter((c) => c.file !== GIT)).toEqual([]);
  });
  it("a changed lockfile runs npm ci --ignore-scripts in the clone after the merge", async () => {
    const w = world({ lockChanged: true });
    expect((await runSelfUpdate(w.deps)).result).toBe("updated");
    const cloneNpm = w.calls.filter((c) => c.cwd === w.root && c.args[0] === npmCliFor(w.execPath));
    expect(cloneNpm.map((c) => c.args[1])).toEqual(["ci"]);
    expect(cloneNpm[0]?.args).toContain("--ignore-scripts");
  });
  it("merge refused (conflicting local edits) → nothing changed, no rollback, notified", async () => {
    const w = world({ fail: ["merge"] });
    expect(await runSelfUpdate(w.deps)).toEqual({ result: "merge_refused", code: 1 });
    expect(w.state.head).toBe(OLD);
    expect(distText(w)).toBe("old");
    expect(gitSubs(w).some((s) => s.startsWith("reset"))).toBe(false);
    expect(w.notes[0]?.text).toContain("local edits conflict");
    expect(stageDirs(w)).toEqual([]);
  });
  for (const [failedAt, sim] of [
    ["smoke", { fail: ["apply-smoke"] }],
    ["npm_ci", { fail: ["apply-npm-ci"], lockChanged: true }],
    ["merge", { fail: ["merge-moves"] }],
  ] as const) {
    it(`apply fails at ${failedAt} → rolled back with reset --keep, dist restored`, async () => {
      const w = world(sim);
      expect(await runSelfUpdate(w.deps)).toEqual({ result: "rolled_back", code: 1 });
      expect(w.state.head).toBe(OLD);
      expect(gitSubs(w)).toContain(`reset --keep ${OLD}`);
      expect(distText(w)).toBe("old");
      expect(existsSync(path.join(w.root, "dist", "chat-plugin", "plugin.zip"))).toBe(true);
      expect(debris(w)).toEqual([]);
      expect(w.notes).toEqual([
        {
          level: "alarm",
          text: `eff self-update: ${sha7(NEW)} failed at ${failedAt}; rolled back to ${sha7(OLD)}`,
        },
      ]);
      expect(existsSync(path.join(workDirOf(w.cacheDir), HOLD_FILE))).toBe(false);
      expect(stageDirs(w)).toEqual([]);
    });
  }
  for (const [rbAt, sim] of [
    ["reset", { fail: ["apply-smoke", "reset"] }],
    ["npm_ci", { fail: ["apply-smoke", "rb-npm-ci"], lockChanged: true }],
    ["smoke", { fail: ["apply-smoke", "rb-smoke"] }],
  ] as const) {
    it(`rollback fails at ${rbAt} → loud alarm with the exact fix, the job held`, async () => {
      const w = world(sim);
      expect(await runSelfUpdate(w.deps)).toEqual({ result: "rollback_failed", code: 1 });
      expect(w.notes).toHaveLength(1);
      expect(w.notes[0]?.level).toBe("alarm");
      expect(w.notes[0]?.text).toContain(`ROLLBACK FAILED at ${rbAt}`);
      expect(w.notes[0]?.text).toContain(
        `git reset --keep ${sha7(OLD)} && npm ci --ignore-scripts && npm run build`,
      );
      expect(w.notes[0]?.text.length).toBeLessThanOrEqual(200);
      const hold = readFileSync(path.join(workDirOf(w.cacheDir), HOLD_FILE), "utf8");
      expect(hold).toContain(manualFix(w.root, sb.dir, OLD));
      expect(w.out.join("\n")).toContain("cd ~/clone && git reset --keep");
      // held from now on, without a second notification
      expect((await runSelfUpdate(w.deps)).result).toBe("held");
      expect(w.notes).toHaveLength(1);
      const line = selfUpdateDoctorLine(readJobState(w.cacheDir));
      expect(line?.status).toBe("fail");
    });
  }
  it("a dist swap that fails rolls back (the stale next dir cannot be created)", async () => {
    const w = world();
    // dist/ is a file: the carry-over readdir throws inside the swap
    const dist = path.join(w.root, "dist");
    rmSync(dist, { recursive: true });
    writeFileSync(dist, "not a dir");
    const r = await runSelfUpdate(w.deps);
    expect(r.result).toBe("rolled_back");
    expect(w.notes[0]?.text).toContain("failed at dist_swap");
    expect(readFileSync(dist, "utf8")).toBe("not a dir");
  });
  it("a manual run without --notify notifies nothing but still records", async () => {
    const w = world({ ancestor: 1 }, undefined, false);
    expect((await runSelfUpdate(w.deps)).result).toBe("diverged");
    expect(w.notes).toEqual([]);
    expect(result(w)).toBe("diverged");
  });
});

describe("the dist swap helpers", () => {
  it("swapDist without an old dist, restoreDist(null) is a no-op, debris cleaned (a lone prev kept)", () => {
    sb = sandbox({ create: true });
    const root = path.join(sb.dir, "r");
    const staged = path.join(sb.dir, "s");
    mkdirSync(staged, { recursive: true });
    mkdirSync(root);
    writeFileSync(path.join(staged, "cli.js"), "x");
    expect(swapDist(root, staged, "t")).toBeNull();
    expect(readFileSync(path.join(root, "dist", "cli.js"), "utf8")).toBe("x");
    restoreDist(root, null, "t");
    mkdirSync(path.join(root, ".eff-dist-next-z"));
    mkdirSync(path.join(root, ".eff-dist-prev-z"));
    cleanDistDebris(root);
    expect(readdirSync(root)).toEqual(["dist"]);
    rmSync(path.join(root, "dist"), { recursive: true });
    mkdirSync(path.join(root, ".eff-dist-prev-y"));
    cleanDistDebris(root);
    expect(readdirSync(root)).toEqual([".eff-dist-prev-y"]);
    cleanDistDebris(path.join(sb.dir, "nope"));
  });
  it("a missing staged dist throws and leaves dist/ in place", () => {
    sb = sandbox({ create: true });
    const root = path.join(sb.dir, "r");
    mkdirSync(path.join(root, "dist"), { recursive: true });
    writeFileSync(path.join(root, "dist", "cli.js"), "old");
    expect(() => swapDist(root, path.join(sb.dir, "missing"), "t")).toThrow();
    expect(readFileSync(path.join(root, "dist", "cli.js"), "utf8")).toBe("old");
    expect(readdirSync(root)).toEqual(["dist"]);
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
    // every git call disables hooks and fsmonitor (nothing the pulled tree ships runs through git)
    for (const c of w.calls.filter((x) => x.file === GIT))
      expect(c.args.slice(0, 6)).toEqual([
        "-C",
        w.root,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
      ]);
  });
  it("no argv carries a token, a cookie or a credential", async () => {
    const w = world({ lockChanged: true, fail: ["apply-smoke"] });
    await runSelfUpdate(w.deps);
    const all = w.calls.flatMap((c) => c.args).join("\n");
    expect(all).not.toMatch(
      /espn_s2|swid|cookie|token|password|ghp_|github_pat_|bearer|authorization/i,
    );
  });
  it("childEnv is built, not inherited: no EFF_/ESPN_/token keys; PATH starts at node's directory", () => {
    sb = sandbox();
    const env = childEnv("/opt/node/bin/node", "/h/x", {
      ESPN_S2: "secret",
      SWID: "{x}",
      GITHUB_TOKEN: "ghp_x",
      EFF_CONFIG_DIR: "/c",
      TMPDIR: "/tmp/t/",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      PATH: "/evil/bin",
    });
    expect(env.PATH?.split(":")[0]).toBe("/opt/node/bin");
    expect(env.PATH).not.toContain("/evil");
    expect(env.HOME).toBe("/h/x");
    expect(env.TMPDIR).toBe("/tmp/t/");
    expect(env.SSH_AUTH_SOCK).toBe("/tmp/agent.sock");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.npm_config_ignore_scripts).toBe("true");
    expect(Object.keys(env).some((k) => /^(EFF_|ESPN_|SWID|GITHUB_TOKEN)/.test(k))).toBe(false);
    expect(
      childEnv("/n/bin/node", "/h", { TMPDIR: "relative", SSH_AUTH_SOCK: "/a b" }).TMPDIR,
    ).toBeUndefined();
  });
  it("makeRun runs a real child with the built env and reports exit codes and kills", async () => {
    sb = sandbox();
    const run = makeRun({ PATH: "/usr/bin:/bin", ONLY: "this" });
    const ok = await run(
      process.execPath,
      ["-e", "process.stdout.write(String(process.env.ONLY)+':'+String(process.env.HOME))"],
      { cwd: sb.dir, timeoutMs: 10_000 },
    );
    expect(ok).toEqual({ code: 0, stdout: "this:undefined", stderr: "" });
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
    const bad = await checkLaunchd(io, config, null);
    expect(bad.status).toBe("fail");
    expect(bad.message).toContain("rollback failed");
    expect(bad.fix).toContain("self-update/HOLD");
    updateJobState(config.cacheDir, { "selfupdate.result": "diverged" });
    expect((await checkLaunchd(io, config, null)).status).toBe("warn");
  });
});
