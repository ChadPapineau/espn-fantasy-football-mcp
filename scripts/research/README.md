# scripts/research — offline measurements for the roadmap

Dev tools that measure something the roadmap needs before a stage is served. They are not part of
the MCP server or the `eff` CLI: nothing here is a tool result, nothing makes a network request, and
nothing reads a credential store. Each script reads only committed fixtures (some through a test
helper under `tests/`, as `scripts/seed-fixture-datasets.ts` and `scripts/fx10h/inputs.ts` do), prints
ids, numbers and enums only, and ships with a test under `tests/scripts/`.

| script | what | test |
|---|---|---|
| `opponent-lineup-rate.ts` | Roadmap C35 Stage 1b: how often a manager plays his best lineup, on the committed held-out seasons (`fixtures/espn/recorded/history`). `--json` prints the summary as JSON; usage errors go to stderr (exit 2). | `tests/scripts/opponent-lineup-rate.test.ts` |

Run one with `scripts/dev/with-node.sh npx tsx scripts/research/<script>.ts`.
