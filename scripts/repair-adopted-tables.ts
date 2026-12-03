/**
 * The adoption repair tDB runs at boot (pb-adopt's repair section), by hand,
 * against a data.db directly. For a database whose pre-adopt backups have been
 * moved elsewhere, or to see the plan without starting the server.
 *
 * It ignores the registry's `repaired` mark and plans from the tables' shape, so
 * it can re-check a table boot has already marked. Idempotent all the same: a
 * table in shape is not planned.
 *
 * Dry run unless --apply. Stop tDB first: this opens data.db directly and
 * refuses while PocketBase holds a lock on it. --source is an unzipped data.db
 * from a pre-adopt backup (pb_data/backups/pre-adopt-*.zip), oldest first.
 *
 *   bun scripts/repair-adopted-tables.ts --db .runtime/pb_data/data.db \
 *     [--source <pre-adopt data.db>]... [--apply]
 */
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import pbAdopt from "../server/utils/pb-adopt.js";

const { values } = parseArgs({
  options: {
    db: { type: "string" },
    source: { type: "string", multiple: true },
    apply: { type: "boolean", default: false },
  },
});
if (!values.db) {
  console.error("usage: --db <data.db> [--source <pre-adopt data.db>]... [--apply]");
  process.exit(2);
}

const PRAGMA = `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)`;
const live = new Database(values.db);
const sources = (values.source ?? []).map((path) => new Database(path, { readonly: true }));

// A backup in which the table is already PocketBase-shaped is after adoption.
function sourceFor(table: string) {
  for (const db of sources) {
    const row = db
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { sql: string } | null;
    if (row && !row.sql.includes("randomblob")) return db.query(PRAGMA).all(table);
  }
  return null;
}

const adopted = live
  .query(`SELECT table_name, id_strategy FROM ${pbAdopt.REGISTRY} ORDER BY table_name`)
  .all() as {
  table_name: string;
  id_strategy: string;
}[];
const plans = [];
const noSource: string[] = [];
for (const { table_name: table, id_strategy: idStrategy } of adopted) {
  const columns = live.query(PRAGMA).all(table);
  if (!columns.length) continue;
  const source = sourceFor(table);
  if (!source) noSource.push(table);
  const plan = pbAdopt.planRepair({ table, idStrategy, columns, source });
  if (plan) plans.push(plan);
}

for (const plan of plans) console.log(`${plan.table}: ${pbAdopt.describeRepair(plan)}`);
if (noSource.length)
  console.log(
    `no pre-adoption source, nullability and defaults left alone: ${noSource.join(", ")}`
  );
console.log(
  `${plans.length} table(s) to repair${values.apply ? "" : " (dry run, pass --apply to repair)"}`
);
if (!values.apply || !plans.length) process.exit(0);

try {
  live.run("BEGIN EXCLUSIVE");
  live.run("ROLLBACK");
} catch (error) {
  console.error(`data.db is locked, stop tDB first: ${(error as Error).message}`);
  process.exit(1);
}

const count = (table: string) =>
  (live.query(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
live.run("BEGIN IMMEDIATE");
try {
  const before = new Map(plans.map((p) => [p.table, count(p.table)]));
  const triggers = live
    .query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL")
    .all();
  const indexesOf = (table: string) =>
    (
      live
        .query(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL"
        )
        .all(table) as { sql: string }[]
    ).map((r) => r.sql);
  for (const sql of pbAdopt.repairStatements(plans, triggers, indexesOf)) live.run(sql);

  for (const [table, n] of before) {
    if (count(table) !== n) throw new Error(`${table}: ${n} rows before, ${count(table)} after`);
  }
  const check = live.query("PRAGMA integrity_check").all() as { integrity_check: string }[];
  if (check.length !== 1 || check[0].integrity_check !== "ok")
    throw new Error(`integrity_check: ${JSON.stringify(check)}`);
  live.run("COMMIT");
  console.log(`repaired ${plans.length} table(s), ${triggers.length} trigger(s) restored`);
} catch (error) {
  live.run("ROLLBACK");
  console.error(`rolled back, nothing changed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  live.close();
}
