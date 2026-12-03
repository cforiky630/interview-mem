import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detailCoversWorkspaceState,
  keepLoadedDetail,
} from "../src/lib/question-detail";
import type { QuestionView } from "../src/lib/types";

const timestamp = "2026-01-01T00:00:00.000Z";
const savedQuestion: QuestionView = {
  id: "question",
  detailLoaded: true,
  deckId: null,
  groupId: null,
  position: 0,
  parentId: null,
  title: "A saved question",
  answer: "A saved answer",
  tags: [],
  revision: 1,
  majorRevision: 1,
  needsEditing: false,
  archived: false,
  createdAt: timestamp,
  updatedAt: timestamp,
  isOwner: true,
  deckTitle: "",
  note: "",
  noteVersion: 0,
  annotations: [],
  annotationsVersion: 0,
  favorite: false,
  fsrs: null,
  studyVersion: 0,
  reviewedRevision: 0,
};

const summary: QuestionView = {
  ...savedQuestion,
  answer: "",
  detailLoaded: false,
  duplicateKey: "server-duplicate-key",
};

test("the first summary keeps a newly saved answer loaded while adding the duplicate key", () => {
  const merged = keepLoadedDetail(savedQuestion, summary, true);

  assert.equal(merged.answer, savedQuestion.answer);
  assert.equal(merged.detailLoaded, true);
  assert.equal(merged.detailStale, false);
  assert.equal(merged.detailTarget, undefined);
  assert.equal(merged.duplicateKey, summary.duplicateKey);
  assert.equal(keepLoadedDetail(savedQuestion, summary).detailStale, true);
});

test("a newer summary preserves visible detail and rejects old note and annotation versions independently", () => {
  const previous: QuestionView = {
    ...savedQuestion,
    duplicateKey: summary.duplicateKey,
    note: "My loaded note",
    noteVersion: 1,
    annotations: [
      {
        id: "annotation",
        quote: savedQuestion.answer,
        comment: "My loaded annotation",
        color: "accent",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
    annotationsVersion: 1,
  };
  const merged = keepLoadedDetail(previous, {
    ...summary,
    noteVersion: 2,
    annotationsVersion: 2,
  });
  const latest = { ...previous, noteVersion: 2, annotationsVersion: 2 };

  assert.equal(merged.note, previous.note);
  assert.equal(merged.noteVersion, previous.noteVersion);
  assert.deepEqual(merged.annotations, previous.annotations);
  assert.equal(merged.annotationsVersion, previous.annotationsVersion);
  assert.equal(merged.detailStale, true);
  assert.deepEqual(merged.detailTarget, {
    revision: summary.revision,
    noteVersion: latest.noteVersion,
    annotationsVersion: latest.annotationsVersion,
  });
  assert.equal(
    detailCoversWorkspaceState(merged, { ...latest, noteVersion: 1 }),
    false,
  );
  assert.equal(
    detailCoversWorkspaceState(merged, { ...latest, annotationsVersion: 1 }),
    false,
  );
  assert.equal(detailCoversWorkspaceState(merged, latest), true);
});
