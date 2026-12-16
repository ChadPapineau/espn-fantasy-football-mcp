// freeze-output-neutral.ts — writes fixtures/golden/output-neutral.json (changelog §R21, R21-1) from
// the code as it stands. Run deliberately, from a commit whose served output is the reference, and
// never to make an output-neutral change pass:
//   scripts/dev/with-node.sh npx tsx tests/golden/freeze-output-neutral.ts
// Tests never write; tests/golden/output-neutral.test.ts compares. New here (roadmap C35 Stage 1).
import { writeFileSync } from "node:fs";
import type { Json } from "../../scripts/espn-fixture/canonical.js";
import { formatJson } from "../../scripts/espn-fixture/format-json.js";
import { OUTPUT_NEUTRAL_PATH, buildOutputNeutral } from "./output-neutral.js";

const golden = await buildOutputNeutral();
writeFileSync(OUTPUT_NEUTRAL_PATH, await formatJson(golden as unknown as Json));
process.stderr.write(`wrote ${OUTPUT_NEUTRAL_PATH}\n`);
