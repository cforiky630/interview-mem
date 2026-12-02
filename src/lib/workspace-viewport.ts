import {
  buildFolderIndex,
  findExactDuplicateClusters,
  folderQuestionScope,
  sortQuestionsList,
} from "./folders";
import { buildReviewQueue, hasQuestionAnswer } from "./review-queue";
import type { RouteState } from "./navigation";
import type { QuestionView, Workspace } from "./types";

export const WORKSPACE_PAGE_SIZE = 40;
export const WORKSPACE_MAX_WINDOW = 2_000;

type LibraryViewport = {
  kind: "library";
  folderId: string | null;
  groupId: string | null;
  quick: "favorites" | "inbox" | "archived" | null;
  limit?: number;
  shell?: boolean;
};
export type WorkspaceViewport =
  | LibraryViewport
  | { kind: "today" }
  | { kind: "question"; questionId: string };

export type DashboardOverview = {
  queueIds: string[];
  weakIds: string[];
  focusIds: string[];
  remainingNew: number;
  missing: number;
  unansweredByDeck: [string | null, number][];
  activeCount: number;
  masteredCount: number;
  learningCount: number;
};

export type LibraryQuickCounts = {
  all: number;
  favorites: number;
  inbox: number;
  archived: number;
  duplicates: number;
};

export type LibraryOverview = LibraryQuickCounts & {
  tags: string[];
  total: number;
  sessionReady: number;
  cramCount: number;
  groupDirectCounts: [string, number][];
};

export type WorkspacePreview =
  | ({ kind: "today" } & { dashboard: DashboardOverview })
  | (LibraryViewport & { library: LibraryOverview })
  | { kind: "question"; questionId: string };

export function viewportFromRoute(route: RouteState): WorkspaceViewport | null {
  if (route.view === "today") return { kind: "today" };
  if (route.view === "question" && route.questionId)
    return { kind: "question", questionId: route.questionId };
  const quick = route.view === "library" ? route.quickView : route.view;
  if (quick === "favorites" || quick === "inbox" || quick === "archived") {
    return { kind: "library", folderId: null, groupId: null, quick };
  }
  if (route.view !== "library" || route.quickView) return null;
  return {
    kind: "library",
    folderId: route.deckId ?? null,
    groupId: route.groupId ?? null,
    quick: null,
  };
}

export function viewportQuery(view: WorkspaceViewport | null) {
  const query = new URLSearchParams();
  if (!view) return query;
  query.set("view", view.kind);
  if (view.kind === "question") query.set("questionId", view.questionId);
  if (view.kind === "library") {
    if (view.folderId) query.set("folder", view.folderId);
    if (view.groupId) query.set("group", view.groupId);
    if (view.quick) query.set("quick", view.quick);
  }
  return query;
}

export function dashboardOverview(data: Workspace): DashboardOverview {
  const { active, queue, remainingNew } = buildReviewQueue(data.questions, {
    dailyNewLimit: data.settings.dailyNewLimit,
    newLearnedToday: data.stats.newLearnedToday,
  });
  const unanswered = data.questions.filter(
    (question) => !question.archived && !hasQuestionAnswer(question),
  );
  const unansweredByDeck = new Map<string | null, number>();
  for (const question of unanswered)
    unansweredByDeck.set(
      question.deckId,
      (unansweredByDeck.get(question.deckId) ?? 0) + 1,
    );
  const weakIds = active
    .filter((question) => (question.fsrs?.lapses ?? 0) >= 1)
    .sort(
      (a, b) =>
        (b.fsrs?.lapses ?? 0) - (a.fsrs?.lapses ?? 0) ||
        (b.fsrs?.difficulty ?? 0) - (a.fsrs?.difficulty ?? 0),
    )
    .slice(0, 5)
    .map((question) => question.id);
  const focusIds = new Set<string>();
  if (!weakIds.length) {
    for (const question of data.questions) {
      if (!question.archived && question.favorite) focusIds.add(question.id);
      if (focusIds.size >= 4) break;
    }
    if (focusIds.size < 4)
      for (const question of unanswered) {
        if (question.isOwner) focusIds.add(question.id);
        if (focusIds.size >= 4) break;
      }
  }
  const masteredCount = active.filter(
    (question) =>
      question.fsrs && question.fsrs.reps >= 2 && question.fsrs.stability >= 14,
  ).length;
  return {
    queueIds: queue.slice(0, 12).map((question) => question.id),
    weakIds,
    focusIds: [...focusIds],
    remainingNew,
    missing: unanswered.filter((question) => question.isOwner).length,
    unansweredByDeck: [...unansweredByDeck],
    activeCount: active.length,
    masteredCount,
    learningCount:
      active.filter((question) => question.fsrs).length - masteredCount,
  };
}

