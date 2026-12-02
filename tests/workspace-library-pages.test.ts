import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type {
  LibraryPage,
  LibraryReadingPosition,
} from "../src/lib/library-pages";
import { positionInLoadedLibrary } from "../src/lib/library-pages";

Object.assign(process.env, {
  NODE_ENV: "test",
  LOCAL_DATABASE_PATH: ":memory:",
  BETTER_AUTH_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  KEY_ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
});
for (const name of [
  "DATABASE_URL",
  "PGHOST",
  "REDIS_URL",
  "TURNSTILE_SECRET_KEY",
  "TURNSTILE_SITE_KEY",
  "RESEND_API_KEY",
])
  delete process.env[name];

const { getDb } = await import("../src/db");
const { getAuth } = await import("../src/server/auth");
const { ensureWorkspace } = await import("../src/server/workspace");
const schema = await import("../src/db/schema");
const library = await import("../src/app/api/workspace/library/route");
const bootstrap = await import("../src/app/api/workspace/bootstrap/route");
const decks = await import("../src/app/api/decks/route");
const db = await getDb();

after(() => db.$client.close());

const recorded: { query: string; params: unknown[] }[] = [];
const logger = {
  logQuery: (query: string, params: unknown[]) => {
    recorded.push({ query, params });
  },
};
const session = (
  db as unknown as {
    session: { logger: typeof logger; options: { logger: typeof logger } };
  }
).session;
session.logger = logger;
session.options.logger = logger;

type Account = { id: string; cookie: string };
let address = 0;
function request(path: string, account?: Account, data?: unknown) {
  return new Request(process.env.BETTER_AUTH_URL + path, {
    method: data === undefined ? "GET" : "POST",
    headers: {
      Origin: process.env.BETTER_AUTH_URL!,
      "X-Real-IP": `192.0.2.${++address}`,
      ...(account
        ? { Cookie: account.cookie, "X-Workspace-User": account.id }
        : {}),
      ...(data === undefined
        ? {}
        : { "Content-Type": "application/json", "X-Workspace-Sync": "2" }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}

async function account(): Promise<Account> {
  const auth = await getAuth();
  const response = await auth.handler(
    request("/api/auth/sign-up/email", undefined, {
      email: randomUUID() + "@library.test",
      password: "Strong!" + randomUUID(),
      name: "Library fixture",
    }),
  );
  assert.equal(response.status, 200, await response.clone().text());
  const { user } = await response.json();
  await ensureWorkspace(user.id);
  return {
    id: user.id,
    cookie: response.headers
      .getSetCookie()
      .map((part) => part.split(";")[0])
      .join("; "),
  };
}

async function folder(
  owner: Account,
  title: string,
  parentId: string | null = null,
) {
  const id = randomUUID();
  await db
    .insert(schema.decks)
    .values({ id, ownerId: owner.id, parentId, title });
  return id;
}

async function questions(
  owner: Account,
  deckId: string,
  count: number,
  prefix: string,
) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: randomUUID(),
    ownerId: owner.id,
    deckId,
    title: `${prefix} ${i + 1}`,
    answer: `Private body ${prefix} number ${i + 1}`,
    contentHash: `${prefix}-${i}`,
    tags: [i % 2 ? "偶数" : "奇数"],
  }));
  for (let offset = 0; offset < rows.length; offset += 100) {
    await db.insert(schema.questions).values(rows.slice(offset, offset + 100));
  }
  return rows;
}

async function listing<T = LibraryPage>(
  owner: Account,
  params: Record<string, string>,
) {
  const response = await library.GET(
    request("/api/workspace/library?" + new URLSearchParams(params), owner),
  );
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<T>;
}

