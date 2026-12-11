// a17-check-main.test.ts — scripts/dev/a17-check.mjs end to end: main() against a stub `claude` (a
// POSIX sh script in a temp dir) that records what it was handed and replays a transcript, over a
// fake checkout (placeholder dist/cli.js and launcher). The real Claude Code CLI is NEVER run, and
// nothing here reaches the owner's config, Claude Code's config or ESPN. Covers the runner's
// hardening: the CLI's process group is stopped on timeout, after the CLI exits (a leftover child,
// SIGTERM-ignoring included), and on every stop signal (SIGINT, SIGTERM, SIGHUP); a completed run
// is never a timeout; --save is opened before the run and is 0600; no session record is kept.
// Ported from sibling @8e23d47 (tests/lint/a17-check.test.ts, QA-2-012 to QA-2-016), adapted.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXIT,
  KILL_GRACE_MS,
  buildClaudeArgs,
  buildMcpConfig,
  main,
} from "../../scripts/dev/a17-check.mjs";
import { ROOT, tempDir } from "../lint/helpers.js";
import {
  SESSION,
  TEXT_ONLY,
  VERSION,
  call,
  hex12,
  init,
  jsonl,
  record,
  result,
  run,
  toolResult,
  withStructured,
} from "./fixtures/a17/transcript.js";

const SCRIPT = path.join(ROOT, "scripts", "dev", "a17-check.mjs");
// --- main() end to end, against a stub `claude` -----------------------------------------------------

const STUB = `#!/bin/sh
rec="$A17_STUB_DIR"
if [ "$1" = "--version" ]; then echo "${VERSION} (Claude Code)"; exit 0; fi
pwd -P > "$rec/cwd.txt"
echo $$ > "$rec/stub.pid"
case "$A17_STUB_MODE" in
  hang|linger)
    # a grandchild in the same process group, holding the output pipes; started first so a
    # loaded machine cannot race it
    sleep 60 &
    echo $! > "$rec/child.pid.tmp" && mv "$rec/child.pid.tmp" "$rec/child.pid" ;;
  hang-hard|linger-hard)
    # the same, but it ignores SIGTERM (a server slow to shut down): only SIGKILL ends it
    ( trap '' TERM; exec sleep 20 ) &
    echo $! > "$rec/child.pid.tmp" && mv "$rec/child.pid.tmp" "$rec/child.pid" ;;
esac
case "$A17_STUB_MODE" in
  hang|hang-hard) wait; exit 0 ;;
  # exits normally, leaving the grandchild behind (a server that outlives the CLI)
  linger|linger-hard) cat "$rec/transcript.jsonl"; exit 0 ;;
esac
for a in "$@"; do printf '%s\\n' "$a"; done > "$rec/args.txt"
prev=""
for a in "$@"; do
  if [ "$prev" = "--mcp-config" ]; then cp "$a" "$rec/mcp.json"; printf '%s' "$a" > "$rec/config-path.txt"; fi
  prev="$a"
done
cat > "$rec/stdin.txt"
cat "$rec/transcript.jsonl"
printf '%s\\n' "$A17_STUB_STDERR" >&2
exit "\${A17_STUB_EXIT:-0}"
`;

const temps: ReturnType<typeof tempDir>[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) t.cleanup();
});

/** A fake checkout (placeholder dist/cli.js + launcher) and a stub claude that records its inputs. */
function harness(opts: { built?: boolean } = {}) {
  const tmp = tempDir("eff-a17-test-");
  temps.push(tmp);
  const repo = path.join(tmp.dir, "repo");
  const rec = path.join(tmp.dir, "rec");
  mkdirSync(path.join(repo, "tests", "smoke"), { recursive: true });
  mkdirSync(rec);
  writeFileSync(path.join(repo, "tests", "smoke", "fixture-serve.mjs"), "// placeholder\n");
  if (opts.built !== false) {
    mkdirSync(path.join(repo, "dist"));
    writeFileSync(path.join(repo, "dist", "cli.js"), "// placeholder\n");
  }
  const stub = path.join(tmp.dir, "claude-stub.sh");
  writeFileSync(stub, STUB);
  chmodSync(stub, 0o755);
  const out: string[] = [];
  const err: string[] = [];
  const go = (argv: string[], env: Record<string, string> = {}, killGraceMs?: number) =>
    main(["--claude", stub, ...argv], {
      repoRoot: repo,
      nodePath: "/opt/node/bin/node",
      now: new Date(2026, 9, 6, 9, 30),
      ...(killGraceMs === undefined ? {} : { killGraceMs }),
      env: { ...process.env, A17_STUB_DIR: rec, ...env },
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    });
  const transcript = (text: string) => {
    writeFileSync(path.join(rec, "transcript.jsonl"), text);
  };
  return { dir: tmp.dir, repo, rec, stub, out, err, go, transcript };
}

