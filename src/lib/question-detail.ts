import type { QuestionDetailVersions, QuestionView } from "./types";

export type QuestionDetail = Pick<
  QuestionView,
  | "id"
  | "title"
  | "answer"
  | "tags"
  | "revision"
  | "majorRevision"
  | "archived"
  | "needsEditing"
  | "validation"
  | "note"
  | "noteVersion"
  | "annotations"
  | "annotationsVersion"
  | "favorite"
  | "fsrs"
  | "studyVersion"
  | "reviewedRevision"
  | "releaseVersion"
>;

export function detailVersions(question: QuestionView): QuestionDetailVersions {
  const { revision, noteVersion, annotationsVersion } = question;
  return { revision, noteVersion, annotationsVersion };
}

export function detailCoversWorkspaceState(
  latest: QuestionView,
  detail: QuestionDetail,
): boolean {
  const target = latest.detailTarget ?? latest;
  return (
    detail.revision >= target.revision &&
    detail.noteVersion >= target.noteVersion &&
    detail.annotationsVersion >= target.annotationsVersion &&
    detail.studyVersion >= latest.studyVersion &&
    (detail.releaseVersion === undefined ||
      detail.releaseVersion === latest.releaseVersion)
  );
}

export function keepLoadedDetail(
  previous: QuestionView | undefined,
  next: QuestionView,
  justCreated = false,
): QuestionView {
  if (
    !previous ||
    previous.detailLoaded === false ||
    next.detailLoaded !== false
  )
    return next;
  // The creation response supplies the body and revision without a duplicate key.
  const stale =
    previous.detailStale ||
    previous.revision !== next.revision ||
    (previous.duplicateKey !== next.duplicateKey &&
      !(justCreated && previous.duplicateKey === undefined)) ||
    previous.releaseVersion !== next.releaseVersion ||
    previous.noteVersion !== next.noteVersion ||
    previous.annotationsVersion !== next.annotationsVersion;
  return {
    ...next,
    detailLoaded: true,
    detailStale: Boolean(stale),
    answer: previous.answer,
    note: previous.note,
    annotations: previous.annotations,
    validation: previous.validation,
    ...(stale
      ? { ...detailVersions(previous), detailTarget: detailVersions(next) }
      : {}),
    fsrs:
      previous.studyVersion === next.studyVersion ? previous.fsrs : next.fsrs,
  };
}
