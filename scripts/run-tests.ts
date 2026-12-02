/**
 * Runs every standalone test under tests/dev.
 *
 * These are not bun:test files -- each one is a plain script that throws on
 * failure and exits 0 on success, so `bun test` does not discover them.
 *
 * Each file gets its own process, because they install globals (the FiveM
 * `require` shim in particular) that would leak between suites in one.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

// 11 of the 20 suites start a real PocketBase. Without the binary they each fail on
// their own and the run reads as "9/20 suites passed", which looks like broken code
// rather than a checkout (a fresh clone, a worktree) that never fetched it.
const PB = join(import.meta.dir, "..", ".runtime", process.platform === "win32" ? "pocketbase-win.exe" : "pocketbase-linux");
if (!existsSync(PB)) {
  console.error(`${PB} is missing -- run \`bun run runtime\` first (pinned version, checksum-verified).`);
  process.exit(1);
}
import { settlePocketBase } from "./settle-pocketbase.ts";

const DIR = join(import.meta.dir, "..", "tests", "dev");

const files = readdirSync(DIR)
  .filter((f) => f.endsWith(".test.js"))
  .sort();

if (files.length === 0) {
  console.error("No .test.js files found in tests/dev -- refusing to report success.");
  process.exit(1);
}

let failed = 0;
let leaked = 0;

// Clear anything an interrupted earlier run left behind, or the first suite
// inherits a port that is already taken.
const before = await settlePocketBase();
if (before) console.log(`cleared ${before} leftover PocketBase instance(s) from a previous run`);

for (const file of files) {
  const result = spawnSync(process.execPath, [join(DIR, file)], {
    stdio: "inherit",
    cwd: join(import.meta.dir, ".."),
  });
  const ok = result.status === 0;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${file}`);

  // kill() only signals, so a suite's PocketBase can outlive it and the next
  // suite then races a dying process. Three suites were blamed for regressions
  // that were really this; each passed alone. Waited for rather than slept
  // through, so a clean run costs almost nothing.
  const killedAfter = await settlePocketBase();
  if (killedAfter) {
    leaked += killedAfter;
    console.log(`      ^ ${file} leaked ${killedAfter} PocketBase process(es)`);
  }
}

if (leaked) {
  console.log(
    `\n${leaked} PocketBase process(es) had to be force-killed between suites - ` +
      "a suite is not shutting its server down"
  );
}

console.log(`\n${files.length - failed}/${files.length} suites passed`);
process.exit(failed === 0 ? 0 : 1);