/** Alive and not a zombie (`ps` reports a zombie's state as Z). */
function alive(pid: number): boolean {
  const r = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  const stat = r.stdout.trim();
  return stat !== "" && !stat.startsWith("Z");
}

/** The pid the stub recorded in `<rec>/<file>`. */
function pidIn(rec: string, file: string): number {
  const pid = Number(readFileSync(path.join(rec, file), "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`bad pid in ${file}`);
  return pid;
}

/** Whether `pid` is gone within `ms` (a killed process may take a moment to be reaped). */
async function gone(pid: number, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  return !alive(pid);
}

describe("main() end to end with a stub claude (the real CLI is never run)", () => {
  it("refuses without dist/cli.js and tells the user to build — the CLI is never started", async () => {
    const h = harness({ built: false });
    const code = await h.go([]);
    expect(code).toBe(EXIT.SETUP);
    expect(h.err.join("")).toMatch(
      /dist\/cli\.js is missing: build the server first \(npm run build\)/,
    );
    expect(existsSync(path.join(h.rec, "args.txt"))).toBe(false);
  });

  it("not logged in: exit 3, and the CLI got the exact command, a temp cwd, closed stdin and the config", async () => {
    const h = harness();
    const msg = "Not logged in · Please run /login";
    h.transcript(
      jsonl(
        init(),
        {
          type: "assistant",
          message: {
            role: "assistant",
            model: "<synthetic>",
            content: [{ type: "text", text: msg }],
          },
          error: "authentication_failed",
          session_id: SESSION,
        },
        result(msg, { is_error: true }),
      ),
    );
    // a 20 s limit: a stdin left open would hang the stub's `cat` into a timeout (exit 6), not 3
    const code = await h.go(["--timeout", "20"], { A17_STUB_EXIT: "1" });
    expect(code).toBe(EXIT.AUTH);
    expect(h.out).toEqual([]);
    expect(h.err.join("")).toContain("Run `claude auth login`, then rerun this check");

    const configPath = readFileSync(path.join(h.rec, "config-path.txt"), "utf8");
    const args = readFileSync(path.join(h.rec, "args.txt"), "utf8").trimEnd().split("\n");
    expect(args).toEqual(buildClaudeArgs({ configPath }));
    expect(JSON.parse(readFileSync(path.join(h.rec, "mcp.json"), "utf8"))).toEqual(
      buildMcpConfig({ nodePath: "/opt/node/bin/node", repoRoot: h.repo }),
    );
    expect(readFileSync(path.join(h.rec, "stdin.txt"), "utf8")).toBe("");
    const cwd = readFileSync(path.join(h.rec, "cwd.txt"), "utf8").trim();
    expect(cwd).not.toBe(h.repo);
    expect(cwd).not.toBe(process.cwd());
    expect(path.basename(cwd)).toBe("work");
    expect(path.basename(path.dirname(cwd))).toMatch(/^eff-a17-/);
    // the temp dir (config + cwd) is removed after the run
    expect(existsSync(configPath)).toBe(false);
    expect(existsSync(cwd)).toBe(false);
  });

  it("a verdict prints the one-line answer and the exact HANDOFF line", async () => {
    const h = harness();
    const n = hex12();
    h.transcript(run(TEXT_ONLY, "NO NONCE", record(n)));
    const code = await h.go([]);
    expect(code).toBe(EXIT.ANSWERED);
    const lines = h.out.join("").trimEnd().split("\n");
    expect(lines[0]).toContain("structuredContent visible to the model: no");
    expect(lines.at(-1)).toBe(
      "A11b Claude Code 9.8.7: structuredContent visible to the model: no (2026-10-06)",
    );
  });

  it("a verdict without an init event takes the version from `claude --version`", async () => {
    const h = harness();
    const n = hex12();
    h.transcript(jsonl(call(), toolResult(withStructured(n)), result(`NONCE ${n}`)));
    expect(await h.go([])).toBe(EXIT.ANSWERED);
    expect(h.out.join("")).toContain(
      `A11b Claude Code ${VERSION}: structuredContent visible to the model: yes`,
    );
  });

  it("timeout: exit 6, and the CLI's whole process group is gone (no orphaned child)", async () => {
    const h = harness();
    const t0 = Date.now();
    const code = await h.go(["--timeout", "2"], { A17_STUB_MODE: "hang" });
    expect(code).toBe(EXIT.TIMEOUT);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(h.err.join("")).toContain("did not finish within 2 s");
    const pid = Number(readFileSync(path.join(h.rec, "child.pid"), "utf8").trim());
    expect(pid).toBeGreaterThan(1);
    const deadline = Date.now() + 5000;
    while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(alive(pid)).toBe(false);
  });

  it("a child the CLI leaves behind is stopped when the CLI exits — no wait for the time limit", async () => {
    const h = harness();
    const n = hex12();
    h.transcript(run(TEXT_ONLY, "NO NONCE", record(n)));
    const t0 = Date.now();
    const code = await h.go(["--timeout", "20"], { A17_STUB_MODE: "linger" });
    expect(code).toBe(EXIT.ANSWERED);
    expect(Date.now() - t0).toBeLessThan(10_000);
    const pid = Number(readFileSync(path.join(h.rec, "child.pid"), "utf8").trim());
    const deadline = Date.now() + 5000;
    while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(alive(pid)).toBe(false);
  });

  it("a child that ignores SIGTERM after the CLI exits gets SIGKILL: the verdict comes well before the limit [QA-2-014]", async () => {
    const h = harness();
    const n = hex12();
    h.transcript(run(TEXT_ONLY, "NO NONCE", record(n)));
    const t0 = Date.now();
    const code = await h.go(["--timeout", "20"], { A17_STUB_MODE: "linger-hard" });
    expect(code).toBe(EXIT.ANSWERED);
    expect(Date.now() - t0).toBeLessThan(12_000);
    expect(await gone(pidIn(h.rec, "child.pid"))).toBe(true);
  });

  it("a completed run is not a timeout when the limit passes while its leftover child is being stopped [QA-2-014]", async () => {
    const h = harness();
    const n = hex12();
    h.transcript(run(TEXT_ONLY, "NO NONCE", record(n)));
    // the CLI exits at once (well inside the 6 s limit, even on a loaded machine); its
    // SIGTERM-ignoring child then holds the pipes until the SIGKILL 10 s later, past the limit
    const code = await h.go(["--timeout", "6"], { A17_STUB_MODE: "linger-hard" }, 10_000);
    expect(code).toBe(EXIT.ANSWERED);
    expect(h.out.join("")).toContain("structuredContent visible to the model: no");
    expect(await gone(pidIn(h.rec, "child.pid"))).toBe(true);
  });

  it("a hung run whose child ignores SIGTERM ends about 3 s after the limit, the child killed [QA-2-014]", async () => {
    const h = harness();
    const t0 = Date.now();
    const code = await h.go(["--timeout", "2"], { A17_STUB_MODE: "hang-hard" });
    expect(code).toBe(EXIT.TIMEOUT);
    expect(Date.now() - t0).toBeLessThan(2_000 + KILL_GRACE_MS + 5_000);
    expect(await gone(pidIn(h.rec, "child.pid"))).toBe(true);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "interrupted by %s: exit 130, the group stopped, this run's temp dir removed, the listeners gone [QA-2-012, QA-2-013]",
    async (sig) => {
      const h = harness();
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      const before = new Map(signals.map((s) => [s, process.listeners(s)]));
      const state = { settled: false }; // set by the promise, so not narrowed to its initial value
      const pending = h.go(["--timeout", "60"], { A17_STUB_MODE: "hang" }).finally(() => {
        state.settled = true;
      });
      try {
        const pidFile = path.join(h.rec, "child.pid");
        const deadline = Date.now() + 10_000;
        while (!existsSync(pidFile) && Date.now() < deadline)
          await new Promise((r) => setTimeout(r, 20));
        // every stop signal is handled while the CLI runs, each by exactly one new listener
        for (const s of signals)
          expect(process.listenerCount(s), s).toBe((before.get(s) ?? []).length + 1);
        const added = process.listeners(sig).filter((l) => !(before.get(sig) ?? []).includes(l));
        expect(added).toHaveLength(1);
        // only the check's own listener runs: no real signal, and no other handler in this worker
        (added[0] as (s: NodeJS.Signals) => void)(sig);
        expect(await pending).toBe(EXIT.INTERRUPTED);
        expect(h.err.join("")).toContain("interrupted");
        for (const s of signals)
          expect(process.listenerCount(s), s).toBe((before.get(s) ?? []).length);
        // this run's own temp dir (the stub's cwd is <tmp>/work), not a count of every eff-a17-* dir
        const cwd = readFileSync(path.join(h.rec, "cwd.txt"), "utf8").trim();
        expect(path.basename(path.dirname(cwd))).toMatch(/^eff-a17-/);
        expect(existsSync(path.dirname(cwd))).toBe(false);
        expect(await gone(pidIn(h.rec, "child.pid"))).toBe(true);
        expect(await gone(pidIn(h.rec, "stub.pid"))).toBe(true);
      } finally {
        // a failed assertion must not leave the run behind: end the stub's group, then wait for it
        if (!state.settled) {
          try {
            process.kill(-pidIn(h.rec, "stub.pid"), "SIGKILL");
          } catch {
            // already gone
          }
          await pending.catch(() => undefined);
        }
      }
    },
  );

  it("--save writes the raw transcript (0600); --from re-analyses it without starting anything", async () => {
    const h = harness();
    const n = hex12();
    const text = run(withStructured(n), `NONCE ${n}`);
    h.transcript(text);
    const saved = path.join(h.dir, "saved.jsonl");
    expect(await h.go(["--save", saved])).toBe(EXIT.ANSWERED);
    expect(readFileSync(saved, "utf8")).toBe(text);
    expect(statSync(saved).mode & 0o777).toBe(0o600);

    const again = harness({ built: false }); // --from needs no build and runs no CLI
    expect(await again.go(["--from", saved])).toBe(EXIT.ANSWERED);
    expect(again.out.join("")).toContain("visible to the model: yes (2026-10-06)");
    expect(existsSync(path.join(again.rec, "args.txt"))).toBe(false);
    expect(await again.go(["--from", path.join(again.dir, "missing.jsonl")])).toBe(EXIT.SETUP);
  });

  it("--save into a missing directory is refused before the CLI starts (exit 2) [QA-2-015]", async () => {
    const h = harness();
    h.transcript(run(TEXT_ONLY, "NO NONCE"));
    const target = path.join(h.dir, "no-such-dir", "t.jsonl");
    expect(await h.go(["--save", target])).toBe(EXIT.SETUP);
    expect(h.err.join("")).toContain("cannot write --save");
    expect(existsSync(path.join(h.rec, "args.txt"))).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  it("--save onto an existing 0644 file leaves it 0600 with the transcript [QA-2-015]", async () => {
    const h = harness();
    const n = hex12();
    const text = run(withStructured(n), `NONCE ${n}`);
    h.transcript(text);
    const saved = path.join(h.dir, "existing.jsonl");
    writeFileSync(saved, "old contents\n", { mode: 0o644 });
    chmodSync(saved, 0o644);
    expect(await h.go(["--save", saved])).toBe(EXIT.ANSWERED);
    expect(readFileSync(saved, "utf8")).toBe(text);
    expect(statSync(saved).mode & 0o777).toBe(0o600);
  });

  it("a missing CLI is a setup error (exit 2), and a bad option prints the usage", async () => {
    const h = harness();
    const missing = path.join(tmpdir(), `no-such-claude-${hex12()}`);
    expect(await h.go(["--claude", missing])).toBe(EXIT.SETUP);
    expect(h.err.join("")).toContain("could not be started");
    expect(await h.go(["--nope"])).toBe(EXIT.SETUP);
    expect(h.err.join("")).toContain("usage:");
  });

  it("the script never names the owner's config, credentials, cookies or the ESPN hosts", () => {
    const src = readFileSync(SCRIPT, "utf8");
    expect(src).not.toMatch(/\.config[\\/]+espn-fantasy-football-mcp/);
    expect(src).not.toMatch(
      /EFF_(?:CONFIG_DIR|CACHE_DIR|CREDENTIAL_FILE|CREDENTIAL_STORE|PROBE_LEAGUE_ID|ESPN_READ_HOST)/,
    );
    expect(src).not.toMatch(/espn_s2|\bSWID\b|keychain|lm-api|fantasy\.espn\.com/i);
  });
});
