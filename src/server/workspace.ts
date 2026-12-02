import { and, asc, desc, eq, gt, gte, inArray, isNull, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { getDb, type Database } from "@/db";
import {
  authorSubscriptions,
  conceptFolders,
  concepts,
  decks,
  questionMarkdownFields,
  questions,
  releases,
  releaseSnapshotFields,
  releaseSummaryFields,
  subscriptions,
  studyCards,
  reviewEvents,
  reviewDayCounts,
  credentials,
  preferences,
  user as users,
  type PublishedDeckGroup,
  type PublishedQuestion,
} from "@/db/schema";
import type { Identity } from "./api";
import type {
  ConceptFolderView,
  ConceptView,
  DeckGroupView,
  DeckView,
  FollowedAuthorView,
  PendingDeckUpdate,
  QuestionView,
  StoredCard,
  WorkspaceCardPatch,
  WorkspaceReviewOverview,
  Workspace,
} from "@/lib/types";
import {
  CONCEPT_ROOT_LABEL,
  recomputeConceptFolderState,
} from "@/lib/concepts";
import {
  computeUnpublishedDiff,
  diffReleaseVersions,
  normalizeReleaseGroups,
} from "@/lib/subscriptions";
import { ROOT_FOLDER_LABEL } from "@/lib/folders";
import { hasQuestionAnswer, isQuestionDue } from "@/lib/review-queue";
import { dateKey } from "@/lib/utils";
import { AppError } from "./errors";
import { compactContentHash, contentHash } from "./crypto";
import {
  buildServerFolderTree,
  collectOwnedSubtreeIds,
  formatOwnedFolderPath,
  type OwnedFolderRow,
  type ServerFolderTree,
} from "./folders";

export async function nextQuestionBaseMs(
  tx: Pick<Database, "select">,
  ownerId: string,
): Promise<number> {
  const [row] = await tx
    .select({
      maxCreatedAt: sql<string | Date | null>`max(${questions.createdAt})`,
    })
    .from(questions)
    .where(eq(questions.ownerId, ownerId));
  const maxMs = row?.maxCreatedAt ? new Date(row.maxCreatedAt).getTime() : 0;
  return Math.max(Date.now(), Number.isFinite(maxMs) ? maxMs + 1 : 0);
}

export async function nextQuestionPosition(
  tx: Pick<Database, "select">,
  ownerId: string,
  deckId: string | null,
): Promise<number> {
  const [row] = await tx
    .select({
      maxPosition: sql<number | null>`max(${questions.position})`,
    })
    .from(questions)
    .where(
      and(
        eq(questions.ownerId, ownerId),
        deckId ? eq(questions.deckId, deckId) : isNull(questions.deckId),
        isNull(questions.deletedAt),
      ),
    );
  return typeof row?.maxPosition === "number" ? row.maxPosition + 1 : 0;
}

export async function bumpWorkspaceVersion(
  executor: Pick<Database, "update">,
  userId: string,
) {
  await executor
    .update(preferences)
    .set({ workspaceVersion: sql`${preferences.workspaceVersion} + 1` })
    .where(eq(preferences.userId, userId));
}

export async function withWorkspaceEtag(
  userId: string,
  response: Response,
  request?: Request,
): Promise<Response> {
  if (request?.headers.get("X-Workspace-Sync") === "2") return response;
  const db = await getDb();
  await bumpWorkspaceVersion(db, userId);
  const etag = await getWorkspaceEtag(userId);
  response.headers.set("X-Workspace-ETag", etag);
  return response;
}

export async function ensureWorkspace(userId: string) {
  const db = await getDb();
  await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(preferences)
      .values({ userId, onboarded: true })
      .onConflictDoNothing()
      .returning();
    if (inserted.length)
      await tx.insert(decks).values({
        id: crypto.randomUUID(),
        ownerId: userId,
        parentId: null,
        title: "我的面试题",
        description:
          "收录日常整理的高频面经、技术盲点与复盘思路，按记忆曲线逐步内化为自己的表达。",
        color: "sage",
      });
  });
}

export function publishedQuestion(
  q: Pick<
    typeof questions.$inferSelect,
    | "id"
    | "deckId"
    | "position"
    | "parentId"
    | "title"
    | "answer"
    | "tags"
    | "revision"
    | "majorRevision"
    | "needsEditing"
    | "archived"
    | "createdAt"
    | "updatedAt"
    | "validation"
  >,
  override?: { deckId?: string | null; groupId?: string | null },
): PublishedQuestion {
  return {
    id: q.id,
    deckId: override?.deckId !== undefined ? override.deckId : q.deckId,
    groupId: override?.groupId !== undefined ? override.groupId : null,
    position: q.position,
    parentId: q.parentId,
    title: q.title,
    answer: q.answer,
    tags: q.tags,
    revision: q.revision,
    majorRevision: q.majorRevision,
    needsEditing: q.needsEditing,
    archived: q.archived,
    createdAt: q.createdAt.toISOString(),
    updatedAt: q.updatedAt.toISOString(),
    validation: q.validation
      ? {
          ...q.validation,
          current: q.validation.reviewedHash === contentHash(q.title, q.answer),
        }
      : null,
  };
}

/**
 * Collect the recursive owned subfolder tree and owned questions for publishing or diffing a folder.
 * Subscriptions placed inside this folder are structurally excluded (they are not owned `decks` rows).
 */
export function buildOwnedPublishSubtree<
  Q extends Pick<
    typeof questions.$inferSelect,
    | "id"
    | "deckId"
    | "position"
    | "parentId"
    | "title"
    | "answer"
    | "tags"
    | "revision"
    | "majorRevision"
    | "needsEditing"
    | "archived"
    | "createdAt"
    | "updatedAt"
    | "validation"
  >,
