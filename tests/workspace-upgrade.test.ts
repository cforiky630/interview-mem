import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "pg";

test("workspace migrations tolerate legacy zones and agree with Intl for fixed offsets", async () => {
  const connectionString = process.env.SHIYI_TEST_UPGRADE_DATABASE_URL;
  const native = connectionString ? new Client({ connectionString }) : null;
  const local = native ? null : new PGlite();
  if (native) await native.connect();
  const query = (text: string, values?: string[]) =>
    native ? native.query(text, values) : local!.query(text, values);
  try {
    const empty = await query(
      "select to_regclass('preferences') as existing_table",
    );
    assert.equal(
      (empty.rows[0] as { existing_table: string | null }).existing_table,
      null,
      "Use an empty migration test database.",
    );
    const journal: { entries: { idx: number; tag: string }[] } = JSON.parse(
      await readFile("drizzle/meta/_journal.json", "utf8"),
    );
    async function apply(entries: typeof journal.entries) {
      await query("begin");
      try {
        for (const entry of entries) {
          const source = await readFile(`drizzle/${entry.tag}.sql`, "utf8");
          for (const statement of source.split("--> statement-breakpoint")) {
            if (statement.trim()) await query(statement);
          }
        }
        await query("commit");
      } catch (error) {
        await query("rollback");
        throw error;
      }
    }
    await apply(journal.entries.filter(({ idx }) => idx <= 19));
    const samples = [
      {
        id: "compact",
        zone: "+0530",
        time: "2026-01-02T21:00:00Z",
        stored: "+0530",
      },
      {
        id: "invalid",
        zone: "Legacy invalid zone",
        time: "2026-01-02T21:00:00Z",
        stored: "Asia/Shanghai",
      },
      {
        id: "west",
        zone: "-04:00",
        time: "2026-01-02T02:00:00Z",
        stored: "-04:00",
      },
      {
        id: "eastern",
        zone: "+05:30",
        time: "2026-01-02T18:00:00Z",
        stored: "+05:30",
      },
    ];
    for (const sample of samples) {
      await query(
        "insert into users(id,name,email) values ($1,'Migration fixture',$2)",
        [sample.id, `${sample.id}@upgrade.test`],
      );
      await query("insert into preferences(user_id,time_zone) values ($1,$2)", [
        sample.id,
        sample.zone,
      ]);
      await query(
        "insert into questions(id,owner_id,title,answer,content_hash) values ($1,$2,'Old title','Old answer','old-hash')",
        [sample.id + "-q", sample.id],
      );
      await query(
        `insert into review_events(id,user_id,question_id,rating,question_revision,"after",created_at)
        values ($1,$2,$3,3,1,'{}',$4)`,
        [sample.id + "-r", sample.id, sample.id + "-q", sample.time],
      );
    }
    await apply(journal.entries.filter(({ idx }) => idx > 19));
    // New events use the same bucket as the backfill.
    await query(`insert into review_events(id,user_id,question_id,rating,question_revision,"after",created_at)
      values ('compact-r2','compact','compact-q',3,1,'{}','2026-01-02T21:01:00Z')`);
    for (const sample of samples) {
      const { rows } = await query(
        `select p.time_zone, d.local_day::text as day, d.event_count
        from preferences p join review_day_counts d on d.user_id = p.user_id where p.user_id = $1`,
        [sample.id],
      );
      const localDay = new Intl.DateTimeFormat("en-CA", {
        timeZone: sample.stored,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(sample.time));
      assert.deepEqual(rows, [
        {
          time_zone: sample.stored,
          day: localDay,
          event_count: sample.id === "compact" ? 2 : 1,
        },
      ]);
    }
  } finally {
    if (native) await native.end();
    else await local!.close();
  }
});
