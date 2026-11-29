import type { QuestionView } from "./types";

export type ReviewQueueEntry = Pick<QuestionView, "id" | "studyVersion">;

export type ReviewSession = {
  id: string;
  originSearch: string;
  mode: "fsrs" | "cram";
  label: string;
  queue: ReviewQueueEntry[];
  index: number;
  results: { questionId: string; rating: number }[];
  eventId: string;
  revealedRevision: number | null;
};

function reviewSessionKey(userId: string) {
  return `shiyi.review-session.v1:${userId}`;
}

export function readReviewSession(userId: string): ReviewSession | null {
  try {
    const raw = window.sessionStorage.getItem(reviewSessionKey(userId));
    if (!raw) return null;
    const session = JSON.parse(raw) as ReviewSession | null;
    if (
      !session ||
      typeof session.id !== "string" ||
      typeof session.eventId !== "string" ||
      typeof session.originSearch !== "string" ||
      typeof session.label !== "string" ||
      (session.revealedRevision !== null &&
        (!Number.isInteger(session.revealedRevision) ||
          session.revealedRevision < 1)) ||
      (session.mode !== "fsrs" && session.mode !== "cram") ||
      !Array.isArray(session.queue) ||
      !Number.isInteger(session.index) ||
      session.index < 0 ||
      session.index > session.queue.length ||
      !session.queue.every(
        (item) =>
          item &&
          typeof item.id === "string" &&
          Number.isInteger(item.studyVersion) &&
          item.studyVersion >= 0,
      ) ||
      !Array.isArray(session.results) ||
      session.results.length > session.index ||
      !session.results.every(
        (item) =>
          item &&
          typeof item.questionId === "string" &&
          Number.isInteger(item.rating) &&
          item.rating >= 1 &&
          item.rating <= 4,
      )
    )
      return null;
    return session;
  } catch {
    return null;
  }
}

export function saveReviewSession(
  userId: string,
  session: ReviewSession | null,
) {
  try {
    const key = reviewSessionKey(userId);
    if (session) window.sessionStorage.setItem(key, JSON.stringify(session));
    else window.sessionStorage.removeItem(key);
  } catch {
    // The in-memory session still works when browser storage is unavailable.
  }
}
