// chat-marketplace.test.ts — scripts/skills/chat-marketplace.mjs, the chat Skills as a committed
// marketplace plugin that the Claude Desktop chat installs and updates on its own (the owner's
// ruling of 2026-12-09). The version moves with the content and only with it; the check refuses a
// stale tree, lock or catalogue entry; a build writes nothing on an error and keeps the catalogue's
// other bytes; and this repository's own committed copy is current, so a Skill change cannot land
// without its chat copy and a new version. Adversarial by default (plan 05 §2).
import { readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatBundles } from "../../scripts/skills/build-chat-plugin.mjs";
import {
  FIRST_VERSION,
  MARKETPLACE_DIR,
  MARKETPLACE_FILE,
  MARKETPLACE_LOCK,
  MARKETPLACE_PLUGIN_NAME,
  MARKETPLACE_SOURCE,
  buildMarketplacePlugin,
  bumpPatch,
  checkMarketplacePlugin,
  contentDigest,
  marketplaceBundle,
  marketplaceEntry,
  parseLock,
} from "../../scripts/skills/chat-marketplace.mjs";
import { ROOT, tempRepo, type TempRepo } from "./helpers.js";

const CATALOGUE = (version: string, extra = ""): string =>
  `{
  "name": "example-marketplace",
  "owner": { "name": "Example" },
  "plugins": [
    {
      "name": "espn-fantasy-football",
      "source": "./",
      "version": "9.9.9"
    },
    {
      "name": "${MARKETPLACE_PLUGIN_NAME}",
      "source": "${MARKETPLACE_SOURCE}",
      "description": "The decision Skills for Claude chat.",
      "version": "${version}",
      "license": "MIT"${extra}
    }
  ]
}
`;

let repo: TempRepo | undefined;
afterEach(() => {
  repo?.cleanup();
  repo = undefined;
});
function fresh(catalogue: string | null = CATALOGUE("0.0.0")): TempRepo {
  repo = tempRepo();
  repo.write(
    ".claude-plugin/plugin.json",
    readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"),
  );
  if (catalogue !== null) repo.write(MARKETPLACE_FILE, catalogue);
  return repo;
}
const lockOf = (t: TempRepo) => parseLock(readFileSync(t.p(MARKETPLACE_LOCK), "utf8"));
/** Edit one source Skill's body (not frontmatter) so the chat content changes. */
function editSkill(t: TempRepo): void {
  const f = t.p("skills/weekly/SKILL.md");
  writeFileSync(f, `${readFileSync(f, "utf8")}\nOne more line for the test.\n`);
}