test("folder pages reuse scoped ordering and fetch only the next nonoverlapping rows", async () => {
  const owner = await account();
  const reader = await account();
  const target = await folder(owner, "Target");
  const child = await folder(owner, "Child", target);
  const outside = await folder(owner, "Outside");
  const wanted = await questions(owner, target, 85, "题");
  const [childQuestion] = await questions(owner, child, 1, "子目录");
  await questions(owner, outside, 2_000, "Outside");
  await db.insert(schema.studyCards).values({
    userId: owner.id,
    questionId: childQuestion.id,
    favorite: true,
    note: "Uncommon Note Marker",
    fsrs: { due: "2025-01-01T00:00:00Z", state: 2 },
  });

  recorded.length = 0;
  const first = await listing(owner, { folder: target });
  assert.deepEqual(
    first.rows.map(({ id }) => id),
    wanted.slice(0, 40).map(({ id }) => id),
  );
  assert.equal(first.total, wanted.length);
  assert.deepEqual(first.practice, { active: 86, due: 1, new: 85 });
  assert(
    first.rows.every(
      ({ answer, note, detailLoaded }) =>
        !answer && !note && detailLoaded === false,
    ),
  );
  const orderQuery = recorded.find(({ query }) =>
    query.includes('from "questions" left join "study_cards"'),
  );
  assert(orderQuery);
  assert(orderQuery.params.includes(target));
  assert(orderQuery.params.includes(child));
  assert(!orderQuery.params.includes(outside));
  assert(!recorded.some(({ query }) => query.includes('"questions"."answer"')));

  recorded.length = 0;
  const second = await listing(owner, {
    folder: target,
    listing: first.listing,
    after: first.next!,
  });
  const third = await listing(owner, {
    folder: target,
    listing: second.listing,
    after: second.next!,
  });
  assert.equal(second.listing, first.listing);
  assert.equal(third.next, null);
  assert.deepEqual(
    [...first.rows, ...second.rows, ...third.rows].map(({ id }) => id),
    wanted.map(({ id }) => id),
  );
  const scope = {
    query: {
      folderId: target,
      groupId: null,
      quick: null,
      search: "",
      tag: null,
      global: false,
      sort: "name" as const,
    },
    listing: first.listing,
    loaded: { rows: first.rows, total: first.total },
  };
  assert.equal(
    positionInLoadedLibrary(scope, wanted[38].id)?.next?.id,
    wanted[39].id,
  );
  assert.equal(positionInLoadedLibrary(scope, wanted[39].id), undefined);
  assert(
    !recorded.some(({ query }) =>
      query.includes('from "questions" left join "study_cards"'),
    ),
  );

  const position = await listing<LibraryReadingPosition>(owner, {
    folder: target,
    listing: first.listing,
    around: wanted[39].id,
  });
  assert.equal(position.index, 39);
  assert.equal(position.next?.id, wanted[40].id);
  const outline = await listing<{ rows: { id: string; answer?: string }[] }>(
    owner,
    { folder: target, listing: first.listing, outline: "1" },
  );
  assert.deepEqual(
    outline.rows.map(({ id }) => id),
    wanted.map(({ id }) => id),
  );
  assert(outline.rows.every(({ answer }) => answer === undefined));

  const matches = await listing(owner, {
    folder: target,
    q: "uncommon marker",
  });
  assert.deepEqual(
    matches.rows.map(({ id }) => id),
    [childQuestion.id],
  );
  const tags = await listing(owner, { folder: target, tag: "偶数" });
  assert(tags.rows.every(({ tags }) => tags.includes("偶数")));
  assert.equal(tags.total, 42);

  assert.equal(
    (
      await library.GET(
        request(`/api/workspace/library?folder=${target}`, reader),
      )
    ).status,
    404,
  );
  const replay = await library.GET(
    request(
      `/api/workspace/library?folder=${target}&listing=${first.listing}&after=${first.next}`,
      reader,
    ),
  );
  assert.equal(replay.status, 409);
  await db
    .update(schema.questions)
    .set({ archived: true })
    .where(eq(schema.questions.id, wanted[42].id));
  const oldPage = await library.GET(
    request(
      `/api/workspace/library?folder=${target}&listing=${first.listing}&after=${first.next}`,
      owner,
    ),
  );
  assert.equal(oldPage.status, 409);
  assert.equal((await oldPage.json()).code, "LIBRARY_PAGE_CHANGED");
  assert.equal((await listing(owner, { folder: target })).total, 84);
});

test("subscription pages use the pinned version and the reader's private state", async () => {
  const publisher = await account();
  const subscriber = await account();
  const target = await folder(publisher, "Published folder");
  const nested = await folder(publisher, "Published group", target);
  const [old] = await questions(publisher, nested, 1, "Pinned title");
  const publish = async (expectedVersion: number) => {
    const response = await decks.POST(
      request("/api/decks", publisher, {
        action: "publish",
        deckId: target,
        expectedVersion,
        visibility: "public",
      }),
    );
    assert.equal(response.status, 200, await response.clone().text());
  };
  await publish(0);
  const subscribe = await decks.POST(
    request("/api/decks", subscriber, { action: "subscribe", deckId: target }),
  );
  assert.equal(subscribe.status, 200, await subscribe.clone().text());
  await db.insert(schema.studyCards).values([
    {
      userId: subscriber.id,
      questionId: old.id,
      note: "Subscriber-only tagword",
      favorite: true,
    },
    {
      userId: publisher.id,
      questionId: old.id,
      note: "Publisher-only secret marker",
    },
  ]);
  await db
    .update(schema.questions)
    .set({ title: "Second version" })
    .where(eq(schema.questions.id, old.id));
  await publish(1);

  const root = await listing(subscriber, { folder: target });
  assert.deepEqual(root.rows, []);
  assert.deepEqual(root.groupDirectCounts, [[nested, 1]]);
  const group = await listing(subscriber, { folder: target, group: nested });
  assert.equal(group.rows[0]?.title, old.title);
  assert.equal(group.rows[0]?.releaseVersion, 1);
  assert.equal(group.rows[0]?.favorite, true);
  assert.equal(group.rows[0]?.answer, "");
  assert.equal(group.rows[0]?.note, "");
  assert.equal(
    (
      await listing(subscriber, {
        folder: target,
        q: "subscriber-only tagword",
      })
    ).total,
    1,
  );
  assert.equal(
    (
      await listing(subscriber, {
        folder: target,
        q: "publisher-only secret marker",
      })
    ).total,
    0,
  );

  const unsubscribe = await decks.POST(
    request("/api/decks", subscriber, {
      action: "unsubscribe",
      deckId: target,
    }),
  );
  assert.equal(unsubscribe.status, 200, await unsubscribe.clone().text());
  const oldList = await library.GET(
    request(
      `/api/workspace/library?folder=${target}&group=${nested}&listing=${group.listing}&outline=1`,
      subscriber,
    ),
  );
  assert.equal(oldList.status, 404);
});

