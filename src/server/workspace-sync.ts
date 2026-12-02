import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb, type Database } from "@/db";
import { dateKey } from "@/lib/utils";
import { hasQuestionAnswer } from "@/lib/review-queue";
import type { Workspace, WorkspaceSyncResponse } from "@/lib/types";
import {
  projectWorkspaceViewport,
  libraryQuickCounts,
  WORKSPACE_MAX_WINDOW,
  WORKSPACE_PAGE_SIZE,
  type WorkspaceViewport,
} from "@/lib/workspace-viewport";
import type { Identity } from "./api";
import { AppError } from "./errors";
import { loadUserConceptSnapshotInTx } from "./concepts";
import { deckIdSchema, questionIdSchema } from "./resource-ids";
import {
  ensureWorkspace,
  getWorkspace,
  readChangedOwnedQuestions,
  readQuestionDetail,
  readWorkspaceCardPatches,
  readWorkspaceReviewOverview,
} from "./workspace";

type Reader = Pick<Database, "select" | "execute">;
type Stamp = {
  snapshot: string;
  dependencies: string;
  ready: boolean;
  timeZone: string;
};
type Cursor = Pick<Stamp, "snapshot" | "dependencies"> & {
  user: string;
  issued: number;
  until: number;
};

const maxCursorAge = 86_400_000;
const maxChanges = 500;
const readSnapshot = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

export function readWorkspaceViewport(
  params: URLSearchParams,
): WorkspaceViewport | undefined {
  const kind = params.get("view");
  if (kind === "today") return { kind };
  if (kind === "question") {
    const id = questionIdSchema.safeParse(params.get("questionId"));
    return id.success ? { kind, questionId: id.data } : undefined;
  }
  if (kind === "library") {
    const folder = deckIdSchema.safeParse(params.get("folder"));
    const group = deckIdSchema.safeParse(params.get("group"));
    const quick = params.get("quick");
    const requested = Number(params.get("limit"));
    const limit =
      Number.isSafeInteger(requested) && requested > WORKSPACE_PAGE_SIZE
        ? Math.min(requested, WORKSPACE_MAX_WINDOW)
        : undefined;
    return {
      kind,
      folderId: folder.success ? folder.data : null,
      groupId: group.success ? group.data : null,
      quick:
        quick === "favorites" || quick === "inbox" || quick === "archived"
          ? quick
          : null,
      limit,
      shell: params.get("shell") === "1" ? true : undefined,
    };
  }
}

function cursorSignature(data: string) {
  return createHmac("sha256", process.env.BETTER_AUTH_SECRET!)
    .update("shiyi-workspace-v2\0")
    .update(data)
    .digest();
}

function readCursor(token: string, user: string, now: number): Cursor | null {
  if (!token || token.length > 24_000) return null;
  const [data, signature, suffix] = token.split(".");
  if (!data || !signature || suffix !== undefined) return null;
  const provided = Buffer.from(signature, "base64url");
  const expected = cursorSignature(data);
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  )
    return null;
  try {
    const cursor = JSON.parse(
      Buffer.from(data, "base64url").toString(),
    ) as Cursor;
    return cursor.user === user &&
      cursor.issued <= now &&
      now - cursor.issued < maxCursorAge
      ? cursor
      : null;
  } catch {
    return null;
  }
}

