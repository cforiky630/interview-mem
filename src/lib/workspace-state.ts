import { buildFolderIndex } from "./folders";
import { detailVersions, keepLoadedDetail } from "./question-detail";
import { hasQuestionAnswer, isQuestionDue } from "./review-queue";
import type {
  DeckView,
  QuestionView,
  Workspace,
  WorkspaceSyncResponse,
} from "./types";

export function recomputeDeckCounts(
  decks: DeckView[],
  questions: QuestionView[],
  now: number,
): { decks: DeckView[]; total: number; due: number; newCount: number } {
  const grouped = new Map<string, QuestionView[]>();
  let total = 0;
  let due = 0;
  let newCount = 0;
  for (const q of questions) {
    if (q.archived) continue;
    total += 1;
    const answered = hasQuestionAnswer(q);
    if (answered) {
      if (isQuestionDue(q, now)) due += 1;
      else if (!q.fsrs) newCount += 1;
    }
    if (q.deckId) {
      const list = grouped.get(q.deckId);
      if (list) list.push(q);
      else grouped.set(q.deckId, [q]);
    }
  }
  const folderIndex = buildFolderIndex(decks);
  const nextDecks = decks.map((deck) => {
    if (deck.isOwner) {
      const subtreeIds = folderIndex.subtreeOwnedIds(deck.id);
      const directActive = grouped.get(deck.id) ?? [];
      let count = 0;
      let folderDue = 0;
      let folderNew = 0;
      for (const fid of subtreeIds) {
        const list = grouped.get(fid);
        if (!list) continue;
        for (const q of list) {
          count += 1;
          if (!hasQuestionAnswer(q)) continue;
          if (isQuestionDue(q, now)) folderDue += 1;
          else if (!q.fsrs) folderNew += 1;
        }
      }
      return {
        ...deck,
        directCount: directActive.length,
        count,
        due: folderDue,
        newCount: folderNew,
      };
    }
    const active = grouped.get(deck.id) ?? [];
    const eligible = active.filter(hasQuestionAnswer);
    return {
      ...deck,
      directCount: active.filter((question) => !question.groupId).length,
      count: active.length,
      due: eligible.filter((q) => isQuestionDue(q, now)).length,
      newCount: eligible.filter((q) => !q.fsrs).length,
    };
  });
  return { decks: nextDecks, total, due, newCount };
}

export function applyWorkspaceChanges(
  current: Workspace,
  response: WorkspaceSyncResponse,
  createdQuestionId?: string,
): Workspace {
  if ("workspace" in response) {
    const byId = new Map(
      current.questions.map((question) => [question.id, question]),
    );
    const questions = response.workspace.questions.map((question) =>
      keepLoadedDetail(
        byId.get(question.id),
        question,
        question.id === createdQuestionId,
      ),
    );
    const preview = response.workspace.preview;
    const created = createdQuestionId ? byId.get(createdQuestionId) : undefined;
    // A projected workspace can omit the newly saved question while its reader is open.
    if (
      created &&
      preview &&
      !(preview.kind === "question" && preview.questionId === created.id) &&
      !questions.some((question) => question.id === created.id)
    ) {
      questions.push(created);
    }
    return { ...response.workspace, questions };
  }

  const updates = new Map(
    response.questions?.map((question) => [question.id, question]),
  );
  const cards = new Map(response.cards?.map((card) => [card.id, card]));
  const removed = new Set(response.removed);
  if (
    !updates.size &&
    !cards.size &&
    !removed.size &&
    !response.overview &&
    !response.concepts
  )
    return current;
  let refreshCounts =
    updates.size > 0 || removed.size > 0 || Boolean(response.overview);
  let changed = refreshCounts || Boolean(response.concepts);
  const nextQuestions: QuestionView[] = [];
  for (const previous of current.questions) {
    if (removed.has(previous.id)) continue;
    const update = updates.get(previous.id);
    const card = cards.get(previous.id);
    let next = update
      ? keepLoadedDetail(previous, update, previous.id === createdQuestionId)
      : previous;
    updates.delete(previous.id);
    const target = next.detailTarget ?? next;
    if (
      card &&
      (next.favorite !== card.favorite ||
        target.noteVersion !== card.noteVersion ||
        target.annotationsVersion !== card.annotationsVersion ||
        next.studyVersion !== card.studyVersion)
    ) {
      const detailChanged =
        target.noteVersion !== card.noteVersion ||
        target.annotationsVersion !== card.annotationsVersion;
      const reviewChanged = next.studyVersion !== card.studyVersion;
      if (reviewChanged) refreshCounts = true;
      next = {
        ...next,
        ...card,
        noteLength: card.noteLength ?? 0,
        annotationCount: card.annotationCount ?? 0,
        fsrs: reviewChanged ? card.fsrs : next.fsrs,
        ...(next.detailLoaded !== false && (next.detailStale || detailChanged)
          ? {
              ...detailVersions(next),
              detailStale: true,
              detailTarget: {
                revision: target.revision,
                noteVersion: card.noteVersion,
                annotationsVersion: card.annotationsVersion,
              },
            }
          : {}),
      };
      changed = true;
    }
    nextQuestions.push(next);
  }
  nextQuestions.push(...updates.values());
  if (!changed) return current;
  if (response.questions?.length)
    nextQuestions.sort(
      (a, b) =>
        Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
        a.id.localeCompare(b.id),
    );

  let next: Workspace = {
    ...current,
    ...response.concepts,
    questions: nextQuestions,
  };
  if (response.overview) {
    const titles = new Map(
      nextQuestions.map((question) => [question.id, question.title]),
    );
    next = {
      ...next,
      activity: response.overview.activity,
      stats: { ...next.stats, ...response.overview.stats },
      recentReviews: response.overview.recentReviews.map((review) =>
        review.title === "已归档题目" && titles.has(review.questionId)
          ? { ...review, title: titles.get(review.questionId)! }
          : review,
      ),
    };
  }
  if (!refreshCounts || next.preview) return next;
  const { decks, due, newCount, total } = recomputeDeckCounts(
    next.decks,
    nextQuestions,
    Date.now(),
  );
  return {
    ...next,
    decks,
    stats: { ...next.stats, due, new: newCount, total },
  };
}
