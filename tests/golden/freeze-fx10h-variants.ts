// freeze-fx10h-variants.ts — writes fixtures/golden/fx-10h-variants.json (roadmap C25; changelog
// §R21, R21-1) from the code as it stands. Run deliberately, from a tree whose served output is the
// reference (the committed digests come from a git-archive tree of 3a94781), never to make an
// output-neutral change pass:
//   scripts/dev/with-node.sh npx tsx tests/golden/freeze-fx10h-variants.ts
// Tests never write; tests/mcp/median-game-neutral.test.ts compares. New here.
import { writeFileSync } from "node:fs";
import type { Json } from "../../scripts/espn-fixture/canonical.js";
import { formatJson } from "../../scripts/espn-fixture/format-json.js";
import { FX10H_VARIANTS_PATH, buildFx10hVariants } from "./fx10h-variants.js";

const golden = await buildFx10hVariants();
writeFileSync(FX10H_VARIANTS_PATH, await formatJson(golden as unknown as Json));
process.stderr.write(`wrote ${FX10H_VARIANTS_PATH}\n`);