>(
  tree: ServerFolderTree,
  rootFolder: OwnedFolderRow,
  allOwnedQuestions: readonly Q[],
): {
  subtreeFolderIds: string[];
  groups: PublishedDeckGroup[];
  questions: PublishedQuestion[];
  rawQuestions: Q[];
} {
  const subtreeFolderIds = collectOwnedSubtreeIds(tree, rootFolder.id);
  const subtreeSet = new Set(subtreeFolderIds);
  const groups: PublishedDeckGroup[] = [];
  for (const id of subtreeFolderIds) {
    if (id === rootFolder.id) continue;
    const node = tree.byId.get(id);
    if (!node) continue;
    groups.push({
      id: node.id,
      parentId:
        node.parentId === rootFolder.id ? null : (node.parentId ?? null),
      title: node.title,
      category: "",
      description: node.description,
      position: 0,
    });
  }
  const rawQuestions = allOwnedQuestions.filter(
    (q) => q.deckId !== null && subtreeSet.has(q.deckId),
  );
  const serialized = rawQuestions.map((q) =>
    publishedQuestion(q, {
      deckId: rootFolder.id,
      groupId: q.deckId === rootFolder.id ? null : q.deckId,
    }),
  );
  return { subtreeFolderIds, groups, questions: serialized, rawQuestions };
}

export async function ownedDeck(userId: string, deckId: string) {
  const db = await getDb();
  const [deck] = await db
    .select()
    .from(decks)
    .where(
      and(
        eq(decks.id, deckId),
        eq(decks.ownerId, userId),
        isNull(decks.deletedAt),
      ),
    );
  if (!deck) throw new AppError(404, "文件夹不存在或没有编辑权限。");
  return deck;
}

export async function accessibleQuestion(
  userId: string,
  questionId: string,
  reader?: Pick<Database, "select">,
  { lockOwned = false }: { lockOwned?: boolean } = {},
): Promise<PublishedQuestion & { isOwner: boolean; releaseVersion?: number }> {
  const db = reader ?? (await getDb());
  const selectQuestion = db
    .select({
      ...ownedQuestionFields(false),
      ownerId: questions.ownerId,
      deletedAt: questions.deletedAt,
      purgedAt: questions.purgedAt,
      answer: sql<string>`case when ${questions.ownerId} = ${userId}
        and ${questions.deletedAt} is null and ${questions.purgedAt} is null
        then ${questionMarkdownFields.answer} else to_json(''::text) end`,
    })
    .from(questions)
    .where(
      and(
        eq(questions.id, questionId),
        lockOwned ? eq(questions.ownerId, userId) : undefined,
      ),
    );
  const [row] = await (lockOwned
    ? selectQuestion.for("no key update")
    : selectQuestion);
  if (!row && !lockOwned) throw new AppError(404, "题目不存在或无权访问。");
  if (row?.ownerId === userId) {
    if (row.deletedAt || row.purgedAt)
      throw new AppError(404, "题目已删除或不可访问。");
    return { ...publishedQuestion(row), isOwner: true };
  }
  // A published question keeps its stable identity when the author removes a folder or deletes the draft.
  // Subscribers stay pinned to their accepted release version (`subscriptions.seenVersion`) until opting into updates.
  const snapshots = await db
    .select({
      releaseVersion: releases.version,
      question: sql<PublishedQuestion | null>`jsonb_path_query_first(${releases.questions}, '$[*] ? (@.id == $qid)', jsonb_build_object('qid', ${questionId}::text))`,
    })
    .from(subscriptions)
    .innerJoin(decks, eq(subscriptions.deckId, decks.id))
    .innerJoin(
      releases,
      and(
        eq(releases.deckId, decks.id),
        eq(releases.version, subscriptions.seenVersion),
      ),
    )
    .where(
      and(
        eq(subscriptions.userId, userId),
        sql`${releases.questionSummaries} @> ${JSON.stringify([{ id: questionId }])}::jsonb`,
      ),
    )
    .orderBy(releases.deckId)
    .limit(1);
  const question = snapshots[0]?.question;
  if (!question) throw new AppError(404, "这道题尚未发布或无权访问。");
  return { ...question, isOwner: false, releaseVersion: snapshots[0].releaseVersion };
}

export async function getWorkspaceEtag(
  userId: string,
  initialize = false,
): Promise<string> {
  const db = await getDb();
  const [[prefRow], [credRow], [subAgg], [followAgg], [dueRow]] =
    await Promise.all([
      db
        .select({
          workspaceVersion: preferences.workspaceVersion,
          changes: sql<string>`(select count(*)::text || ':' || coalesce(max(transaction_id)::text, '') from workspace_changes where user_id = ${userId})`,
          dailyGoal: preferences.dailyGoal,
          dailyNewLimit: preferences.dailyNewLimit,
          theme: preferences.theme,
          timeZone: preferences.timeZone,
          onboarded: preferences.onboarded,
        })
        .from(preferences)
        .where(eq(preferences.userId, userId)),
      db
        .select({
          updatedAt: credentials.updatedAt,
          model: credentials.model,
          baseUrl: credentials.baseUrl,
        })
        .from(credentials)
        .where(eq(credentials.userId, userId)),
      db
        .select({
          count: sql<number>`count(*)::int`,
          sumSeen: sql<string>`coalesce(sum(${subscriptions.seenVersion})::bigint, 0)::text`,
          sumDismissed: sql<string>`coalesce(sum(${subscriptions.dismissedVersion})::bigint, 0)::text`,
          sumPublished: sql<string>`coalesce(sum(${decks.publishedVersion})::bigint, 0)::text`,
          maxDeckUpdated: sql<string>`coalesce(max(${decks.updatedAt})::text, '')`,
          deletedCount: sql<number>`(count(*) filter (where ${decks.deletedAt} is not null))::int`,
          visSig: sql<string>`coalesce(string_agg(${subscriptions.deckId} || ':' || ${decks.visibility}, ',' order by ${subscriptions.deckId}), '')`,
        })
        .from(subscriptions)
        .innerJoin(decks, eq(subscriptions.deckId, decks.id))
        .where(eq(subscriptions.userId, userId)),
      db
        .select({
          count: sql<number>`count(*)::int`,
          autoCount: sql<number>`(count(*) filter (where ${authorSubscriptions.autoSubscribeNew}))::int`,
          maxAuthorUpdated: sql<string>`coalesce(max(${users.updatedAt})::text, '')`,
        })
        .from(authorSubscriptions)
        .innerJoin(users, eq(authorSubscriptions.authorId, users.id))
        .where(eq(authorSubscriptions.followerId, userId)),
      db
        .select({
          dueCount: sql<number>`(count(*) filter (where ${studyCards.fsrs} is not null and case when (${studyCards.fsrs}->>'due') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$' then (${studyCards.fsrs}->>'due')::timestamptz <= now() else false end))::int`,
        })
        .from(studyCards)
        .where(eq(studyCards.userId, userId)),
    ]);

  if (initialize && !prefRow) {
    await ensureWorkspace(userId);
    return getWorkspaceEtag(userId);
  }

  let followedPublicSig = "";
  if ((followAgg?.count ?? 0) > 0) {
    const [pubAgg] = await db
      .select({
        count: sql<number>`count(*)::int`,
        maxUpdated: sql<string>`coalesce(max(${decks.updatedAt})::text, '')`,
        sumPublished: sql<string>`coalesce(sum(${decks.publishedVersion})::bigint, 0)::text`,
      })
      .from(decks)
      .innerJoin(
        authorSubscriptions,
        eq(decks.ownerId, authorSubscriptions.authorId),
      )
      .where(
        and(
          eq(authorSubscriptions.followerId, userId),
          eq(decks.visibility, "public"),
          gt(decks.publishedVersion, 0),
          isNull(decks.deletedAt),
        ),
      );
    followedPublicSig = JSON.stringify(pubAgg ?? {});
  }

  const timeZone = prefRow?.timeZone ?? "Asia/Shanghai";
  const today = dateKey(new Date(), timeZone);
  const fingerprint = JSON.stringify([
    today,
    prefRow ?? null,
    credRow ?? null,
    subAgg ?? null,
    followAgg ?? null,
    followedPublicSig,
    dueRow ?? null,
  ]);
  const hash = createHash("sha256")
    .update(fingerprint)
    .digest("hex")
    .slice(0, 24);
  return `W/"${hash}"`;
}

