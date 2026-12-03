/**
 * `tdb sql selftest` in the server console: the oxmysql surface every
 * consuming resource calls, run against the live PocketBase.
 *
 * It works in a throwaway table (`tdb_selftest_<time>`) that is dropped at the
 * end, and checks the drop, so a run leaves the database as it found it.
 *
 * The cases are the MySQL behaviours resources depend on and that SQLite does
 * differently unless tDB translates them: auto-increment insertId, affectedRows,
 * a bound number compared with a literal (`? = 0`, which text binding made
 * false and emptied tCAD's warrant lists), NULLIF on a bound 0, a number bound
 * into a VARCHAR stored without a `.0`, and a failed transaction rolling back.
 */
async function run(adapter, say) {
  let pass = 0;
  let fail = 0;
  const check = (label, ok, detail) => {
    if (ok) pass++;
    else fail++;
    say(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail === undefined ? "" : ` — ${detail}`}`);
  };
  const call = (method, sql, params) => adapter.handle(method, params ? [sql, params] : [sql]);

  const table = `tdb_selftest_${Date.now()}`;
  try {
    await call(
      "query",
      `CREATE TABLE ${table} (id INT AUTO_INCREMENT PRIMARY KEY, code VARCHAR(32), owner INT NULL, amount DOUBLE, note TEXT)`
    );

    const first = await call("insert", `INSERT INTO ${table} (code, owner, amount, note) VALUES (?, ?, ?, ?)`, [
      "A1",
      0,
      1.5,
      'Ünïcode ✓ "quoted"',
    ]);
    check("insert returns the new auto-increment id", Number(first) === 1, first);
    const second = await call("insert", `INSERT INTO ${table} (code, owner, amount) VALUES (?, ?, ?)`, ["B2", 5, 2]);
    check("and the next one counts up", Number(second) === 2, second);

    const row = await call("single", `SELECT code, owner, amount, note FROM ${table} WHERE id = ?`, [1]);
    check(
      "single returns the row with text and numbers intact",
      row && row.code === "A1" && Number(row.owner) === 0 && Number(row.amount) === 1.5 && row.note === 'Ünïcode ✓ "quoted"',
      JSON.stringify(row)
    );

    const all = await call("scalar", `SELECT COUNT(*) FROM ${table} WHERE (? = 0 OR owner = ?)`, [0, 0]);
    check("a bound 0 equals the literal 0, as in MySQL", Number(all) === 2, all);
    const one = await call("scalar", `SELECT COUNT(*) FROM ${table} WHERE (? = 0 OR owner = ?)`, [5, 5]);
    check("and a bound 5 filters on the column", Number(one) === 1, one);

    await call("insert", `INSERT INTO ${table} (code, owner) VALUES (?, NULLIF(?, 0))`, ["N", 0]);
    const nulled = await call("scalar", `SELECT COUNT(*) FROM ${table} WHERE code = ? AND owner IS NULL`, ["N"]);
    check("NULLIF(?, 0) with a bound 0 stores NULL", Number(nulled) === 1, nulled);

    await call("insert", `INSERT INTO ${table} (code) VALUES (?)`, [5550303]);
    const phone = await call("scalar", `SELECT code FROM ${table} WHERE code = ?`, ["5550303"]);
    check("a number bound into a VARCHAR is stored without .0", phone === "5550303", phone);

    const changed = await call("update", `UPDATE ${table} SET note = ? WHERE owner = ?`, ["edited", 5]);
    check("update reports the rows it changed", Number(changed) === 1, changed);

    const committed = await call("transaction", [
      { query: `INSERT INTO ${table} (code) VALUES (?)`, values: ["T1"] },
      { query: `INSERT INTO ${table} (code) VALUES (?)`, values: ["T2"] },
    ]);
    const afterCommit = await call("scalar", `SELECT COUNT(*) FROM ${table} WHERE code IN ('T1', 'T2')`);
    check("a transaction commits every statement", committed === true && Number(afterCommit) === 2, `${committed}, ${afterCommit} row(s)`);

    let rolledBack;
    try {
      rolledBack = await call("transaction", [
        { query: `INSERT INTO ${table} (code) VALUES (?)`, values: ["R1"] },
        { query: `INSERT INTO ${table}_missing (code) VALUES (?)`, values: ["R2"] },
      ]);
    } catch {
      rolledBack = false;
    }
    const afterRollback = await call("scalar", `SELECT COUNT(*) FROM ${table} WHERE code = ?`, ["R1"]);
    check("a failed transaction keeps none of its statements", rolledBack === false && Number(afterRollback) === 0, `${rolledBack}, ${afterRollback} row(s)`);
  } catch (err) {
    check("the checks ran to the end", false, err && err.message ? err.message : String(err));
  } finally {
    try {
      await call("query", `DROP TABLE IF EXISTS ${table}`);
    } catch (err) {
      say(`  drop failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const left = await call("scalar", "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
  check("the test table is dropped", Number(left) === 0, left);
  say(`===== self-test: ${pass} passed, ${fail} failed =====`);
  return { pass, fail };
}

module.exports = { run };
