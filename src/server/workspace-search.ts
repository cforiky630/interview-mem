import { and, eq, isNull, ne, sql, type SQLWrapper } from "drizzle-orm";
import type { Database } from "@/db";
import { questions, releases, studyCards, subscriptions } from "@/db/schema";
import { ROOT_FOLDER_LABEL } from "@/lib/folders";
import { normalizeReleaseGroups } from "@/lib/subscriptions";
import { searchTerms, type SearchQuestion } from "@/lib/workspace-search";
import { formatOwnedFolderPath, loadActiveOwnedFolders } from "./folders";
import { librarySearchCandidates } from "./library-search";
import { formatSubGroupPath } from "./workspace";

export type SearchMode = "global" | "library" | "ai" | "link" | "concept";
type SearchRow = Pick<
  SearchQuestion,
  "id" | "title" | "tags" | "archived" | "answer"
> & {
  createdAt: string | Date;
  sourcePath: string | null;
  note?: string | null;
};
type PinnedSearchRow = SearchRow & { groupId: string | null };

function searchAnswer(field: SQLWrapper, mode: SearchMode) {
  if (mode === "library") return sql`left(${field}, 1200)`;
  if (mode === "ai") return sql`left(${field}, 600)`;
  if (mode === "link") {
    const pattern = "^(\uFEFF?---\\r?\\n.*?\\r?\\n---(?:\\r?\\n|$))";
    return sql`coalesce((regexp_match(${field}, ${pattern}, 's'))[1], '')`;
  }
  return sql`${field}`;
}