export function formatSubGroupPath(
  rootTitle: string,
  map: ReadonlyMap<string, DeckGroupView>,
  groupId: string | null | undefined,
): string {
  if (!groupId || !map.size) return rootTitle;
  const segs: string[] = [];
  const visited = new Set<string>();
  let cursor: string | null = groupId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const node = map.get(cursor);
    if (!node) break;
    segs.push(node.title);
    cursor = node.parentId && map.has(node.parentId) ? node.parentId : null;
  }
  return segs.length
    ? `${rootTitle} / ${segs.reverse().join(" / ")}`
    : rootTitle;
}

export function studyStateFields(compact: boolean) {
  return {
    questionId: studyCards.questionId,
    favorite: studyCards.favorite,
    note: compact
      ? sql<string>`''::text`
      : sql<string>`to_json(${studyCards.note})`,
    noteLength: compact
      ? sql<number>`length(shiyi_trim(${studyCards.note}))`
      : sql<null>`null`,
    noteVersion: studyCards.noteVersion,
    annotations: compact
      ? sql<typeof studyCards.$inferSelect.annotations>`'[]'::jsonb`
      : studyCards.annotations,
    annotationCount: compact
      ? sql<number>`jsonb_array_length(${studyCards.annotations})`
      : sql<null>`null`,
    annotationsVersion: studyCards.annotationsVersion,
    version: studyCards.version,
    reviewedRevision: studyCards.reviewedRevision,
    fsrs: compact
      ? sql<typeof studyCards.$inferSelect.fsrs>`${studyCards.fsrs} - 'raw'`
      : studyCards.fsrs,
  };
}

type StudyState = Omit<
  typeof studyCards.$inferSelect,
  "userId" | "updatedAt"
> & {
  noteLength: number | null;
  annotationCount: number | null;
};

export function questionStudyState(state: StudyState | undefined, compact: boolean) {
  return {
    note: state?.note ?? "",
    noteVersion: state?.noteVersion ?? 0,
    annotations: Array.isArray(state?.annotations) ? state.annotations : [],
    annotationsVersion: state?.annotationsVersion ?? 0,
    favorite: state?.favorite ?? false,
    fsrs: (state?.fsrs as StoredCard | null) ?? null,
    studyVersion: state?.version ?? 0,
    reviewedRevision: state?.reviewedRevision ?? 0,
    ...(compact && state?.noteLength ? { noteLength: state.noteLength } : {}),
    ...(compact && state?.annotationCount
      ? { annotationCount: state.annotationCount }
      : {}),
  };
}

export async function readWorkspaceCardPatches(
  db: Pick<Database, "select">,
  userId: string,
  ids: string[],
): Promise<WorkspaceCardPatch[]> {
  if (!ids.length) return [];
  const rows = await db
    .select(studyStateFields(true))
    .from(studyCards)
    .where(
      and(eq(studyCards.userId, userId), inArray(studyCards.questionId, ids)),
    );
  const byQuestion = new Map(rows.map((row) => [row.questionId, row]));
  return ids.map((id) => {
    const { note, annotations, ...fields } = questionStudyState(
      byQuestion.get(id),
      true,
    );
    return { id, ...fields };
  });
}