function writeCursor(stamp: Stamp, user: string, now: number, until: number) {
  const { snapshot, dependencies } = stamp;
  const value: Cursor = { snapshot, dependencies, user, issued: now, until };
  const data = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${data}.${cursorSignature(data).toString("base64url")}`;
}

async function workspaceStamp(db: Reader, user: string): Promise<Stamp> {
  const { rows } = await db.execute<Stamp>(sql`
    select pg_current_snapshot()::text as snapshot,
      exists(select 1 from preferences where user_id = ${user}) as ready,
      coalesce((select time_zone from preferences where user_id = ${user}), 'Asia/Shanghai') as "timeZone",
      md5(concat(
        (select jsonb_agg(jsonb_build_array(d.id, d.published_version, d.visibility, d.deleted_at,
          d.updated_at, u.name) order by d.id)
         from subscriptions s join decks d on d.id = s.deck_id join users u on u.id = d.owner_id
         where s.user_id = ${user}),
        '|',
        (select jsonb_agg(jsonb_build_array(id, name, published) order by id)
         from (select u.id, u.name,
            (select count(*) from decks d where d.owner_id = a.author_id and d.visibility = 'public'
              and d.published_version > 0 and d.deleted_at is null) as published
          from author_subscriptions a join users u on u.id = a.author_id
          where a.follower_id = ${user}) as followed)
      )) as dependencies
  `);
  return rows[0];
}

function nextLocalDay(now: number, zone: string): number {
  const today = dateKey(new Date(now), zone);
  let lower = now;
  let upper = now + 36 * 3_600_000;
  while (upper - lower > 1_000) {
    const middle = Math.floor((lower + upper) / 2);
    if (dateKey(new Date(middle), zone) === today) lower = middle;
    else upper = middle;
  }
  return upper;
}

function nextDue(
  now: number,
  deadline: number,
  cards: readonly { fsrs: Workspace["questions"][number]["fsrs"] }[],
) {
  for (const card of cards) {
    const due = card.fsrs ? Date.parse(card.fsrs.due) : NaN;
    if (due > now && due < deadline) deadline = due;
  }
  return deadline;
}

async function snapshotWorkspace(
  db: Reader,
  user: Identity,
  stamp: Stamp,
  now: number,
  questionId?: string,
  view?: WorkspaceViewport,
) {
  const workspace = await getWorkspace(user, {
    reader: db,
    includeReviewAnswers: false,
    includeRecentReviews: !view,
    compact: true,
  });
  if (view) workspace.libraryCounts = libraryQuickCounts(workspace.questions);
  let deadline = nextLocalDay(now, workspace.settings.timeZone);
  deadline = nextDue(
    now,
    deadline,
    workspace.questions.filter((q) => !q.archived && hasQuestionAnswer(q)),
  );
  questionId ??= view?.kind === "question" ? view.questionId : undefined;
  if (questionId) {
    const match = workspace.questions.find((q) => q.id === questionId);
    if (match) {
      const detail = await readQuestionDetail(user.id, questionId, db);
      Object.assign(match, {
        answer: detail.answer,
        note: detail.note,
        annotations: detail.annotations,
        validation: detail.validation,
        fsrs: detail.fsrs,
        detailLoaded: true,
      });
    }
  }
  return {
    cursor: writeCursor(stamp, user.id, now, deadline),
    workspace: view ? projectWorkspaceViewport(workspace, view) : workspace,
  };
}

export async function bootstrapWorkspace(
  user: Identity,
  questionId?: string,
  view?: WorkspaceViewport,
) {
  const db = await getDb();
  const load = () =>
    db.transaction(async (tx) => {
      const stamp = await workspaceStamp(tx, user.id);
      return stamp.ready
        ? snapshotWorkspace(tx, user, stamp, Date.now(), questionId, view)
        : null;
    }, readSnapshot);
  const initial = await load();
  if (initial) return initial;
  await ensureWorkspace(user.id);
  const created = await load();
  if (!created) throw new AppError(503, "资料暂时无法读取。");
  return created;
}

export async function readWorkspaceChanges(
  user: Identity,
  token: string,
  view?: WorkspaceViewport,
): Promise<WorkspaceSyncResponse> {
  const now = Date.now();
  const cursor = readCursor(token, user.id, now);
  if (!cursor) return bootstrapWorkspace(user, undefined, view);

  const db = await getDb();
  return db.transaction(async (tx) => {
    const stamp = await workspaceStamp(tx, user.id);
    if (!stamp.ready || stamp.dependencies !== cursor.dependencies)
      return snapshotWorkspace(tx, user, stamp, now, undefined, view);

    const delta = await tx.execute<{ kind: string; record_id: string }>(sql`
      with baseline as (select ${cursor.snapshot}::pg_snapshot as snapshot)
      select distinct kind, record_id from workspace_changes, baseline
      where user_id = ${user.id}
        and transaction_id >= pg_snapshot_xmin(snapshot)::text::bigint
        and not pg_visible_in_snapshot(transaction_id::text::xid8, snapshot)
      limit ${maxChanges + 1}
    `);
    const changes = delta.rows;
    if (changes.length > maxChanges)
      return snapshotWorkspace(tx, user, stamp, now, undefined, view);
    if (view) {
      if (
        cursor.until > now &&
        changes.every(
          ({ kind }) =>
            kind === "card" ||
            (view.kind === "question" && kind === "favorite"),
        )
      ) {
        const cardIds = changes
          .filter(
            ({ kind, record_id }) =>
              kind === "card" &&
              (view.kind !== "question" || record_id === view.questionId),
          )
          .map(({ record_id }) => record_id);
        const cards = await readWorkspaceCardPatches(tx, user.id, cardIds);
        return {
          cursor: writeCursor(
            stamp,
            user.id,
            now,
            nextDue(now, cursor.until, cards),
          ),
          ...(cards.length ? { cards } : {}),
        };
      }
      return snapshotWorkspace(tx, user, stamp, now, undefined, view);
    }
    if (changes.some(({ kind }) => kind === "layout" || kind === "settings"))
      return snapshotWorkspace(tx, user, stamp, now);

    const ownedIds = changes
      .filter((row) => row.kind === "question")
      .map((row) => row.record_id);
    const cardIds = changes
      .filter((row) => row.kind === "card")
      .map((row) => row.record_id);
    const refreshOverview =
      cursor.until <= now || changes.some((row) => row.kind === "history");
    const previousFolderIds = changes
      .filter((row) => row.kind === "previous_folder")
      .map((row) => row.record_id);
    const { questions, affectsPublications } = await readChangedOwnedQuestions(
      tx,
      user.id,
      ownedIds,
      previousFolderIds,
    );
    if (affectsPublications) return snapshotWorkspace(tx, user, stamp, now);
    const cards = await readWorkspaceCardPatches(tx, user.id, cardIds);
    const overview = refreshOverview
      ? await readWorkspaceReviewOverview(tx, user.id, stamp.timeZone, now)
      : undefined;
    const concepts = changes.some((row) => row.kind === "concept")
      ? await loadUserConceptSnapshotInTx(tx, user.id)
      : undefined;
    const visible = new Set(questions.map((question) => question.id));
    let startingDeadline = cursor.until;
    if (startingDeadline <= now) {
      startingDeadline = nextLocalDay(now, stamp.timeZone);
      const dueDates = await tx.execute<{ due: string }>(sql`
        select fsrs->>'due' as due from study_cards where user_id = ${user.id} and fsrs is not null
      `);
      for (const { due } of dueDates.rows) {
        const dueAt = Date.parse(due);
        if (dueAt > now && dueAt < startingDeadline) startingDeadline = dueAt;
      }
    }
    const until = nextDue(now, startingDeadline, [...questions, ...cards]);
    return {
      cursor: writeCursor(stamp, user.id, now, until),
      ...(ownedIds.length
        ? { questions, removed: ownedIds.filter((id) => !visible.has(id)) }
        : {}),
      ...(cards.length ? { cards } : {}),
      ...(overview ? { overview } : {}),
      ...(concepts ? { concepts } : {}),
    };
  }, readSnapshot);
}
