import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const nextBin = fileURLToPath(import.meta.resolve("next/dist/bin/next"));
const { error, status } = spawnSync(process.execPath, [nextBin, "typegen"], {
  // Use the generated type paths already included in tsconfig.json.
  env: { ...process.env, NEXT_DIST_DIR: ".next" },
  stdio: "inherit",
});

if (error) throw error;
process.exitCode = status ?? 1;