export async function readQuestionDetail(
  userId: string,
  id: string,
  db: Pick<Database, "select">,
) {
  const [row] = await db
    .select({
      question: {
        ...ownedQuestionFields(false),
        ownerId: questions.ownerId,
        deletedAt: questions.deletedAt,
        purgedAt: questions.purgedAt,
        answer: sql<string>`case when ${questions.ownerId} = ${userId}
          and ${questions.deletedAt} is null and ${questions.purgedAt} is null
          then ${questionMarkdownFields.answer} else to_json(''::text) end`,
      },
      state: studyStateFields(false),
    })
    .from(questions)
    .leftJoin(
      studyCards,
      and(
        eq(studyCards.userId, userId),
        eq(studyCards.questionId, questions.id),
      ),
    )
    .where(eq(questions.id, id));
  if (!row) throw new AppError(404, "题目不存在或无权访问。");
  if (row.question.ownerId === userId) {
    if (row.question.deletedAt || row.question.purgedAt) {
      throw new AppError(404, "题目已删除或不可访问。");
    }
    const state = row.state?.questionId ? row.state : undefined;
    return {
      ...publishedQuestion(row.question),
      isOwner: true,
      ...questionStudyState(state, false),
    };
  }
  const [snapshot] = await db
    .select({
      releaseVersion: releases.version,
      question: sql<PublishedQuestion | null>`jsonb_path_query_first(${releases.questions}, '$[*] ? (@.id == $qid)', jsonb_build_object('qid', ${id}::text))`,
      state: studyStateFields(false),
    })
    .from(subscriptions)
    .innerJoin(decks, eq(subscriptions.deckId, decks.id))
    .innerJoin(
      releases,
      and(
        eq(releases.deckId, decks.id),
        eq(releases.version, subscriptions.seenVersion),
      ),
    )
    .leftJoin(
      studyCards,
      and(
        eq(studyCards.userId, userId),
        eq(studyCards.questionId, id),
      ),
    )
    .where(
      and(
        eq(subscriptions.userId, userId),
        sql`${releases.questionSummaries} @> ${JSON.stringify([{ id }])}::jsonb`,
      ),
    )
    .orderBy(releases.deckId)
    .limit(1);
  if (!snapshot?.question) {
    throw new AppError(404, "这道题尚未发布或无权访问。");
  }
  const state = snapshot.state?.questionId ? snapshot.state : undefined;
  return {
    ...snapshot.question,
    isOwner: false,
    releaseVersion: snapshot.releaseVersion,
    ...questionStudyState(state, false),
  };
}

async function readBatch<const T extends readonly unknown[]>(
  serial: boolean,
  queries: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  if (!serial) return Promise.all(queries);
  const rows: unknown[] = [];
  for (const query of queries) rows.push(await query);
  return rows as { -readonly [K in keyof T]: Awaited<T[K]> };
}

export function ownedQuestionFields(compact: boolean) {
  return {
    id: questions.id,
    deckId: questions.deckId,
    position: questions.position,
    parentId: questions.parentId,
    title: questions.title,
    answer: compact ? sql<string>`''::text` : questionMarkdownFields.answer,
    hasAnswer: compact ? questions.hasAnswer : sql<null>`null`,
    answerDigest: compact ? questions.answerDigest : sql<null>`null`,
    contentHash: questions.contentHash,
    tags: questions.tags,
    revision: questions.revision,
    majorRevision: questions.majorRevision,
    needsEditing: questions.needsEditing,
    archived: questions.archived,
    createdAt: questions.createdAt,
    updatedAt: questions.updatedAt,
    validation: compact ? sql<null>`null` : questions.validation,
  };
}

function recentReviewFields(includeAnswers: boolean) {
  return {
    id: reviewEvents.id,
    questionId: reviewEvents.questionId,
    questionTitle: reviewEvents.questionTitle,
    questionRevision: reviewEvents.questionRevision,
    rating: reviewEvents.rating,
    answer: reviewEvents.answer,
    createdAt: reviewEvents.createdAt,
    after: reviewEvents.after,
    questionAnswer: includeAnswers
      ? reviewEvents.questionAnswer
      : sql<null>`null`,
    hasQuestionAnswer: includeAnswers
      ? sql<boolean>`false`
      : sql<boolean>`coalesce(${reviewEvents.questionAnswer} <> '', false)`,
  };
}

function recentReviews(
  db: Pick<Database, "select">,
  userId: string,
  includeAnswers: boolean,
) {
  return db
    .select(recentReviewFields(includeAnswers))
    .from(reviewEvents)
    .where(eq(reviewEvents.userId, userId))
    .orderBy(desc(reviewEvents.createdAt))
    .limit(30);
}

function reviewWindow(
  db: Pick<Database, "select">,
  userId: string,
  timeZone: string,
  today: string,
  now: number,
) {
  const isToday = sql`shiyi_review_local_day(${reviewEvents.createdAt}, ${timeZone}) = ${today}::date`;
  return db
    .select({
      recent: sql<number>`count(*)::int`,
      remembered: sql<number>`(count(*) filter (where ${reviewEvents.rating} > 1))::int`,
      todayDistinct: sql<number>`count(distinct ${reviewEvents.questionId}) filter (where ${isToday})::int`,
      newTodayDistinct: sql<number>`count(distinct ${reviewEvents.questionId}) filter (where ${isToday} and ${reviewEvents.before} is null)::int`,
    })
    .from(reviewEvents)
    .where(
      and(
        eq(reviewEvents.userId, userId),
        gte(reviewEvents.createdAt, new Date(now - 30 * 86_400_000)),
      ),
    );
}

function reviewDays(db: Pick<Database, "select">, userId: string) {
  return db
    .select({
      date: reviewDayCounts.localDay,
      count: reviewDayCounts.eventCount,
    })
    .from(reviewDayCounts)
    .where(eq(reviewDayCounts.userId, userId))
    .orderBy(reviewDayCounts.localDay);
}

