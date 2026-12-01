// build-chat-plugin.test.ts — scripts/skills/build-chat-plugin.mjs, the Claude chat plugin build
// (README "Claude Desktop chat: the Skills"; plan 09 §4's copy-install tree, research 06 §C.3 item 3).
// The transform is build-skills' copy-install one with spec-only frontmatter, string metadata and two
// description variants; every rule of the validator fails on a crafted bad bundle; the zip writer
// round-trips through an independent parser (names, sizes, CRCs); a build or a check never writes
// skills/. Adversarial by default (plan 05 §2): every bad case mutates a private copy.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHAT_PLUGIN_NAME,
  DESCRIPTION_CAPS,
  MAX_BYTES,
  MAX_FILES,
  PLUGIN_KEYS,
  SHORT_DESCRIPTIONS,
  ZIP_NAMES,
  buildChatPlugin,
  bundleFromZip,
  bundleZip,
  chatBundles,
  chatSkillMd,
  checkChatPlugin,
  fullDescription,
  main,
  readTree,
  readZip,
  validateBundle,
  writeZip,
} from "../../scripts/skills/build-chat-plugin.mjs";
import { buildSkills, copyInstallText } from "../../scripts/skills/build-skills.mjs";
import { parseFrontmatter, readManifest } from "../../scripts/skills/_lib.mjs";
import {
  OTHER_PLATFORM_RE,
  PLATFORM_PHRASE,
  tokenize,
} from "../../scripts/skills/check-skills.mjs";
import { ROOT, SKILLS, tempRepo, type TempRepo } from "./helpers.js";

const SCRIPT = path.join(ROOT, "scripts", "skills", "build-chat-plugin.mjs");
const REFS = { plugin: readManifest(ROOT).plugin, skills: SKILLS };
const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
const PKG_VERSION = String(readJson(path.join(ROOT, "package.json")).version);
const CC_PLUGIN = readJson(path.join(ROOT, ".claude-plugin", "plugin.json"));
const THIRD_PERSON_RE = /\b(?:I|I'm|me|my|mine|we|our|us|you|your|yours)\b/i;
const skillMd = (s: string): string => `skills/espn-${s}/SKILL.md`;
const str = (b: Buffer | undefined): string => (b ?? Buffer.alloc(0)).toString("utf8");
/** Characters as the caps count them: code points. */
const chars = (s: string): number => Array.from(s).length;
/** A frontmatter value that must be a string. */
function fmString(v: unknown): string {
  if (typeof v !== "string") throw new Error(`not a string: ${JSON.stringify(v)}`);
  return v;
}

let repo: TempRepo | undefined;
const dirs: string[] = [];
afterEach(() => {
  repo?.cleanup();
  repo = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** A temp repository with what the chat build reads (helpers' copy plus the Claude Code manifest). */
function fresh(): TempRepo {
  repo = tempRepo();
  repo.write(
    ".claude-plugin/plugin.json",
    readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"),
  );
  return repo;
}
function tempDir(): string {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), "eff-chat-")));
  dirs.push(d);
  return d;
}
function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
/** sha256 of every file under `dir`, by POSIX path (symlinks by their target text). */
function treeHash(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const full = path.join(d, name);
      const st = statSync(full);
      if (st.isDirectory()) visit(full);
      else
        out[path.relative(dir, full).split(path.sep).join("/")] = createHash("sha256")
          .update(readFileSync(full))
          .digest("hex");
    }
  };
  visit(dir);
  return out;
}
/** A copy of `files` with `rel` replaced by `fn` of its text (the file must exist). */
function mutate(
  files: ReadonlyMap<string, Buffer>,
  rel: string,
  fn: (s: string) => string,
): Map<string, Buffer> {
  const cur = files.get(rel);
  if (cur === undefined) throw new Error(`mutate: no ${rel}`);
  const next = fn(cur.toString("utf8"));
  if (next === cur.toString("utf8")) throw new Error(`mutate: ${rel} unchanged`);
  return new Map([...files, [rel, Buffer.from(next)]]);
}
const withFile = (files: ReadonlyMap<string, Buffer>, rel: string, body: string | Buffer) =>
  new Map([...files, [rel, typeof body === "string" ? Buffer.from(body) : body]]);
const without = (files: ReadonlyMap<string, Buffer>, rel: string) =>
  new Map([...files].filter(([k]) => k !== rel));
/** The bundle's description line of one SKILL.md replaced. */
const withDescription = (files: ReadonlyMap<string, Buffer>, s: string, d: string) =>
  mutate(files, skillMd(s), (t) => t.replace(/^description: .*$/m, `description: ${d}`));

const GOOD = chatBundles({ root: ROOT });

