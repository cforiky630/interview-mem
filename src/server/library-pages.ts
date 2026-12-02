import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb, type Database } from "@/db";
import {
  questions,
  releases,
  studyCards,
  subscriptions,
  type PublishedQuestionSummary,
} from "@/db/schema";
import { ROOT_FOLDER_LABEL, sortQuestionsList } from "@/lib/folders";
import {
  libraryListParams,
  type LibraryListQuery,
  type LibraryPage,
  type LibraryReadingPosition,
  type ReadingOutlineItem,
} from "@/lib/library-pages";
import { isQuestionDue } from "@/lib/review-queue";
import { normalizeReleaseGroups } from "@/lib/subscriptions";
import type { QuestionView, StoredCard } from "@/lib/types";
import { libraryTags, WORKSPACE_PAGE_SIZE } from "@/lib/workspace-viewport";
import { matchesQuestionSearch, searchTerms } from "@/lib/workspace-search";
import { compactContentHash } from "./crypto";
import { AppError } from "./errors";
import {
  buildServerFolderTree,
  collectOwnedSubtreeIds,
  formatOwnedFolderPath,
  loadActiveOwnedFolders,
} from "./folders";
import {
  librarySearchCandidates,
  matchPinnedLibraryRows,
  pinnedSearchKey,
} from "./library-search";
import {
  formatSubGroupPath,
  ownedQuestionFields,
  publishedQuestion,
  questionStudyState,
  studyStateFields,
} from "./workspace";

type Reader = Pick<Database, "select" | "execute">;
type Entry = ReadingOutlineItem & {
  pinned?: {
    question: PublishedQuestionSummary;
    version: number;
    groupId: string | null;
    deckId: string;
  };
};
type Candidate = Entry & {
  deckId: string | null;
  groupId: string | null;
  isOwner: boolean;
  archived: boolean;
  tags: string[];
  updatedAt: string;
  answer: string;
  note: string;
  hasAnswer: boolean;
  favorite: boolean;
  fsrs: StoredCard | null;
  majorRevision: number;
  reviewedRevision: number;
  placedFolderId?: string | null;
};
type ListingStamp = {
  account: string;
  scope: string;
  snapshot: string;
  until: number;
};
type Listing = Pick<LibraryPage, "tags" | "groupDirectCounts" | "practice"> & {
  entries: Entry[];
  positions: Map<string, number>;
  until: number;
};

const listingLifetime = 5 * 60_000;
const maxCachedEntries = 48;
const maxCachedRows = 80_000;
const cache = new Map<string, Listing>();
let cachedRows = 0;

function cacheListing(token: string, value: Listing) {
  if (value.entries.length > maxCachedRows) return;
  const previous = cache.get(token);
  if (previous) {
    cache.delete(token);
    cachedRows -= previous.entries.length;
  }
  for (const [key, entry] of cache) {
    if (
      entry.until > Date.now() &&
      cache.size < maxCachedEntries &&
      cachedRows + value.entries.length <= maxCachedRows
    )
      break;
    cache.delete(key);
    cachedRows -= entry.entries.length;
  }
  cache.set(token, value);
  cachedRows += value.entries.length;
}

function signature(encoded: string) {
  return createHmac("sha256", process.env.BETTER_AUTH_SECRET!)
    .update("shiyi-library-v1\0")
    .update(encoded)
    .digest();
}

function writeStamp(stamp: ListingStamp) {
  const encoded = Buffer.from(JSON.stringify(stamp)).toString("base64url");
  return `${encoded}.${signature(encoded).toString("base64url")}`;
}

function readStamp(token: string, account: string, scope: string, now: number) {
  const [encoded, mac, extra] = token.split(".");
  if (!encoded || !mac || extra !== undefined) return null;
  const provided = Buffer.from(mac, "base64url");
  const expected = signature(encoded);
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  )
    return null;
  try {
    const stamp = JSON.parse(
      Buffer.from(encoded, "base64url").toString(),
    ) as ListingStamp;
    return stamp.account === account &&
      stamp.scope === scope &&
      stamp.until > now
      ? stamp
      : null;
  } catch {
    return null;
  }
}

async function unchanged(db: Reader, stamp: ListingStamp) {
  const { rows } = await db.execute<{ matched: boolean }>(sql`
    with baseline as (select ${stamp.snapshot}::pg_snapshot as snapshot)
    select not exists (
      select 1 from workspace_changes, baseline
      where user_id = ${stamp.account}
        and transaction_id >= pg_snapshot_xmin(snapshot)::text::bigint
        and not pg_visible_in_snapshot(transaction_id::text::xid8, snapshot)
    ) as matched
  `);
  return rows[0].matched;
}