function reviewOverview(
  daily: Awaited<ReturnType<typeof reviewDays>>,
  window: Awaited<ReturnType<typeof reviewWindow>>[number] | undefined,
  logs: Awaited<ReturnType<typeof recentReviews>>,
  today: string,
  includeAnswers: boolean,
  titles?: ReadonlyMap<string, string>,
): WorkspaceReviewOverview {
  const counts = new Set(daily.map(({ date }) => date));
  let streak = 0;
  const cursor = new Date(`${today}T12:00:00Z`);
  if (!counts.has(today)) cursor.setUTCDate(cursor.getUTCDate() - 1);
  while (counts.has(cursor.toISOString().slice(0, 10))) {
    streak++;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return {
    activity: daily,
    recentReviews: logs.map((r) => ({
      id: r.id,
      questionId: r.questionId,
      title: r.questionTitle ?? titles?.get(r.questionId) ?? "已归档题目",
      ...(includeAnswers
        ? { questionAnswer: r.questionAnswer ?? null }
        : { hasQuestionAnswer: r.hasQuestionAnswer }),
      questionRevision: r.questionRevision,
      rating: r.rating,
      answer: r.answer,
      createdAt: r.createdAt.toISOString(),
      due: String(r.after.due),
    })),
    stats: {
      streak,
      totalReviews: daily.reduce((total, row) => total + row.count, 0),
      reviewedToday: window?.todayDistinct ?? 0,
      newLearnedToday: window?.newTodayDistinct ?? 0,
      retention: window?.recent
        ? Math.round((window.remembered / window.recent) * 100)
        : null,
    },
  };
}

export async function readWorkspaceReviewOverview(
  db: Pick<Database, "select">,
  userId: string,
  timeZone: string,
  now: number,
) {
  const today = dateKey(new Date(now), timeZone);
  const daily = await reviewDays(db, userId);
  const [window] = await reviewWindow(db, userId, timeZone, today, now);
  const logs = await recentReviews(db, userId, false);
  return reviewOverview(daily, window, logs, today, false);
}

export async function readChangedOwnedQuestions(
  db: Pick<Database, "select" | "execute">,
  userId: string,
  ids: string[],
  previousFolderIds: string[],
): Promise<{ questions: QuestionView[]; affectsPublications: boolean }> {
  if (!ids.length) return { questions: [], affectsPublications: false };
  const changed = await db
    .select({
      ...ownedQuestionFields(true),
      deletedAt: questions.deletedAt,
      purgedAt: questions.purgedAt,
    })
    .from(questions)
    .where(and(eq(questions.ownerId, userId), inArray(questions.id, ids)));
  const folderIds = new Set(previousFolderIds);
  for (const row of changed) if (row.deckId) folderIds.add(row.deckId);
  const { rows: folders } = folderIds.size
    ? await db.execute<{
        id: string;
        parentId: string | null;
        title: string;
        publishedVersion: number;
      }>(sql`
    with recursive ancestors(id, parent_id, title, published_version) as (
      select id, parent_id, title, published_version from decks
      where owner_id = ${userId} and deleted_at is null
        and ${inArray(decks.id, [...folderIds])}
      union
      select d.id, d.parent_id, d.title, d.published_version from decks d
      join ancestors a on d.id = a.parent_id
      where d.owner_id = ${userId} and d.deleted_at is null
    )
    select id, parent_id as "parentId", title, published_version as "publishedVersion" from ancestors
  `)
    : { rows: [] };
  if (folders.some((folder) => folder.publishedVersion > 0))
    return { questions: [], affectsPublications: true };
  const visible = changed.filter((row) => !row.deletedAt && !row.purgedAt);
  const states = visible.length
    ? await db
        .select(studyStateFields(true))
        .from(studyCards)
        .where(
          and(
            eq(studyCards.userId, userId),
            inArray(
              studyCards.questionId,
              visible.map((row) => row.id),
            ),
          ),
        )
    : [];
  const byFolder = new Map(folders.map((folder) => [folder.id, folder]));
  const byQuestion = new Map(states.map((state) => [state.questionId, state]));
  const questionViews = visible.map((row) => ({
    ...publishedQuestion(row),
    groupId: null,
    position: row.position,
    folderPath: formatOwnedFolderPath(byFolder, row.deckId),
    deckTitle:
      (row.deckId ? byFolder.get(row.deckId)?.title : undefined) ??
      ROOT_FOLDER_LABEL,
    isOwner: true,
    hasAnswer: row.hasAnswer ?? false,
    duplicateKey: compactContentHash(row.contentHash),
    detailLoaded: false,
    ...questionStudyState(byQuestion.get(row.id), true),
  }));
  return { questions: questionViews, affectsPublications: false };
}

export async function getWorkspace(
  identity: Identity,
  {
    includeReviewAnswers = true,
    includeRecentReviews = true,
    includeOverview = true,
    reader,
    compact = false,
    backupRows,
  }: {
    includeReviewAnswers?: boolean;
    includeRecentReviews?: boolean;
    includeOverview?: boolean;
    reader?: Pick<Database, "select">;
    compact?: boolean;
    backupRows?: {
      preferences: (typeof preferences.$inferSelect)[];
      studyCards: (typeof studyCards.$inferSelect)[];
      ownedDecks: (typeof decks.$inferSelect)[];
      ownedQuestions: Omit<
        typeof questions.$inferSelect,
        "hasAnswer" | "answerDigest"
      >[];
      ownedReleases: Omit<typeof releases.$inferSelect, "questionSummaries">[];
    };
  } = {},
): Promise<Workspace> {
  const db = reader ?? (await getDb());
  let [
    own,
    subscribed,
    followedRows,
    states,
    logs,
    prefRows,
    keyRows,
    conceptRows,
    conceptFolderRows,
  ] = await readBatch(Boolean(reader), [
    backupRows?.ownedDecks ??
      db
        .select()
        .from(decks)
        .where(and(eq(decks.ownerId, identity.id), isNull(decks.deletedAt)))
        .orderBy(decks.createdAt),
    db
      .select({ deck: decks, subscription: subscriptions, owner: users.name })
      .from(subscriptions)
      .innerJoin(decks, eq(subscriptions.deckId, decks.id))
      .innerJoin(users, eq(decks.ownerId, users.id))
      .where(eq(subscriptions.userId, identity.id)),
    db
      .select({
        authorId: authorSubscriptions.authorId,
        authorName: users.name,
        autoSubscribeNew: authorSubscriptions.autoSubscribeNew,
        createdAt: authorSubscriptions.createdAt,
      })
      .from(authorSubscriptions)
      .innerJoin(users, eq(authorSubscriptions.authorId, users.id))
      .where(eq(authorSubscriptions.followerId, identity.id))
      .orderBy(desc(authorSubscriptions.createdAt)),
    backupRows
      ? backupRows.studyCards.map((row) => ({
          ...row,
          noteLength: null,
          annotationCount: null,
        }))
      : db
          .select(studyStateFields(compact))
          .from(studyCards)
          .where(eq(studyCards.userId, identity.id)),
    includeOverview && includeRecentReviews ? recentReviews(db, identity.id, includeReviewAnswers) : [],
    backupRows?.preferences ??
      db.select().from(preferences).where(eq(preferences.userId, identity.id)),
    !includeOverview
      ? []
      : db
          .select({
            keyHint: credentials.keyHint,
            provider: credentials.provider,
            baseUrl: credentials.baseUrl,
            model: credentials.model,
          })
          .from(credentials)
          .where(eq(credentials.userId, identity.id)),
    db.select().from(concepts).where(eq(concepts.userId, identity.id)),
    db
      .select()
      .from(conceptFolders)
      .where(eq(conceptFolders.userId, identity.id)),
  ]);

  // Only execute the write transaction on brand-new user first boot (when preferences row is absent).
  if (prefRows.length === 0 && !reader) {
    await ensureWorkspace(identity.id);
    [own, prefRows] = await Promise.all([
      db
        .select()
        .from(decks)
        .where(and(eq(decks.ownerId, identity.id), isNull(decks.deletedAt)))
        .orderBy(decks.createdAt),
      db.select().from(preferences).where(eq(preferences.userId, identity.id)),
    ]);
  }
  const timeZone = prefRows[0]?.timeZone ?? "Asia/Shanghai";
  const now = Date.now();
  const today = dateKey(new Date(now), timeZone);
  const latestDeckIds = [
    ...new Set([
      ...(backupRows
        ? []
        : own.filter((d) => d.publishedVersion > 0).map((d) => d.id)),
      ...subscribed
        .filter(
          (s) =>
            !s.deck.deletedAt &&
            s.deck.visibility !== "private" &&
            s.deck.publishedVersion > s.subscription.seenVersion,
        )
        .map((s) => s.deck.id),
    ]),
  ];
  const followedAuthorIds = followedRows.map((row) => row.authorId);
  const [
    drafts,
    reviewDailyRows,
    [window],
    pinnedSubReleases,
    latestReleases,
    followedAuthorDecks,
  ] = await readBatch(Boolean(reader), [
    backupRows
      ? backupRows.ownedQuestions.map((row) => ({
          ...row,
          hasAnswer: null,
          answerDigest: null,
        }))
      : db
          .select(ownedQuestionFields(compact))
          .from(questions)
          .where(
            and(
              eq(questions.ownerId, identity.id),
              isNull(questions.deletedAt),
              isNull(questions.purgedAt),
            ),
          )
          .orderBy(asc(questions.createdAt), asc(questions.id)),
    includeOverview ? reviewDays(db, identity.id) : [],
    includeOverview ? reviewWindow(db, identity.id, timeZone, today, now) : [],
    subscribed.length
      ? db
          .select({
            release: compact ? releaseSummaryFields : releaseSnapshotFields,
          })
          .from(subscriptions)
          .innerJoin(
            releases,
            and(
              eq(releases.deckId, subscriptions.deckId),
              eq(releases.version, subscriptions.seenVersion),
            ),
          )
          .where(eq(subscriptions.userId, identity.id))
      : [],
    latestDeckIds.length
      ? db
          .select({
            release: compact ? releaseSummaryFields : releaseSnapshotFields,
          })
          .from(releases)
          .innerJoin(
            decks,
            and(
              eq(releases.deckId, decks.id),
              eq(releases.version, decks.publishedVersion),
            ),
          )
          .where(inArray(releases.deckId, latestDeckIds))
      : [],
    followedAuthorIds.length
      ? db
          .select({ id: decks.id, ownerId: decks.ownerId })
          .from(decks)
          .where(
            and(
              inArray(decks.ownerId, followedAuthorIds),
              eq(decks.visibility, "public"),
              gt(decks.publishedVersion, 0),
              isNull(decks.deletedAt),
            ),
          )
      : [],
  ]);

  const stateMap = new Map(states.map((s) => [s.questionId, s]));
  const pinnedReleaseMap = new Map(
    pinnedSubReleases.map((p) => [p.release.deckId, p.release]),
  );
  const latestReleaseMap = new Map(
    latestReleases.map((p) => [p.release.deckId, p.release]),
  );
  if (backupRows) {
    const versionByDeck = new Map(
      own.map((deck) => [deck.id, deck.publishedVersion]),
    );
    for (const release of backupRows.ownedReleases) {
      if (versionByDeck.get(release.deckId) === release.version)
        latestReleaseMap.set(release.deckId, release);
    }
  }
  const subscribedDeckIdSet = new Set(subscribed.map((s) => s.deck.id));
  const followedAuthors: FollowedAuthorView[] = followedRows.map((row) => {
    const publicDecks = followedAuthorDecks.filter(
      (d) => d.ownerId === row.authorId,
    );
    const subscribedDeckCount = publicDecks.filter((d) =>
      subscribedDeckIdSet.has(d.id),
    ).length;
    return {
      authorId: row.authorId,
      authorName: row.authorName,
      autoSubscribeNew: row.autoSubscribeNew,
      createdAt: row.createdAt.toISOString(),
      publicDeckCount: publicDecks.length,
      subscribedDeckCount,
      unsubscribedDeckCount: Math.max(
        0,
        publicDecks.length - subscribedDeckCount,
      ),
    };
  });

  const ownedTree = buildServerFolderTree(own);
  const questionViews: QuestionView[] = [];
  const deckViews: DeckView[] = [];

  const countMetrics = (qs: readonly PublishedQuestion[]) => {
    const active = qs.filter((q) => !q.archived);
    const eligible = active.filter(hasQuestionAnswer);
    const due = eligible.filter((q) => {
      const s = stateMap.get(q.id);
      return isQuestionDue(
        {
          fsrs: (s?.fsrs as StoredCard | null) ?? null,
          majorRevision: q.majorRevision,
          reviewedRevision: s?.reviewedRevision ?? 0,
        },
        now,
      );
    }).length;
    const newCount = eligible.filter((q) => !stateMap.get(q.id)?.fsrs).length;
    return { count: active.length, due, newCount };
  };

  // Single O(Q) pass: pre-serialize owned questions, bucket by deckId, and compute direct metrics.
  const serializedDraftsByDeck = new Map<string | null, PublishedQuestion[]>();
  const directMetricsByDeck = new Map<
    string,
    { count: number; due: number; newCount: number }
  >();
  const serializedDraftList: (PublishedQuestion & {
    hasAnswer?: boolean;
    answerDigest?: string;
    duplicateKey?: string;
  })[] = [];

  for (const rawQ of drafts) {
    const q = {
      ...publishedQuestion(rawQ),
      ...(rawQ.hasAnswer !== null
        ? {
            hasAnswer: rawQ.hasAnswer,
            answerDigest: rawQ.answerDigest ?? undefined,
            duplicateKey: compactContentHash(rawQ.contentHash),
          }
        : {}),
    };
    serializedDraftList.push(q);
    const bucket = serializedDraftsByDeck.get(q.deckId);
    if (bucket) bucket.push(q);
    else serializedDraftsByDeck.set(q.deckId, [q]);

    if (q.deckId && !q.archived) {
      let m = directMetricsByDeck.get(q.deckId);
      if (!m) {
        m = { count: 0, due: 0, newCount: 0 };
        directMetricsByDeck.set(q.deckId, m);
      }
      m.count += 1;
      if (hasQuestionAnswer(q)) {
        const s = stateMap.get(q.id);
        if (
          isQuestionDue(
            {
              fsrs: (s?.fsrs as StoredCard | null) ?? null,
              majorRevision: q.majorRevision,
              reviewedRevision: s?.reviewedRevision ?? 0,
            },
            now,
          )
        ) {
          m.due += 1;
        } else if (!s?.fsrs) {
          m.newCount += 1;
        }
      }
    }
  }

  // O(F) memoized bottom-up subtree metrics over owned folder tree.
  const subtreeMetricsMemo = new Map<
    string,
    { count: number; due: number; newCount: number }
  >();
  const computeOwnedSubtreeMetrics = (
    folderId: string,
    visiting: Set<string>,
  ): { count: number; due: number; newCount: number } => {
    const cached = subtreeMetricsMemo.get(folderId);
    if (cached) return cached;
    if (visiting.has(folderId)) return { count: 0, due: 0, newCount: 0 };
    visiting.add(folderId);
    const direct = directMetricsByDeck.get(folderId) ?? {
      count: 0,
      due: 0,
      newCount: 0,
    };
    let count = direct.count;
    let due = direct.due;
    let newCount = direct.newCount;
    for (const child of ownedTree.children.get(folderId) ?? []) {
      const childMetrics = computeOwnedSubtreeMetrics(child.id, visiting);
      count += childMetrics.count;
      due += childMetrics.due;
      newCount += childMetrics.newCount;
    }
    const result = { count, due, newCount };
    subtreeMetricsMemo.set(folderId, result);
    return result;
  };

  // Emit owned folders with O(F + Q) subtree metrics and on-demand publish diffs.
  for (const deck of own) {
    const directActiveCount = directMetricsByDeck.get(deck.id)?.count ?? 0;
    const metrics = computeOwnedSubtreeMetrics(deck.id, new Set());
    const latestRel =
      deck.publishedVersion > 0 ? latestReleaseMap.get(deck.id) : undefined;

    let publishStatus: DeckView["publishStatus"] = "unpublished";
    let unpublishedDiff: DeckView["unpublishedDiff"] = null;
    if (deck.publishedVersion > 0 && latestRel) {
      const subtreeFolderIds = collectOwnedSubtreeIds(ownedTree, deck.id);
      const subtreeGroups: PublishedDeckGroup[] = [];
      const subtreeQuestions: PublishedQuestion[] = [];
      for (const fid of subtreeFolderIds) {
        if (fid !== deck.id) {
          const node = ownedTree.byId.get(fid);
          if (node) {
            subtreeGroups.push({
              id: node.id,
              parentId:
                node.parentId === deck.id ? null : (node.parentId ?? null),
              title: node.title,
              category: "",
              description: node.description,
              position: 0,
            });
          }
        }
        const bucket = serializedDraftsByDeck.get(fid);
        if (bucket) {
          for (const q of bucket) {
            subtreeQuestions.push({
              ...q,
              deckId: deck.id,
              groupId: fid === deck.id ? null : fid,
            });
          }
        }
      }
      const diffRes = computeUnpublishedDiff(
        {
          title: deck.title,
          description: deck.description,
          groups: subtreeGroups,
          questions: subtreeQuestions,
        },
        latestRel,
      );
      publishStatus = diffRes.publishStatus;
      unpublishedDiff = diffRes.unpublishedDiff;
    }

    const validParentId =
      deck.parentId &&
      ownedTree.byId.has(deck.parentId) &&
      deck.parentId !== deck.id
        ? deck.parentId
        : null;
    deckViews.push({
      id: deck.id,
      parentId: validParentId,
      title: deck.title,
      description: deck.description,
      groups: [],
      color: deck.color,
      visibility: deck.visibility,
      isOwner: true,
      ownerId: deck.ownerId,
      ownerName: identity.name,
      publishedVersion: deck.publishedVersion,
      seenVersion: deck.publishedVersion,
      syncedVersion: deck.publishedVersion,
      dismissedVersion: 0,
      pendingUpdate: null,
      publishStatus,
      unpublishedDiff,
      directCount: directActiveCount,
      count: metrics.count,
      due: metrics.due,
      newCount: metrics.newCount,
      updatedAt: deck.updatedAt.toISOString(),
      releaseLabel: latestRel?.label ?? "",
      publishedAt: latestRel?.createdAt ? latestRel.createdAt.toISOString() : null,
      releaseSummary: latestRel?.summary ?? "",
      sourceDeleted: false,
    });
  }

  // Emit all owned questions once with their real folder title and full path.
  const ownedPathCache = new Map<string | null, string>();
  const getOwnedFolderPath = (deckId: string | null) => {
    const cached = ownedPathCache.get(deckId);
    if (cached !== undefined) return cached;
    const p = formatOwnedFolderPath(ownedTree.byId, deckId);
    ownedPathCache.set(deckId, p);
    return p;
  };
  for (const q of serializedDraftList) {
    const s = stateMap.get(q.id);
    const folder = q.deckId ? ownedTree.byId.get(q.deckId) : undefined;
    const deckTitle = folder ? folder.title : ROOT_FOLDER_LABEL;
    const folderPath = getOwnedFolderPath(q.deckId);
    const { answerDigest, validation, ...view } = q;
    questionViews.push({
      ...view,
      ...(compact ? {} : { validation }),
      groupId: null,
      position: q.position ?? 0,
      isOwner: true,
      deckTitle,
      folderPath,
      ...questionStudyState(s, compact),
      ...(compact ? { detailLoaded: false } : {}),
    });
  }

  // Emit subscribed decks (placed inside user's personal folder via subscriptions.folderId) and their pinned release questions.
  for (const item of subscribed) {
    const pinned = pinnedReleaseMap.get(item.deck.id);
    if (!pinned) continue;
    const releaseTime = pinned.createdAt.toISOString();
    const releaseGroups = normalizeReleaseGroups(
      pinned.groups,
      item.deck.id,
      releaseTime,
    );
    const groupsById = new Map(releaseGroups.map((g) => [g.id, g]));
    const paths = new Map<string | null, string>();
    const latest =
      !item.deck.deletedAt &&
      item.deck.visibility !== "private" &&
      item.deck.publishedVersion > item.subscription.seenVersion
        ? latestReleaseMap.get(item.deck.id)
        : undefined;
    const pendingUpdate: PendingDeckUpdate | null =
      latest && latest.version > pinned.version
        ? diffReleaseVersions(pinned, latest)
        : null;
    const metrics = countMetrics(pinned.questions);
    const placedFolderId =
      item.subscription.folderId &&
      ownedTree.byId.has(item.subscription.folderId)
        ? item.subscription.folderId
        : null;
    const placedPrefix = placedFolderId
      ? `${formatOwnedFolderPath(ownedTree.byId, placedFolderId)} / `
      : "";
    const directCount = pinned.questions.filter(
      (q) => !q.archived && (!q.groupId || !groupsById.has(q.groupId)),
    ).length;

    deckViews.push({
      id: item.deck.id,
      parentId: placedFolderId,
      title: pinned.title,
      description: pinned.description,
      groups: releaseGroups,
      color: item.deck.color,
      visibility: item.deck.visibility,
      isOwner: false,
      ownerId: item.deck.ownerId,
      ownerName: item.owner,
      publishedVersion: item.deck.publishedVersion,
      seenVersion: item.subscription.seenVersion,
      syncedVersion: item.subscription.seenVersion,
      dismissedVersion: item.subscription.dismissedVersion,
      pendingUpdate,
      directCount,
      count: metrics.count,
      due: metrics.due,
      newCount: metrics.newCount,
      updatedAt: item.deck.updatedAt.toISOString(),
      releaseLabel: pinned.label ?? "",
      publishedAt: releaseTime,
      releaseSummary: pinned.summary,
      sourceDeleted: !!item.deck.deletedAt,
    });

    for (const q of pinned.questions) {
      const s = stateMap.get(q.id);
      const validGroupId =
        q.groupId && groupsById.has(q.groupId) ? q.groupId : null;
      let relPath = paths.get(validGroupId);
      if (relPath === undefined) {
        relPath = formatSubGroupPath(pinned.title, groupsById, validGroupId);
        paths.set(validGroupId, relPath);
      }
      const { answerDigest, frontmatter, ...view } = q as PublishedQuestion & {
        answerDigest?: string;
        frontmatter?: string | null;
      };
      questionViews.push({
        ...view,
        deckId: item.deck.id,
        groupId: validGroupId,
        position: q.position ?? 0,
        isOwner: false,
        deckTitle: pinned.title,
        folderPath: `${placedPrefix}${relPath}`,
        ...questionStudyState(s, compact),
        ...(compact
          ? { detailLoaded: false, releaseVersion: pinned.version }
          : {}),
      });
    }
  }

  questionViews.sort((a, b) => {
    const diff =
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });

  const pref = prefRows[0];
  const rawConceptFolders: ConceptFolderView[] = conceptFolderRows.map(
    (row) => ({
      id: row.id,
      parentId: row.parentId ?? null,
      title: row.title,
      color: row.color,
      count: 0,
      directCount: 0,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }),
  );
  const rawConcepts: ConceptView[] = conceptRows.map((row) => ({
    id: row.id,
    term: row.term,
    aliases: Array.isArray(row.aliases) ? row.aliases : [],
    normalizedKey: row.normalizedKey,
    definition: row.definition,
    folderId: row.folderId ?? null,
    folderPath: CONCEPT_ROOT_LABEL,
    groupName: row.groupName,
    color: row.color,
    sourceQuestionId: row.sourceQuestionId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
  const { conceptFolders: conceptFolderViews, concepts: conceptViews } =
    recomputeConceptFolderState(rawConceptFolders, rawConcepts);

  const active = questionViews.filter((q) => !q.archived);
  const reviewable = active.filter(hasQuestionAnswer);
  const titles = new Map(questionViews.map((q) => [q.id, q.title]));
  const overview = reviewOverview(
    reviewDailyRows,
    window,
    logs,
    today,
    includeReviewAnswers,
    titles,
  );
  return {
    ...(compact ? { compact: true } : {}),
    user: identity,
    decks: deckViews,
    questions: questionViews,
    concepts: conceptViews,
    conceptFolders: conceptFolderViews,
    followedAuthors,
    activity: overview.activity,
    recentReviews: overview.recentReviews,
    stats: {
      ...overview.stats,
      due: reviewable.filter((q) => isQuestionDue(q, now)).length,
      new: reviewable.filter((q) => !q.fsrs).length,
      total: active.length,
      reviewable: reviewable.length,
    },
    settings: {
      hasKey: !!keyRows[0],
      keyHint: keyRows[0]?.keyHint ?? "",
      provider: "openai-compatible",
      baseUrl: keyRows[0]?.baseUrl ?? "https://api.deepseek.com",
      model: keyRows[0]?.model ?? "",
      dailyGoal: pref?.dailyGoal ?? 5,
      dailyNewLimit: pref?.dailyNewLimit ?? 3,
      theme: pref?.theme ?? "light",
      timeZone,
    },
  };
}
