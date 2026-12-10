// commit-guards.test.ts — the two local commit paths (.githooks/pre-commit + commit-msg for a plain
// `git commit`, scripts/dev/commit-paths.sh for agents) must scan EVERY staged blob whatever its name
// or previous type, scan the message, refuse an author/committer that is not a GitHub no-reply
// address, refuse main, and refuse an AI attribution trailer (CLAUDE.md "Security", "Workflow").
// Each test builds a throwaway repository (and a bare `origin` for commit-paths.sh) in a temp dir,
// with git's global/system config isolated, so nothing here touches the real clone or its config.
// Ported from sibling @d72e03b, adapted.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { ROOT, tempDir } from "../lint/helpers.js";

/** A well-formed (fake) GitHub token, split so no literal in this file matches. */
const TOKEN = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
const NOREPLY = ["1234567+probe", "users.noreply.github.com"].join("@");
/** A reserved-domain placeholder: fine in a document, NOT a valid commit identity here. */
const RESERVED = ["probe", "example.invalid"].join("@");
/** A machine-derived style address: what git invents with no user.email. */
const MACHINE = ["dev", "build-host.lan"].join("@");
const DENY_TERM = ["Gridiron", "Gremlins"].join(" ");
const HAS_ZSH = existsSync("/bin/zsh") || spawnSync("zsh", ["-c", "true"]).status === 0;
/** A fake league id, split so no literal in this file matches. */
const LEAGUE_ID = ["6", "2", "8", "3", "1", "8", "5"].join("");
/** A branch name carrying the league id in its path form and the deny-list term (dashed). */
const BAD_BRANCH = () => `build/leagues/${LEAGUE_ID}-${DENY_TERM.toLowerCase().replace(" ", "-")}`;
/** A PNG (its signature, then bytes no UTF-8 reader accepts) carrying `text` in its metadata. */
const PNG = (text: string) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x10]),
    Buffer.from("tEXtComment\0", "latin1"),
    Buffer.from(text, "latin1"),
    Buffer.from([0xff, 0xfe]),
  ]);

let tmp: ReturnType<typeof tempDir> | undefined;
afterEach(() => {
  tmp?.cleanup();
  tmp = undefined;
});

/** The environment every git/hook call runs in: no inherited GIT_* state, no global/system config. */
function isolatedEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return {
    ...env,
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    EFF_SCAN_DENYLIST: path.join(home, "deny.txt"),
    // the hooks run `scripts/dev/with-node.sh node …`; the stub below execs `node` from PATH
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
    ...extra,
  };
}

interface Repo {
  dir: string;
  home: string;
  git: (args: string[], extra?: Record<string, string>) => { status: number | null; out: string };
  write: (rel: string, body: string) => void;
}

function makeRepo(): Repo {
  tmp = tempDir("eff-guard-");
  const home = path.join(tmp.dir, "home");
  const dir = path.join(tmp.dir, "repo");
  mkdirSync(home);
  mkdirSync(dir);
  writeFileSync(path.join(home, "deny.txt"), `# local deny-list\n${DENY_TERM}\n`);
  const git: Repo["git"] = (args, extra = {}) => {
    const r = spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: isolatedEnv(home, extra),
      timeout: 60_000,
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const write: Repo["write"] = (rel, body) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  };
  for (const rel of [
    ".githooks/pre-commit",
    ".githooks/commit-msg",
    "scripts/dev/scan-secrets.mjs",
    "scripts/dev/check-commit-msg.mjs",
    "scripts/dev/commit-paths.sh",
  ]) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    copyFileSync(path.join(ROOT, rel), path.join(dir, rel));
  }
  write("scripts/dev/with-node.sh", '#!/bin/sh\nexec "$@"\n');
  chmodSync(path.join(dir, "scripts/dev/with-node.sh"), 0o755);
  write(".nvmrc", "24.21.0\n");
  expect(git(["init", "-q", "-b", "build/probe"]).status).toBe(0);
  git(["config", "user.name", "probe"]);
  git(["config", "user.email", NOREPLY]);
  git(["config", "core.hooksPath", ".githooks"]);
  git(["add", "-A"]);
  const init = git(["commit", "-qm", "chore: init"]);
  expect(init.status, init.out).toBe(0);
  return { dir, home, git, write };
}

const head = (repo: Repo) => repo.git(["rev-parse", "HEAD"]).out.trim();