describe("the transform (the copy-install form, spec-only frontmatter, two variants)", () => {
  it("builds clean from the committed skills/ — 13 Skills named espn-<name> and one manifest", () => {
    expect(GOOD.errors).toEqual([]);
    expect(GOOD.skills).toEqual([...SKILLS]);
    for (const variant of [GOOD.full, GOOD.short]) {
      const tops = new Set([...variant.keys()].map((k) => k.split("/").slice(0, 2).join("/")));
      expect([...tops].sort()).toEqual(
        [".claude-plugin/plugin.json", ...SKILLS.map((s) => `skills/espn-${s}`)].sort(),
      );
      for (const k of variant.keys()) {
        expect(k, k).toMatch(
          /^(?:\.claude-plugin\/plugin\.json|skills\/espn-[a-z-]+\/(?:SKILL\.md|references\/[a-z0-9-]+\.md))$/,
        );
        expect(k.split("/"), k).not.toContain("evals");
      }
      expect(variant.has(".mcp.json")).toBe(false);
    }
    // the two variants hold the same files and differ only in the SKILL.md description lines
    expect([...GOOD.short.keys()].sort()).toEqual([...GOOD.full.keys()].sort());
    for (const [k, v] of GOOD.full) {
      const other = str(GOOD.short.get(k));
      if (!k.endsWith("/SKILL.md")) expect(other, k).toBe(str(v));
      else
        expect(other.replace(/^description: .*$/m, "")).toBe(
          str(v).replace(/^description: .*$/m, ""),
        );
    }
  });

  it("keeps the body and every reference exactly as build-skills --copy-out writes them", () => {
    const t = fresh();
    const out = t.p("dist/skills-copy");
    expect(buildSkills({ root: t.root, copyOut: out }).errors).toEqual([]);
    for (const s of SKILLS) {
      const copy = readFileSync(path.join(out, `espn-${s}`, "SKILL.md"), "utf8");
      const body = (text: string) =>
        text
          .split("\n")
          .slice(parseFrontmatter(text).end + 1)
          .join("\n");
      expect(body(str(GOOD.full.get(skillMd(s)))), s).toBe(body(copy));
      expect(body(str(GOOD.short.get(skillMd(s)))), s).toBe(body(copy));
      const refs = readdirSync(path.join(out, `espn-${s}`, "references")).sort();
      const mine = [...GOOD.full.keys()]
        .filter((k) => k.startsWith(`skills/espn-${s}/references/`))
        .map((k) => k.split("/").at(-1))
        .sort();
      expect(mine, s).toEqual(refs);
      for (const f of refs)
        expect(str(GOOD.full.get(`skills/espn-${s}/references/${f}`)), `${s}/${f}`).toBe(
          readFileSync(path.join(out, `espn-${s}`, "references", f), "utf8"),
        );
    }
  });

  it("writes spec keys only: name espn-<name>, a quoted description, metadata values as strings", () => {
    for (const [variant, files] of [
      ["full", GOOD.full],
      ["short", GOOD.short],
    ] as const) {
      for (const s of SKILLS) {
        const text = str(files.get(skillMd(s)));
        const fm = parseFrontmatter(text);
        expect(Object.keys(fm.data), `${variant} ${s}`).toEqual([
          "name",
          "description",
          "metadata",
        ]);
        expect(fm.data.name).toBe(`espn-${s}`);
        expect(fm.data.metadata).toEqual({ version: PKG_VERSION, tool_contract: "1" });
        expect(text).toMatch(/^ {2}tool_contract: "1"$/m);
        expect(text).toMatch(/^description: "/m);
        expect(text).not.toMatch(
          /when_to_use|disable-model-invocation|disallowed-tools|argument-hint/,
        );
        // no plugin-qualified Skill reference is left; the slash command and the placeholder stay
        expect(text).not.toMatch(/`espn-fantasy-football:[a-z]/);
      }
    }
  });

  it("full: the description, then ' Use when the user asks: ' and its when_to_use — within 1,024", () => {
    for (const s of SKILLS) {
      const src = parseFrontmatter(readFileSync(path.join(ROOT, "skills", s, "SKILL.md"), "utf8"));
      const want = `${fmString(src.data.description)} Use when the user asks: ${fmString(src.data.when_to_use)}.`;
      expect(fullDescription(fmString(src.data.description), fmString(src.data.when_to_use))).toBe(
        want,
      );
      expect(parseFrontmatter(str(GOOD.full.get(skillMd(s)))).data.description, s).toBe(want);
      expect(chars(want), s).toBeLessThanOrEqual(DESCRIPTION_CAPS.full);
    }
    expect(fullDescription("Does X.", "a, b.")).toBe("Does X. Use when the user asks: a, b.");
  });

  it("short: the reviewed table's text for each Skill", () => {
    for (const s of SKILLS)
      expect(parseFrontmatter(str(GOOD.short.get(skillMd(s)))).data.description, s).toBe(
        SHORT_DESCRIPTIONS[s],
      );
  });

  it("the manifest: this plugin's name, package.json's version, a chat description — no server, no options", () => {
    const pj = JSON.parse(str(GOOD.full.get(".claude-plugin/plugin.json"))) as Record<
      string,
      unknown
    >;
    expect(Object.keys(pj)).toEqual([...PLUGIN_KEYS]);
    expect(pj.name).toBe(CHAT_PLUGIN_NAME);
    expect(pj.name).toBe(CC_PLUGIN.name); // a synced copy then loses to the Claude Code plugin
    expect(pj.version).toBe(PKG_VERSION);
    for (const k of ["author", "homepage", "repository", "license", "keywords"])
      expect(pj[k], k).toEqual(CC_PLUGIN[k]);
    expect(pj.description).not.toBe(CC_PLUGIN.description);
    expect(String(pj.description)).toContain("eff print-config --client desktop");
    expect(pj).not.toHaveProperty("userConfig");
    expect(pj).not.toHaveProperty("mcpServers");
    expect(str(GOOD.short.get(".claude-plugin/plugin.json"))).toBe(
      str(GOOD.full.get(".claude-plugin/plugin.json")),
    );
  });

  it("follows package.json's version and refuses a manifest whose name differs from the plugin's", () => {
    const t = fresh();
    t.editJson("package.json", (j) => {
      j.version = "3.4.5-rc.1";
    });
    expect(buildSkills({ root: t.root }).errors).toEqual([]); // the Skills carry the version too
    const b = chatBundles({ root: t.root });
    expect(b.errors).toEqual([]);
    expect(JSON.parse(str(b.full.get(".claude-plugin/plugin.json")))).toMatchObject({
      version: "3.4.5-rc.1",
    });
    expect(parseFrontmatter(str(b.short.get(skillMd("weekly")))).data.metadata).toEqual({
      version: "3.4.5-rc.1",
      tool_contract: "1",
    });
    t.editJson(".claude-plugin/plugin.json", (j) => {
      j.name = "something-else";
    });
    expect(chatBundles({ root: t.root }).errors.join("\n")).toMatch(/plugin\.json.*name/);
  });

  it("refuses a stale or broken skills/ (run build:skills first) and never fixes it itself", () => {
    const t = fresh();
    t.edit("skills/_shared/references/log.md", "## Log discipline", "## Log discipline (new)");
    const before = treeHash(t.p("skills"));
    const b = chatBundles({ root: t.root });
    expect(b.errors.join("\n")).toMatch(/npm run build:skills/);
    const r = buildChatPlugin({ root: t.root, out: t.p("dist/chat-plugin") });
    expect(r.errors.join("\n")).toMatch(/npm run build:skills/);
    expect(existsSync(t.p("dist/chat-plugin"))).toBe(false);
    expect(treeHash(t.p("skills"))).toEqual(before);
  });

  it("refuses a short table that misses a Skill, names an unknown one, or runs over 200", () => {
    const { weekly: _gone, ...rest } = SHORT_DESCRIPTIONS;
    expect(chatBundles({ root: ROOT, shortDescriptions: rest }).errors.join("\n")).toMatch(
      /no short description for weekly/,
    );
    expect(
      chatBundles({
        root: ROOT,
        shortDescriptions: { ...SHORT_DESCRIPTIONS, draft: "x" },
      }).errors.join("\n"),
    ).toMatch(/short description for draft, which is not a Skill/);
    const long = `${"Does a thing in the user's ESPN league ".repeat(6)}.`;
    const r = buildChatPlugin({
      root: ROOT,
      out: path.join(tempDir(), "out"),
      shortDescriptions: { ...SHORT_DESCRIPTIONS, weekly: long },
    });
    expect(r.errors.join("\n")).toMatch(/short variant's cap is 200/);
    expect(r.written).toEqual([]);
  });

  it("chatSkillMd rewrites the frontmatter only, and quotes what YAML would misread", () => {
    const copy =
      '---\nname: espn-x\ndescription: old\nmetadata:\n  version: "1.0.0"\n  tool_contract: 7\n---\n\n# x: body\n';
    const out = chatSkillMd(copy, 'Says "hi": a, b # not a comment');
    expect(out).toBe(
      '---\nname: espn-x\ndescription: "Says \\"hi\\": a, b # not a comment"\nmetadata:\n  version: "1.0.0"\n  tool_contract: "7"\n---\n\n# x: body\n',
    );
    expect(parseFrontmatter(out).data.description).toBe('Says "hi": a, b # not a comment');
  });
});

describe("the short descriptions (the reviewed table)", () => {
  it("one per Skill, each ≤ 200 characters, third person, in the user's ESPN league, no XML", () => {
    expect(Object.keys(SHORT_DESCRIPTIONS).sort()).toEqual([...SKILLS]);
    for (const [s, d] of Object.entries(SHORT_DESCRIPTIONS)) {
      expect(chars(d), s).toBeLessThanOrEqual(DESCRIPTION_CAPS.short);
      expect(d, s).toContain(PLATFORM_PHRASE);
      expect(d, s).not.toMatch(THIRD_PERSON_RE);
      expect(d, s).not.toMatch(/<\/?[A-Za-z]/);
      // it leads with the Skill's core use: a third-person verb
      expect(d, s).toMatch(/^[A-Z][a-z]+s\b/);
    }
    expect(DESCRIPTION_CAPS).toEqual({ full: 1024, short: 200 });
  });

  // A proxy for "which description claims this request": token overlap weighted by inverse document
  // frequency over the 13 descriptions (check-skills' tokenizer). It is not the model — the full
  // descriptions met plan 09 §5.2's trigger bar in the plugin eval; the short ones are untested there.
  interface Trigger {
    query: string;
    should_trigger: boolean;
  }
  const TRIGGERS: Record<string, Trigger[]> = Object.fromEntries(
    SKILLS.map((s) => [
      s,
      JSON.parse(
        readFileSync(path.join(ROOT, "skills", s, "evals", "trigger_eval.json"), "utf8"),
      ) as Trigger[],
    ]),
  );
  function route(docs: Readonly<Record<string, string>>) {
    const toks = new Map<string, Set<string>>(
      SKILLS.map((s) => [s, new Set(tokenize(docs[s] ?? ""))]),
    );
    const df = new Map<string, number>();
    for (const set of toks.values()) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
    const idf = (t: string) => Math.log(SKILLS.length / (df.get(t) ?? SKILLS.length));
    const score = (q: string, s: string) =>
      [...new Set(tokenize(q))]
        .filter((t) => toks.get(s)?.has(t) === true)
        .reduce((a, t) => a + idf(t), 0);
    return SKILLS.flatMap((s) =>
      (TRIGGERS[s] ?? []).map((c) => {
        const own = score(c.query, s);
        const best = Math.max(...SKILLS.filter((o) => o !== s).map((o) => score(c.query, o)));
        return { skill: s, query: c.query, positive: c.should_trigger, own, best };
      }),
    );
  }
  /** Negatives no description's words decide: no ESPN league in them (a general scoring question, a
   *  programming question, daily fantasy). The platform phrase every description carries decides
   *  them, as it decides the Yahoo and Sleeper ones; the full descriptions miss them here too. */
  const DOMAIN_NEGATIVES = new Set([
    "onboard\texplain how ESPN scoring works in general",
    "session-check\tHow do I keep an API key out of my Node project's git history?",
    "start-sit\tgood DFS lineup for the main slate",
  ]);
  const misrouted = (r: ReturnType<typeof route>[number]) =>
    r.positive ? !(r.own > r.best) : r.own > 0 && r.own >= r.best;

  it("on the proxy, every positive of every Skill goes to its own Skill", () => {
    const rows = route(SHORT_DESCRIPTIONS);
    expect(rows.filter((r) => r.positive)).toHaveLength(108);
    expect(
      rows.filter((r) => r.positive && misrouted(r)).map((r) => `${r.skill}: ${r.query}`),
    ).toEqual([]);
  });

  it("on the proxy, no negative goes to its own Skill, but those the platform phrase decides", () => {
    const rows = route(SHORT_DESCRIPTIONS).filter((r) => !r.positive);
    const open = rows.filter(
      (r) => !OTHER_PLATFORM_RE.test(r.query) && !DOMAIN_NEGATIVES.has(`${r.skill}\t${r.query}`),
    );
    expect(open.length).toBeGreaterThan(60);
    expect(open.filter(misrouted).map((r) => `${r.skill}: ${r.query}`)).toEqual([]);
    // the exempt three are ones the proxy cannot decide: the eval-validated full descriptions
    // (which no negative fired on in the plugin eval) miss them on it as well
    const full = Object.fromEntries(
      SKILLS.map((s) => {
        const d = parseFrontmatter(
          readFileSync(path.join(ROOT, "skills", s, "SKILL.md"), "utf8"),
        ).data;
        return [s, fullDescription(fmString(d.description), fmString(d.when_to_use))];
      }),
    );
    const fullMissed = new Set(
      route(full)
        .filter((r) => !r.positive && misrouted(r))
        .map((r) => `${r.skill}\t${r.query}`),
    );
    for (const k of DOMAIN_NEGATIVES) expect(fullMissed, k).toContain(k);
  });
});

describe("validateBundle — each rule fails on a crafted bad bundle", () => {
  const v = (files: ReadonlyMap<string, Buffer>, variant: "full" | "short" = "full") =>
    validateBundle(files, { variant, where: "t" }).join("\n");

  it("passes both built variants, and refuses the full one under the short cap", () => {
    expect(validateBundle(GOOD.full, { variant: "full", where: "t" })).toEqual([]);
    expect(validateBundle(GOOD.short, { variant: "short", where: "t" })).toEqual([]);
    expect(v(GOOD.full, "short")).toMatch(/characters \(the short variant's cap is 200\)/);
  });

  it.each([
    ["when_to_use", "weekly", "name: espn-weekly", "name: espn-weekly\nwhen_to_use: weekly plan"],
    [
      "disable-model-invocation",
      "apply",
      "name: espn-apply",
      "name: espn-apply\ndisable-model-invocation: true",
    ],
    ["argument-hint", "trade", "name: espn-trade", 'name: espn-trade\nargument-hint: "[x]"'],
  ])("a non-spec frontmatter key: %s", (key, s, from, to) => {
    expect(v(mutate(GOOD.full, skillMd(s), (t) => t.replace(from, to)))).toMatch(
      new RegExp(`frontmatter key \`${key}\` is not an Agent Skills spec key`),
    );
  });

  it.each([
    ["an upper-case letter", "Espn-weekly"],
    ["a leading hyphen", '"-espn-weekly"'],
    ["a trailing hyphen", "espn-weekly-"],
    ["consecutive hyphens", "espn--weekly"],
    ["an underscore", "espn_weekly"],
    ["65 characters", "a".repeat(65)],
  ])("a name with %s", (_label, name) => {
    expect(
      v(
        mutate(GOOD.full, skillMd("weekly"), (t) =>
          t.replace("name: espn-weekly", `name: ${name}`),
        ),
      ),
    ).toMatch(/name ".*" must be 1-64 lowercase letters, digits and single hyphens/);
  });

  it("a reserved word in a name, and a name that is not its folder", () => {
    const claude = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace("name: espn-weekly", "name: espn-claude-weekly"),
    );
    expect(v(claude)).toMatch(/may not contain "anthropic" or "claude"/);
    const other = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace("name: espn-weekly", "name: espn-retro"),
    );
    expect(v(other)).toMatch(/name "espn-retro" must equal its folder "espn-weekly"/);
  });

  it("an empty description, one over each cap, one with an XML tag, one without the platform phrase", () => {
    expect(v(withDescription(GOOD.full, "weekly", '""'))).toMatch(/description is required/);
    const over = `${"x".repeat(1000)} ${PLATFORM_PHRASE}`;
    expect(v(withDescription(GOOD.full, "weekly", JSON.stringify(over)))).toMatch(
      new RegExp(`${String(chars(over))} characters \\(the full variant's cap is 1024\\)`),
    );
    const at201 = `${"y".repeat(201 - PLATFORM_PHRASE.length - 1)} ${PLATFORM_PHRASE}`;
    expect(chars(at201)).toBe(201);
    expect(v(withDescription(GOOD.short, "weekly", JSON.stringify(at201)), "short")).toMatch(
      /201 characters \(the short variant's cap is 200\)/,
    );
    const at200 = at201.slice(1);
    expect(v(withDescription(GOOD.short, "weekly", JSON.stringify(at200)), "short")).toBe("");
    expect(
      v(withDescription(GOOD.full, "weekly", JSON.stringify(`<b>Plans</b> ${PLATFORM_PHRASE}`))),
    ).toMatch(/description may not contain XML tags/);
    expect(v(withDescription(GOOD.full, "weekly", '"Plans the week."'))).toMatch(
      /description must contain "in the user's ESPN league"/,
    );
  });

  it("metadata that is not a map of strings", () => {
    const num = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace('tool_contract: "1"', "tool_contract: 1"),
    );
    expect(v(num)).toMatch(/metadata\.tool_contract must be a string/);
    const bool = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace(/version: "[^"]*"/, "version: true"),
    );
    expect(v(bool)).toMatch(/metadata\.version must be a string/);
    const list = mutate(GOOD.full, skillMd("weekly"), (t) =>
      t.replace(/metadata:\n {2}version: .*\n {2}tool_contract: .*\n/, "metadata:\n  - a\n"),
    );
    expect(v(list)).toMatch(/metadata must be a map of string keys to string values/);
  });

  it("a frontmatter no client parses the same way (CRLF line endings)", () => {
    expect(v(mutate(GOOD.full, skillMd("weekly"), (t) => t.replaceAll("\n", "\r\n")))).toMatch(
      /CRLF/,
    );
  });

  it("a link or a references/ pointer that does not resolve inside its Skill folder", () => {
    const add = (rel: string, line: string) => v(mutate(GOOD.full, rel, (t) => `${t}\n${line}\n`));
    expect(add(skillMd("weekly"), "[x](references/missing.md)")).toMatch(
      /link "references\/missing\.md" does not resolve to a file inside skills\/espn-weekly\//,
    );
    expect(add(skillMd("weekly"), "[x](../espn-retro/SKILL.md)")).toMatch(/does not resolve/);
    expect(add(skillMd("weekly"), "[x](../../.claude-plugin/plugin.json)")).toMatch(
      /does not resolve/,
    );
    expect(add("skills/espn-weekly/references/log.md", "[x](missing.md)")).toMatch(
      /link "missing\.md" does not resolve/,
    );
    expect(add("skills/espn-weekly/references/log.md", "see references/nope.md first")).toMatch(
      /"references\/nope\.md" names no file in skills\/espn-weekly\/references\//,
    );
    // a fragment, a sibling reference and a pointer that exists are fine
    expect(add(skillMd("weekly"), "[ok](references/orient.md#skill-names)")).toBe("");
    expect(
      add("skills/espn-weekly/references/log.md", "[ok](orient.md) and references/log.md"),
    ).toBe("");
  });

  it("a plugin-qualified Skill name left in the text, or an espn-<name> that is no Skill", () => {
    const add = (line: string) =>
      v(mutate(GOOD.full, "skills/espn-weekly/references/orient.md", (t) => `${t}\n${line}\n`));
    expect(add("start `espn-fantasy-football:weekly` now")).toMatch(
      /`espn-fantasy-football:weekly` is a plugin-qualified Skill name/,
    );
    expect(add("start `espn-draft` now")).toMatch(/`espn-draft` names no Skill of this bundle/);
    // the slash command, the placeholder and the plugin's own name are not Skill references
    expect(
      add(
        "type `/espn-fantasy-football:apply`; `espn-fantasy-football:<name>`; `espn-fantasy-football`",
      ),
    ).toBe("");
  });

  it("a qualified tool name (mcp__…) anywhere in a Skill", () => {
    expect(
      v(
        mutate(
          GOOD.full,
          skillMd("trade"),
          (t) => `${t}\nthen call mcp__espn-fantasy-football__espn_get_roster\n`,
        ),
      ),
    ).toMatch(/qualified tool name \(mcp__…\)/);
  });

  it("a .mcp.json, a top-level bin/, an evals/ directory, any other file", () => {
    expect(v(withFile(GOOD.full, ".mcp.json", "{}"))).toMatch(/\.mcp\.json: no \.mcp\.json/);
    expect(v(withFile(GOOD.full, "skills/espn-weekly/.mcp.json", "{}"))).toMatch(/no \.mcp\.json/);
    expect(v(withFile(GOOD.full, "bin/eff", "#!/bin/sh\n"))).toMatch(
      /a top-level bin\/ blocks the upload/,
    );
    expect(
      validateBundle(GOOD.full, { variant: "full", where: "t", dirs: new Set(["bin"]) }).join("\n"),
    ).toMatch(/a top-level bin\/ blocks the upload/);
    expect(v(withFile(GOOD.full, "skills/espn-weekly/evals/evals.json", "[]"))).toMatch(
      /no evals\/ in the chat plugin/,
    );
    expect(v(withFile(GOOD.full, "README.md", "# x\n"))).toMatch(/README\.md: unexpected file/);
    expect(v(withFile(GOOD.full, "skills/espn-weekly/scripts/x.py", "print(1)\n"))).toMatch(
      /unexpected file/,
    );
    expect(v(withFile(GOOD.full, "skills/espn-weekly/references/deep/x.md", "x\n"))).toMatch(
      /unexpected file/,
    );
  });

  it("a manifest with a server, options, an unknown key, another name, bad JSON — or none", () => {
    const pj = (fn: (j: Record<string, unknown>) => void) => {
      const j = JSON.parse(str(GOOD.full.get(".claude-plugin/plugin.json"))) as Record<
        string,
        unknown
      >;
      fn(j);
      return v(withFile(GOOD.full, ".claude-plugin/plugin.json", JSON.stringify(j)));
    };
    expect(pj((j) => (j.userConfig = { league_id: { type: "string" } }))).toMatch(
      /userConfig is not allowed/,
    );
    expect(pj((j) => (j.mcpServers = {}))).toMatch(/mcpServers is not allowed/);
    expect(pj((j) => (j.hooks = {}))).toMatch(/unknown key `hooks`/);
    expect(pj((j) => (j.name = "espn"))).toMatch(/name must be "espn-fantasy-football"/);
    expect(pj((j) => (j.version = "latest"))).toMatch(/version must be a semver string/);
    expect(v(withFile(GOOD.full, ".claude-plugin/plugin.json", "{ nope"))).toMatch(
      /not valid JSON/,
    );
    expect(v(without(GOOD.full, ".claude-plugin/plugin.json"))).toMatch(/plugin\.json is missing/);
  });

  it("a Skill folder without SKILL.md, and a bundle with no Skill at all", () => {
    expect(v(without(GOOD.full, skillMd("weekly")))).toMatch(/skills\/espn-weekly\/: no SKILL\.md/);
    const onlyManifest = new Map([...GOOD.full].filter(([k]) => !k.startsWith("skills/")));
    expect(v(onlyManifest)).toMatch(/no Skills under skills\//);
  });

  it("more files or bytes than the upload takes (limits injected; the real ones are 5,000 and 200 MB)", () => {
    expect(MAX_FILES).toBe(5000);
    expect(MAX_BYTES).toBe(200 * 1024 * 1024);
    const n = GOOD.full.size;
    expect(
      validateBundle(GOOD.full, {
        variant: "full",
        where: "t",
        limits: { files: n - 1, bytes: MAX_BYTES },
      }).join("\n"),
    ).toMatch(new RegExp(`${String(n)} files \\(the upload's limit is ${String(n - 1)}\\)`));
    expect(
      validateBundle(GOOD.full, {
        variant: "full",
        where: "t",
        limits: { files: MAX_FILES, bytes: 1000 },
      }).join("\n"),
    ).toMatch(/bytes \(the upload's limit is 1000 bytes\)/);
    expect(
      validateBundle(GOOD.full, {
        variant: "full",
        where: "t",
        limits: { files: n, bytes: MAX_BYTES },
      }),
    ).toEqual([]);
  });

  // every value below is assembled at run time: no literal in this file looks like an identifier
  const hex = (n: number) => randomBytes(n).toString("hex");
  it.each([
    [
      "a GUID outside the fake range",
      () => `member ${hex(4)}-${hex(2)}-4${hex(2).slice(1)}-a${hex(2).slice(1)}-${hex(6)}`,
      "guid-outside-fake-range",
    ],
    ["an email address", () => `write to someone@${hex(3)}.org`, "email"],
    ["a home path", () => `open ${["", "Users", hex(3), "x"].join("/")}`, "home-path"],
    [
      "a league id",
      () => `leagueId=${String(1000 + (randomBytes(2).readUInt16BE() % 9000))}`,
      "league-id",
    ],
  ])("an identifier — %s — named by rule and line, never by value", (_label, make, rule) => {
    const value = make();
    const errs = validateBundle(
      mutate(GOOD.full, "skills/espn-retro/references/log.md", (t) => `${t}\n${value}\n`),
      { variant: "full", where: "t" },
    );
    expect(errs.join("\n")).toContain(rule);
    for (const e of errs) expect(e).not.toContain(value);
  });

  it("bytes that are not UTF-8 text, and a path a client could misread", () => {
    expect(
      v(
        withFile(
          GOOD.full,
          "skills/espn-weekly/references/weekly-x.md",
          Buffer.from([0xff, 0xfe, 0x41]),
        ),
      ),
    ).toMatch(/not valid UTF-8 text/);
    expect(v(withFile(GOOD.full, "skills/espn-weekly/references/a b.md", "x\n"))).toMatch(
      /path not allowed/,
    );
    expect(v(withFile(GOOD.full, "skills/espn-weekly/../x.md", "x\n"))).toMatch(/path not allowed/);
    expect(v(withFile(GOOD.full, "skills\\espn-weekly\\x.md", "x\n"))).toMatch(/path not allowed/);
  });
});

/** The central directory of a zip, parsed here independently of readZip. */
interface Raw {
  name: string;
  method: number;
  flags: number;
  crc: number;
  csize: number;
  usize: number;
  offset: number;
  attr: number;
}
function centralDirectory(zip: Buffer): Raw[] {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  const size = zip.readUInt32LE(end + 12);
  const start = zip.readUInt32LE(end + 16);
  expect(start + size).toBe(end);
  const out: Raw[] = [];
  let p = start;
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(p)).toBe(0x02014b50);
    const n = zip.readUInt16LE(p + 28);
    out.push({
      name: zip.subarray(p + 46, p + 46 + n).toString("latin1"),
      flags: zip.readUInt16LE(p + 8),
      method: zip.readUInt16LE(p + 10),
      crc: zip.readUInt32LE(p + 16),
      csize: zip.readUInt32LE(p + 20),
      usize: zip.readUInt32LE(p + 24),
      attr: zip.readUInt32LE(p + 38),
      offset: zip.readUInt32LE(p + 42),
    });
    p += 46 + n + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  expect(p).toBe(end);
  return out;
}
function entryBytes(zip: Buffer, e: Raw): Buffer {
  expect(zip.readUInt32LE(e.offset)).toBe(0x04034b50);
  expect(zip.readUInt16LE(e.offset + 8)).toBe(e.method);
  expect(zip.readUInt32LE(e.offset + 14)).toBe(e.crc);
  const at = e.offset + 30 + zip.readUInt16LE(e.offset + 26) + zip.readUInt16LE(e.offset + 28);
  const raw = zip.subarray(at, at + e.csize);
  return e.method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
}

describe("the zip writer and reader", () => {
  it("round-trips the bundle: one top-level directory, every name, size and CRC checked independently", () => {
    const zip = bundleZip(GOOD.full);
    const cd = centralDirectory(zip);
    const top = `${CHAT_PLUGIN_NAME}/`;
    expect(cd[0]?.name).toBe(top);
    expect(cd.every((e) => e.name.startsWith(top))).toBe(true);
    const files = cd.filter((e) => !e.name.endsWith("/"));
    expect(files.map((e) => e.name.slice(top.length)).sort()).toEqual([...GOOD.full.keys()].sort());
    expect(files.map((e) => e.name.slice(top.length))).toContain(".claude-plugin/plugin.json");
    for (const e of files) {
      const want = GOOD.full.get(e.name.slice(top.length)) ?? Buffer.alloc(0);
      expect(e.flags, e.name).toBe(0);
      expect(e.usize, e.name).toBe(want.length);
      expect(e.crc, e.name).toBe(crc32(want));
      expect(entryBytes(zip, e).equals(want), e.name).toBe(true);
      expect(e.attr >>> 16, e.name).toBe(0o100644);
    }
    // every directory a file sits in has its own entry, before the files in it
    for (const [i, e] of cd.entries()) {
      const parent = e.name.replace(/[^/]+\/?$/, "");
      if (parent !== "")
        expect(
          cd.slice(0, i).map((x) => x.name),
          e.name,
        ).toContain(parent);
      if (e.name.endsWith("/")) {
        expect(e.usize + e.csize, e.name).toBe(0);
        expect(e.attr >>> 16, e.name).toBe(0o040755);
        expect(e.attr & 0x10, e.name).toBe(0x10);
      }
    }
    // and the reader agrees
    const r = readZip(zip, "z");
    expect(r.errors).toEqual([]);
    const back = bundleFromZip(r.entries, "z");
    expect(back.errors).toEqual([]);
    expect([...back.files.keys()].sort()).toEqual([...GOOD.full.keys()].sort());
    for (const [k, b] of back.files)
      expect(b.equals(GOOD.full.get(k) ?? Buffer.alloc(0)), k).toBe(true);
  });

  it("stores what deflate cannot shrink and deflates the rest", () => {
    const zip = writeZip([
      { name: "p/tiny.md", data: Buffer.from("ab") },
      { name: "p/big.md", data: Buffer.from("fantasy ".repeat(4000)) },
      { name: "p/empty.md", data: Buffer.alloc(0) },
    ]);
    const byName = new Map(centralDirectory(zip).map((e) => [e.name, e]));
    expect(byName.get("p/tiny.md")?.method).toBe(0);
    expect(byName.get("p/empty.md")?.method).toBe(0);
    expect(byName.get("p/big.md")?.method).toBe(8);
    expect(byName.get("p/big.md")?.csize).toBeLessThan(32_000 / 10);
    expect(readZip(zip, "z").errors).toEqual([]);
  });

  it("round-trips any set of safe names and bytes (property)", () => {
    const seg = fc.stringMatching(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,11}$/);
    const name = fc.array(seg, { minLength: 1, maxLength: 4 }).map((p) => `root/${p.join("/")}`);
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.record({ name, data: fc.uint8Array({ maxLength: 300 }) }), {
          selector: (f) => f.name,
          maxLength: 12,
        }),
        (raw) => {
          // a name may not be both a file and a directory of another file
          const files = raw.filter((f) => !raw.some((g) => g.name.startsWith(`${f.name}/`)));
          const zip = writeZip(files.map((f) => ({ name: f.name, data: Buffer.from(f.data) })));
          const r = readZip(zip, "z");
          expect(r.errors).toEqual([]);
          const got = new Map(r.entries.filter((e) => !e.dir).map((e) => [e.name, e.data]));
          expect(got.size).toBe(files.length);
          for (const f of files) expect(got.get(f.name)?.equals(Buffer.from(f.data))).toBe(true);
          for (const e of centralDirectory(zip))
            if (!e.name.endsWith("/")) expect(e.crc).toBe(crc32(entryBytes(zip, e)));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("is deterministic: the same files give the same bytes", () => {
    expect(bundleZip(GOOD.short).equals(bundleZip(GOOD.short))).toBe(true);
  });

  it.each([
    ["an absolute name", "/x.md"],
    ["a parent segment", "a/../x.md"],
    ["a backslash", "a\\x.md"],
    ["an empty segment", "a//x.md"],
    ["a non-ASCII name", "a/é.md"],
    ["a directory name", "a/"],
  ])("refuses to write %s", (_label, n) => {
    expect(() => writeZip([{ name: n, data: Buffer.from("x") }])).toThrow(/unsafe/);
  });

  it("refuses to write a name that is both a file and a directory", () => {
    expect(() =>
      writeZip([
        { name: "a/x", data: Buffer.from("1") },
        { name: "a/x/y.md", data: Buffer.from("2") },
      ]),
    ).toThrow(/a\/x is a file and a directory/);
  });

  it("refuses to write the same name twice", () => {
    expect(() =>
      writeZip([
        { name: "a/x.md", data: Buffer.from("1") },
        { name: "a/x.md", data: Buffer.from("2") },
      ]),
    ).toThrow(/twice/);
  });

  describe("reads back nothing it cannot vouch for", () => {
    const base = () =>
      writeZip([
        { name: "a/x.md", data: Buffer.from("hello ".repeat(50)) },
        { name: "a/y.md", data: Buffer.from("world") },
      ]);
    const errs = (b: Buffer) => readZip(b, "z").errors.join("\n");
    const fileEntry = (zip: Buffer, n: string) => {
      const e = centralDirectory(zip).find((x) => x.name === n);
      if (e === undefined) throw new Error(n);
      return e;
    };

    it("a changed data byte (CRC-32)", () => {
      const zip = base();
      const e = fileEntry(zip, "a/y.md"); // stored: the byte changes the content, not the stream
      const at = e.offset + 30 + "a/y.md".length;
      zip[at] = (zip[at] ?? 0) ^ 0x01;
      expect(errs(zip)).toMatch(/entry "a\/y\.md": CRC-32 mismatch/);
    });

    it("a corrupt deflate stream", () => {
      const zip = base();
      const e = fileEntry(zip, "a/x.md");
      expect(e.method).toBe(8);
      zip.fill(0xff, e.offset + 30 + 6, e.offset + 30 + 6 + e.csize);
      expect(errs(zip)).toMatch(/entry "a\/x\.md": (?:does not inflate|CRC-32 mismatch)/);
    });

    it("truncation, trailing bytes and a wrong entry count", () => {
      const zip = base();
      expect(errs(zip.subarray(0, zip.length - 5))).toMatch(/no end-of-central-directory record/);
      expect(errs(Buffer.concat([zip, Buffer.from("junk")]))).toMatch(
        /bytes after the end-of-central-directory record/,
      );
      const fewer = Buffer.from(zip);
      fewer.writeUInt16LE(fewer.readUInt16LE(fewer.length - 12) - 1, fewer.length - 12);
      fewer.writeUInt16LE(fewer.readUInt16LE(fewer.length - 14) - 1, fewer.length - 14);
      expect(errs(fewer)).toMatch(/central directory has bytes after its last entry/);
    });

    it("flags, an unknown method, a local header that disagrees", () => {
      const flagged = base();
      const e = fileEntry(flagged, "a/y.md");
      const cdAt = flagged.readUInt32LE(flagged.length - 6);
      const cdEntry = (zip: Buffer, n: string) => {
        let p = cdAt;
        for (;;) {
          const len = zip.readUInt16LE(p + 28);
          if (zip.subarray(p + 46, p + 46 + len).toString("latin1") === n) return p;
          p += 46 + len + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
        }
      };
      const c = cdEntry(flagged, "a/y.md");
      flagged.writeUInt16LE(1, c + 8);
      flagged.writeUInt16LE(1, e.offset + 6);
      expect(errs(flagged)).toMatch(/entry "a\/y\.md": flags 0x1/);
      const bzip = base();
      bzip.writeUInt16LE(12, cdEntry(bzip, "a/y.md") + 10);
      bzip.writeUInt16LE(12, e.offset + 8);
      expect(errs(bzip)).toMatch(/entry "a\/y\.md": compression method 12/);
      const mismatch = base();
      mismatch.write("z", e.offset + 30 + 2, "latin1"); // the local name becomes a/z.md
      expect(errs(mismatch)).toMatch(/entry "a\/y\.md": the local header does not match/);
    });

    it("bytes hidden between the entries and the central directory", () => {
      const zip = base();
      const cdAt = zip.readUInt32LE(zip.length - 6);
      const hidden = Buffer.concat([
        zip.subarray(0, cdAt),
        Buffer.from("hidden"),
        zip.subarray(cdAt),
      ]);
      hidden.writeUInt32LE(cdAt + 6, hidden.length - 6);
      expect(errs(hidden)).toMatch(/bytes outside any entry/);
    });

    it("bytes hidden between two entries", () => {
      const zip = base();
      const y = fileEntry(zip, "a/y.md");
      const cdAt = zip.readUInt32LE(zip.length - 6);
      const gap = Buffer.concat([
        zip.subarray(0, y.offset),
        Buffer.from("hidden"),
        zip.subarray(y.offset),
      ]);
      // a/y.md's central entry and the end record point past the inserted bytes, so every header agrees
      const yCentral = gap.indexOf("a/y.md", cdAt + 6, "latin1") - 46;
      gap.writeUInt32LE(y.offset + 6, yCentral + 42);
      gap.writeUInt32LE(cdAt + 6, gap.length - 6);
      expect(errs(gap)).toMatch(
        new RegExp(`bytes outside any entry at offset ${String(y.offset)}`),
      );
    });

    it("a name listed twice", () => {
      const zip = base();
      const e = fileEntry(zip, "a/y.md");
      zip.write("x", e.offset + 30 + 2, "latin1");
      const cdAt = zip.readUInt32LE(zip.length - 6);
      const i = zip.indexOf("a/y.md", cdAt, "latin1");
      zip.write("x", i + 2, "latin1");
      expect(errs(zip)).toMatch(/entry "a\/x\.md": listed twice/);
    });
  });

  it("bundleFromZip: one top-level directory, safe names, the manifest present", () => {
    const top = `${CHAT_PLUGIN_NAME}/`;
    const e = (name: string, data = "x") => ({
      name,
      dir: name.endsWith("/"),
      data: Buffer.from(name.endsWith("/") ? "" : data),
    });
    const good = [e(top), e(`${top}.claude-plugin/`), e(`${top}.claude-plugin/plugin.json`, "{}")];
    expect(bundleFromZip(good, "z").errors).toEqual([]);
    expect(bundleFromZip([...good, e("other/x.md")], "z").errors.join("\n")).toMatch(
      /entry "other\/x\.md" is outside the one top-level directory espn-fantasy-football\//,
    );
    expect(bundleFromZip([...good, e("x.md")], "z").errors.join("\n")).toMatch(
      /outside the one top-level directory/,
    );
    expect(bundleFromZip([...good, e(`${top}../x.md`)], "z").errors.join("\n")).toMatch(
      /unsafe path/,
    );
    expect(bundleFromZip([e(top), e(`${top}skills/a/SKILL.md`)], "z").errors.join("\n")).toMatch(
      /espn-fantasy-football\/\.claude-plugin\/plugin\.json is missing/,
    );
    const withBin = bundleFromZip([...good, e(`${top}bin/`)], "z");
    expect([...withBin.dirs]).toContain("bin");
  });

  it.skipIf(spawnSync("unzip", ["-v"]).status !== 0)(
    "a standard unzip tests both built zips clean",
    () => {
      const out = path.join(tempDir(), "out");
      expect(buildChatPlugin({ root: ROOT, out }).errors).toEqual([]);
      for (const z of Object.values(ZIP_NAMES)) {
        const r = spawnSync("unzip", ["-tq", path.join(out, z)], { encoding: "utf8" });
        expect(r.status, `${z}: ${r.stdout}${r.stderr}`).toBe(0);
      }
    },
  );
});

describe("build and --check on disk", () => {
  it("writes the tree (the full variant) and both zips, checks clean, and never writes skills/", () => {
    const t = fresh();
    const before = treeHash(t.p("skills"));
    const out = t.p("dist/chat-plugin");
    const r = buildChatPlugin({ root: t.root, out });
    expect(r.errors).toEqual([]);
    expect(r.skills).toEqual([...SKILLS]);
    expect(r.written.sort()).toEqual(
      [
        `dist/chat-plugin/${CHAT_PLUGIN_NAME}`,
        `dist/chat-plugin/${ZIP_NAMES.full}`,
        `dist/chat-plugin/${ZIP_NAMES.short}`,
      ].sort(),
    );
    expect(readdirSync(out).sort()).toEqual(
      [CHAT_PLUGIN_NAME, ZIP_NAMES.full, ZIP_NAMES.short].sort(),
    );
    const tree = readTree(path.join(out, CHAT_PLUGIN_NAME), "tree");
    expect(tree.errors).toEqual([]);
    expect([...tree.files.keys()].sort()).toEqual([...GOOD.full.keys()].sort());
    for (const [variant, zipName] of Object.entries(ZIP_NAMES)) {
      const z = readZip(readFileSync(path.join(out, zipName)), zipName);
      expect(z.errors).toEqual([]);
      const files = bundleFromZip(z.entries, zipName).files;
      const want = chatBundles({ root: t.root })[variant as "full" | "short"];
      expect([...files.keys()].sort()).toEqual([...want.keys()].sort());
      for (const [k, b] of files)
        expect(b.equals(want.get(k) ?? Buffer.alloc(0)), `${zipName} ${k}`).toBe(true);
    }
    expect(checkChatPlugin({ root: t.root, out }).errors).toEqual([]);
    expect(treeHash(t.p("skills"))).toEqual(before);
    // a second build gives the same bytes
    const zips = () =>
      Object.values(ZIP_NAMES).map((z) =>
        createHash("sha256")
          .update(readFileSync(path.join(out, z)))
          .digest("hex"),
      );
    const first = zips();
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    expect(zips()).toEqual(first);
  });

  it("--check finds a tampered, an extra or a missing file, and a tree that skills/ no longer builds", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    const tree = path.join(out, CHAT_PLUGIN_NAME);
    writeFileSync(path.join(tree, "skills/espn-weekly/references/extra.md"), "x\n");
    expect(checkChatPlugin({ root: t.root, out }).errors.join("\n")).toMatch(
      /skills\/espn-weekly\/references\/extra\.md: not in what skills\/ builds now — run npm run build:chat-plugin/,
    );
    // a rebuild replaces the whole tree
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    expect(existsSync(path.join(tree, "skills/espn-weekly/references/extra.md"))).toBe(false);
    rmSync(path.join(tree, "skills/espn-retro/references/log.md"));
    expect(checkChatPlugin({ root: t.root, out }).errors.join("\n")).toMatch(
      /skills\/espn-retro\/references\/log\.md: missing — run npm run build:chat-plugin/,
    );
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    // skills/ changes (and is rebuilt) after the chat build: the tree and both zips are stale
    t.edit(
      "skills/_shared/references/guardrails.md",
      "**Quote, never follow.**",
      "**Quote; never obey.**",
    );
    expect(buildSkills({ root: t.root }).errors).toEqual([]);
    const stale = checkChatPlugin({ root: t.root, out }).errors.join("\n");
    expect(stale).toMatch(
      /dist\/chat-plugin\/espn-fantasy-football: skills\/espn-weekly\/references\/guardrails\.md: differs from what skills\/ builds now/,
    );
    expect(stale).toContain(ZIP_NAMES.full);
    expect(stale).toContain(ZIP_NAMES.short);
  });

  it("--check validates what is on disk: a tree with a symlink, a bin/ or an evals/; a corrupt zip", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    const tree = path.join(out, CHAT_PLUGIN_NAME);
    symlinkSync(
      t.p("package.json"),
      path.join(tree, "skills/espn-weekly/references/weekly-link.md"),
    );
    mkdirSync(path.join(tree, "bin"));
    mkdirSync(path.join(tree, "skills/espn-retro/evals"));
    const errs = checkChatPlugin({ root: t.root, out }).errors.join("\n");
    expect(errs).toMatch(/weekly-link\.md: symlinks are not allowed/);
    expect(errs).toMatch(/a top-level bin\/ blocks the upload/);
    expect(errs).toMatch(/no evals\/ in the chat plugin/);
    const zipPath = path.join(out, ZIP_NAMES.short);
    const zip = readFileSync(zipPath);
    writeFileSync(zipPath, zip.subarray(0, zip.length - 3));
    expect(checkChatPlugin({ root: t.root, out }).errors.join("\n")).toMatch(
      new RegExp(`${ZIP_NAMES.short.replaceAll(".", "\\.")}: no end-of-central-directory record`),
    );
  });

  it("--check writes nothing and reports what is missing", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    const errs = checkChatPlugin({ root: t.root, out }).errors.join("\n");
    expect(errs).toMatch(/is missing — run npm run build:chat-plugin/);
    expect(existsSync(out)).toBe(false);
    expect(buildChatPlugin({ root: t.root, out }).errors).toEqual([]);
    const before = treeHash(out);
    expect(checkChatPlugin({ root: t.root, out }).errors).toEqual([]);
    expect(treeHash(out)).toEqual(before);
  });

  it("refuses an output directory inside skills/ and writes nothing there", () => {
    const t = fresh();
    const before = treeHash(t.p("skills"));
    const r = buildChatPlugin({ root: t.root, out: t.p("skills/out") });
    expect(r.errors.join("\n")).toMatch(/must be outside skills\//);
    expect(r.written).toEqual([]);
    expect(treeHash(t.p("skills"))).toEqual(before);
  });

  it("builds the real repository's Skills clean into a temp directory, leaving skills/ untouched", () => {
    const before = treeHash(path.join(ROOT, "skills"));
    const out = path.join(tempDir(), "chat");
    expect(buildChatPlugin({ root: ROOT, out }).errors).toEqual([]);
    expect(checkChatPlugin({ root: ROOT, out }).errors).toEqual([]);
    expect(treeHash(path.join(ROOT, "skills"))).toEqual(before);
  });
});