function questionIdsCondition(
  column: typeof questions.id | typeof studyCards.questionId,
  ids: string[],
) {
  return sql`${column} in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
}

async function buildListing(
  db: Reader,
  userId: string,
  query: LibraryListQuery,
  now: number,
): Promise<Listing> {
  const folders = buildServerFolderTree(
    await loadActiveOwnedFolders(db, userId),
  );
  const ownFolder = query.folderId
    ? folders.byId.get(query.folderId)
    : undefined;
  const subtree = new Set(
    ownFolder ? collectOwnedSubtreeIds(folders, ownFolder.id) : [],
  );
  const terms = searchTerms(query.search);
  const searching = terms.length > 0 || query.tag !== null;
  const wideSearch =
    !query.quick && searching && (query.global || !query.folderId);
  const archive = query.quick === "archived";
  const favorites = query.quick === "favorites";
  const recentOrder = query.quick === "recent"
    ? new Map(query.recentIds?.map((id, index) => [id, index]))
    : null;
  const byPath = new Map<string | null, string>();
  function ownedPath(id: string | null) {
    if (!byPath.has(id))
      byPath.set(id, formatOwnedFolderPath(folders.byId, id));
    return byPath.get(id)!;
  }

  const candidates: Candidate[] = [];
  const practice = query.quick || !query.folderId ? null : { active: 0, due: 0, new: 0 };
  let until = now + listingLifetime;
  function recordSchedule(
    item: Pick<Candidate, "fsrs" | "majorRevision" | "reviewedRevision">,
    countForPractice: boolean,
  ) {
    if (practice && countForPractice) {
      practice.active++;
      if (!item.fsrs) practice.new++;
      else if (isQuestionDue(item, now)) practice.due++;
    }
    if (item.fsrs && (countForPractice || query.sort === "due")) {
      const due = Date.parse(item.fsrs.due);
      if (due > now) until = Math.min(until, due);
    }
  }
  let ownedTags: [string, number][] = [];
  if ((!recentOrder || recentOrder.size) && (query.quick || wideSearch || ownFolder || !query.folderId)) {
    const cardJoin = and(eq(studyCards.userId, userId), eq(studyCards.questionId, questions.id));
    const ownedScope = and(
      eq(questions.ownerId, userId),
      isNull(questions.deletedAt),
      isNull(questions.purgedAt),
      eq(questions.archived, archive),
      query.quick === "inbox" ? eq(questions.needsEditing, true) : undefined,
      favorites ? eq(studyCards.favorite, true) : undefined,
      recentOrder ? inArray(questions.id, [...recentOrder.keys()]) : undefined,
      query.quick || wideSearch
        ? undefined
        : ownFolder
          ? inArray(questions.deckId, [...subtree])
          : isNull(questions.deckId),
    );
    const answer = questions.answer;
    const note = studyCards.note;
    const paths = terms.length
      ? JSON.stringify(Object.fromEntries([...folders.byId.keys()].map((id) => [id, ownedPath(id)])))
      : "";
    const condition = terms.length
      ? librarySearchCandidates(terms, {
          title: questions.title,
          tags: questions.tags,
          path: sql`coalesce(${paths}::jsonb ->> ${questions.deckId}, ${ROOT_FOLDER_LABEL})`,
          answer,
          note,
        })
      : undefined;
    const owned = await db
      .select({
        id: questions.id,
        title: questions.title,
        deckId: questions.deckId,
        tags: questions.tags,
        archived: questions.archived,
        updatedAt: questions.updatedAt,
        hasAnswer: questions.hasAnswer,
        majorRevision: questions.majorRevision,
        favorite: studyCards.favorite,
        fsrs: sql<StoredCard | null>`${studyCards.fsrs} - 'raw'`,
        reviewedRevision: studyCards.reviewedRevision,
        answer: terms.length ? sql<string>`to_json(${answer})` : sql<string>`''::text`,
        note: terms.length ? sql<string | null>`to_json(${note})` : sql<string>`''::text`,
      })
      .from(questions)
      .leftJoin(studyCards, cardJoin)
      .where(
        and(
          ownedScope,
          condition,
          terms.length && query.tag ? sql`${questions.tags} @> ${JSON.stringify([query.tag])}::jsonb` : undefined,
        ),
      );
    for (const row of owned)
      candidates.push({
        ...row,
        updatedAt: row.updatedAt.toISOString(),
        isOwner: true,
        groupId: null,
        deckTitle:
          folders.byId.get(row.deckId ?? "")?.title ?? ROOT_FOLDER_LABEL,
        folderPath: ownedPath(row.deckId),
        favorite: row.favorite ?? false,
        reviewedRevision: row.reviewedRevision ?? 0,
        note: row.note ?? "",
      });
    if (terms.length) {
      // The available tags and folder practice controls describe the whole scope.
      const { rows } = await db.execute<{ tag: string; count: number }>(sql`
        select tag, count(*)::int as count from ${questions}
        ${favorites ? sql`inner join ${studyCards} on ${cardJoin}` : sql``}
        cross join lateral jsonb_array_elements_text(${questions.tags}) as labels(tag)
        where ${ownedScope} group by tag
      `);
      ownedTags = rows.map(({ tag, count }) => [tag, count]);
      if (practice && ownFolder) {
        const schedules = await db.select({
          due: sql<string | null>`${studyCards.fsrs}->>'due'`,
          learned: sql<boolean>`${studyCards.fsrs} is not null`,
          majorRevision: questions.majorRevision,
          reviewedRevision: studyCards.reviewedRevision,
        }).from(questions).leftJoin(studyCards, cardJoin).where(and(
          ownedScope, eq(questions.hasAnswer, true), inArray(questions.deckId, [...subtree]),
        ));
        for (const schedule of schedules) recordSchedule({
          fsrs: schedule.learned ? { due: schedule.due ?? "" } as StoredCard : null,
          majorRevision: schedule.majorRevision,
          reviewedRevision: schedule.reviewedRevision ?? 0,
        }, true);
      }
    }
  }

  const pinned =
    query.quick === "inbox" || recentOrder?.size === 0 || (!query.quick && !wideSearch && !query.folderId)
      ? []
      : await db
          .select({
            deckId: subscriptions.deckId,
            placedFolderId: subscriptions.folderId,
            title: releases.title,
            version: releases.version,
            createdAt: releases.createdAt,
            groups: releases.groups,
            questions: recentOrder
              ? sql<PublishedQuestionSummary[]>`coalesce((select jsonb_agg(item)
                  from jsonb_array_elements(${releases.questionSummaries}) item
                  where item->>'id' in (select jsonb_array_elements_text(${JSON.stringify([...recentOrder.keys()])}::jsonb))
                ), '[]'::jsonb)`
              : releases.questionSummaries,
          })
          .from(subscriptions)
          .innerJoin(
            releases,
            and(
              eq(releases.deckId, subscriptions.deckId),
              eq(releases.version, subscriptions.seenVersion),
            ),
          )
          .where(
            and(
              eq(subscriptions.userId, userId),
              query.quick || wideSearch
                ? undefined
                : ownFolder
                  ? inArray(subscriptions.folderId, [...subtree])
                  : eq(subscriptions.deckId, query.folderId!),
            ),
          );

  if (
    query.folderId &&
    !query.quick &&
    !ownFolder &&
    !pinned.some((row) => row.deckId === query.folderId)
  )
    throw new AppError(404, "找不到此文件夹。");

  const pinnedIds = pinned.flatMap((row) =>
    row.questions
      .filter((question) => Boolean(question.archived) === archive)
      .map(({ id }) => id),
  );
  const states = pinnedIds.length
    ? await db
        .select({
          id: studyCards.questionId,
          favorite: studyCards.favorite,
          fsrs: sql<StoredCard | null>`${studyCards.fsrs} - 'raw'`,
          reviewedRevision: studyCards.reviewedRevision,
        })
        .from(studyCards)
        .where(
          and(
            eq(studyCards.userId, userId),
            questionIdsCondition(studyCards.questionId, pinnedIds),
          ),
        )
    : [];
  const byCard = new Map(states.map((state) => [state.id, state]));
  const directCounts = new Map<string, number>();
  let activeGroup: string | null = null;
  let activeGroupTree: Set<string> | null = null;
  for (const row of pinned) {
    const groups = new Map(
      normalizeReleaseGroups(
        row.groups,
        row.deckId,
        row.createdAt.toISOString(),
      ).map((g) => [g.id, g]),
    );
    if (
      !query.quick &&
      row.deckId === query.folderId &&
      query.groupId &&
      groups.has(query.groupId)
    ) {
      activeGroup = query.groupId;
      const children = new Map<string, string[]>();
      for (const group of groups.values())
        if (group.parentId) {
          const ids = children.get(group.parentId) ?? [];
          ids.push(group.id);
          children.set(group.parentId, ids);
        }
      activeGroupTree = new Set();
      const remaining = [activeGroup];
      while (remaining.length) {
        const id = remaining.pop()!;
        if (activeGroupTree.has(id)) continue;
        activeGroupTree.add(id);
        remaining.push(...(children.get(id) ?? []));
      }
    }
    const paths = new Map<string | null, string>();
    const prefix =
      row.placedFolderId && folders.byId.has(row.placedFolderId)
        ? ownedPath(row.placedFolderId) + " / "
        : "";
    for (const question of row.questions) {
      if (Boolean(question.archived) !== archive) continue;
      const state = byCard.get(question.id);
      if (favorites && !state?.favorite) continue;
      const groupId =
        question.groupId && groups.has(question.groupId)
          ? question.groupId
          : null;
      if (!query.quick && row.deckId === query.folderId && groupId)
        directCounts.set(groupId, (directCounts.get(groupId) ?? 0) + 1);
      if (!paths.has(groupId))
        paths.set(
          groupId,
          prefix + formatSubGroupPath(row.title, groups, groupId),
        );
      candidates.push({
        id: question.id,
        title: question.title,
        deckId: row.deckId,
        deckTitle: row.title,
        folderPath: paths.get(groupId)!,
        groupId,
        isOwner: false,
        archived: Boolean(question.archived),
        tags: question.tags,
        updatedAt: question.updatedAt,
        answer: "",
        note: "",
        hasAnswer: question.hasAnswer,
        favorite: state?.favorite ?? false,
        fsrs: state?.fsrs ?? null,
        majorRevision: question.majorRevision,
        reviewedRevision: state?.reviewedRevision ?? 0,
        placedFolderId: row.placedFolderId,
        pinned: { question, version: row.version, groupId, deckId: row.deckId },
      });
    }
  }

  const inSubtree = (item: Candidate) =>
    ownFolder
      ? subtree.has((item.isOwner ? item.deckId : item.placedFolderId) ?? "")
      : item.deckId === query.folderId &&
        (!activeGroupTree || activeGroupTree.has(item.groupId ?? ""));

  const pool = candidates.filter((item) => {
    if (query.quick || wideSearch) return true;
    if (searching) return inSubtree(item);
    if (ownFolder || !query.folderId)
      return item.isOwner && item.deckId === (ownFolder?.id ?? null);
    return item.deckId === query.folderId && item.groupId === activeGroup;
  });
  const withTag = query.tag ? pool.filter((item) => item.tags.includes(query.tag!)) : pool;
  const pinnedHits = terms.length
    ? await matchPinnedLibraryRows(db, userId, withTag.flatMap((item) => item.pinned
        ? [{ ...item, deckId: item.pinned.deckId, version: item.pinned.version }]
        : []), terms)
    : null;
  const matches = pinnedHits ? withTag.filter((item) => item.pinned
    ? pinnedHits.has(pinnedSearchKey({ ...item.pinned, id: item.id }))
    : matchesQuestionSearch(item, terms, "full")) : withTag;
  const sorted = recentOrder && !searching
    ? matches.sort((a, b) => recentOrder.get(a.id)! - recentOrder.get(b.id)!)
    : sortQuestionsList(matches, query.sort, now);
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const { id, title, deckTitle, folderPath, pinned } of sorted) {
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, title, deckTitle, folderPath, pinned });
  }
  for (const item of candidates) {
    const countForPractice = Boolean(practice && !item.archived && item.hasAnswer && inSubtree(item) && (!terms.length || !item.isOwner));
    recordSchedule(item, countForPractice);
  }
  return {
    entries,
    positions: new Map(entries.map(({ id }, index) => [id, index])),
    tags: libraryTags(terms.length ? pool.filter((item) => !item.isOwner) : pool, ownedTags),
    groupDirectCounts: [...directCounts],
    practice,
    until,
  };
}

async function loadRows(db: Reader, userId: string, entries: Entry[]) {
  const ownedIds = entries.filter((entry) => !entry.pinned).map(({ id }) => id);
  const owned = ownedIds.length
    ? await db
        .select(ownedQuestionFields(true))
        .from(questions)
        .where(
          and(
            eq(questions.ownerId, userId),
            isNull(questions.deletedAt),
            isNull(questions.purgedAt),
            inArray(questions.id, ownedIds),
          ),
        )
    : [];
  const cards = entries.length
    ? await db
        .select(studyStateFields(true))
        .from(studyCards)
        .where(
          and(
            eq(studyCards.userId, userId),
            inArray(
              studyCards.questionId,
              entries.map(({ id }) => id),
            ),
          ),
        )
    : [];
  const byId = new Map(owned.map((row) => [row.id, row]));
  const byCard = new Map(cards.map((row) => [row.questionId, row]));
  return entries.flatMap(
    ({ id, deckTitle, folderPath, pinned }): QuestionView[] => {
      const state = questionStudyState(byCard.get(id), true);
      if (pinned) {
        const { answerDigest, frontmatter, ...question } = pinned.question;
        return [
          {
            ...question,
            answer: "",
            archived: Boolean(question.archived),
            deckId: pinned.deckId,
            groupId: pinned.groupId,
            position: question.position ?? 0,
            releaseVersion: pinned.version,
            isOwner: false,
            deckTitle,
            folderPath,
            detailLoaded: false,
            ...state,
          },
        ];
      }
      const row = byId.get(id);
      return row
        ? [
            {
              ...publishedQuestion(row),
              groupId: null,
              position: row.position,
              isOwner: true,
              deckTitle,
              folderPath,
              hasAnswer: row.hasAnswer ?? false,
              duplicateKey: compactContentHash(row.contentHash),
              detailLoaded: false,
              ...state,
            },
          ]
        : [];
    },
  );
}

type LibraryRequest = {
  listing?: string;
  after?: string;
  around?: string;
  outline?: boolean;
};

function listingChanged() {
  return new AppError(
    409,
    "列表已更新，请重新读取最新题目。",
    "LIBRARY_PAGE_CHANGED",
  );
}

export async function readLibraryPage(
  userId: string,
  query: LibraryListQuery,
  request: LibraryRequest,
): Promise<
  LibraryPage | LibraryReadingPosition | { rows: ReadingOutlineItem[] }
> {
  const db = await getDb();
  const scope = createHash("sha256")
    .update(libraryListParams(query).toString())
    .digest("base64url");
  return db.transaction(
    async (tx) => {
      const now = Date.now();
      let token = request.listing ?? "";
      const stamp = readStamp(token, userId, scope, now);
      const valid = stamp && (await unchanged(tx, stamp));
      if (!valid && request.after) throw listingChanged();
      let listing = valid ? cache.get(token) : undefined;
      if (!listing) {
        const { rows } = await tx.execute<{ snapshot: string }>(
          sql`select pg_current_snapshot()::text as snapshot`,
        );
        listing = await buildListing(tx, userId, query, now);
        if (!valid)
          token = writeStamp({
            account: userId,
            scope,
            snapshot: rows[0].snapshot,
            until: listing.until,
          });
        cacheListing(token, listing);
      }
      const { entries, positions } = listing;
      if (request.outline)
        return {
          rows: entries.map(({ id, title, folderPath, deckTitle }) => ({
            id,
            title,
            folderPath,
            deckTitle,
          })),
        };
      if (request.around) {
        const index = positions.get(request.around);
        if (index === undefined)
          throw new AppError(404, "此题已不在当前列表中。");
        const surrounding = entries.slice(Math.max(0, index - 1), index + 2);
        const rows = new Map(
          (await loadRows(tx, userId, surrounding)).map((q) => [q.id, q]),
        );
        const question = rows.get(request.around);
        if (!question) throw new AppError(404, "此题已不在当前列表中。");
        return {
          listing: token,
          total: entries.length,
          index,
          question,
          previous: rows.get(entries[index - 1]?.id),
          next: rows.get(entries[index + 1]?.id),
        };
      }
      const anchor = request.after ? positions.get(request.after) : -1;
      if (anchor === undefined) throw listingChanged();
      const end = anchor + 1 + WORKSPACE_PAGE_SIZE;
      const page = entries.slice(anchor + 1, end);
      return {
        listing: token,
        total: entries.length,
        rows: await loadRows(tx, userId, page),
        next: entries.length > end ? page.at(-1)!.id : null,
        tags: listing.tags,
        groupDirectCounts: listing.groupDirectCounts,
        practice: listing.practice,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