describe(".githooks/pre-commit scans every staged blob", () => {
  it("blocks a plain file holding a token (baseline)", () => {
    const repo = makeRepo();
    repo.write("plain.txt", `token = ${TOKEN}\n`);
    repo.git(["add", "plain.txt"]);
    const r = repo.git(["commit", "-qm", "feat: plain"]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("plain.txt:1  [github-token]");
  });

  it("blocks an ESPN identifier (a league id in a URL)", () => {
    const repo = makeRepo();
    repo.write(
      "notes.md",
      `see https://fantasy.espn.com/football/league?${["leagueId", "4815162"].join("=")}\n`,
    );
    repo.git(["add", "notes.md"]);
    const r = repo.git(["commit", "-qm", "docs: notes"]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("notes.md:1  [espn-league-id]");
  });

  it("blocks a deny-list term and never prints it", () => {
    const repo = makeRepo();
    repo.write("team.md", `our team: ${DENY_TERM}\n`);
    repo.git(["add", "team.md"]);
    const r = repo.git(["commit", "-qm", "docs: team"]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("deny-list match in team.md:1");
    expect(r.out.toLowerCase()).not.toContain("gremlins");
  });

  it.each([
    ["notes-é.txt"],
    ["tab\there.txt"],
    ['quote"d.txt'],
    ["back\\slash.txt"],
    ["日本語/メモ.txt"],
  ])("blocks a token in a file git would C-quote: %j", (name) => {
    const repo = makeRepo();
    const before = head(repo);
    repo.write(name, `token = ${TOKEN}\n`);
    repo.git(["add", "--", name]);
    const r = repo.git(["commit", "-qm", "feat: quoted"]);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("[github-token]");
    expect(head(repo)).toBe(before);
  });

  it("blocks a token in a tracked symlink replaced by a regular file (type change)", () => {
    const repo = makeRepo();
    symlinkSync(".nvmrc", path.join(repo.dir, "link.txt"));
    repo.git(["add", "link.txt"]);
    expect(repo.git(["commit", "-qm", "chore: link"]).status).toBe(0);
    const before = head(repo);
    unlinkSync(path.join(repo.dir, "link.txt"));
    repo.write("link.txt", `token = ${TOKEN}\n`);
    repo.git(["add", "link.txt"]);
    const r = repo.git(["commit", "-qm", "chore: typechange"]);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("link.txt:1  [github-token]");
    expect(head(repo)).toBe(before);
  });

  // Stage C finding scan-paths-identifier-rules-skipped: these committed through this hook
  it("blocks an identifier in a PATH — a league-id directory, a member-GUID file name, a mailbox — and never prints it", () => {
    const repo = makeRepo();
    const before = head(repo);
    const id = ["6", "2", "8", "3", "1", "8", "5"].join("");
    const guid = ["7C1E2A9B", "3D4F", "4A6B", "8C7D", "9E0F1A2B3C4D"].join("-");
    const mailbox = ["jane.q.fakeperson", "gmail.com"].join("@");
    repo.write(`fixtures/espn/leagues/${id}/{${guid}}.json`, "{}\n");
    repo.write(`notes-for-${mailbox}.md`, "notes\n");
    repo.git(["add", "-A"]);
    const r = repo.git(["commit", "-qm", "test: add captures"]);
    expect(r.status, r.out).not.toBe(0);
    for (const rule of ["espn-league-id", "brace-guid", "email-address"])
      expect(r.out).toMatch(
        new RegExp(`the path of scanned entry #\\d+ \\(path not printed\\)  \\[${rule}\\]`),
      );
    for (const v of [id, guid, mailbox]) expect(r.out).not.toContain(v);
    expect(head(repo)).toBe(before);
  });

  // Stage C finding scan-gzip-header-trailer-unscanned: this committed through this hook
  it("blocks a gzip that hides plaintext after a NUL past its member", () => {
    const repo = makeRepo();
    const before = head(repo);
    const plain = `token = ${TOKEN}\nreport to ${["jane", "acme-corp.io"].join("@")}\n`;
    mkdirSync(path.join(repo.dir, "data"), { recursive: true });
    writeFileSync(
      path.join(repo.dir, "data", "notes.csv"),
      Buffer.concat([gzipSync("week,points\n1,10\n"), Buffer.from([0]), Buffer.from(plain)]),
    );
    repo.git(["add", "data/notes.csv"]);
    const r = repo.git(["commit", "-qm", "feat: notes"]);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("data/notes.csv  [unscannable-archive-or-database]");
    expect(head(repo)).toBe(before);
  });

  it("still lets a clean non-ASCII-named file through (no blanket refusal)", () => {
    const repo = makeRepo();
    repo.write("notes-é.txt", "nothing secret here\n");
    repo.git(["add", "notes-é.txt"]);
    expect(repo.git(["commit", "-qm", "docs: clean"]).status).toBe(0);
  });

  // Stage C finding scan-opaque-binaries-unscanned: an image committed through this hook unread
  it("blocks an image no person has reviewed (its metadata is never read by a rule)", () => {
    const repo = makeRepo();
    const before = head(repo);
    mkdirSync(path.join(repo.dir, "docs"), { recursive: true });
    writeFileSync(path.join(repo.dir, "docs", "league-screenshot.png"), PNG(`owner ${TOKEN}`));
    repo.git(["add", "docs/league-screenshot.png"]);
    const r = repo.git(["commit", "-qm", "docs: a screenshot"]);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("docs/league-screenshot.png  [unreviewed-binary]");
    expect(head(repo)).toBe(before);
  });

  // the same image written into a page as a base64 data: URI: text to the file reader, so it passed
  it("blocks the image embedded in a Markdown page as a data: URI", () => {
    const repo = makeRepo();
    const before = head(repo);
    mkdirSync(path.join(repo.dir, "docs"), { recursive: true });
    const img = `data:image/png;base64,${PNG(`owner ${TOKEN}`).toString("base64")}`;
    writeFileSync(path.join(repo.dir, "docs", "page.md"), `# Standings\n\n![table](${img})\n`);
    repo.git(["add", "docs/page.md"]);
    const r = repo.git(["commit", "-qm", "docs: the standings"]);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain(
      "docs/page.md:3 (data: URI)  [embedded-binary] (its bytes are a PNG image",
    );
    expect(r.out).not.toContain(TOKEN);
    expect(head(repo)).toBe(before);
  });

  // Stage C finding scan-ref-names-unscanned: the branch a commit lands on is published by the push
  it("blocks a commit on a branch named with a league id and a deny-list term; the name is never printed", () => {
    const repo = makeRepo();
    expect(repo.git(["checkout", "-q", "-b", BAD_BRANCH()]).status).toBe(0);
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    repo.git(["add", "a.txt"]);
    const r = repo.git(["commit", "-qm", "fix: probe the ref-name path"]);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("the name of ref #1 (name not printed)  [espn-league-id]");
    expect(r.out).toContain("deny-list match in the name of ref #1 (name not printed)");
    expect(r.out).not.toContain(LEAGUE_ID);
    expect(r.out.toLowerCase()).not.toContain("gremlins");
    expect(head(repo)).toBe(before);
  });
});

describe(".githooks/commit-msg checks and scans the message", () => {
  it.each([
    ["a non-conventional subject", "update stuff"],
    [
      "an AI attribution trailer",
      `fix: x\n\nCo-Authored-By: Claude <${["noreply", "anthropic.com"].join("@")}>`,
    ],
    ["a secret in the body", `fix: x\n\ntoken = ${TOKEN}`],
    ["a deny-list term", `fix: x\n\nfor ${DENY_TERM}`],
    ["an email address", `fix: x\n\nreport to ${["jane", "acme-corp.io"].join("@")}`],
    // GitHub would start no workflow for the push (Stage C finding ci-skip-markers-accepted)
    ["a skip-CI marker", "fix: tidy the waiver notes [skip ci]"],
    ["a skip-checks trailer", "fix: x\n\n\nskip-checks: true"],
  ])("refuses %s", (_why, msg) => {
    const repo = makeRepo();
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    repo.git(["add", "a.txt"]);
    const r = repo.git(["commit", "-qm", msg]);
    expect(r.status, r.out).not.toBe(0);
    expect(head(repo)).toBe(before);
    expect(r.out.toLowerCase()).not.toContain("gremlins");
  });

  it("accepts a conventional message", () => {
    const repo = makeRepo();
    repo.write("a.txt", "hello\n");
    repo.git(["add", "a.txt"]);
    expect(repo.git(["commit", "-qm", "feat(scope): add a\n\nbody line"]).status).toBe(0);
  });

  // Stage C finding ci-ai-trailer-variants-accepted: each committed through this hook
  it.each([
    "fix: x\n\nAssisted-by: Claude:claude-opus-5-5",
    "fix: x\n\nGenerated-by: Claude Code",
    "fix: x\n\nAI-assisted-by: Claude Code",
    `fix: x\n\nCo-Authored-By: Cursor Agent <${["cursoragent", "cursor.com"].join("@")}>`,
  ])("refuses the AI attribution trailer variant %j", (msg) => {
    const repo = makeRepo();
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    repo.git(["add", "a.txt"]);
    const r = repo.git(["commit", "-qm", msg]);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toMatch(/AI attribution/);
    expect(head(repo)).toBe(before);
  });

  // Stage C finding: `git commit -m`/`-F` publish `#` lines verbatim, so the hook must not ignore them
  it.each([
    ["a #-prefixed first line before the real subject", "#wip: not conventional\nfeat: x"],
    [
      "a # Co-Authored-By trailer",
      `feat: x\n\n# Co-Authored-By: Claude <${["claude", "example.invalid"].join("@")}>`,
    ],
  ])("refuses %s (git commit -m keeps the line)", (_why, msg) => {
    const repo = makeRepo();
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    repo.git(["add", "a.txt"]);
    const r = repo.git(["commit", "-qm", msg]);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toMatch(/check-commit-msg: refused/);
    expect(head(repo)).toBe(before);
  });

  it("an edited message still commits: git's template comments follow the subject and git drops them", () => {
    const repo = makeRepo();
    const editor = path.join(repo.home, "editor.sh");
    writeFileSync(
      editor,
      '#!/bin/sh\n{ printf "feat: edited\\n\\nbody line\\n"; cat "$1"; } > "$1.new" && mv "$1.new" "$1"\n',
    );
    chmodSync(editor, 0o755);
    repo.write("a.txt", "hello\n");
    repo.git(["add", "a.txt"]);
    const r = repo.git(["commit", "-q"], { GIT_EDITOR: editor });
    expect(r.status, r.out).toBe(0);
    expect(repo.git(["log", "-1", "--format=%B"]).out).toBe("feat: edited\n\nbody line\n\n");
  });
});

describe("commit identity guard: GitHub no-reply only", () => {
  it.each([
    ["a machine-derived address", MACHINE],
    ["a reserved-domain placeholder", RESERVED],
  ])("pre-commit refuses %s and never prints it", (_why, addr) => {
    const repo = makeRepo();
    repo.git(["config", "user.email", addr]);
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    repo.git(["add", "a.txt"]);
    const r = repo.git(["commit", "-qm", "feat: a"]);
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/identity/i);
    expect(r.out).not.toContain(addr);
    expect(head(repo)).toBe(before);
  });

  it("pre-commit refuses when only the author (env) is not a no-reply address", () => {
    const repo = makeRepo();
    repo.write("a.txt", "hello\n");
    repo.git(["add", "a.txt"]);
    const r = repo.git(["commit", "-qm", "feat: a"], { GIT_AUTHOR_EMAIL: MACHINE });
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/identity/i);
  });

  it("pre-commit refuses when only the committer (env) is not a no-reply address", () => {
    const repo = makeRepo();
    repo.write("a.txt", "hello\n");
    repo.git(["add", "a.txt"]);
    const r = repo.git(["commit", "-qm", "feat: a"], { GIT_COMMITTER_EMAIL: MACHINE });
    expect(r.status).not.toBe(0);
  });
});

describe.skipIf(!HAS_ZSH)("scripts/dev/commit-paths.sh (macOS dev tool; zsh)", () => {
  function withOrigin(repo: Repo) {
    const bare = path.join(path.dirname(repo.dir), "origin.git");
    expect(spawnSync("git", ["init", "-q", "--bare", bare]).status).toBe(0);
    repo.git(["remote", "add", "origin", bare]);
    expect(repo.git(["push", "-q", "origin", "build/probe"]).status).toBe(0);
    return bare;
  }
  const commitPaths = (repo: Repo, args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync("zsh", [path.join(repo.dir, "scripts/dev/commit-paths.sh"), ...args], {
      cwd: repo.dir,
      encoding: "utf8",
      env: isolatedEnv(repo.home, { TMPDIR: path.dirname(repo.dir), ...extra }),
      timeout: 120_000,
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const originLog = (bare: string) =>
    spawnSync("git", ["--git-dir", bare, "log", "-1", "--format=%B", "build/probe"], {
      encoding: "utf8",
    }).stdout;

  it("commits and pushes a clean file; a literal \\n in the message becomes a newline; no trailer is added", () => {
    const repo = makeRepo();
    const bare = withOrigin(repo);
    repo.write("docs/notes-é.txt", "nothing secret\n");
    const r = commitPaths(repo, ["docs: notes\\n\\nbody line", "docs"]);
    expect(r.status, r.out).toBe(0);
    const files = spawnSync(
      "git",
      ["--git-dir", bare, "ls-tree", "-r", "-z", "--name-only", "build/probe"],
      {
        encoding: "utf8",
      },
    ).stdout.split("\0");
    expect(files).toContain("docs/notes-é.txt");
    expect(originLog(bare)).toBe("docs: notes\n\nbody line\n\n");
  });

  it("commits and pushes from a linked worktree, where `.git` is a file (its lock lives in the worktree's git dir)", () => {
    const repo = makeRepo();
    const bare = withOrigin(repo);
    const wt = path.join(path.dirname(repo.dir), "wt");
    const add = repo.git(["worktree", "add", "-q", "-b", "build/wt", wt]);
    expect(add.status, add.out).toBe(0);
    expect(repo.git(["push", "-q", "origin", "build/wt"]).status).toBe(0);
    writeFileSync(path.join(wt, "wt-notes.txt"), "nothing secret\n");
    const r = spawnSync(
      "zsh",
      [path.join(wt, "scripts/dev/commit-paths.sh"), "docs: from a worktree", "wt-notes.txt"],
      {
        cwd: wt,
        encoding: "utf8",
        env: isolatedEnv(repo.home, { TMPDIR: path.dirname(repo.dir) }),
        timeout: 120_000,
      },
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const files = spawnSync(
      "git",
      ["--git-dir", bare, "ls-tree", "-r", "--name-only", "build/wt"],
      {
        encoding: "utf8",
      },
    ).stdout;
    expect(files).toContain("wt-notes.txt");
    // the lock is released and never left in the shared repo's .git
    expect(existsSync(path.join(repo.dir, ".git", "commit-paths.lock"))).toBe(false);
    expect(existsSync(path.join(repo.dir, ".git", "worktrees", "wt", "commit-paths.lock"))).toBe(
      false,
    );
  });

  it("refuses main", () => {
    const repo = makeRepo();
    repo.git(["checkout", "-q", "-b", "main"]);
    repo.write("a.txt", "x\n");
    expect(commitPaths(repo, ["fix: a", "a.txt"]).status).toBe(7);
  });

  it("refuses a detached HEAD", () => {
    const repo = makeRepo();
    repo.git(["checkout", "-q", "--detach"]);
    repo.write("a.txt", "x\n");
    expect(commitPaths(repo, ["fix: a", "a.txt"]).status).toBe(7);
  });

  it("refuses a machine-derived identity and commits nothing (exit 10)", () => {
    const repo = makeRepo();
    withOrigin(repo);
    repo.git(["config", "user.email", MACHINE]);
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    const r = commitPaths(repo, ["fix: a", "a.txt"]);
    expect(r.status).toBe(10);
    expect(r.out).not.toContain(MACHINE);
    expect(head(repo)).toBe(before);
  });

  it.each([
    ["non-conventional", "update stuff"],
    ["AI trailer", "fix: a\\n\\nCo-Authored-By: Claude Opus <noreply@anthropic.com>"],
    ["skip-CI marker", "docs: README [ci skip]"],
    ["skip-checks trailer", "chore: bump\\n\\n\\nskip-checks: true"],
  ])("refuses a %s message (exit 11)", (_why, msg) => {
    const repo = makeRepo();
    withOrigin(repo);
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    expect(commitPaths(repo, [msg, "a.txt"]).status).toBe(11);
    expect(head(repo)).toBe(before);
  });

  it("cleans comment lines BEFORE the check, the scan and commit-tree: what is checked is what is published", () => {
    const repo = makeRepo();
    const bare = withOrigin(repo);
    repo.write("a.txt", "hello\n");
    const anthropic = ["noreply", "anthropic.com"].join("@");
    const r = commitPaths(repo, [
      `#wip: not conventional\\nfeat: x\\n\\n# Co-Authored-By: Claude <${anthropic}>`,
      "a.txt",
    ]);
    expect(r.status, r.out).toBe(0);
    const published = originLog(bare);
    expect(published).toBe("feat: x\n\n");
    expect(published).not.toContain("#");
    expect(published.toLowerCase()).not.toContain("co-authored-by");
  });

  it.each([
    ["only a comment line", "#wip: not conventional"],
    ["a non-conventional subject behind a comment", "# feat: hidden\\nupdate stuff"],
  ])("refuses %s once cleaned (exit 11)", (_why, msg) => {
    const repo = makeRepo();
    withOrigin(repo);
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    expect(commitPaths(repo, [msg, "a.txt"]).status).toBe(11);
    expect(head(repo)).toBe(before);
  });

  it("refuses a token in a non-ASCII-named file, and a deny-list term in the message (exit 9)", () => {
    const repo = makeRepo();
    withOrigin(repo);
    const before = head(repo);
    repo.write("docs/notes-é.txt", `token = ${TOKEN}\n`);
    const r = commitPaths(repo, ["docs: notes", "docs"]);
    expect(r.status).toBe(9);
    expect(r.out).toContain("[github-token]");
    repo.write("docs/notes-é.txt", "clean\n");
    const m = commitPaths(repo, [`docs: notes for ${DENY_TERM}`, "docs"]);
    expect(m.status).toBe(9);
    expect(m.out).toContain("deny-list match in COMMIT_MESSAGE:1");
    expect(m.out.toLowerCase()).not.toContain("gremlins");
    expect(head(repo)).toBe(before);
  });

  it("refuses an identifier in a committed PATH (exit 9); the path is never printed", () => {
    const repo = makeRepo();
    withOrigin(repo);
    const before = head(repo);
    const id = ["6", "2", "8", "3", "1", "8", "5"].join("");
    repo.write(`exports/${["leagueId", id].join("=")}.json`, "{}\n");
    const r = commitPaths(repo, ["test: add an export", "exports"]);
    expect(r.status, r.out).toBe(9);
    expect(r.out).toMatch(
      /the path of scanned entry #\d+ \(path not printed\) {2}\[espn-league-id\]/,
    );
    expect(r.out).not.toContain(id);
    expect(head(repo)).toBe(before);
  });

  // Stage C finding scan-ref-names-unscanned: the repro committed and pushed this branch, exit 0
  it("refuses to publish a branch named with a league id and a deny-list term (exit 9): nothing committed, nothing pushed, the name never printed", () => {
    const repo = makeRepo();
    const bare = withOrigin(repo);
    expect(repo.git(["checkout", "-q", "-b", BAD_BRANCH()]).status).toBe(0);
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    const r = commitPaths(repo, ["fix: probe the ref-name path", "a.txt"]);
    expect(r.status, r.out).toBe(9);
    expect(r.out).toContain("the name of ref #1 (name not printed)  [espn-league-id]");
    expect(r.out).toContain("deny-list match in the name of ref #1 (name not printed)");
    expect(r.out).not.toContain(LEAGUE_ID);
    expect(r.out.toLowerCase()).not.toContain("gremlins");
    expect(head(repo)).toBe(before);
    const remote = spawnSync("git", ["ls-remote", bare], { encoding: "utf8" }).stdout;
    expect(remote).toContain("refs/heads/build/probe");
    expect(remote).not.toContain(LEAGUE_ID);
    // the control: the same change on a clean branch commits and pushes
    expect(repo.git(["checkout", "-q", "-b", "build/clean"]).status).toBe(0);
    const ok = commitPaths(repo, ["fix: probe the ref-name path", "a.txt"]);
    expect(ok.status, ok.out).toBe(0);
    expect(spawnSync("git", ["ls-remote", bare], { encoding: "utf8" }).stdout).toContain(
      "refs/heads/build/clean",
    );
  });

  // Stage C finding scan-opaque-binaries-unscanned: the repro committed and pushed this, exit 0
  it("refuses an image no person has reviewed (exit 9)", () => {
    const repo = makeRepo();
    withOrigin(repo);
    const before = head(repo);
    mkdirSync(path.join(repo.dir, "docs"), { recursive: true });
    writeFileSync(path.join(repo.dir, "docs", "league-screenshot.png"), PNG(`owner ${TOKEN}`));
    const r = commitPaths(repo, ["docs: a screenshot", "docs"]);
    expect(r.status, r.out).toBe(9);
    expect(r.out).toContain("docs/league-screenshot.png  [unreviewed-binary]");
    expect(head(repo)).toBe(before);
  });

  // Stage C finding ci-ai-trailer-variants-accepted: each was accepted
  it.each([
    ["the kernel's Assisted-by", "fix: x\\n\\nAssisted-by: Claude:claude-opus-5-5"],
    [
      "Co-developed-by",
      `fix: x\\n\\nCo-developed-by: Claude <${["claude", "users.noreply.github.com"].join("@")}>`,
    ],
    ["Generated-by", "fix: x\\n\\nGenerated-by: Claude Code"],
    ["an AI-keyed trailer", "fix: x\\n\\nAI-assisted-by: Claude Code"],
    [
      "Cursor's co-author trailer",
      `fix: x\\n\\nCo-Authored-By: Cursor Agent <${["cursoragent", "cursor.com"].join("@")}>`,
    ],
  ])("refuses %s (exit 11): nothing committed", (_why, msg) => {
    const repo = makeRepo();
    withOrigin(repo);
    const before = head(repo);
    repo.write("a.txt", "hello\n");
    const r = commitPaths(repo, [msg, "a.txt"]);
    expect(r.status, r.out).toBe(11);
    expect(r.out).toMatch(/AI attribution/);
    expect(head(repo)).toBe(before);
  });

  it("refuses a path outside the repo (1), an empty change (3) and a conflict-copy name (8)", () => {
    const repo = makeRepo();
    withOrigin(repo);
    expect(commitPaths(repo, ["fix: a", "/etc"]).status).toBe(1);
    expect(commitPaths(repo, ["fix: a", ".nvmrc"]).status).toBe(3);
    repo.write("types 2.ts", "export {};\n");
    expect(commitPaths(repo, ["fix: a", "types 2.ts"]).status).toBe(8);
  });

  it("refuses an explicitly named git-ignored file (exit 12) and notes ignored files under a directory", () => {
    const repo = makeRepo();
    withOrigin(repo);
    repo.write(".gitignore", "secrets.*\n");
    repo.git(["add", ".gitignore"]);
    expect(repo.git(["commit", "-qm", "chore: ignore"]).status).toBe(0);
    repo.write("ci/secrets.yml", "name: x\n");
    repo.write("ci/other.yml", "name: y\n");
    expect(commitPaths(repo, ["ci: a", "ci/secrets.yml"]).status).toBe(12);
    const r = commitPaths(repo, ["ci: b", "ci"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("1 git-ignored file(s) under ci are NOT included: ci/secrets.yml");
  });

  it("S6: refuses (exit 12) when a named source directory holds a git-ignored source file; OS junk is fine", () => {
    const repo = makeRepo();
    withOrigin(repo);
    repo.write(".gitignore", "*cookie*\n.DS_Store\n");
    repo.git(["add", ".gitignore"]);
    expect(repo.git(["commit", "-qm", "chore: ignore"]).status).toBe(0);
    const before = head(repo);
    repo.write("src/auth/cookie.ts", "export const x = 1;\n");
    repo.write("src/auth/state.ts", "export const y = 2;\n");
    const r = commitPaths(repo, ["feat: auth", "src/auth"]);
    expect(r.status, r.out).toBe(12);
    expect(r.out).toContain("src/auth/cookie.ts");
    expect(head(repo)).toBe(before);
    // the top-level source directory itself is checked too
    expect(commitPaths(repo, ["feat: auth", "src"]).status).toBe(12);
    // OS junk under a source dir does not block
    repo.write(".gitignore", ".DS_Store\n");
    repo.git(["add", ".gitignore"]);
    expect(repo.git(["commit", "-qm", "chore: narrower ignore"]).status).toBe(0);
    repo.write("src/auth/.DS_Store", "junk\n");
    const ok = commitPaths(repo, ["feat: auth", "src/auth"]);
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toContain("NOT included: src/auth/.DS_Store");
  });

  it("never touches the shared index of other staged work", () => {
    const repo = makeRepo();
    withOrigin(repo);
    repo.write("other.txt", "someone else's staged work\n");
    repo.git(["add", "other.txt"]);
    repo.write("mine.txt", "mine\n");
    expect(commitPaths(repo, ["feat: mine", "mine.txt"]).status).toBe(0);
    expect(repo.git(["diff", "--cached", "--name-only"]).out.trim()).toBe("other.txt");
    expect(repo.git(["show", "--name-only", "--format=", "HEAD"]).out.trim()).toBe("mine.txt");
  });
});