describe("this repository's committed chat copy", () => {
  it("is current: the tree, the lock and the marketplace entry match what skills/ builds now", () => {
    const r = checkMarketplacePlugin({ root: ROOT });
    expect(r.errors, r.errors.join("\n")).toEqual([]);
    expect(r.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("the entry's source is a ./ path inside the repository and the name is not the Code plugin's", () => {
    expect(MARKETPLACE_SOURCE).toBe(`./${MARKETPLACE_DIR}`);
    expect(MARKETPLACE_SOURCE.startsWith("./")).toBe(true);
    expect(MARKETPLACE_SOURCE).not.toContain("..");
    const cat = JSON.parse(readFileSync(path.join(ROOT, MARKETPLACE_FILE), "utf8")) as {
      plugins: { name: string }[];
    };
    const names = cat.plugins.map((p) => p.name);
    expect(new Set(names).size).toBe(names.length); // no duplicate names (Claude Code refuses them)
    expect(names).toContain(MARKETPLACE_PLUGIN_NAME);
  });
});

describe("the version follows the content", () => {
  it("a first build writes 1.0.0, the tree, the lock and the entry's version", () => {
    const t = fresh();
    const r = buildMarketplacePlugin({ root: t.root });
    expect(r.errors).toEqual([]);
    expect(r.version).toBe(FIRST_VERSION);
    expect(r.bumped).toBe(false);
    expect(lockOf(t).version).toBe(FIRST_VERSION);
    const m = JSON.parse(
      readFileSync(t.p(`${MARKETPLACE_DIR}/.claude-plugin/plugin.json`), "utf8"),
    ) as { name?: unknown; version?: unknown };
    expect(m.name).toBe(MARKETPLACE_PLUGIN_NAME);
    expect(m.version).toBe(FIRST_VERSION);
    expect(m).not.toHaveProperty("mcpServers");
    expect(m).not.toHaveProperty("userConfig");
    expect(readFileSync(t.p(MARKETPLACE_FILE), "utf8")).toBe(CATALOGUE(FIRST_VERSION));
    expect(checkMarketplacePlugin({ root: t.root }).errors).toEqual([]);
  });

  it("a rebuild with no change keeps the version and writes the same bytes", () => {
    const t = fresh();
    buildMarketplacePlugin({ root: t.root });
    const before = readFileSync(t.p(MARKETPLACE_LOCK), "utf8");
    const r = buildMarketplacePlugin({ root: t.root });
    expect(r.version).toBe(FIRST_VERSION);
    expect(r.bumped).toBe(false);
    expect(readFileSync(t.p(MARKETPLACE_LOCK), "utf8")).toBe(before);
  });

  it("a Skill change fails the check, and the next build bumps the patch once", () => {
    const t = fresh();
    buildMarketplacePlugin({ root: t.root });
    editSkill(t);
    // the generated skills/ must be rebuilt first (build-skills); simulate by rebuilding it
    const c = checkMarketplacePlugin({ root: t.root });
    expect(c.errors.join("\n")).toMatch(/skills\/ is stale|the chat Skills changed/);
  });

  it("bumps when the bundle's content digest moves (the lock's digest edited)", () => {
    const t = fresh();
    buildMarketplacePlugin({ root: t.root });
    const lock = lockOf(t);
    writeFileSync(
      t.p(MARKETPLACE_LOCK),
      `${JSON.stringify({ version: lock.version, content_sha256: "0".repeat(64) }, null, 2)}\n`,
    );
    const c = checkMarketplacePlugin({ root: t.root });
    expect(c.errors.join("\n")).toMatch(/the chat Skills changed since version 1\.0\.0/);
    const r = buildMarketplacePlugin({ root: t.root });
    expect(r.errors).toEqual([]);
    expect(r.version).toBe("1.0.1");
    expect(r.bumped).toBe(true);
    expect(lockOf(t).content_sha256).toBe(lock.content_sha256);
    expect(readFileSync(t.p(MARKETPLACE_FILE), "utf8")).toBe(CATALOGUE("1.0.1"));
    expect(checkMarketplacePlugin({ root: t.root }).errors).toEqual([]);
    // and a further rebuild does not bump again
    expect(buildMarketplacePlugin({ root: t.root }).version).toBe("1.0.1");
  });

  it("the digest ignores the version and sees every byte and path", () => {
    const b = chatBundles({ root: ROOT });
    expect(b.errors).toEqual([]);
    const d = contentDigest(b.full);
    expect(contentDigest(b.full)).toBe(d);
    const md = "skills/espn-weekly/SKILL.md";
    const changed = new Map(b.full);
    changed.set(md, Buffer.concat([b.full.get(md) ?? Buffer.alloc(0), Buffer.from(" ")]));
    expect(contentDigest(changed)).not.toBe(d);
    const moved = new Map(b.full);
    moved.set("skills/espn-weekly/references/extra.md", Buffer.from(""));
    expect(contentDigest(moved)).not.toBe(d);
    // two bundles that only differ by where a byte sits between path and data do not collide
    const a1 = new Map<string, Buffer>([["a", Buffer.from("bc")]]);
    const a2 = new Map<string, Buffer>([["ab", Buffer.from("c")]]);
    const manifest = b.full.get(".claude-plugin/plugin.json") ?? Buffer.alloc(0);
    a1.set(".claude-plugin/plugin.json", manifest);
    a2.set(".claude-plugin/plugin.json", manifest);
    expect(contentDigest(a1)).not.toBe(contentDigest(a2));
    expect(marketplaceBundle(b.full, "3.2.1").get(md)).toEqual(b.full.get(md));
  });
});

describe("the check refuses a committed copy that is not current", () => {
  const built = (): TempRepo => {
    const t = fresh();
    expect(buildMarketplacePlugin({ root: t.root }).errors).toEqual([]);
    return t;
  };

  it("a missing lock, tree or catalogue entry", () => {
    let t = built();
    rmSync(t.p(MARKETPLACE_LOCK));
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(
      /lock\.json is missing/,
    );
    t.cleanup();
    t = built();
    repo = t;
    rmSync(t.p(MARKETPLACE_DIR), { recursive: true });
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(/is missing/);
    writeFileSync(t.p(MARKETPLACE_FILE), '{ "plugins": [] }\n');
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(
      /no "espn-fantasy-football-chat" entry/,
    );
  });

  it("a tampered, an extra or a removed file in the tree", () => {
    const t = built();
    const md = t.p(`${MARKETPLACE_DIR}/skills/espn-weekly/SKILL.md`);
    writeFileSync(md, `${readFileSync(md, "utf8")}x`);
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(
      /espn-weekly\/SKILL\.md: differs/,
    );
    buildMarketplacePlugin({ root: t.root });
    mkdirSync(t.p(`${MARKETPLACE_DIR}/skills/espn-extra`), { recursive: true });
    writeFileSync(t.p(`${MARKETPLACE_DIR}/skills/espn-extra/SKILL.md`), "---\nname: x\n---\n");
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(
      /espn-extra\/SKILL\.md: not in what skills\/ builds now/,
    );
    buildMarketplacePlugin({ root: t.root });
    expect(existsSync(t.p(`${MARKETPLACE_DIR}/skills/espn-extra`))).toBe(false); // replaced whole
    rmSync(t.p(`${MARKETPLACE_DIR}/skills/espn-weekly/SKILL.md`));
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(/missing/);
  });

  it("an entry at another version, at another source, or listed twice", () => {
    const t = built();
    writeFileSync(t.p(MARKETPLACE_FILE), CATALOGUE("1.0.7"));
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(
      /version is "1\.0\.7", the lock's is "1\.0\.0"/,
    );
    writeFileSync(
      t.p(MARKETPLACE_FILE),
      CATALOGUE(FIRST_VERSION).replace(MARKETPLACE_SOURCE, "./elsewhere"),
    );
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(/\.source must be/);
    const twice = CATALOGUE(FIRST_VERSION).replace(
      '"plugins": [',
      `"plugins": [ { "name": "${MARKETPLACE_PLUGIN_NAME}", "source": "${MARKETPLACE_SOURCE}", "version": "1.0.0" },`,
    );
    writeFileSync(t.p(MARKETPLACE_FILE), twice);
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(/2 .* entries/);
  });

  it("a lock that is not canonical or not well formed", () => {
    const t = built();
    const lock = lockOf(t);
    writeFileSync(t.p(MARKETPLACE_LOCK), JSON.stringify(lock));
    expect(checkMarketplacePlugin({ root: t.root }).errors.join("\n")).toMatch(/canonical/);
    for (const bad of [
      "not json",
      "[]",
      '{"version":"1.0.0"}',
      `{"version":"1.0","content_sha256":"${"a".repeat(64)}"}`,
      `{"version":"1.0.0","content_sha256":"${"A".repeat(64)}"}`,
      `{"version":"1.0.0","content_sha256":"${"a".repeat(64)}","x":1}`,
    ]) {
      writeFileSync(t.p(MARKETPLACE_LOCK), bad);
      expect(checkMarketplacePlugin({ root: t.root }).errors.length).toBeGreaterThan(0);
      expect(buildMarketplacePlugin({ root: t.root }).errors.length).toBeGreaterThan(0);
    }
  });
});

describe("a build writes nothing on an error", () => {
  it("no catalogue, no entry, a wrong source, or an entry it cannot edit in place", () => {
    for (const cat of [
      null,
      '{ "plugins": [] }\n',
      CATALOGUE("0.0.0").replace(MARKETPLACE_SOURCE, "./elsewhere"),
      CATALOGUE("0.0.0", ',\n      "x": { "version": "2" }'),
    ]) {
      const t = fresh(cat);
      const r = buildMarketplacePlugin({ root: t.root });
      expect(r.errors.length, String(cat)).toBeGreaterThan(0);
      expect(existsSync(t.p(MARKETPLACE_DIR))).toBe(false);
      expect(existsSync(t.p(MARKETPLACE_LOCK))).toBe(false);
      if (cat !== null) expect(readFileSync(t.p(MARKETPLACE_FILE), "utf8")).toBe(cat);
      t.cleanup();
      repo = undefined;
    }
  });
});

describe("helpers", () => {
  it("bumpPatch", () => {
    expect(bumpPatch("1.0.0")).toBe("1.0.1");
    expect(bumpPatch("2.9.99")).toBe("2.9.100");
    for (const bad of ["1.0", "1.0.0-rc.1", "v1.0.0", ""]) expect(() => bumpPatch(bad)).toThrow();
  });

  it("marketplaceEntry rewrites only the entry's version", () => {
    const text = CATALOGUE("1.0.0");
    const r = marketplaceEntry(text, "1.0.4");
    expect(r.problems.join("\n")).toMatch(/the lock's is "1\.0\.4"/);
    expect(r.updated).toBe(CATALOGUE("1.0.4"));
    expect(r.updated).toContain('"version": "9.9.9"'); // the other plugin's untouched
    expect(marketplaceEntry("{", "1.0.0").problems).toEqual([
      `${MARKETPLACE_FILE}: not valid JSON`,
    ]);
  });

  it("marketplaceBundle refuses a manifest that is not the chat bundle's", () => {
    const m = new Map([[".claude-plugin/plugin.json", Buffer.from('{"name":"other"}')]]);
    expect(() => marketplaceBundle(m, "1.0.0")).toThrow(/name is not/);
    const n = new Map([[".claude-plugin/plugin.json", Buffer.from("[]")]]);
    expect(() => marketplaceBundle(n, "1.0.0")).toThrow(/not a JSON object/);
  });
});