test("library search narrows candidates in SQL without truncating long answers/notes and paginates results", async () => {
  const publisher = await account();
  const reader = await account();
  const ownedFolder = await folder(reader, "算法笔记");
  const pubFolder = await folder(publisher, "公开专栏");
  const ownedTailQId = randomUUID();
  const ownedNoteTailQId = randomUUID();
  const pinnedTailQId = randomUUID();
  const padding = "背景铺垫。".repeat(400); // > 2000 chars
  const notePadding = "普通记录。".repeat(120); // > 600 chars
  await db.insert(schema.questions).values([
    {
      id: ownedTailQId,
      ownerId: reader.id,
      deckId: ownedFolder,
      title: "平衡树专题",
      answer: padding + "关键考点：红黑树（插入）旋转修复",
      contentHash: "owned-tail-1",
    },
    {
      id: ownedNoteTailQId,
      ownerId: reader.id,
      deckId: ownedFolder,
      title: "随记题目",
      answer: "简短答案",
      contentHash: "owned-note-tail-1",
    },
  ]);
  await db.insert(schema.studyCards).values({
    userId: reader.id,
    questionId: ownedNoteTailQId,
    note: notePadding + "深层笔记暗号：跳表层高概率",
  });
  await questions(reader, ownedFolder, 55, "高频检索题");

  await db.insert(schema.questions).values({
    id: pinnedTailQId,
    ownerId: publisher.id,
    deckId: pubFolder,
    title: "订阅长文题",
    answer: padding + "订阅深处词条：并发写偏斜",
    contentHash: "pinned-tail-1",
  });
  assert.equal(
    (
      await decks.POST(
        request("/api/decks", publisher, {
          action: "publish",
          deckId: pubFolder,
          expectedVersion: 0,
          visibility: "public",
        }),
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await decks.POST(
        request("/api/decks", reader, {
          action: "subscribe",
          deckId: pubFolder,
        }),
      )
    ).status,
    200,
  );
  await db.insert(schema.studyCards).values({
    userId: reader.id,
    questionId: pinnedTailQId,
    note: notePadding + "订阅者长笔记：读写分离延迟",
  });

  recorded.length = 0;
  const punctHit = await listing(reader, { q: "红黑树（插入）", global: "1" });
  assert.deepEqual(
    punctHit.rows.map(({ id }) => id),
    [ownedTailQId],
  );
  assert.ok(
    recorded.some(({ query }) => query.includes("strpos(")),
    "Chinese search with CJK punctuation should narrow candidates in SQL via strpos",
  );

  const noteHit = await listing(reader, { q: "跳表层高概率", global: "1" });
  assert.deepEqual(
    noteHit.rows.map(({ id }) => id),
    [ownedNoteTailQId],
  );

  const pinnedAnswerHit = await listing(reader, {
    folder: pubFolder,
    q: "并发写偏斜",
  });
  assert.deepEqual(
    pinnedAnswerHit.rows.map(({ id }) => id),
    [pinnedTailQId],
  );

  const pinnedNoteHit = await listing(reader, {
    q: "读写分离延迟",
    global: "1",
  });
  assert.deepEqual(
    pinnedNoteHit.rows.map(({ id }) => id),
    [pinnedTailQId],
  );

  const searchPage1 = await listing(reader, {
    folder: ownedFolder,
    q: "高频检索题",
  });
  assert.equal(searchPage1.total, 55);
  assert.equal(searchPage1.rows.length, 40);
  assert.ok(searchPage1.next);
  const searchPage2 = await listing(reader, {
    folder: ownedFolder,
    q: "高频检索题",
    listing: searchPage1.listing,
    after: searchPage1.next!,
  });
  assert.equal(searchPage2.rows.length, 15);
  assert.equal(searchPage2.next, null);
  assert.equal(
    new Set([...searchPage1.rows, ...searchPage2.rows].map(({ id }) => id))
      .size,
    55,
  );
});

test("library shell bootstrap skips projecting questions while keeping counts and folders", async () => {
  const owner = await account();
  const target = await folder(owner, "Shell 目录");
  await questions(owner, target, 45, "Shell 题目");
  const res = await bootstrap.GET(
    request("/api/workspace/bootstrap?view=library&shell=1", owner),
  );
  assert.equal(res.status, 200, await res.clone().text());
  const payload = await res.json();
  assert.equal(payload.workspace.questions.length, 0);
  assert.equal(payload.workspace.stats.total, 45);
  assert.equal(payload.workspace.libraryCounts.all, 45);
  assert.equal(payload.workspace.preview.kind, "library");
  assert.equal(payload.workspace.preview.shell, true);
  assert.ok(
    payload.workspace.decks.some((d: { id: string }) => d.id === target),
  );
});