export function libraryBrowseQuestions(data: Workspace, view: LibraryViewport) {
  const deck = data.decks.find(({ id }) => id === view.folderId);
  const groups = new Set(deck?.groups.map(({ id }) => id));
  const group = view.groupId && groups.has(view.groupId) ? view.groupId : null;
  return data.questions.filter((question) => {
    if (view.quick === "archived") return question.archived;
    if (question.archived) return false;
    if (view.quick === "favorites") return question.favorite;
    if (view.quick === "inbox")
      return question.isOwner && question.needsEditing;
    if (deck && !deck.isOwner)
      return (
        question.deckId === deck.id &&
        (group
          ? question.groupId === group
          : !question.groupId || !groups.has(question.groupId))
      );
    return question.isOwner && question.deckId === (deck?.id ?? null);
  });
}

export function libraryTags(
  questions: readonly Pick<QuestionView, "tags">[],
  tagCounts: Iterable<[string, number]> = [],
) {
  const counts = new Map(tagCounts);
  for (const question of questions)
    for (const tag of question.tags)
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))
    .slice(0, 12)
    .map(([tag]) => tag);
}

export function libraryQuickCounts(questions: QuestionView[]): LibraryQuickCounts {
  const active = questions.filter((question) => !question.archived);
  return {
    all: active.length,
    favorites: active.filter((question) => question.favorite).length,
    archived: questions.length - active.length,
    inbox: active.filter((question) => question.isOwner && question.needsEditing).length,
    duplicates: findExactDuplicateClusters(questions).length,
  };
}

export function projectWorkspaceViewport(
  data: Workspace,
  view: WorkspaceViewport,
): Workspace {
  if (view.kind === "question") {
    return {
      ...data,
      preview: view,
      questions: data.questions.filter(
        (question) => question.id === view.questionId,
      ),
    };
  }
  if (view.kind === "today") {
    const dashboard = dashboardOverview(data);
    const ids = new Set([
      ...dashboard.queueIds,
      ...dashboard.weakIds,
      ...dashboard.focusIds,
    ]);
    return {
      ...data,
      preview: { ...view, dashboard },
      questions: data.questions.filter((question) => ids.has(question.id)),
    };
  }

  if (view.kind === "library" && view.shell) {
    return {
      ...data,
      preview: {
        ...view,
        library: {
          ...(data.libraryCounts ?? libraryQuickCounts(data.questions)),
          tags: [],
          total: 0,
          sessionReady: 0,
          cramCount: 0,
          groupDirectCounts: [],
        },
      },
      questions: [],
    };
  }

  const pool = libraryBrowseQuestions(data, view);
  const active = data.questions.filter((question) => !question.archived);
  const scopedDeck = data.decks.find(({ id }) => id === view.folderId);
  const groupIds = new Set(scopedDeck?.groups.map(({ id }) => id));
  const groupDirectCounts = new Map<string, number>();
  for (const question of active) {
    const group = question.groupId;
    if (question.deckId === scopedDeck?.id && group && groupIds.has(group)) {
      groupDirectCounts.set(group, (groupDirectCounts.get(group) ?? 0) + 1);
    }
  }
  const folderReview = view.quick
    ? null
    : buildReviewQueue(data.questions, {
        dailyNewLimit: data.settings.dailyNewLimit,
        newLearnedToday: data.stats.newLearnedToday,
        ...folderQuestionScope(
          buildFolderIndex(data.decks),
          scopedDeck?.id ?? null,
          view.groupId,
        ),
      });
  const library: LibraryOverview = {
    ...(data.libraryCounts ?? libraryQuickCounts(data.questions)),
    tags: libraryTags(pool),
    total: pool.length,
    sessionReady: folderReview?.queue.length ?? 0,
    cramCount: folderReview?.active.length ?? 0,
    groupDirectCounts: [...groupDirectCounts],
  };
  return {
    ...data,
    preview: { ...view, library },
    questions: sortQuestionsList(pool, "name").slice(
      0,
      view.limit ?? WORKSPACE_PAGE_SIZE,
    ),
  };
}