export async function readSearchQuestions(
  db: Pick<Database, "select" | "execute">,
  userId: string,
  mode: SearchMode,
  query = "",
) {
  const includesLocation = mode !== "link" && mode !== "concept";
  const includesNotes = mode === "global" || mode === "library";
  const answerOnlyForActive = mode === "link" || mode === "concept";
  const terms = searchTerms(query);
  const canPushFilter =
    terms.length > 0 &&
    (mode === "global" || mode === "library" || mode === "ai");

  const folders = includesLocation
    ? await loadActiveOwnedFolders(db, userId)
    : [];
  const byFolder = new Map(folders.map((folder) => [folder.id, folder]));
  const folderPaths = new Map<string | null, string>();
  function ownedPath(folderId: string | null) {
    if (!folderPaths.has(folderId))
      folderPaths.set(folderId, formatOwnedFolderPath(byFolder, folderId));
    return folderPaths.get(folderId)!;
  }

  const cardJoin = and(
    eq(studyCards.userId, userId),
    eq(studyCards.questionId, questions.id),
  );
  const ownedNoteExpr = includesNotes
    ? mode === "library"
      ? sql`left(${studyCards.note}, 400)`
      : studyCards.note
    : sql`''::text`;
  const ownedPathsJson = canPushFilter
    ? JSON.stringify(
        Object.fromEntries([...byFolder.keys()].map((id) => [id, ownedPath(id)])),
      )
    : "";
  const ownedCondition = canPushFilter
    ? librarySearchCandidates(terms, {
        title: questions.title,
        tags: questions.tags,
        path: sql`coalesce(${ownedPathsJson}::jsonb ->> ${questions.deckId}, ${ROOT_FOLDER_LABEL})`,
        answer: searchAnswer(questions.answer, mode),
        note: ownedNoteExpr,
      })
    : undefined;

  const baseOwnedQuery = db
    .select({
      id: questions.id,
      title: questions.title,
      archived: questions.archived,
      createdAt: questions.createdAt,
      deckId: questions.deckId,
      tags: includesLocation ? questions.tags : sql<string[]>`'[]'::jsonb`,
      answer: sql<string>`to_json(${searchAnswer(questions.answer, mode)})`,
      sourcePath:
        mode === "link"
          ? sql<string | null>`to_json(${questions.validation}->>'sourcePath')`
          : sql<null>`null`,
      note:
        canPushFilter && includesNotes
          ? sql<string | null>`to_json(${ownedNoteExpr})`
          : sql<null>`null`,
    })
    .from(questions);
  const owned = await (canPushFilter && includesNotes
    ? baseOwnedQuery.leftJoin(studyCards, cardJoin)
    : baseOwnedQuery
  ).where(
    and(
      eq(questions.ownerId, userId),
      isNull(questions.deletedAt),
      isNull(questions.purgedAt),
      answerOnlyForActive ? eq(questions.archived, false) : undefined,
      ownedCondition,
    ),
  );

  const item = sql`entry.item`;
  const pinnedArchive = sql<boolean>`coalesce((${item}->>'archived')::boolean, false)`;
  let pinnedRows: {
    deckId: string;
    folderId: string | null;
    title: string;
    createdAt: Date;
    groups: typeof releases.$inferSelect.groups;
    items: PinnedSearchRow[];
  }[] = [];
  if (canPushFilter) {
    const pinnedMeta = await db
      .select({
        deckId: subscriptions.deckId,
        folderId: subscriptions.folderId,
        title: releases.title,
        version: releases.version,
        createdAt: releases.createdAt,
        groups: releases.groups,
      })
      .from(subscriptions)
      .innerJoin(
        releases,
        and(
          eq(releases.deckId, subscriptions.deckId),
          eq(releases.version, subscriptions.seenVersion),
        ),
      )
      .where(eq(subscriptions.userId, userId));

    if (pinnedMeta.length) {
      const metaByDeck = new Map(pinnedMeta.map((row) => [row.deckId, row]));
      const pinnedTargets = pinnedMeta.map((row) => {
        const groups = normalizeReleaseGroups(
          row.groups,
          row.deckId,
          row.createdAt.toISOString(),
        );
        const byGroup = new Map(groups.map((group) => [group.id, group]));
        const prefix =
          row.folderId && byFolder.has(row.folderId)
            ? ownedPath(row.folderId) + " / "
            : "";
        const defaultPath = prefix + formatSubGroupPath(row.title, byGroup, null);
        const groupPaths = Object.fromEntries(
          groups.map((g) => [
            g.id,
            prefix + formatSubGroupPath(row.title, byGroup, g.id),
          ]),
        );
        return {
          deck: row.deckId,
          version: row.version,
          defaultPath,
          groupPaths,
        };
      });
      const pinnedNoteExpr = includesNotes
        ? mode === "library"
          ? sql`left(card.note, 400)`
          : sql`card.note`
        : sql`''::text`;
      const pinnedCondition = librarySearchCandidates(terms, {
        title: sql`expanded.title`,
        tags: sql`expanded.tags`,
        path: sql`expanded.path_val`,
        answer: sql`expanded.answer_val`,
        note: sql`expanded.note_val`,
      });
      const filteredPinned = await db.execute<{
        deckId: string;
        id: string;
        title: string;
        createdAt: string;
        groupId: string | null;
        archived: boolean;
        tags: string[];
        answer: string;
        note: string | null;
      }>(sql`
        with pinned_meta as materialized (
          select * from jsonb_to_recordset(${JSON.stringify(pinnedTargets)}::jsonb)
            as meta(deck text, version integer, "defaultPath" text, "groupPaths" jsonb)
        ), expanded as (
          select
            meta.deck as "deckId",
            item ->> 'id' as id,
            item ->> 'title' as title,
            item ->> 'createdAt' as "createdAt",
            item ->> 'groupId' as "groupId",
            coalesce((item ->> 'archived')::boolean, false) as archived,
            coalesce(item -> 'tags', '[]'::jsonb) as tags,
            ${searchAnswer(sql`coalesce(item ->> 'answer', '')`, mode)} as answer_val,
            ${pinnedNoteExpr} as note_val,
            coalesce(meta."groupPaths" ->> (item ->> 'groupId'), meta."defaultPath") as path_val
          from pinned_meta meta
          join ${releases} as release on release.deck_id = meta.deck and release.version = meta.version
          cross join lateral jsonb_array_elements(release.questions) as entry(item)
          ${includesNotes ? sql`left join ${studyCards} as card on card.user_id = ${userId} and card.question_id = item ->> 'id'` : sql``}
        )
        select "deckId", id, title, "createdAt", "groupId", archived, tags,
          to_json(answer_val) as answer,
          ${includesNotes ? sql`to_json(note_val)` : sql`null`} as note
        from expanded
        where ${pinnedCondition ?? sql`true`}
      `);
      const itemsByDeck = new Map<string, PinnedSearchRow[]>();
      for (const row of filteredPinned.rows) {
        const list = itemsByDeck.get(row.deckId) ?? [];
        list.push({
          id: row.id,
          title: row.title,
          createdAt: row.createdAt,
          groupId: row.groupId,
          archived: row.archived,
          tags: row.tags,
          answer: row.answer,
          note: row.note,
          sourcePath: null,
        });
        itemsByDeck.set(row.deckId, list);
      }
      pinnedRows = pinnedMeta.map((meta) => ({
        ...metaByDeck.get(meta.deckId)!,
        items: itemsByDeck.get(meta.deckId) ?? [],
      }));
    }
  } else {
    pinnedRows = await db
      .select({
        deckId: subscriptions.deckId,
        folderId: subscriptions.folderId,
        title: releases.title,
        createdAt: releases.createdAt,
        groups: includesLocation
          ? releases.groups
          : sql<typeof releases.$inferSelect.groups>`'[]'::jsonb`,
        items: sql<
          PinnedSearchRow[]
        >`coalesce((select jsonb_agg(jsonb_build_object(
        'id', ${item}->>'id', 'title', ${item}->>'title', 'createdAt', ${item}->>'createdAt',
        'groupId', ${item}->>'groupId', 'archived', ${pinnedArchive},
        'tags', ${includesLocation ? sql`coalesce(${item}->'tags', '[]'::jsonb)` : sql`'[]'::jsonb`},
        'answer', ${searchAnswer(sql`coalesce(${item}->>'answer', '')`, mode)},
        'sourcePath', ${mode === "link" ? sql`${item}->'validation'->>'sourcePath'` : sql`null`}
      )) from jsonb_array_elements(${releases.questions}) as entry(item)
      ${answerOnlyForActive ? sql`where not ${pinnedArchive}` : sql``}), '[]'::jsonb)`,
      })
      .from(subscriptions)
      .innerJoin(
        releases,
        and(
          eq(releases.deckId, subscriptions.deckId),
          eq(releases.version, subscriptions.seenVersion),
        ),
      )
      .where(eq(subscriptions.userId, userId));
  }

  const notes =
    !canPushFilter && includesNotes
      ? await db
          .select({
            id: studyCards.questionId,
            note:
              mode === "library"
                ? sql<string>`to_json(left(${studyCards.note}, 400))`
                : sql<string>`to_json(${studyCards.note})`,
          })
          .from(studyCards)
          .where(and(eq(studyCards.userId, userId), ne(studyCards.note, "")))
      : [];
  const byNote = new Map(notes.map((row) => [row.id, row.note]));

  function questionView(
    row: SearchRow,
    isOwner: boolean,
    deckTitle: string,
    folderPath: string,
  ) {
    const { sourcePath, note, ...question } = row;
    return {
      ...question,
      isOwner,
      deckTitle,
      folderPath,
      note: note ?? byNote.get(row.id) ?? "",
      validation: sourcePath ? { sourcePath } : null,
    };
  }

  const result = owned.map(({ deckId, ...row }) =>
    questionView(
      row,
      true,
      byFolder.get(deckId ?? "")?.title ?? ROOT_FOLDER_LABEL,
      ownedPath(deckId),
    ),
  );
  for (const row of pinnedRows) {
    const groups = normalizeReleaseGroups(
      row.groups,
      row.deckId,
      row.createdAt.toISOString(),
    );
    const byGroup = new Map(groups.map((group) => [group.id, group]));
    const paths = new Map<string | null, string>();
    const prefix =
      row.folderId && byFolder.has(row.folderId)
        ? ownedPath(row.folderId) + " / "
        : "";
    for (const { groupId, ...question } of row.items) {
      const validGroup = groupId && byGroup.has(groupId) ? groupId : null;
      if (!paths.has(validGroup))
        paths.set(
          validGroup,
          prefix + formatSubGroupPath(row.title, byGroup, validGroup),
        );
      result.push(
        questionView(question, false, row.title, paths.get(validGroup)!),
      );
    }
  }
  return result.sort(
    (a, b) =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
      a.id.localeCompare(b.id),
  );
}
