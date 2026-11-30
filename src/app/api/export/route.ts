import { route, type Identity } from "@/server/api";
import { encodeBackup, withBackupOperation } from "@/server/backup-archive";
import { serializePersonalBackup } from "@/server/backup-restore";
import { ensureWorkspace, getWorkspace } from "@/server/workspace";
import { getDb, type Database } from "@/db";
import {
  conversations,
  decks,
  messages,
  imports,
  preferences,
  releases,
  releaseSnapshotFields,
  reviewEvents,
  questionMarkdownFields,
  questions,
  studyCards,
  subscriptions,
} from "@/db/schema";
import {
  and,
  asc,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import {
  cleanupExpiredQuestions,
  cleanupOrphanedImportPreviews,
} from "@/server/question-lifecycle";
import { TRASH_RETENTION_MS, questionExpiresAt } from "@/lib/question-trash";
export const runtime = "nodejs";
async function collectBackup(user: Identity, db: Pick<Database, "select">) {
  const prefRows = await db
    .select()
    .from(preferences)
    .where(eq(preferences.userId, user.id));
  const studyCardRows = await db
    .select({
      ...getTableColumns(studyCards),
      note: sql<string>`to_json(${studyCards.note})`,
    })
    .from(studyCards)
    .where(eq(studyCards.userId, user.id));
  const ownedDecks = await db
    .select()
    .from(decks)
    .where(and(eq(decks.ownerId, user.id), isNull(decks.deletedAt)))
    .orderBy(decks.createdAt);
  const ownedDeckIds = ownedDecks.map((deck) => deck.id);
  const ownReleases = ownedDeckIds.length
    ? await db
        .select(releaseSnapshotFields)
        .from(releases)
        .where(inArray(releases.deckId, ownedDeckIds))
    : [];
  const { raw, ...importFields } = getTableColumns(imports);
  const { hasAnswer, answerDigest, ...storedQuestionColumns } =
    getTableColumns(questions);
  const storedQuestionFields = {
    ...storedQuestionColumns,
    ...questionMarkdownFields,
  };
  const ownedQuestions = await db
    .select(storedQuestionFields)
    .from(questions)
    .where(
      and(
        eq(questions.ownerId, user.id),
        isNull(questions.deletedAt),
        isNull(questions.purgedAt),
      ),
    )
    .orderBy(asc(questions.createdAt), asc(questions.id));
  const workspace = await getWorkspace(user, {
    includeOverview: false,
    reader: db,
    backupRows: {
      preferences: prefRows,
      studyCards: studyCardRows,
      ownedDecks,
      ownedQuestions,
      ownedReleases: ownReleases,
    },
  });
  const cutoff = new Date(Date.now() - TRASH_RETENTION_MS);
  const threads = await db
    .select()
    .from(conversations)
    .where(eq(conversations.userId, user.id));
  const rawImports = await db
    .select({
      record: importFields,
      rawJson: sql<string>`to_json(${imports.raw})::text`,
    })
    .from(imports)
    .where(
      and(
        eq(imports.userId, user.id),
        or(
          eq(imports.status, "complete"),
          exists(
            db
              .select({ id: questions.id })
              .from(questions)
              .where(
                and(
                  eq(questions.ownerId, user.id),
                  eq(questions.importId, imports.id),
                  isNull(questions.purgedAt),
                  or(
                    isNull(questions.deletedAt),
                    gt(questions.deletedAt, cutoff),
                  ),
                ),
              ),
          ),
        ),
      ),
    );
  const logs = await db
    .select()
    .from(reviewEvents)
    .where(eq(reviewEvents.userId, user.id));
  const subRows = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.userId, user.id));
  const trashRows = await db
    .select(storedQuestionFields)
    .from(questions)
    .where(
      and(
        eq(questions.ownerId, user.id),
        gt(questions.deletedAt, cutoff),
        isNull(questions.purgedAt),
      ),
    );
  const sourceMap = new Map(ownedQuestions.map((row) => [row.id, row]));
  const referencedImportIds = new Set<string>();
  for (const row of ownedQuestions) {
    if (row.importId) referencedImportIds.add(row.importId);
  }
  for (const row of trashRows) {
    if (row.importId) referencedImportIds.add(row.importId);
  }
  const exportedImports = rawImports
    .filter(
      ({ record }) =>
        record.status === "complete" || referencedImportIds.has(record.id),
    )
    .map(({ record, rawJson }) => ({
      ...record,
      raw: JSON.parse(rawJson),
    }));
  const chat = threads.length
    ? await db
        .select()
        .from(messages)
        .where(
          inArray(
            messages.conversationId,
            threads.map((t) => t.id),
          ),
        )
    : [];
  const chatByThread = new Map<string, typeof chat>();
  for (const message of chat) {
    const threadMessages = chatByThread.get(message.conversationId) ?? [];
    threadMessages.push(message);
    chatByThread.set(message.conversationId, threadMessages);
  }
  const pref = prefRows[0];
  return {
    format: "shiyi-backup",
    version: 3,
    exportedAt: new Date().toISOString(),
    user: workspace.user,
    preferences: {
      dailyGoal: pref?.dailyGoal ?? workspace.settings.dailyGoal,
      dailyNewLimit: pref?.dailyNewLimit ?? workspace.settings.dailyNewLimit,
      theme: pref?.theme ?? workspace.settings.theme,
      timeZone: pref?.timeZone ?? workspace.settings.timeZone,
    },
    decks: workspace.decks,
    releases: ownReleases,
    subscriptions: subRows,
    followedAuthors: workspace.followedAuthors ?? [],
    conceptFolders: workspace.conceptFolders,
    concepts: workspace.concepts,
    questions: workspace.questions.map((q) => {
      if (!q.isOwner) return q;
      const source = sourceMap.get(q.id);
      return {
        ...q,
        sourceText: source?.sourceText ?? "",
        importId: source?.importId ?? null,
      };
    }),
    trash: trashRows.map((q) => ({
      ...q,
      expiresAt: questionExpiresAt(q.deletedAt!).toISOString(),
    })),
    personalStudyState: studyCardRows,
    reviews: logs,
    imports: exportedImports,
    conversations: threads.map((t) => ({
      ...t,
      messages: chatByThread.get(t.id) ?? [],
    })),
  };
}

export const GET = route(async (request, user) =>
  withBackupOperation(user.id, async () => {
    const compressed =
      new URL(request.url).searchParams.get("format") === "gzip";
    await cleanupExpiredQuestions({ userId: user.id });
    await cleanupOrphanedImportPreviews({ userId: user.id });
    await ensureWorkspace(user.id);
    const db = await getDb();
    // The account may change while exporting; take all tables from one snapshot.
    const backup = await db.transaction((tx) => collectBackup(user, tx), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    const bytes = await encodeBackup(
      serializePersonalBackup(backup),
      compressed,
      request.signal,
    );
    const date = backup.exportedAt.slice(0, 10);
    const extension = compressed ? "json.gz" : "json";
    return new Response(bytes, {
      headers: {
        "Content-Type": compressed
          ? "application/gzip"
          : "application/json; charset=utf-8",
        "Content-Length": String(bytes.length),
        "Content-Disposition": `attachment; filename="shiyi-backup-${date}.${extension}"`,
      },
    });
  }),
);
