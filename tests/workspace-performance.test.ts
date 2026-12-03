import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import type { Workspace, WorkspaceSyncResponse } from "../src/lib/types";
import { formatThreadLabel } from "../src/lib/ai-quote";
import { parseRouteFromSearch } from "../src/lib/navigation";
import { detailCoversWorkspaceState } from "../src/lib/question-detail";
import { applyWorkspaceChanges } from "../src/lib/workspace-state";
import {
  applyLocalWorkspacePatch,
  applyWorkspaceFavorites,
} from "../src/components/use-workspace-sync";

const native = process.env.SHIYI_TEST_POSTGRES === "1";
Object.assign(process.env, {
  NODE_ENV: "test",
  LOCAL_DATABASE_PATH: ":memory:",
  BETTER_AUTH_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  KEY_ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
});
if (!native) {
  delete process.env.DATABASE_URL;
  delete process.env.PGHOST;
}
delete process.env.REDIS_URL;
delete process.env.TURNSTILE_SECRET_KEY;
delete process.env.TURNSTILE_SITE_KEY;
delete process.env.RESEND_API_KEY;

const { getAuth } = await import("../src/server/auth");
const { getDb } = await import("../src/db");
const schema = await import("../src/db/schema");
const { contentHash } = await import("../src/server/crypto");
const bootstrap = await import("../src/app/api/workspace/bootstrap/route");
const changes = await import("../src/app/api/workspace/changes/route");
const legacy = await import("../src/app/api/workspace/route");
const questions = await import("../src/app/api/questions/route");
const decks = await import("../src/app/api/decks/route");
const catalog = await import("../src/app/api/catalog/route");
const search = await import("../src/app/api/workspace/search/route");
const chat = await import("../src/app/api/chat/route");
const exporter = await import("../src/app/api/export/route");
const restore = await import("../src/app/api/backup/restore/route");
const conceptsApi = await import("../src/app/api/concepts/route");
const previewImport = await import("../src/app/api/import/preview/route");
const commitImport = await import("../src/app/api/import/commit/route");
const db = await getDb();
const statements: string[] = [];
const statementParams: unknown[][] = [];
const logger = {
  logQuery(query: string, params: unknown[]) {
    statements.push(query);
    statementParams.push(params);
  },
};
const session = (
  db as unknown as {
    session: { logger: typeof logger; options: { logger: typeof logger } };
  }
).session;
session.logger = logger;
session.options.logger = logger;
after(async () => {
  const client = db.$client as unknown as {
    close?: () => Promise<void>;
    end?: () => Promise<void>;
  };
  if (client.close) await client.close();
  else await client.end?.();
});

