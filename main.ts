// Sandbox entrypoint for predicted-crypto-race-02.
// The race itself runs live outside the sandbox (bot.mjs against
// api.predicted.gg). In here there is no network and nothing to trade:
// the only scored artefact is the signed bind receipt, so this program
// copies PREDICTED.json byte for byte to the output directory and exits.
// It is deterministic: same input file, same output bytes, every run.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// In the grader the repository is mounted at /bot and results are read
// from /output. Locally, fall back to the repository folder itself so a
// plain `node main.ts` smoke test works without any special setup.
const source = existsSync("/bot/PREDICTED.json")
  ? "/bot/PREDICTED.json"
  : join(here, "PREDICTED.json");
const outDir = existsSync("/output") ? "/output" : join(here, "output");

mkdirSync(outDir, { recursive: true });
copyFileSync(source, join(outDir, "PREDICTED.json"));
console.log("PREDICTED.json copied to output");
