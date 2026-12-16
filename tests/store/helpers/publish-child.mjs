// publish-child.mjs — a separate `eff refresh`-role process publishing nflverse:injuries through the
// real DatasetPublisher (run with `node --import tsx` so it imports src/store directly). Modes:
//   ok           — fill, hold inside fill, return stats (the two-process overlap window)
//   crash        — fill, then SIGKILL itself inside fill (torn publish: the old file must survive)
//   crash-rename — fill, then SIGKILL itself after fsync, before the commit (beforeRename hook)
// <hold> is how long the fill keeps the job lock after FILLING: a number of ms, or `release` — hold
// until a `release` line arrives on stdin, so the test lets the child finish only after its own
// attempt was made (a fixed hold raced a loaded runner; ported from sibling @7fe71d4, adapted). A
// `release` hold is bounded: with no release line within <releaseTimeoutMs> (default 60 000), or
// stdin closed without one, the child writes why to stderr and exits 3 without publishing.
// Prints FILLING <staging path> once the staging file holds rows, then the PublishOutcome as JSON.
// Usage: node --import tsx publish-child.mjs <storePath> <datasetDir> <mode> <version> <hold> <rows>
//          [releaseTimeoutMs]
import { fixedClock } from "../../../src/domain/clock.js";
import { columnsHash, DS_INJURIES } from "../../../src/store/datasets/tables.js";
import { createStoreFactory } from "../../../src/store/index.js";

const [storePath, datasetDir, mode, version, hold, nRows, releaseTimeoutMs = "60000"] =
  process.argv.slice(2);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolves on a `release` line on stdin; exits 3 on the bound or on stdin closing without one. */
function releaseLine(boundMs) {
  return new Promise((resolve) => {
    let buf = "";
    let released = false;
    const giveUp = (why) => {
      if (released) return;
      process.stderr.write(`publish-child: ${why}; not publishing\n`);
      process.exit(3);
    };
    const timer = setTimeout(() => giveUp(`no release line within ${String(boundMs)} ms`), boundMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => {
      buf += d;
      if (!buf.split("\n").some((l) => l.trim() === "release")) return;
      released = true;
      clearTimeout(timer);
      process.stdin.destroy();
      resolve();
    });
    process.stdin.on("end", () => giveUp("stdin closed without a release line"));
  });
}
const pub = createStoreFactory({
  beforeRename: () => {
    if (mode === "crash-rename") {
      process.stdout.write("BEFORE_RENAME\n");
      process.kill(process.pid, "SIGKILL");
    }
  },
}).openPublisher({ storePath, datasetDir, clock: fixedClock("2026-10-06T12:00:00.000Z") });

const rows = Array.from({ length: Number(nRows) }, (_, i) => {
  const r = {};
  for (const c of DS_INJURIES.columns) r[c.name] = null;
  return Object.assign(r, {
    season: 2026,
    game_type: "REG",
    week: 3,
    team: "BUF",
    gsis_id: `00-${String(9_100_000 + i)}`,
    full_name: `child ${version}`,
  });
});
const out = await pub.publish("nflverse:injuries", version, null, async (w) => {
  w.createTable(DS_INJURIES);
  w.insert("ds_injuries", rows);
  process.stdout.write(`FILLING ${w.path}\n`);
  if (mode === "crash") process.kill(process.pid, "SIGKILL");
  if (hold === "release") await releaseLine(Number(releaseTimeoutMs));
  else await sleep(Number(hold));
  return {
    rows: rows.length,
    tables: [{ name: "ds_injuries", rows: rows.length }],
    seasons: [2026],
    columns_hash: columnsHash("nflverse:injuries"),
  };
});
process.stdout.write(`${JSON.stringify(out)}\n`);
pub.close();