type Account = { id: string; cookie: string };
const origin = "http://localhost:3000";
let fixtureIp = 0;
function request(
  path: string,
  account?: Account,
  data?: unknown,
  headers?: Record<string, string>,
) {
  return new Request(origin + path, {
    method: data === undefined ? "GET" : "POST",
    headers: {
      Origin: origin,
      ...(account
        ? { cookie: account.cookie, "X-Workspace-User": account.id }
        : {}),
      ...(data === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
}
async function account(): Promise<Account> {
  const auth = await getAuth();
  const res = await auth.handler(
    request(
      "/api/auth/sign-up/email",
      undefined,
      {
        email: randomUUID() + "@workspace.test",
        password: "Strong!" + randomUUID(),
        name: "Fixture",
      },
      { "X-Real-IP": `192.0.${++fixtureIp}.17` },
    ),
  );
  assert.equal(res.status, 200, await res.clone().text());
  return {
    id: (await res.json()).user.id,
    cookie: res.headers
      .getSetCookie()
      .map((part) => part.split(";")[0])
      .join("; "),
  };
}
async function snapshot(owner: Account, query = "") {
  const res = await bootstrap.GET(
    request("/api/workspace/bootstrap" + query, owner),
  );
  assert.equal(res.status, 200, await res.clone().text());
  return res.json() as Promise<{ cursor: string; workspace: Workspace }>;
}

const syncHeaders = { "X-Workspace-Sync": "2" };

test("short questions keep first views and later library windows bounded without changing aggregates", async (t) => {
  const owner = await account();
  await snapshot(owner);
  const answer = "Common command explanation. ".repeat(9).slice(0, 240);
  const ids = Array.from({ length: 2_000 }, () => randomUUID());
  for (let offset = 0; offset < ids.length; offset += 100) {
    await db.insert(schema.questions).values(
      ids.slice(offset, offset + 100).map((id, i) => ({
        id,
        ownerId: owner.id,
        title: `Fixture ${offset + i}`,
        answer,
        contentHash: `fixture-${offset + i}`,
      })),
    );
  }
  await db.insert(schema.studyCards).values(
    ids.slice(0, 80).map((questionId) => ({
      userId: owner.id,
      questionId,
      favorite: true,
    })),
  );
  const fullResponse = await legacy.GET(
    request("/api/workspace?history=summary", owner),
  );
  const oldBytes = Buffer.byteLength(await fullResponse.text());
  const home = await snapshot(owner, "?view=today");
  const first = await snapshot(owner, "?view=library");
  const favorites = await snapshot(owner, "?view=library&quick=favorites");
  const expanded = await snapshot(owner, "?view=library&limit=80");
  for (const [label, view] of [
    ["home", home],
    ["library", first],
    ["favorites", favorites],
  ] as const) {
    const bytes = Buffer.byteLength(JSON.stringify(view));
    assert.ok(
      bytes < oldBytes / 10,
      `${label} had ${bytes} bytes of ${oldBytes}`,
    );
    assert.equal(view.workspace.stats.total, 2_000);
    t.diagnostic(`${label} ${bytes} bytes; legacy ${oldBytes} bytes`);
  }
  assert.equal(home.workspace.preview?.kind, "today");
  assert.equal(first.workspace.questions.length, 40);
  assert.ok(first.workspace.preview?.kind === "library");
  assert.equal(first.workspace.preview.library.total, 2_000);
  assert.equal(favorites.workspace.questions.length, 40);
  assert.ok(
    favorites.workspace.questions.every((question) => question.favorite),
  );
  assert.ok(favorites.workspace.preview?.kind === "library");
  assert.equal(favorites.workspace.preview.library.total, 80);
  assert.equal(expanded.workspace.questions.length, 80);
  assert.deepEqual(
    expanded.workspace.questions.slice(0, 40),
    first.workspace.questions,
  );

  const id = first.workspace.questions[0].id;
  const note = await questions.POST(
    request(
      "/api/questions",
      owner,
      { action: "note", id, note: "Scoped note", expectedVersion: 0 },
      syncHeaders,
    ),
  );
  assert.equal(note.status, 200, await note.clone().text());
  statements.length = 0;
  const noteDelta = await changes.GET(
    request("/api/workspace/changes?view=library", owner, undefined, {
      "X-Workspace-Cursor": first.cursor,
    }),
  );
  const patch = (await noteDelta.json()) as WorkspaceSyncResponse;
  assert.ok(!("workspace" in patch));
  assert.equal(patch.cards?.find((card) => card.id === id)?.noteVersion, 1);
  assert.ok(
    !statements.some((statement) => statement.includes('from "questions"')),
  );

  await db
    .insert(schema.studyCards)
    .values(
      ids
        .slice(100, 610)
        .map((questionId) => ({ userId: owner.id, questionId })),
    );
  const overflow = await changes.GET(
    request("/api/workspace/changes?view=library", owner, undefined, {
      "X-Workspace-Cursor": patch.cursor,
    }),
  );
  const refreshed = (await overflow.json()) as WorkspaceSyncResponse;
  assert.ok("workspace" in refreshed);
  assert.equal(refreshed.workspace.preview?.kind, "library");
  assert.equal(refreshed.workspace.questions.length, 40);
});

test("favorite previews update immediately and do not double-count the server acknowledgment", async () => {
  const owner = await account();
  const id = randomUUID();
  await db.insert(schema.questions).values({
    id,
    ownerId: owner.id,
    title: "Favorite fixture",
    answer: "Answer",
    contentHash: "favorite-fixture",
  });
  await db.insert(schema.studyCards).values({
    userId: owner.id,
    questionId: id,
    favorite: true,
  });
  const { workspace } = await snapshot(owner, "?view=library&quick=favorites");
  const latestIntent = new Map([[id, false]]);
  const optimistic = applyWorkspaceFavorites(workspace, latestIntent);
  assert.ok(workspace.preview?.kind === "library");
  assert.equal(workspace.preview.library.favorites, 1);
  assert.equal(workspace.questions[0].favorite, true);
  assert.ok(optimistic.preview?.kind === "library");
  assert.equal(optimistic.preview.library.favorites, 0);
  assert.equal(optimistic.preview.library.total, 0);
  assert.equal(optimistic.questions[0].favorite, false);
  assert.equal(applyWorkspaceFavorites(workspace, new Map()), workspace);

  const confirmed = applyLocalWorkspacePatch(
    workspace,
    "/api/questions",
    { action: "favorite", id, favorite: false },
    { favorite: false },
  );
  assert.deepEqual(confirmed, optimistic);
  assert.ok(confirmed);
  assert.equal(applyWorkspaceFavorites(confirmed, latestIntent), confirmed);
});

test("legacy question IDs open and a late detail cannot clobber an observed newer note or stale validation", async () => {
  const owner = await account();
  const id = ` restored-question-${randomUUID()} `;
  const encodedId = encodeURIComponent(id);
  assert.equal(
    parseRouteFromSearch(`?view=question&id=${encodedId}`).questionId,
    id,
  );
  const title = "Legacy title";
  const answer = "Unchanged original Markdown.";
  const restored = await restore.POST(
    request(
      "/api/backup/restore",
      owner,
      {
        format: "shiyi-backup",
        version: 1,
        questions: [{ id, title, answer }],
      },
      syncHeaders,
    ),
  );
  assert.equal(restored.status, 200, await restored.clone().text());
  await db
    .update(schema.questions)
    .set({
      validation: {
        checkedAt: "2026-01-01T00:00:00Z",
        sourcePath: "fixture.md",
        sourceSha256: "a".repeat(64),
        reviewedHash: contentHash(title, answer),
        summary: "Fixture",
        findings: [],
      },
    })
    .where(eq(schema.questions.id, id));
  const deepLink = await snapshot(
    owner,
    "?view=question&questionId=" + encodedId,
  );
  assert.equal(deepLink.workspace.questions[0].answer, answer);
  assert.equal(deepLink.workspace.questions[0].validation?.current, true);
  const readDetail = async () => {
    const response = await questions.GET(
      request("/api/questions?id=" + encodedId, owner),
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  const write = async (input: unknown) => {
    const response = await questions.POST(
      request("/api/questions", owner, input, syncHeaders),
    );
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const readChanges = async (cursor: string) => {
    const response = await changes.GET(
      request("/api/workspace/changes", owner, undefined, {
        "X-Workspace-Cursor": cursor,
      }),
    );
    assert.equal(response.status, 200);
    return response.json() as Promise<WorkspaceSyncResponse>;
  };
  const edit = {
    action: "edit",
    id,
    title: "Changed without rechecking",
    expectedRevision: 1,
    tags: [],
  };
  const base = await snapshot(owner);
  const hydrated = {
    ...base.workspace,
    questions: deepLink.workspace.questions,
  };
  const ack = await write(edit);
  const local = applyLocalWorkspacePatch(hydrated, "/api/questions", edit, ack);
  assert.ok(local);
  const afterEdit = applyWorkspaceChanges(
    local,
    await readChanges(base.cursor),
  );
  assert.equal(afterEdit.questions[0].validation?.current, false);
  assert.equal((await readDetail()).validation.current, false);

  const writeNote = (note: string, expectedVersion: number) =>
    write({ action: "note", id, note, expectedVersion });
  await writeNote("one", 0);
  const beforeRace = await snapshot(owner);
  const displayed = await readDetail();
  const firstView = {
    ...beforeRace.workspace,
    questions: beforeRace.workspace.questions.map((question) => ({
      ...question,
      ...displayed,
      detailLoaded: true,
    })),
  };
  await writeNote("two", 1);
  const second = await readChanges(beforeRace.cursor);
  const outstanding = applyWorkspaceChanges(firstView, second);
  const delayed = await readDetail();
  await writeNote("three", 2);
  const third = await readChanges(second.cursor);
  const current = applyWorkspaceChanges(outstanding, third).questions[0];
  assert.equal(current.note, "one");
  assert.equal(current.noteVersion, 1);
  assert.equal(current.detailTarget?.noteVersion, 3);
  assert.equal(detailCoversWorkspaceState(current, delayed), false);
  assert.equal(detailCoversWorkspaceState(current, await readDetail()), true);
  const foreign = await account();
  assert.equal(
    (await questions.GET(request("/api/questions?id=" + encodedId, foreign)))
      .status,
    404,
  );
});

test("search reads only the fields each mode needs and chat summary preserves full-history labels", async () => {
  const owner = await account();
  await snapshot(owner);
  const id = randomUUID();
  const answer =
    "\uFEFF---\r\naliases: [Legacy alias]\r\n---\r\n" +
    "a😀".repeat(1_200) +
    " tailmarker";
  await db.insert(schema.questions).values({
    id,
    ownerId: owner.id,
    title: "Search fixture",
    answer,
    contentHash: "search-fixture",
  });
  await db.insert(schema.concepts).values({
    id: randomUUID(),
    userId: owner.id,
    term: "Scope fixture",
    normalizedKey: "scope fixture",
    definition: "Searchable concept definition.",
  });
  statements.length = 0;
  const onlyConcepts = await search.GET(
    request("/api/workspace/search?filter=concept&q=scope", owner),
  );
  assert.equal(onlyConcepts.status, 200);
  assert.equal((await onlyConcepts.json()).results.length, 1);
  assert.ok(
    !statements.some((statement) =>
      /from "(?:questions|study_cards|deck_releases)"/.test(statement),
    ),
  );
  const link = await search.GET(
    request("/api/workspace/search?mode=link&q=Legacy%20alias", owner),
  );
  assert.deepEqual((await link.json()).ids, [id]);
  const limited = await search.GET(
    request("/api/workspace/search?mode=library&q=tailmarker", owner),
  );
  assert.deepEqual((await limited.json()).ids, []);
  const fullText = await search.GET(
    request("/api/workspace/search?q=tailmarker", owner),
  );
  assert.equal((await fullText.json()).results[0].id, id);

  const variants = [
    { quote: "", attempt: "", answerSnapshot: "long snapshot ".repeat(7_000) },
    { quote: "😀".repeat(44), attempt: "", answerSnapshot: "😀".repeat(50) },
    { quote: "tiny\r\nquote", attempt: "", answerSnapshot: answer },
    { quote: "a💡".repeat(37), attempt: "My attempt", answerSnapshot: answer },
    { quote: answer, attempt: "", answerSnapshot: "" },
  ];
  const threads = variants.map((variant) => ({
    ...variant,
    id: randomUUID(),
    userId: owner.id,
    questionId: id,
    scope: "question" as const,
  }));
  await db.insert(schema.conversations).values(threads);
  await db.insert(schema.messages).values(
    threads.map(({ id: conversationId }, i) => ({
      id: randomUUID(),
      conversationId,
      role: "user",
      content: i === 3 ? "  " : "Summary　label " + "😀 ".repeat(30),
    })),
  );
  const chatPath = "/api/chat?scope=question&questionId=" + id;
  const full = await (await chat.GET(request(chatPath, owner))).json();
  const summaries = await (
    await chat.GET(request(chatPath + "&view=summary", owner))
  ).json();
  assert.equal(summaries.length, full.length);
  for (const row of summaries) {
    assert.equal(row.answerSnapshot, "");
    assert.deepEqual(row.messages, []);
    const original = full.find(
      (thread: { id: string }) => thread.id === row.id,
    );
    assert.equal(
      row.historyLabel,
      formatThreadLabel(original, "question", answer),
    );
  }
});

test("promoting 100 annotations uses one concept insert and one card update with confirmed versions", async (t) => {
  const owner = await account();
  await snapshot(owner);
  const inputs = Array.from({ length: 100 }, () => ({
    questionId: randomUUID(),
    annotationId: randomUUID(),
  }));
  await db.insert(schema.questions).values(
    inputs.map(({ questionId }, i) => ({
      id: questionId,
      ownerId: owner.id,
      title: `Batch question ${i}`,
      answer: "Fixture",
      contentHash: `hash-${i}`,
    })),
  );
  const now = new Date().toISOString();
  await db.insert(schema.studyCards).values(
    inputs.map(({ questionId, annotationId }, i) => ({
      userId: owner.id,
      questionId,
      annotations: [
        {
          id: annotationId,
          quote: `Concept ${i}`,
          comment: "Definition",
          color: "accent" as const,
          createdAt: now,
          updatedAt: now,
        },
      ],
    })),
  );
  statements.length = 0;
  const response = await conceptsApi.POST(
    request(
      "/api/concepts",
      owner,
      { action: "importFromAnnotations", items: inputs },
      syncHeaders,
    ),
  );
  assert.equal(response.status, 200, await response.clone().text());
  const result = await response.json();
  assert.equal(result.created, 100);
  assert.equal(result.linked, 100);
  assert.ok(
    result.updatedCards.every((row: { version: number }) => row.version === 1),
  );
  assert.equal(
    statements.filter((statement) => /^insert into "concepts"/.test(statement))
      .length,
    1,
  );
  assert.equal(
    statements.filter((statement) => /^\s*update "study_cards"/.test(statement))
      .length,
    1,
  );
  t.diagnostic(
    `${statements.length} total application statements for 100 annotations`,
  );
});

test("compact bootstrap, single-statement writes, private details, incremental sync and legacy ETag", async (t) => {
  const owner = await account();
  const { workspace: fresh } = await snapshot(owner);
  const deckId = fresh.decks[0].id;
  const answer =
    "Searchable answer with a unique testing marker.\r\n" +
    "正文".repeat(1_010);
  const ids: string[] = [];
  for (let base = 0; base < 2_000; base += 100) {
    const rows = Array.from({ length: 100 }, (_, index) => {
      const id = randomUUID();
      const title = "Benchmark " + (base + index);
      ids.push(id);
      return {
        id,
        deckId,
        ownerId: owner.id,
        title,
        answer,
        contentHash: contentHash(title, answer),
      };
    });
    await db.insert(schema.questions).values(rows);
    await db.insert(schema.studyCards).values(
      rows.map(({ id }, i) => ({
        userId: owner.id,
        questionId: id,
        note: "a".repeat(1024),
        ...(i % 2 === 0
          ? {
              fsrs: {
                due: "2024-01-01T00:00:00Z",
                stability: 2,
                reps: 3,
                state: 2,
              },
            }
          : {}),
      })),
    );
  }
  const id = ids[0];
  const boot = await bootstrap.GET(request("/api/workspace/bootstrap", owner));
  const brief = await boot.text();
  const { cursor, workspace } = JSON.parse(brief) as {
    cursor: string;
    workspace: Workspace;
  };
  const old = await legacy.GET(
    request("/api/workspace?history=summary", owner),
  );
  const full = await old.text();
  t.diagnostic(
    `${Buffer.byteLength(brief)} compact bytes; ${Buffer.byteLength(full)} legacy bytes`,
  );
  assert.equal(workspace.questions.length, 2_000);
  assert.ok(
    Buffer.byteLength(brief) <= Buffer.byteLength(full) * 0.1,
    `compact ${Buffer.byteLength(brief)}, legacy ${Buffer.byteLength(full)}`,
  );
  assert.ok(
    workspace.questions.every(
      (question) =>
        question.hasAnswer && question.answer === "" && question.note === "",
    ),
  );
  assert.equal(workspace.stats.new, 1_000);
  const deep = await snapshot(owner, "?questionId=" + id);
  assert.equal(
    deep.workspace.questions.find((question) => question.id === id)?.answer,
    answer,
  );
  assert.equal(
    deep.workspace.questions.filter((question) => question.answer).length,
    1,
  );

  statements.length = 0;
  const favorite = await questions.POST(
    request(
      "/api/questions",
      owner,
      {
        action: "favorite",
        id,
        favorite: true,
      },
      { "X-Workspace-Sync": "2" },
    ),
  );
  assert.equal(favorite.status, 200, await favorite.clone().text());
  assert.equal(
    statements.filter((sql) => !sql.includes('"sessions"')).length,
    1,
  );
  statements.length = 0;
  const note = await questions.POST(
    request(
      "/api/questions",
      owner,
      {
        action: "note",
        id,
        note: "new note",
        expectedVersion: 0,
      },
      { "X-Workspace-Sync": "2" },
    ),
  );
  assert.equal(note.status, 200, await note.clone().text());
  assert.equal(
    statements.filter((sql) => !sql.includes('"sessions"')).length,
    1,
  );
  assert.equal((await note.json()).version, 1);
  const conflicts = await Promise.all(
    [1, 2].map((n) =>
      questions.POST(
        request(
          "/api/questions",
          owner,
          {
            action: "note",
            id,
            note: "concurrent " + n,
            expectedVersion: 1,
          },
          { "X-Workspace-Sync": "2" },
        ),
      ),
    ),
  );
  assert.deepEqual(conflicts.map((result) => result.status).sort(), [200, 409]);
  const deltaResponse = await changes.GET(
    request("/api/workspace/changes", owner, undefined, {
      "X-Workspace-Cursor": cursor,
    }),
  );
  const delta = (await deltaResponse.json()) as WorkspaceSyncResponse;
  assert.ok(!("workspace" in delta));
  assert.equal(delta.cards?.length, 1);
  assert.equal(delta.cards?.[0].favorite, true);
  assert.equal(delta.cards?.[0].noteVersion, 2);
  const noChange = await changes.GET(
    request("/api/workspace/changes", owner, undefined, {
      "X-Workspace-Cursor": delta.cursor,
    }),
  );
  const unchanged = (await noChange.json()) as WorkspaceSyncResponse;
  assert.deepEqual(Object.keys(unchanged), ["cursor"]);
  const afterDelta = applyWorkspaceChanges(workspace, delta);
  assert.equal(applyWorkspaceChanges(afterDelta, unchanged), afterDelta);
  const changedOld = await legacy.GET(
    request("/api/workspace?history=summary", owner, undefined, {
      "If-None-Match": old.headers.get("etag")!,
    }),
  );
  assert.equal(changedOld.status, 200);
  const detail = await questions.GET(request("/api/questions?id=" + id, owner));
  assert.equal((await detail.json()).answer, answer);
  const foreign = await account();
  assert.equal(
    (await questions.GET(request("/api/questions?id=" + id, foreign))).status,
    404,
  );
  const matches = await search.GET(
    request("/api/workspace/search?q=unique%20testing%20marker", owner),
  );
  assert.equal((await matches.json()).results.length, 2_000);
});

test("release consumers read summaries or reuse the exact snapshot, and chat loads one thread", async () => {
  const owner = await account();
  const reader = await account();
  const { workspace } = await snapshot(owner);
  const deckId = workspace.decks[0].id;
  const answer =
    "\uFEFF---\r\ntags: [catalog-tag]\r\n---\r\nThis answer is only in the release.";
  const id = randomUUID();
  await db.insert(schema.questions).values({
    id,
    deckId,
    answer,
    sourceText: answer,
    ownerId: owner.id,
    title: "Published",
    contentHash: contentHash("Published", answer),
  });
  for (const expectedVersion of [0, 1]) {
    statements.length = 0;
    const publish = await decks.POST(
      request(
        "/api/decks",
        owner,
        {
          action: "publish",
          deckId,
          expectedVersion,
          visibility: "public",
        },
        { "X-Workspace-Sync": "2" },
      ),
    );
    assert.equal(publish.status, 200, await publish.clone().text());
    assert.ok(
      statements.some((sql) => sql.includes('from "publication_question_ids"')),
    );
    assert.ok(
      !statements.some(
        (sql) =>
          sql.startsWith("select") && sql.includes('from "deck_releases"'),
      ),
    );
  }
  statements.length = 0;
  const catalogResponse = await catalog.GET(
    request("/api/catalog?mode=rich", reader),
  );
  assert.equal(catalogResponse.status, 200);
  assert.ok(
    !statements.some((sql) => sql.includes('"deck_releases"."questions"')),
  );
  assert.ok(
    (await catalogResponse.json()).decks
      .find((d: { id: string }) => d.id === deckId)
      .tags.includes("catalog-tag"),
  );
  const preview = await catalog.GET(
    request("/api/catalog?preview=1&id=" + deckId, reader),
  );
  assert.equal((await preview.json()).sampleQuestions[0].hasAnswer, true);
  const aliases = await db
    .select()
    .from(schema.publicationQuestionIds)
    .where(eq(schema.publicationQuestionIds.deckId, deckId));
  assert.deepEqual(
    aliases.map((row) => row.questionId),
    [id],
  );

  const subscribed = await decks.POST(
    request(
      "/api/decks",
      reader,
      {
        action: "subscribe",
        deckId,
      },
      { "X-Workspace-Sync": "2" },
    ),
  );
  assert.equal(subscribed.status, 200, await subscribed.clone().text());
  const pinnedDetail = await questions.GET(
    request("/api/questions?id=" + id, reader),
  );
  assert.equal(pinnedDetail.status, 200);
  assert.equal((await pinnedDetail.json()).answer, answer);
  const subscriberNote = "\uFEFFSubscriber's own note\r\n";
  for (const action of [
    { action: "favorite", id, favorite: true },
    { action: "note", id, note: subscriberNote, expectedVersion: 0 },
  ]) {
    statements.length = 0;
    const saved = await questions.POST(
      request("/api/questions", reader, action, {
        "X-Workspace-Sync": "2",
      }),
    );
    assert.equal(saved.status, 200, await saved.clone().text());
    const writes = statements.filter((sql) =>
      sql.includes('insert into "study_cards"'),
    );
    assert.equal(writes.length, 1);
    assert.match(writes[0], /r\.question_summaries @>/);
  }
  const personalDetail = await questions.GET(
    request("/api/questions?id=" + id, reader),
  );
  assert.equal((await personalDetail.json()).note, subscriberNote);

  const ownerCursor = (await snapshot(owner)).cursor;
  const create = await questions.POST(
    request(
      "/api/questions",
      owner,
      {
        action: "create",
        title: "Unpublished root question",
        answer: "Root answer",
        deckId: null,
      },
      { "X-Workspace-Sync": "2" },
    ),
  );
  assert.equal(create.status, 200, await create.clone().text());
  const delta = await changes.GET(
    request("/api/workspace/changes", owner, undefined, {
      "X-Workspace-Cursor": ownerCursor,
    }),
  );
  const patch = (await delta.json()) as WorkspaceSyncResponse;
  assert.ok(!("workspace" in patch));
  assert.equal(patch.questions?.[0].title, "Unpublished root question");

  const move = await questions.POST(
    request(
      "/api/questions",
      owner,
      {
        action: "move",
        id,
        deckId: null,
      },
      { "X-Workspace-Sync": "2" },
    ),
  );
  assert.equal(move.status, 200, await move.clone().text());
  const afterMove = await changes.GET(
    request("/api/workspace/changes", owner, undefined, {
      "X-Workspace-Cursor": patch.cursor,
    }),
  );
  const moved = (await afterMove.json()) as WorkspaceSyncResponse;
  assert.ok("workspace" in moved);
  assert.equal(
    moved.workspace.decks.find((deck) => deck.id === deckId)?.publishStatus,
    "changes",
  );

  statements.length = 0;
  const backupResponse = await exporter.GET(request("/api/export", owner));
  assert.equal(backupResponse.status, 200, await backupResponse.clone().text());
  const backup = await backupResponse.json();
  const backupQuestion = backup.questions.find(
    (q: { id: string }) => q.id === id,
  );
  assert.equal(backupQuestion.answer, answer);
  assert.equal(backupQuestion.sourceText, answer);
  assert.deepEqual(
    backup.releases
      .map((release: { version: number }) => release.version)
      .sort(),
    [1, 2],
  );
  assert.equal(
    statements.filter(
      (sql) =>
        sql.startsWith("select") &&
        sql.includes('from "deck_releases"') &&
        sql.includes('"questions"'),
    ).length,
    1,
  );

  const threadIds = [randomUUID(), randomUUID()];
  await db.insert(schema.conversations).values(
    threadIds.map((id) => ({
      id,
      userId: owner.id,
      scope: "workspace" as const,
    })),
  );
  await db.insert(schema.messages).values(
    threadIds.map((id) => ({
      id: randomUUID(),
      conversationId: id,
      role: "user",
      content: "Previous question",
    })),
  );
  const list = await chat.GET(
    request("/api/chat?scope=workspace&view=summary", owner),
  );
  assert.ok(
    (await list.json()).every(
      (thread: { messages: unknown[] }) => thread.messages.length === 0,
    ),
  );
  const selected = await chat.GET(
    request(
      "/api/chat?scope=workspace&view=thread&conversationId=" + threadIds[0],
      owner,
    ),
  );
  const threads = await selected.json();
  assert.equal(threads.length, 1);
  assert.equal(threads[0].messages[0].content, "Previous question");
  const blocked = await chat.GET(
    request(
      "/api/chat?scope=workspace&view=thread&conversationId=" + threadIds[0],
      reader,
    ),
  );
  assert.deepEqual(await blocked.json(), []);
});

test("a rejected nested release rolls back the batch and reports the failing folder", async (t) => {
  const owner = await account();
  await snapshot(owner);
  async function createFolder(title: string, parentId: string | null) {
    const response = await decks.POST(
      request(
        "/api/decks",
        owner,
        { action: "create", title, parentId },
        syncHeaders,
      ),
    );
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).id as string;
  }
  const blockedTitle = "Rejected release fixture";
  const parentId = await createFolder("Parent release fixture", null);
  const childId = await createFolder(blockedTitle, parentId);
  const answer = "A private test answer outside error diagnostics.";
  const question = await questions.POST(
    request(
      "/api/questions",
      owner,
      { action: "create", deckId: childId, title: "Fixture question", answer },
      syncHeaders,
    ),
  );
  assert.equal(question.status, 200, await question.clone().text());

  const publish = () =>
    decks.POST(
      request(
        "/api/decks",
        owner,
        {
          action: "batchPublish",
          items: [childId, parentId].map((deckId) => ({
            deckId,
            expectedVersion: 0,
          })),
        },
        syncHeaders,
      ),
    );
  const log = t.mock.method(console, "error", () => {});
  await db.execute(sql`alter table ${schema.releases} add constraint reject_fixture_release
    check (title <> 'Rejected release fixture')`);
  try {
    const response = await publish();
    assert.equal(response.status, 500);
    const result = await response.json();
    assert.equal(result.code, "BATCH_PUBLISH_FAILED");
    assert.ok(result.error.includes(blockedTitle));
    assert.match(result.details.reference, /^[0-9a-f]{8}$/);
    assert.ok(result.error.includes(result.details.reference));
    assert.ok(!result.error.includes(answer));
    assert.equal(log.mock.callCount(), 1);
    const [message, entry] = log.mock.calls[0].arguments as unknown[];
    assert.equal(message, "Batch publish failed");
    const { errorType, ...context } = entry as Record<string, unknown>;
    assert.equal(typeof errorType, "string");
    assert.deepEqual(context, {
      reference: result.details.reference,
      selected: 2,
      stage: "folder",
      sqlState: "23514",
    });
    assert.deepEqual(
      await db
        .select({ deckId: schema.releases.deckId })
        .from(schema.releases)
        .where(inArray(schema.releases.deckId, [parentId, childId])),
      [],
    );
  } finally {
    await db.execute(
      sql`alter table ${schema.releases} drop constraint reject_fixture_release`,
    );
  }
  const retry = await publish();
  assert.equal(retry.status, 200, await retry.clone().text());
  assert.deepEqual(
    (await retry.json()).results.map((item: { deckId: string }) => item.deckId),
    [parentId, childId],
  );
});

test("100 imported or moved items use one statement per batch, and time zone rebuild preserves exact totals", async () => {
  const owner = await account();
  const { workspace } = await snapshot(owner);
  const deckId = workspace.decks[0].id;
  const batchId = randomUUID();
  const raw = Array.from(
    { length: 100 },
    (_, index) =>
      `## 验收第 ${index} 题是什么？\n\n这是第 ${index} 个独立答案。`,
  ).join("\n\n");
  const draft = await previewImport.POST(
    request("/api/import/preview", owner, {
      batchId,
      deckId,
      raw,
      inputType: "qa",
      method: "rules",
    }),
  );
  assert.equal(draft.status, 200);
  const review = await draft.json();
  assert.equal(review.questions.length, 100);
  statements.length = 0;
  const imported = await commitImport.POST(
    request(
      "/api/import/commit",
      owner,
      {
        batchId,
        questions: review.questions,
      },
      { "X-Workspace-Sync": "2" },
    ),
  );
  assert.equal(imported.status, 200, await imported.clone().text());
  assert.equal(
    statements.filter((sql) => /insert into "questions"/i.test(sql)).length,
    1,
  );
  const { questionIds } = (await imported.json()) as { questionIds: string[] };
  const destination = randomUUID();
  await db
    .insert(schema.decks)
    .values({ id: destination, ownerId: owner.id, title: "Destination" });
  statements.length = 0;
  const moved = await questions.POST(
    request(
      "/api/questions",
      owner,
      {
        action: "batch",
        operation: "move",
        ids: questionIds,
        deckId: destination,
        duplicateStrategy: "keepBoth",
      },
      { "X-Workspace-Sync": "2" },
    ),
  );
  assert.equal(moved.status, 200, await moved.clone().text());
  assert.equal(
    statements.filter((sql) => /update "questions"/i.test(sql)).length,
    1,
  );
  const q = questionIds[0];
  const event = randomUUID();
  const at = new Date("2024-06-01T01:00:00.000Z");
  await db.transaction(async (tx) => {
    await tx
      .update(schema.preferences)
      .set({ timeZone: "America/Los_Angeles" })
      .where(eq(schema.preferences.userId, owner.id));
    await tx.insert(schema.reviewEvents).values({
      id: event,
      userId: owner.id,
      questionId: q,
      questionRevision: 1,
      rating: 3,
      after: { due: at.toISOString() },
      createdAt: at,
    });
  });
  assert.deepEqual((await snapshot(owner)).workspace.activity, [
    { date: "2024-05-31", count: 1 },
  ]);
  await db
    .update(schema.preferences)
    .set({ timeZone: "Asia/Shanghai" })
    .where(eq(schema.preferences.userId, owner.id));
  const reset = await snapshot(owner);
  assert.equal(reset.workspace.stats.totalReviews, 1);
  assert.deepEqual(reset.workspace.activity, [
    { date: "2024-06-01", count: 1 },
  ]);
});

test(
  "a PostgreSQL cursor picks up a transaction already in flight at bootstrap",
  { skip: !native },
  async () => {
    const owner = await account();
    const { workspace } = await snapshot(owner);
    const id = randomUUID();
    await db.insert(schema.questions).values({
      id,
      ownerId: owner.id,
      deckId: workspace.decks[0].id,
      title: "In flight",
      answer: "Answer",
      contentHash: contentHash("In flight", "Answer"),
    });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const saving = db.transaction(async (tx) => {
      await tx
        .insert(schema.studyCards)
        .values({ userId: owner.id, questionId: id, favorite: true });
      started.resolve();
      await finish.promise;
    });
    await Promise.race([started.promise, saving]);
    let before;
    try {
      before = await snapshot(owner);
      assert.equal(
        before.workspace.questions.find((question) => question.id === id)
          ?.favorite,
        false,
      );
    } finally {
      finish.resolve();
      await saving;
    }
    const response = await changes.GET(
      request("/api/workspace/changes", owner, undefined, {
        "X-Workspace-Cursor": before.cursor,
      }),
    );
    const result = (await response.json()) as WorkspaceSyncResponse;
    assert.ok(!("workspace" in result));
    assert.equal(result.cards?.[0].favorite, true);
  },
);

test("batchPublish with skipUnchanged reads answers only for changed folders", async () => {
  const owner = await account();
  await snapshot(owner);
  const deckA = randomUUID();
  const deckB = randomUUID();
  await db.insert(schema.decks).values([
    { id: deckA, ownerId: owner.id, title: "Changed Deck" },
    { id: deckB, ownerId: owner.id, title: "Unchanged Deck" },
  ]);
  const qA = randomUUID();
  const qB = randomUUID();
  await db.insert(schema.questions).values([
    {
      id: qA,
      ownerId: owner.id,
      deckId: deckA,
      title: "Question A",
      answer: "Answer A",
      contentHash: contentHash("Question A", "Answer A"),
    },
    {
      id: qB,
      ownerId: owner.id,
      deckId: deckB,
      title: "Question B",
      answer: "Answer B",
      contentHash: contentHash("Question B", "Answer B"),
    },
  ]);

  const init = await decks.POST(
    request(
      "/api/decks",
      owner,
      {
        action: "batchPublish",
        items: [
          { deckId: deckA, expectedVersion: 0 },
          { deckId: deckB, expectedVersion: 0 },
        ],
        defaultVisibility: "public",
      },
      syncHeaders,
    ),
  );
  assert.equal(init.status, 200, await init.clone().text());

  // All unchanged -> 0 answer queries, 0 release inserts.
  statements.length = 0;
  statementParams.length = 0;
  const noop = await decks.POST(
    request(
      "/api/decks",
      owner,
      {
        action: "batchPublish",
        items: [
          { deckId: deckA, expectedVersion: 1 },
          { deckId: deckB, expectedVersion: 1 },
        ],
        defaultVisibility: "public",
        skipUnchanged: true,
      },
      syncHeaders,
    ),
  );
  assert.equal(noop.status, 200);
  assert.equal((await noop.json()).publishedCount, 0);
  assert.equal(
    statements.filter(
      (sql) => sql.includes('from "questions"') && sql.includes('"answer"'),
    ).length,
    0,
  );
  assert.equal(
    statements.filter((sql) => sql.includes('insert into "deck_releases"'))
      .length,
    0,
  );

  // Modify only deckA -> answer read is scoped strictly to qA (never qB).
  await db
    .update(schema.questions)
    .set({ title: "Question A v2", revision: 2, updatedAt: new Date() })
    .where(eq(schema.questions.id, qA));
  statements.length = 0;
  statementParams.length = 0;
  const partial = await decks.POST(
    request(
      "/api/decks",
      owner,
      {
        action: "batchPublish",
        items: [
          { deckId: deckA, expectedVersion: 1 },
          { deckId: deckB, expectedVersion: 1 },
        ],
        defaultVisibility: "public",
        skipUnchanged: true,
      },
      syncHeaders,
    ),
  );
  assert.equal(partial.status, 200);
  const partialJson = await partial.json();
  assert.equal(partialJson.publishedCount, 1);
  assert.equal(partialJson.skippedCount, 1);
  const answerReads = statements
    .map((sql, i) => ({ sql, params: statementParams[i] }))
    .filter(
      ({ sql }) => sql.includes('from "questions"') && sql.includes('"answer"'),
    );
  assert.equal(answerReads.length, 1);
  assert.ok(answerReads[0].params.includes(qA));
  assert.ok(!answerReads[0].params.includes(qB));
});