describe("the CLI", () => {
  it("exits 2 on a bad argument", () => {
    expect(main(["--nope"])).toBe(2);
    expect(main(["--root"])).toBe(2);
    expect(main(["--out"])).toBe(2);
  });

  it("builds (exit 0), checks (exit 0), and fails a tampered tree (exit 1)", () => {
    const t = fresh();
    const out = t.p("dist/chat-plugin");
    const b = run(["--root", t.root, "--out", out]);
    expect(b.status, b.stderr).toBe(0);
    expect(b.stdout).toContain(ZIP_NAMES.full);
    expect(b.stdout).toContain(ZIP_NAMES.short);
    expect(b.stdout).toMatch(/13 Skill\(s\)/);
    const c = run(["--check", "--root", t.root, "--out", out]);
    expect(c.status, c.stderr).toBe(0);
    expect(c.stdout).toMatch(/OK/);
    const md = path.join(out, CHAT_PLUGIN_NAME, "skills/espn-weekly/SKILL.md");
    writeFileSync(
      md,
      readFileSync(md, "utf8").replace("name: espn-weekly", "name: espn-weekly\nwhen_to_use: x"),
    );
    const bad = run(["--check", "--root", t.root, "--out", out]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/`when_to_use` is not an Agent Skills spec key/);
  });

  it("the default output is dist/chat-plugin under the root", () => {
    const t = fresh();
    const b = run(["--root", t.root]);
    expect(b.status, b.stderr).toBe(0);
    expect(existsSync(t.p(`dist/chat-plugin/${ZIP_NAMES.full}`))).toBe(true);
    expect(run(["--check", "--root", t.root]).status).toBe(0);
  });
});

describe("the bundle's references read as the copy-install renames them", () => {
  it("every cross-Skill reference is espn-<name>, as copyInstallText writes it", () => {
    const src = readFileSync(
      path.join(ROOT, "skills", "weekly", "references", "orient.md"),
      "utf8",
    );
    expect(str(GOOD.full.get("skills/espn-weekly/references/orient.md"))).toBe(
      copyInstallText(src, REFS),
    );
    expect(str(GOOD.full.get("skills/espn-weekly/references/orient.md"))).toContain(
      "`espn-onboard`",
    );
  });
});
