import { and, eq, isNull, ne, sql, type SQLWrapper } from "drizzle-orm";
import type { Database } from "@/db";
import { questions, releases, studyCards, subscriptions } from "@/db/schema";
import { ROOT_FOLDER_LABEL } from "@/lib/folders";
import { normalizeReleaseGroups } from "@/lib/subscriptions";
import type { SearchQuestion } from "@/lib/workspace-search";
import { formatOwnedFolderPath, loadActiveOwnedFolders } from "./folders";
import { formatSubGroupPath } from "./workspace";

export type SearchMode = "global" | "library" | "ai" | "link" | "concept";
type SearchRow = Pick<
  SearchQuestion,
  "id" | "title" | "tags" | "archived" | "answer"
> & {
  createdAt: string | Date;
  sourcePath: string | null;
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
  db: Pick<Database, "select">,
  userId: string,
  mode: SearchMode,
) {
  const includesLocation = mode !== "link" && mode !== "concept";
  const includesNotes = mode === "global" || mode === "library";
  const answerOnlyForActive = mode === "link" || mode === "concept";
  const item = sql`entry.item`;
  const pinnedArchive = sql<boolean>`coalesce((${item}->>'archived')::boolean, false)`;

  const owned = await db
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
    })
    .from(questions)
    .where(
      and(
        eq(questions.ownerId, userId),
        isNull(questions.deletedAt),
        isNull(questions.purgedAt),
        answerOnlyForActive ? eq(questions.archived, false) : undefined,
      ),
    );

  const pinned = await db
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

  const folders = includesLocation
    ? await loadActiveOwnedFolders(db, userId)
    : [];
  const byFolder = new Map(folders.map((folder) => [folder.id, folder]));
  const notes = includesNotes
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
  const folderPaths = new Map<string | null, string>();
  function ownedPath(folderId: string | null) {
    if (!folderPaths.has(folderId))
      folderPaths.set(folderId, formatOwnedFolderPath(byFolder, folderId));
    return folderPaths.get(folderId)!;
  }

  function questionView(
    row: SearchRow,
    isOwner: boolean,
    deckTitle: string,
    folderPath: string,
  ) {
    const { sourcePath, ...question } = row;
    return {
      ...question,
      isOwner,
      deckTitle,
      folderPath,
      note: byNote.get(row.id) ?? "",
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
  for (const row of pinned) {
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
