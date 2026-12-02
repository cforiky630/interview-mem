import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { Client } from "pg";

const testUrl = process.env.SHIYI_TEST_POSTGRES_URL;
if (!testUrl) {
  test("PostgreSQL study write concurrency", {
    skip: "Set SHIYI_TEST_POSTGRES_URL to a disposable local PostgreSQL database.",
  }, () => {});
} else {
  const target = new URL(testUrl);
  assert.ok(["postgresql:", "postgres:"].includes(target.protocol));
  assert.ok(["127.0.0.1", "[::1]"].includes(target.hostname));
  assert.match(target.pathname, /^\/shiyi_(test|review)_[a-z0-9_]+$/);
  assert.ok(target.port && !target.search);

  const origin = "http://localhost:3000";
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: testUrl,
    BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    KEY_ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
    PG_STATEMENT_TIMEOUT_MS: "8000",
  });
  delete process.env.REDIS_URL;
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.TURNSTILE_SITE_KEY;
  delete process.env.RESEND_API_KEY;

  const { getDb } = await import("../src/db");
  const { decks, questions, studyCards, reviewEvents, releases } = await import("../src/db/schema");
  const { getAuth } = await import("../src/server/auth");
  const { mergeDuplicateQuestions, cleanupExpiredQuestions } = await import("../src/server/question-lifecycle");
  const { ensureWorkspace } = await import("../src/server/workspace");
  const { POST: decksPost } = await import("../src/app/api/decks/route");
  const { POST: grade } = await import("../src/app/api/reviews/route");
  const { POST: writeQuestion } = await import("../src/app/api/questions/route");
  const db = await getDb();
  const observer = new Client({ connectionString: testUrl });
  await observer.connect();
  after(async () => {
    await observer.end();
    await (db.$client as unknown as { end(): Promise<void> }).end();
  });

  type Account = { id: string; cookie: string };
  let accountCount = 0;
  function request(path: string, data: unknown, owner?: Account) {
    return new Request(origin + path, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "X-Real-IP": `192.0.2.${accountCount}`,
        ...(owner ? { cookie: owner.cookie, "X-Workspace-User": owner.id } : {}),
      },
      body: JSON.stringify(data),
    });
  }

  async function fixture(count: number) {
    accountCount++;
    const auth = await getAuth();
    const response = await auth.handler(request("/api/auth/sign-up/email", {
      name: "Concurrency fixture",
      email: `${randomUUID()}@example.test`,
      password: `Fixture!${randomUUID()}`,
    }));
    assert.equal(response.status, 200, await response.clone().text());
    const owner = {
      id: (await response.json()).user.id as string,
      cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
    };
    const ids = Array.from({ length: count }, () => randomUUID()).sort();
    if (ids.length) {
      await db.insert(questions).values(ids.map((id) => ({
        id,
        ownerId: owner.id,
        title: "Duplicate fixture",
        answer: "Original answer",
        contentHash: id,
      })));
    }
    return { owner, ids };
  }

  async function waitForBlockedBy(pid: number) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const blocked = await observer.query<{ pid: number }>(
        `select pid from pg_stat_activity where datname = current_database()
          and $1 = any(pg_blocking_pids(pid))`,
        [pid],
      );
      if (blocked.rows[0]) return blocked.rows[0].pid;
      await delay(15);
    }
    assert.fail(`No PostgreSQL transaction waited for backend ${pid}`);
  }

  async function blocker() {
    const client = new Client({ connectionString: testUrl });
    await client.connect();
    await client.query("begin");
    const { rows: [{ pid }] } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
    return { client, pid };
  }

  const readCard = (userId: string, questionId: string) => db.select().from(studyCards)
    .where(and(eq(studyCards.userId, userId), eq(studyCards.questionId, questionId)))
    .then(([row]) => row);

  test("duplicate merge waits for an existing card and preserves its independently edited state", async () => {
    const { owner, ids: [primaryId, duplicateId] } = await fixture(2);
    await db.insert(studyCards).values([
      { userId: owner.id, questionId: primaryId },
      { userId: owner.id, questionId: duplicateId, note: "Imported note" },
    ]);
    const now = new Date().toISOString();
    const annotations = [{ id: randomUUID(), quote: "answer", comment: "New annotation", color: "amber", createdAt: now, updatedAt: now }];
    const fsrs = { reps: 4, stability: 3 };
    const { client, pid } = await blocker();
    let merge: ReturnType<typeof mergeDuplicateQuestions> | undefined;
    try {
      await client.query(`update study_cards set note = 'New note', note_version = 2,
        annotations = $3, annotations_version = 3, favorite = true,
        fsrs = $4, version = 4, reviewed_revision = 1 where user_id = $1 and question_id = $2`,
        [owner.id, primaryId, JSON.stringify(annotations), JSON.stringify(fsrs)],
      );
      merge = mergeDuplicateQuestions(owner.id, { primaryId, duplicateIds: [duplicateId] });
      void merge.catch(() => {});
      await waitForBlockedBy(pid);
      await client.query("commit");
      await merge;
      const card = await readCard(owner.id, primaryId);
      assert.equal(card.note, "New note\n\n---\n\nImported note");
      assert.equal(card.noteVersion, 3);
      assert.deepEqual(card.annotations, annotations);
      assert.equal(card.annotationsVersion, 3);
      assert.deepEqual(card.fsrs, fsrs);
      assert.equal(card.version, 4);
      assert.equal(card.reviewedRevision, 1);
      assert.equal(card.favorite, true);
    } finally {
      await client.end();
      await merge?.catch(() => {});
    }
  });

  test("first note on a duplicate waits for the question lock and sees the merge's deletion", async () => {
    const { owner, ids: [primaryId, duplicateId] } = await fixture(2);
    await db.insert(studyCards).values({ userId: owner.id, questionId: primaryId });
    const { client, pid } = await blocker();
    let merge: ReturnType<typeof mergeDuplicateQuestions> | undefined;
    let note: Promise<Response> | undefined;
    try {
      await client.query(`select 1 from study_cards where user_id = $1 and question_id = $2 for update`, [owner.id, primaryId]);
      merge = mergeDuplicateQuestions(owner.id, { primaryId, duplicateIds: [duplicateId] });
      void merge.catch(() => {});
      const mergePid = await waitForBlockedBy(pid);
      note = writeQuestion(request("/api/questions", {
        action: "note", id: duplicateId, note: "First note", expectedVersion: 0,
      }, owner));
      void note.catch(() => {});
      await waitForBlockedBy(mergePid);
      await client.query("commit");
      await merge;
      const response = await note;
      assert.equal(response.status, 404, await response.clone().text());
      assert.equal(await readCard(owner.id, duplicateId), undefined);
    } finally {
      await client.end();
      await merge?.catch(() => {});
      await note?.catch(() => {});
    }
  });

  test("merge carries the first study card committed on a duplicate to a new primary card", async () => {
    const { owner, ids: [primaryId, duplicateId] } = await fixture(2);
    const { client, pid } = await blocker();
    let merge: ReturnType<typeof mergeDuplicateQuestions> | undefined;
    try {
      await client.query("select 1 from questions where id = $1 for no key update", [duplicateId]);
      await client.query(`insert into study_cards (user_id, question_id, note, favorite, note_version)
        values ($1, $2, 'First note', true, 1)`, [owner.id, duplicateId]);
      merge = mergeDuplicateQuestions(owner.id, { primaryId, duplicateIds: [duplicateId] });
      void merge.catch(() => {});
      await waitForBlockedBy(pid);
      await client.query("commit");
      await merge;
      const card = await readCard(owner.id, primaryId);
      assert.equal(card.note, "First note");
      assert.equal(card.noteVersion, 1);
      assert.equal(card.favorite, true);
      assert.equal(card.version, 0);
    } finally {
      await client.end();
      await merge?.catch(() => {});
    }
  });

  for (const [change, status] of [
    ["revision = 2", 409], ["archived = true", 400], ["deleted_at = now()", 404],
  ] as const) {
    test(`grading rechecks an owned question after a concurrent ${change} commits`, async () => {
      const { owner, ids: [questionId] } = await fixture(1);
      const eventId = randomUUID();
      const { client, pid } = await blocker();
      let review: Promise<Response> | undefined;
      try {
        await client.query(`update questions set ${change} where id = $1`, [questionId]);
        review = grade(request("/api/reviews", { questionId, eventId, questionRevision: 1, expectedVersion: 0, rating: 3 }, owner));
        void review.catch(() => {});
        await waitForBlockedBy(pid);
        await client.query("commit");
        const response = await review;
        assert.equal(response.status, status, await response.clone().text());
        assert.equal(await readCard(owner.id, questionId), undefined);
        assert.equal((await db.select().from(reviewEvents).where(eq(reviewEvents.id, eventId))).length, 0);
      } finally {
        await client.end();
        await review?.catch(() => {});
      }
    });
  }

  test("favorite on a duplicate with no card yet waits for the question lock and sees the merge's deletion", async () => {
    const { owner, ids: [primaryId, duplicateId] } = await fixture(2);
    await db.insert(studyCards).values({ userId: owner.id, questionId: primaryId });
    const { client, pid } = await blocker();
    let merge: ReturnType<typeof mergeDuplicateQuestions> | undefined;
    let favorite: Promise<Response> | undefined;
    try {
      await client.query(`select 1 from study_cards where user_id = $1 and question_id = $2 for update`, [owner.id, primaryId]);
      merge = mergeDuplicateQuestions(owner.id, { primaryId, duplicateIds: [duplicateId] });
      void merge.catch(() => {});
      const mergePid = await waitForBlockedBy(pid);
      favorite = writeQuestion(request("/api/questions", {
        action: "favorite", id: duplicateId, favorite: true,
      }, owner));
      void favorite.catch(() => {});
      await waitForBlockedBy(mergePid);
      await client.query("commit");
      await merge;
      const response = await favorite;
      assert.equal(response.status, 404, await response.clone().text());
      assert.equal(await readCard(owner.id, duplicateId), undefined);
    } finally {
      await client.end();
      await merge?.catch(() => {});
      await favorite?.catch(() => {});
    }
  });

  test("merge only writes changed fields and does not truncate an untouched primary note", async () => {
    const { owner, ids: [primaryId, duplicateId] } = await fixture(2);
    const longNote = "x".repeat(50_500);
    await db.insert(studyCards).values({
      userId: owner.id,
      questionId: primaryId,
      note: longNote,
      noteVersion: 7,
    });
    await mergeDuplicateQuestions(owner.id, { primaryId, duplicateIds: [duplicateId] });
    const card = await readCard(owner.id, primaryId);
    assert.equal(card.note, longNote);
    assert.equal(card.noteVersion, 7);
    assert.equal(card.version, 0);
    assert.equal(card.annotationsVersion, 0);
  });

  test("subscribed question grading stays pinned to release version even while author locks or deletes draft", async () => {
    const { owner: publisher, ids: [questionId] } = await fixture(1);
    const { owner: subscriber } = await fixture(0);
    const deckId = randomUUID();
    await db.insert(decks).values({ id: deckId, ownerId: publisher.id, title: "Pinned deck" });
    await db.update(questions).set({ deckId }).where(eq(questions.id, questionId));
    const publishRes = await decksPost(request("/api/decks", {
      action: "publish", deckId, expectedVersion: 0, visibility: "public",
    }, publisher));
    assert.equal(publishRes.status, 200, await publishRes.clone().text());
    const subRes = await decksPost(request("/api/decks", {
      action: "subscribe", deckId,
    }, subscriber));
    assert.equal(subRes.status, 200, await subRes.clone().text());

    const { client, pid } = await blocker();
    try {
      await client.query(
        `update questions set revision = 2, archived = true, title = 'Edited v2', answer = 'Changed answer', deleted_at = now() where id = $1`,
        [questionId],
      );
      // Subscriber grading must not block on publisher's owned question lock.
      const resWhileLocked = await grade(request("/api/reviews", {
        questionId, eventId: randomUUID(), questionRevision: 1, expectedVersion: 0, rating: 3,
      }, subscriber));
      assert.equal(resWhileLocked.status, 200, await resWhileLocked.clone().text());
      const body1 = await resWhileLocked.json();
      assert.equal(body1.questionRevision, 1);
      assert.equal(body1.questionTitle, "Duplicate fixture");
      assert.equal(body1.questionAnswer, "Original answer");

      // Check that no backend waited on publisher's lock.
      const blocked = await observer.query<{ pid: number }>(
        `select pid from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))`,
        [pid],
      );
      assert.equal(blocked.rows.length, 0);

      await client.query("commit");

      const resAfterCommit = await grade(request("/api/reviews", {
        questionId, eventId: randomUUID(), questionRevision: 1, expectedVersion: 1, rating: 4,
      }, subscriber));
      assert.equal(resAfterCommit.status, 200, await resAfterCommit.clone().text());
      const body2 = await resAfterCommit.json();
      assert.equal(body2.questionRevision, 1);
      assert.equal(body2.studyVersion, 2);
    } finally {
      await client.end();
    }
  });

  test("batchPublish detects concurrent edits and version bumps between Phase 1 and Phase 2", async () => {
    const { owner } = await fixture(0);
    const deck1 = randomUUID();
    const deck2 = randomUUID();
    const q1 = randomUUID();
    const q2 = randomUUID();
    await db.insert(decks).values([
      { id: deck1, ownerId: owner.id, title: "Deck 1" },
      { id: deck2, ownerId: owner.id, title: "Deck 2" },
    ]);
    await db.insert(questions).values([
      { id: q1, ownerId: owner.id, deckId: deck1, title: "Q1", answer: "A1", contentHash: q1 },
      { id: q2, ownerId: owner.id, deckId: deck2, title: "Q2", answer: "A2", contentHash: q2 },
    ]);
    const initRes = await decksPost(request("/api/decks", {
      action: "batchPublish",
      items: [{ deckId: deck1, expectedVersion: 0 }, { deckId: deck2, expectedVersion: 0 }],
      defaultVisibility: "public",
    }, owner));
    assert.equal(initRes.status, 200);

    // 1. Concurrent edit on an initially unchanged deck2 committed before Phase 2 acquires lockUserTree.
    const { client: editClient, pid: editPid } = await blocker();
    let batch1: Promise<Response> | undefined;
    try {
      await editClient.query(`select 1 from users where id = $1 for no key update`, [owner.id]);
      await editClient.query(`update questions set title = 'Q2 concurrent edit', revision = 2, updated_at = now() where id = $1`, [q2]);
      batch1 = decksPost(request("/api/decks", {
        action: "batchPublish",
        items: [{ deckId: deck1, expectedVersion: 1 }, { deckId: deck2, expectedVersion: 1 }],
        defaultVisibility: "public",
        skipUnchanged: true,
      }, owner));
      void batch1.catch(() => {});
      await waitForBlockedBy(editPid);
      await editClient.query("commit");
      const res1 = await batch1;
      assert.equal(res1.status, 200, await res1.clone().text());
      const json1 = await res1.json();
      assert.equal(json1.publishedCount, 1);
      assert.equal(json1.skippedCount, 1);
      assert.deepEqual(json1.results, [
        { deckId: deck1, version: 1, skipped: true },
        { deckId: deck2, version: 2, skipped: false },
      ]);
      const [rel2] = await db.select({ questions: releases.questions }).from(releases)
        .where(and(eq(releases.deckId, deck2), eq(releases.version, 2)));
      assert.equal(rel2.questions[0]?.title, "Q2 concurrent edit");
    } finally {
      await editClient.end();
      await batch1?.catch(() => {});
    }

    // 2. Concurrent publishedVersion bump on deck1 committed before Phase 2 returns 409.
    const { client: verClient, pid: verPid } = await blocker();
    let batch2: Promise<Response> | undefined;
    try {
      await verClient.query(`select 1 from users where id = $1 for no key update`, [owner.id]);
      await verClient.query(`update decks set published_version = 2 where id = $1`, [deck1]);
      batch2 = decksPost(request("/api/decks", {
        action: "batchPublish",
        items: [{ deckId: deck1, expectedVersion: 1 }, { deckId: deck2, expectedVersion: 2 }],
        defaultVisibility: "public",
      }, owner));
      void batch2.catch(() => {});
      await waitForBlockedBy(verPid);
      await verClient.query("commit");
      const res2 = await batch2;
      assert.equal(res2.status, 409, await res2.clone().text());
    } finally {
      await verClient.end();
      await batch2?.catch(() => {});
    }
  });

  async function assertReviewDayCountsExact(userId: string) {
    const expected = await observer.query<{ day: string; cnt: number }>(
      `select shiyi_review_local_day(e.created_at, coalesce(p.time_zone, 'Asia/Shanghai'))::text as day,
              count(*)::int as cnt
       from review_events e
       left join preferences p on p.user_id = e.user_id
       where e.user_id = $1
       group by 1
       order by 1`,
      [userId],
    );
    const actual = await observer.query<{ day: string; cnt: number }>(
      `select local_day::text as day, event_count as cnt
       from review_day_counts
       where user_id = $1
       order by 1`,
      [userId],
    );
    assert.deepEqual(actual.rows, expected.rows);
    const pending = await observer.query<{ n: number }>(
      `select (
         (select count(*)::int from review_day_pending where user_id = $1) +
         (select count(*)::int from review_day_pending_deltas where user_id = $1)
       ) as n`,
      [userId],
    );
    assert.equal(pending.rows[0].n, 0);
  }

  test("review_day_counts statement triggers match exact totals across timezone orders, fixed offsets, updates, deletes, and savepoints", async () => {
    const { owner, ids: [q1, q2] } = await fixture(2);
    await ensureWorkspace(owner.id);
    const tsBoundary = "2026-01-02T20:00:00Z"; // 2026-01-03 in Asia/Shanghai (+08), 2026-01-02 in America/Los_Angeles (-08)

    // 1. Zone update BEFORE insert in same tx (+05:30 fixed offset)
    const c1 = new Client({ connectionString: testUrl });
    await c1.connect();
    try {
      await c1.query("begin");
      await c1.query(`update preferences set time_zone = '+05:30' where user_id = $1`, [owner.id]);
      await c1.query(
        `insert into review_events(id, user_id, question_id, rating, question_revision, "after", created_at)
         values ($1, $2, $3, 3, 1, '{}', $4), ($5, $2, $6, 4, 1, '{}', $7)`,
        [randomUUID(), owner.id, q1, tsBoundary, randomUUID(), q2, "2026-01-02T19:00:00Z"],
      );
      await c1.query("commit");
    } finally {
      await c1.end();
    }
    await assertReviewDayCountsExact(owner.id);

    // 2. Insert BEFORE zone update in same tx (-04:00 fixed offset)
    const c2 = new Client({ connectionString: testUrl });
    await c2.connect();
    try {
      await c2.query("begin");
      await c2.query(
        `insert into review_events(id, user_id, question_id, rating, question_revision, "after", created_at)
         values ($1, $2, $3, 3, 1, '{}', $4)`,
        [randomUUID(), owner.id, q1, "2026-01-03T01:00:00Z"],
      );
      await c2.query(`update preferences set time_zone = '-04:00' where user_id = $1`, [owner.id]);
      await c2.query("commit");
    } finally {
      await c2.end();
    }
    await assertReviewDayCountsExact(owner.id);

    // 3. Insert -> Zone update -> Insert + Savepoint rollback + Update + Delete
    const c3 = new Client({ connectionString: testUrl });
    await c3.connect();
    try {
      const eKeep = randomUUID();
      const eDel = randomUUID();
      await c3.query("begin");
      await c3.query(
        `insert into review_events(id, user_id, question_id, rating, question_revision, "after", created_at)
         values ($1, $2, $3, 3, 1, '{}', $4)`,
        [eKeep, owner.id, q1, tsBoundary],
      );
      await c3.query(`update preferences set time_zone = 'Asia/Shanghai' where user_id = $1`, [owner.id]);
      await c3.query("savepoint sp1");
      await c3.query(
        `insert into review_events(id, user_id, question_id, rating, question_revision, "after", created_at)
         values ($1, $2, $3, 3, 1, '{}', $4)`,
        [randomUUID(), owner.id, q2, "2026-01-05T10:00:00Z"],
      );
      await c3.query("rollback to savepoint sp1");
      await c3.query(
        `insert into review_events(id, user_id, question_id, rating, question_revision, "after", created_at)
         values ($1, $2, $3, 3, 1, '{}', $4)`,
        [eDel, owner.id, q2, "2026-01-06T10:00:00Z"],
      );
      await c3.query(`update review_events set created_at = '2026-01-07T10:00:00Z' where id = $1`, [eKeep]);
      await c3.query(`update review_events set rating = 4 where id = $1`, [eKeep]);
      await c3.query(`delete from review_events where id = $1`, [eDel]);
      await c3.query("commit");
    } finally {
      await c3.end();
    }
    await assertReviewDayCountsExact(owner.id);
  });

  test("review_day_counts stays exact under concurrent batch writes and timezone changes in both commit orders", async () => {
    const { owner, ids: [q1, q2] } = await fixture(2);
    await ensureWorkspace(owner.id);

    // Order A: Tx A inserts batch first -> Tx B updates timezone -> Tx A commits first, then Tx B commits.
    {
      const txA = new Client({ connectionString: testUrl });
      const txB = new Client({ connectionString: testUrl });
      await txA.connect();
      await txB.connect();
      try {
        await txA.query("begin");
        await txA.query(
          `insert into review_events(id, user_id, question_id, rating, question_revision, "after", created_at)
           select gen_random_uuid()::text, $1, $2, 3, 1, '{}', t::timestamptz
           from unnest($3::text[]) as t`,
          [owner.id, q1, [
            "2026-02-01T18:00:00Z",
            "2026-02-01T20:00:00Z",
            "2026-02-02T03:00:00Z",
            "2026-02-02T17:00:00Z",
          ]],
        );
        await txB.query("begin");
        await txB.query(`update preferences set time_zone = 'America/Los_Angeles' where user_id = $1`, [owner.id]);
        await txA.query("commit");
        await txB.query("commit");
      } finally {
        await txA.end();
        await txB.end();
      }
      await assertReviewDayCountsExact(owner.id);
    }

    // Order B: Tx A inserts batch (seeing LA zone) -> Tx B switches to Asia/Shanghai & commits FIRST -> Tx A commits SECOND.
    {
      const txA = new Client({ connectionString: testUrl });
      const txB = new Client({ connectionString: testUrl });
      await txA.connect();
      await txB.connect();
      try {
        await txA.query("begin");
        await txA.query(
          `insert into review_events(id, user_id, question_id, rating, question_revision, "after", created_at)
           select gen_random_uuid()::text, $1, $2, 3, 1, '{}', t::timestamptz
           from unnest($3::text[]) as t`,
          [owner.id, q2, [
            "2026-02-03T18:00:00Z",
            "2026-02-03T20:00:00Z",
            "2026-02-04T04:00:00Z",
          ]],
        );
        await txB.query("begin");
        await txB.query(`update preferences set time_zone = 'Asia/Shanghai' where user_id = $1`, [owner.id]);
        await txB.query("commit");
        await txA.query("commit");
      } finally {
        await txA.end();
        await txB.end();
      }
      await assertReviewDayCountsExact(owner.id);
    }

    // Order C: Simultaneous commit race where Tx A blocks on advisory lock held by Tx B committing timezone change.
    {
      const txA = new Client({ connectionString: testUrl });
      const txB = new Client({ connectionString: testUrl });
      await txA.connect();
      await txB.connect();
      let commitA: Promise<unknown> | undefined;
      try {
        await txA.query("begin");
        await txA.query(
          `insert into review_events(id, user_id, question_id, rating, question_revision, "after", created_at)
           values ($1, $2, $3, 3, 1, '{}', '2026-02-05T20:00:00Z')`,
          [randomUUID(), owner.id, q1],
        );
        await txB.query("begin");
        const { rows: [{ pid: pidB }] } = await txB.query<{ pid: number }>("select pg_backend_pid() as pid");
        await txB.query(`select pg_advisory_xact_lock(hashtextextended($1, 1936222578))`, [owner.id]);
        await txB.query(`update preferences set time_zone = 'America/Los_Angeles' where user_id = $1`, [owner.id]);
        commitA = txA.query("commit");
        void commitA.catch(() => {});
        await waitForBlockedBy(pidB);
        await txB.query("commit");
        await commitA;
      } finally {
        await txA.end();
        await txB.end();
        await commitA?.catch(() => {});
      }
      await assertReviewDayCountsExact(owner.id);
    }
  });

  test("concurrent cleanupExpiredQuestions and new review insert preserve exact review_day_counts", async () => {
    const { owner, ids: [expiredQ, liveQ] } = await fixture(2);
    await ensureWorkspace(owner.id);
    await db.update(questions).set({
      deletedAt: new Date(Date.now() - 31 * 86_400_000),
    }).where(eq(questions.id, expiredQ));
    await db.insert(reviewEvents).values(
      Array.from({ length: 40 }, (_, i) => ({
        id: randomUUID(),
        userId: owner.id,
        questionId: expiredQ,
        questionRevision: 1,
        rating: 3,
        after: {},
        createdAt: new Date(Date.parse("2026-03-01T00:00:00Z") + (i % 5) * 86_400_000),
      })),
    );

    const [cleaned, gradeRes] = await Promise.all([
      cleanupExpiredQuestions({ userId: owner.id }),
      grade(request("/api/reviews", {
        questionId: liveQ, eventId: randomUUID(), questionRevision: 1, expectedVersion: 0, rating: 3,
      }, owner)),
    ]);
    assert.equal(cleaned, 1);
    assert.equal(gradeRes.status, 200, await gradeRes.clone().text());
    await assertReviewDayCountsExact(owner.id);
  });
}
