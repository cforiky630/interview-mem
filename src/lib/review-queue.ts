import type { QuestionView } from "./types";

export const MAX_REVIEW_ANSWER_LENGTH = 20_000;

export type QuestionScope = {
  deckIds?: ReadonlySet<string | null>;
  groupIds?: ReadonlySet<string>;
};

export function isInQuestionScope(
  question: Pick<QuestionView, "deckId" | "groupId">,
  scope: QuestionScope,
) {
  return (
    (!scope.deckIds || scope.deckIds.has(question.deckId)) &&
    (!scope.groupIds || (!!question.groupId && scope.groupIds.has(question.groupId)))
  );
}

export function hasQuestionAnswer(q: Pick<QuestionView, "answer" | "hasAnswer">) {
  return q.hasAnswer ?? q.answer.trim().length > 0;
}

export function isQuestionReviewable(
  q: Pick<QuestionView, "archived" | "answer" | "hasAnswer">,
): boolean {
  return !q.archived && hasQuestionAnswer(q);
}

export function isQuestionMajorRevisionDue(
  q: Pick<QuestionView, "fsrs" | "majorRevision" | "reviewedRevision">,
): boolean {
  return Boolean(q.fsrs && q.majorRevision > q.reviewedRevision);
}

export function isQuestionDue(
  q: Pick<QuestionView, "fsrs" | "majorRevision" | "reviewedRevision">,
  now = Date.now(),
): boolean {
  if (!q.fsrs) return false;
  if (q.majorRevision > q.reviewedRevision) return true;
  return new Date(q.fsrs.due).getTime() <= now;
}

export function buildReviewQueue(
  questions: QuestionView[],
  opts: {
    dailyNewLimit: number;
    newLearnedToday: number;
    now?: number;
    deckId?: string | null;
  } & QuestionScope,
) {
  const now = opts.now ?? Date.now();
  const active = questions.filter((q) => {
    if (!isQuestionReviewable(q) || !isInQuestionScope(q, opts)) return false;
    if (opts.deckIds) return true;
    if (opts.deckId !== undefined && opts.deckId !== null)
      return q.deckId === opts.deckId;
    return true;
  });
  const majorReview = active
    .filter((q) => isQuestionMajorRevisionDue(q))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const majorIds = new Set(majorReview.map((q) => q.id));
  const dueReview = active
    .filter(
      (q) =>
        !majorIds.has(q.id) &&
        q.fsrs &&
        new Date(q.fsrs.due).getTime() <= now,
    )
    .sort(
      (a, b) =>
        new Date(a.fsrs!.due).getTime() - new Date(b.fsrs!.due).getTime(),
    );
  const remainingNew = Math.max(0, opts.dailyNewLimit - opts.newLearnedToday);
  const fresh = active.filter((q) => !q.fsrs).slice(0, remainingNew);
  return {
    active,
    majorReview,
    dueReview,
    dueCount: majorReview.length + dueReview.length,
    fresh,
    queue: [...majorReview, ...dueReview, ...fresh],
    remainingNew,
  };
}
