"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api, RequestError, type WorkspaceMutate } from "@/lib/client";
import { recomputeConceptFolderState } from "@/lib/concepts";
import { ROOT_FOLDER_LABEL, buildFolderIndex } from "@/lib/folders";
import { hasQuestionAnswer, isQuestionDue } from "@/lib/review-queue";
import { extractSubscribeParam, parseRouteFromSearch } from "@/lib/navigation";
import {
  viewportFromRoute,
  viewportQuery,
  type WorkspaceViewport,
} from "@/lib/workspace-viewport";
import { dateKey } from "@/lib/utils";
import type {
  ConceptFolderView,
  ConceptView,
  DeckView,
  FolderPlacement,
  QuestionAnnotation,
  QuestionDetailVersions,
  QuestionView,
  StoredCard,
  Workspace,
  WorkspaceSyncResponse,
} from "@/lib/types";

const FOCUS_STALE_MS = 25_000;
const POLL_INTERVAL_MS = 60_000;

function computeStreakFromActivity(
  activity: { date: string; count: number }[],
  today: string,
): number {
  const counts = new Map(activity.map((row) => [row.date, row.count]));
  let streak = 0;
  const cursor = new Date(`${today}T12:00:00Z`);
  if (!counts.has(today)) cursor.setUTCDate(cursor.getUTCDate() - 1);
  while (counts.has(cursor.toISOString().slice(0, 10))) {
    streak++;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}

function recomputeDeckCounts(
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

function refreshQuestionPaths(
  decks: DeckView[],
  questions: QuestionView[],
): QuestionView[] {
  const folderIndex = buildFolderIndex(decks);
  let anyChanged = false;
  const next = questions.map((q) => {
    if (q.isOwner) {
      const folder = q.deckId ? folderIndex.ownedById.get(q.deckId) : undefined;
      const deckTitle = folder ? folder.title : ROOT_FOLDER_LABEL;
      const folderPath = folderIndex.formatPath(q.deckId, null);
      if (q.deckTitle === deckTitle && q.folderPath === folderPath) return q;
      anyChanged = true;
      return { ...q, deckTitle, folderPath };
    }
    const folderPath = folderIndex.formatPath(q.deckId, q.groupId);
    if (q.folderPath === folderPath) return q;
    anyChanged = true;
    return { ...q, folderPath };
  });
  return anyChanged ? next : questions;
}

function upsertById<T extends { id: string }>(
  list: readonly T[],
  item: T,
): T[] {
  const idx = list.findIndex((entry) => entry.id === item.id);
  if (idx === -1) return [...list, item];
  const next = [...list];
  next[idx] = item;
  return next;
}

export function applyWorkspaceFavorites(
  workspace: Workspace,
  favorites: ReadonlyMap<string, boolean>,
): Workspace {
  if (!favorites.size) return workspace;
  let changed = false;
  let countDelta = 0;
  const questions = workspace.questions.map((question) => {
    const favorite = favorites.get(question.id);
    if (favorite === undefined || question.favorite === favorite)
      return question;
    changed = true;
    if (!question.archived) countDelta += favorite ? 1 : -1;
    return { ...question, favorite };
  });
  if (!changed) return workspace;
  const preview = workspace.preview;
  const libraryCounts = countDelta && workspace.libraryCounts
    ? { ...workspace.libraryCounts, favorites: workspace.libraryCounts.favorites + countDelta }
    : workspace.libraryCounts;
  if (!countDelta || preview?.kind !== "library")
    return { ...workspace, libraryCounts, questions };
  return {
    ...workspace,
    libraryCounts,
    questions,
    preview: {
      ...preview,
      library: {
        ...preview.library,
        favorites: preview.library.favorites + countDelta,
        total:
          preview.library.total +
          (preview.quick === "favorites" ? countDelta : 0),
      },
    },
  };
}

function syncAnnotationsForConcept(
  questions: QuestionView[],
  conceptId: string,
  patch: {
    comment?: string;
    color?: QuestionAnnotation["color"];
    unlink?: boolean;
    updatedAt?: string;
  },
  excludeQuestionId?: string,
): QuestionView[] {
  const nowIso = patch.updatedAt ?? new Date().toISOString();
  const nextComment =
    patch.comment !== undefined ? patch.comment.slice(0, 2000) : undefined;
  let anyChanged = false;
  const nextQuestions = questions.map((q) => {
    if (excludeQuestionId && q.id === excludeQuestionId) return q;
    if (!q.annotations.length) return q;
    let qChanged = false;
    const nextAnns = q.annotations.map((ann) => {
      if (ann.conceptId !== conceptId) return ann;
      qChanged = true;
      if (patch.unlink) {
        return { ...ann, conceptId: null, updatedAt: nowIso };
      }
      return {
        ...ann,
        ...(nextComment !== undefined ? { comment: nextComment } : {}),
        ...(patch.color !== undefined ? { color: patch.color } : {}),
        updatedAt: nowIso,
      };
    });
    if (!qChanged) return q;
    anyChanged = true;
    return {
      ...q,
      annotations: nextAnns,
      annotationsVersion: q.annotationsVersion + 1,
    };
  });
  return anyChanged ? nextQuestions : questions;
}

function unlinkAnnotationsForConcepts(
  questions: QuestionView[],
  conceptIds: ReadonlySet<string>,
): QuestionView[] {
  if (!conceptIds.size) return questions;
  const nowIso = new Date().toISOString();
  let anyChanged = false;
  const nextQuestions = questions.map((q) => {
    if (!q.annotations.length) return q;
    let qChanged = false;
    const nextAnns = q.annotations.map((ann) => {
      if (!ann.conceptId || !conceptIds.has(ann.conceptId)) return ann;
      qChanged = true;
      return { ...ann, conceptId: null, updatedAt: nowIso };
    });
    if (!qChanged) return q;
    anyChanged = true;
    return {
      ...q,
      annotations: nextAnns,
      annotationsVersion: q.annotationsVersion + 1,
    };
  });
  return anyChanged ? nextQuestions : questions;
}

function buildCreatedQuestionView(
  prev: Workspace,
  raw: Record<string, unknown>,
): QuestionView | null {
  if (
    typeof raw.id !== "string" ||
    typeof raw.title !== "string" ||
    typeof raw.answer !== "string"
  ) {
    return null;
  }
  const deckId = typeof raw.deckId === "string" ? raw.deckId : null;
  const folderIndex = buildFolderIndex(prev.decks);
  const folder = deckId ? folderIndex.ownedById.get(deckId) : undefined;
  const nowIso = new Date().toISOString();
  return {
    id: raw.id,
    detailLoaded: true,
    hasAnswer: Boolean(raw.answer.trim()),
    deckId,
    groupId: null,
    position: typeof raw.position === "number" ? raw.position : 0,
    parentId: typeof raw.parentId === "string" ? raw.parentId : null,
    title: raw.title,
    answer: raw.answer,
    tags: Array.isArray(raw.tags)
      ? raw.tags.filter((t): t is string => typeof t === "string")
      : [],
    revision: typeof raw.revision === "number" ? raw.revision : 1,
    majorRevision:
      typeof raw.majorRevision === "number" ? raw.majorRevision : 0,
    needsEditing:
      typeof raw.needsEditing === "boolean"
        ? raw.needsEditing
        : !raw.answer.trim(),
    archived: typeof raw.archived === "boolean" ? raw.archived : false,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso,
    isOwner: true,
    deckTitle: folder ? folder.title : ROOT_FOLDER_LABEL,
    folderPath: folderIndex.formatPath(deckId, null),
    note: "",
    noteVersion: 0,
    annotations: [],
    annotationsVersion: 0,
    favorite: false,
    fsrs: null,
    studyVersion: 0,
    reviewedRevision: 0,
    validation: null,
  };
}

export function applyLocalWorkspacePatch(
  prev: Workspace | null,
  url: string,
  payload: unknown,
  result: Record<string, unknown>,
): Workspace | null {
  if (!prev || !payload || typeof payload !== "object") return null;
  const body = payload as Record<string, unknown>;
  const action = body.action;

  if (url === "/api/reviews") {
    const questionId =
      typeof body.questionId === "string" ? body.questionId : "";
    const card = result.card as StoredCard | undefined;
    const studyVersion = result.studyVersion;
    const reviewedRevision = result.reviewedRevision;
    if (
      !questionId ||
      !card ||
      typeof card !== "object" ||
      typeof studyVersion !== "number" ||
      typeof reviewedRevision !== "number"
    ) {
      return null;
    }
    const prevQ = prev.questions.find((q) => q.id === questionId);
    const shouldKeepExistingCard =
      Boolean(prevQ) && studyVersion < prevQ!.studyVersion;
    const nextQuestions = prev.questions.map((q) =>
      q.id === questionId && !shouldKeepExistingCard
        ? {
            ...q,
            fsrs: card,
            studyVersion,
            reviewedRevision,
          }
        : q,
    );
    const { decks, total, due, newCount } = recomputeDeckCounts(
      prev.decks,
      nextQuestions,
      Date.now(),
    );
    if (result.duplicate === true) {
      return {
        ...prev,
        decks,
        questions: nextQuestions,
        stats: {
          ...prev.stats,
          total,
          due,
          new: newCount,
        },
      };
    }
    const timeZone = prev.settings.timeZone || "Asia/Shanghai";
    const createdAt =
      typeof result.createdAt === "string"
        ? result.createdAt
        : new Date().toISOString();
    const today = dateKey(createdAt, timeZone);
    const alreadyReviewedToday =
      Boolean(
        prevQ?.fsrs?.last_review &&
        dateKey(String(prevQ.fsrs.last_review), timeZone) === today,
      ) ||
      prev.recentReviews.some(
        (r) =>
          r.questionId === questionId &&
          dateKey(r.createdAt, timeZone) === today,
      );
    const existingDay = prev.activity.find((a) => a.date === today);
    const nextActivity = existingDay
      ? prev.activity.map((a) =>
          a.date === today ? { ...a, count: a.count + 1 } : a,
        )
      : [...prev.activity, { date: today, count: 1 }];
    const nextStreak = computeStreakFromActivity(nextActivity, today);
    const recentItem = {
      id: typeof body.eventId === "string" ? body.eventId : String(Date.now()),
      questionId,
      title:
        typeof result.questionTitle === "string"
          ? result.questionTitle
          : (prevQ?.title ?? "已归档题目"),
      questionAnswer:
        typeof result.questionAnswer === "string"
          ? result.questionAnswer
          : (prevQ?.answer ?? null),
      questionRevision:
        typeof result.questionRevision === "number"
          ? result.questionRevision
          : prevQ?.revision,
      rating: Number(body.rating ?? result.rating ?? 3),
      answer:
        typeof body.answer === "string" && body.answer ? body.answer : null,
      createdAt,
      due: String(card.due),
    };
    const nextRecentReviews = [
      recentItem,
      ...prev.recentReviews.filter((r) => r.id !== recentItem.id),
    ].slice(0, 30);
    return {
      ...prev,
      decks,
      questions: nextQuestions,
      activity: nextActivity,
      recentReviews: nextRecentReviews,
      stats: {
        ...prev.stats,
        total,
        due,
        new: newCount,
        reviewedToday:
          prev.stats.reviewedToday + (alreadyReviewedToday ? 0 : 1),
        newLearnedToday:
          prev.stats.newLearnedToday + (result.isFirstLearn === true ? 1 : 0),
        totalReviews: prev.stats.totalReviews + 1,
        streak: nextStreak,
      },
    };
  }

  if (url === "/api/concepts") {
    const prevFolders = prev.conceptFolders ?? [];
    const prevConcepts = prev.concepts ?? [];

    if (
      (action === "moveFolder" ||
        action === "groupIntoNewFolder" ||
        action === "dissolveFolder" ||
        action === "renameGroup" ||
        action === "moveGroup") &&
      Array.isArray(result.conceptFolders) &&
      Array.isArray(result.concepts)
    ) {
      return {
        ...prev,
        conceptFolders: result.conceptFolders as ConceptFolderView[],
        concepts: result.concepts as ConceptView[],
      };
    }

    if (
      action === "deleteFolder" &&
      Array.isArray(result.conceptFolders) &&
      Array.isArray(result.concepts)
    ) {
      const deletedIds = new Set(
        Array.isArray(result.deletedConceptIds)
          ? (result.deletedConceptIds as unknown[]).filter(
              (id): id is string => typeof id === "string",
            )
          : [],
      );
      return {
        ...prev,
        conceptFolders: result.conceptFolders as ConceptFolderView[],
        concepts: result.concepts as ConceptView[],
        questions: unlinkAnnotationsForConcepts(prev.questions, deletedIds),
      };
    }

    if (
      action === "importFromAnnotations" &&
      Array.isArray(result.conceptFolders) &&
      Array.isArray(result.allConcepts)
    ) {
      let nextQuestions = prev.questions;
      if (Array.isArray(result.updatedCards) && result.updatedCards.length) {
        const cardMap = new Map<
          string,
          { annotations: QuestionAnnotation[]; version: number }
        >();
        for (const entry of result.updatedCards) {
          if (!entry || typeof entry !== "object") continue;
          const item = entry as Record<string, unknown>;
          if (
            typeof item.questionId === "string" &&
            Array.isArray(item.annotations) &&
            typeof item.version === "number"
          ) {
            cardMap.set(item.questionId, {
              annotations: item.annotations as QuestionAnnotation[],
              version: item.version,
            });
          }
        }
        if (cardMap.size) {
          nextQuestions = prev.questions.map((q) => {
            const card = cardMap.get(q.id);
            return card
              ? {
                  ...q,
                  annotations: card.annotations,
                  annotationsVersion: card.version,
                }
              : q;
          });
        }
      }
      return {
        ...prev,
        conceptFolders: result.conceptFolders as ConceptFolderView[],
        concepts: result.allConcepts as ConceptView[],
        questions: nextQuestions,
      };
    }

    if (
      action === "create" &&
      result.concept &&
      typeof result.concept === "object"
    ) {
      const created = result.concept as ConceptView;
      const nextFolders =
        result.folder && typeof result.folder === "object"
          ? upsertById(prevFolders, result.folder as ConceptFolderView)
          : prevFolders;
      const nextConcepts = upsertById(prevConcepts, created);
      const recomputed = recomputeConceptFolderState(nextFolders, nextConcepts);
      return {
        ...prev,
        ...recomputed,
      };
    }

    if (
      action === "edit" &&
      result.concept &&
      typeof result.concept === "object"
    ) {
      const updated = result.concept as ConceptView;
      const nextFolders =
        result.folder && typeof result.folder === "object"
          ? upsertById(prevFolders, result.folder as ConceptFolderView)
          : prevFolders;
      const nextConcepts = upsertById(prevConcepts, updated);
      const recomputed = recomputeConceptFolderState(nextFolders, nextConcepts);
      const nextQuestions = syncAnnotationsForConcept(
        prev.questions,
        updated.id,
        {
          comment: updated.definition,
          color: updated.color,
          updatedAt: updated.updatedAt,
        },
      );
      return {
        ...prev,
        ...recomputed,
        questions: nextQuestions,
      };
    }

    if (action === "delete" && typeof body.id === "string") {
      const deletedId = body.id;
      const nextConcepts = prevConcepts.filter((c) => c.id !== deletedId);
      const recomputed = recomputeConceptFolderState(prevFolders, nextConcepts);
      const nextQuestions = syncAnnotationsForConcept(
        prev.questions,
        deletedId,
        { unlink: true },
      );
      return {
        ...prev,
        ...recomputed,
        questions: nextQuestions,
      };
    }

    if (action === "moveConcepts" && Array.isArray(body.ids)) {
      const idSet = new Set(
        body.ids.filter((id): id is string => typeof id === "string"),
      );
      const folderId = typeof body.folderId === "string" ? body.folderId : null;
      const nowIso = new Date().toISOString();
      const nextConcepts = prevConcepts.map((c) =>
        idSet.has(c.id) ? { ...c, folderId, updatedAt: nowIso } : c,
      );
      const recomputed = recomputeConceptFolderState(prevFolders, nextConcepts);
      return {
        ...prev,
        ...recomputed,
      };
    }

    if (
      action === "createFolder" &&
      result.folder &&
      typeof result.folder === "object"
    ) {
      const folder = result.folder as ConceptFolderView;
      const nextFolders = upsertById(prevFolders, folder);
      const recomputed = recomputeConceptFolderState(nextFolders, prevConcepts);
      return {
        ...prev,
        ...recomputed,
      };
    }

    if (
      action === "editFolder" &&
      result.folder &&
      typeof result.folder === "object"
    ) {
      const folder = result.folder as ConceptFolderView;
      const nextFolders = upsertById(prevFolders, folder);
      const recomputed = recomputeConceptFolderState(nextFolders, prevConcepts);
      return {
        ...prev,
        ...recomputed,
      };
    }
  }

  if (url === "/api/decks") {
    if (action === "create" && result.deck && typeof result.deck === "object") {
      const raw = result.deck as Record<string, unknown>;
      if (typeof raw.id === "string" && typeof raw.title === "string") {
        const nowIso = new Date().toISOString();
        const newDeck: DeckView = {
          id: raw.id,
          parentId: typeof raw.parentId === "string" ? raw.parentId : null,
          title: raw.title,
          description:
            typeof raw.description === "string" ? raw.description : "",
          groups: [],
          color: typeof raw.color === "string" ? raw.color : "sage",
          visibility:
            typeof raw.visibility === "string" ? raw.visibility : "private",
          isOwner: true,
          ownerId: prev.user.id,
          ownerName: prev.user.name,
          publishedVersion:
            typeof raw.publishedVersion === "number" ? raw.publishedVersion : 0,
          seenVersion: 0,
          syncedVersion: 0,
          dismissedVersion: 0,
          pendingUpdate: null,
          publishStatus: "unpublished",
          unpublishedDiff: null,
          directCount: 0,
          count: 0,
          due: 0,
          newCount: 0,
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso,
          releaseLabel: "",
          publishedAt: null,
          releaseSummary: "",
          sourceDeleted: false,
        };
        return {
          ...prev,
          decks: upsertById(prev.decks, newDeck),
        };
      }
    }

    if (
      action === "edit" &&
      typeof body.deckId === "string" &&
      typeof body.title === "string" &&
      typeof body.description === "string"
    ) {
      const deckId = body.deckId;
      const updatedAt =
        typeof result.updatedAt === "string"
          ? result.updatedAt
          : new Date().toISOString();
      const nextDecks = prev.decks.map((d) => {
        if (d.id !== deckId) return d;
        const metaChanged =
          d.publishedVersion > 0 &&
          (d.title !== body.title || d.description !== body.description);
        return {
          ...d,
          title: body.title as string,
          description: body.description as string,
          ...(typeof body.color === "string" ? { color: body.color } : {}),
          updatedAt,
          ...(metaChanged
            ? {
                publishStatus: "changes" as const,
                unpublishedDiff: {
                  ...(d.unpublishedDiff ?? {
                    added: 0,
                    updated: 0,
                    removed: 0,
                    groupsChanged: false,
                  }),
                  metaChanged: true,
                },
              }
            : {}),
        };
      });
      const nextQuestions = refreshQuestionPaths(nextDecks, prev.questions);
      return {
        ...prev,
        decks: nextDecks,
        questions: nextQuestions,
      };
    }

    if (action === "moveFolder" && !result.mergedIntoId) {
      const placement = result.folder as Partial<FolderPlacement> | undefined;
      if (
        typeof placement?.id !== "string" ||
        placement.id !== body.folderId ||
        (placement.parentId !== null &&
          typeof placement.parentId !== "string") ||
        typeof placement.title !== "string" ||
        typeof placement.updatedAt !== "string"
      ) {
        return null;
      }
      const { id, parentId, title, updatedAt } = placement;
      if (
        !prev.decks.some((d) => d.id === id && d.isOwner) ||
        (parentId !== null &&
          !prev.decks.some((d) => d.id === parentId && d.isOwner))
      ) {
        return null;
      }
      const updatedDecks = prev.decks.map((d) =>
        d.id === id ? { ...d, parentId, title, updatedAt } : d,
      );
      const nextQuestions = refreshQuestionPaths(updatedDecks, prev.questions);
      const { decks } = recomputeDeckCounts(
        updatedDecks,
        nextQuestions,
        Date.now(),
      );
      return {
        ...prev,
        decks,
        questions: nextQuestions,
      };
    }

    if (action === "placeSubscription" && typeof body.deckId === "string") {
      const deckId = body.deckId;
      const folderId = typeof body.folderId === "string" ? body.folderId : null;
      const nextDecks = prev.decks.map((d) =>
        d.id === deckId ? { ...d, parentId: folderId } : d,
      );
      const nextQuestions = refreshQuestionPaths(nextDecks, prev.questions);
      return {
        ...prev,
        decks: nextDecks,
        questions: nextQuestions,
      };
    }

    if (action === "unpublish" && typeof body.deckId === "string") {
      const deckId = body.deckId;
      const nowIso = new Date().toISOString();
      return {
        ...prev,
        decks: prev.decks.map((d) =>
          d.id === deckId
            ? { ...d, visibility: "private", updatedAt: nowIso }
            : d,
        ),
      };
    }
  }

  if (url === "/api/questions") {
    if (
      (action === "create" || action === "copy") &&
      result.question &&
      typeof result.question === "object"
    ) {
      const created = buildCreatedQuestionView(
        prev,
        result.question as Record<string, unknown>,
      );
      if (created) {
        const nextQuestions = upsertById(prev.questions, created);
        if (prev.preview && action === "create") {
          return { ...prev, questions: nextQuestions };
        }
        const { decks, total, due, newCount } = recomputeDeckCounts(
          prev.decks,
          nextQuestions,
          Date.now(),
        );
        return {
          ...prev,
          decks,
          questions: nextQuestions,
          stats: {
            ...prev.stats,
            total,
            due,
            new: newCount,
          },
        };
      }
    }

    if (action === "batch" && Array.isArray(body.ids)) {
      const op = body.operation;
      const ids = body.ids.filter((x): x is string => typeof x === "string");
      if (!ids.length) return prev;

      if (op === "delete") {
        const idSet = new Set(ids);
        const nextQuestions = prev.questions.filter((q) => !idSet.has(q.id));
        const { decks, total, due, newCount } = recomputeDeckCounts(
          prev.decks,
          nextQuestions,
          Date.now(),
        );
        return {
          ...prev,
          decks,
          questions: nextQuestions,
          stats: { ...prev.stats, total, due, new: newCount },
        };
      }

      if (op === "archive" || op === "unarchive") {
        const idSet = new Set(ids);
        const archived = op === "archive";
        const nowIso = new Date().toISOString();
        const nextQuestions = prev.questions.map((q) =>
          idSet.has(q.id) ? { ...q, archived, updatedAt: nowIso } : q,
        );
        const { decks, total, due, newCount } = recomputeDeckCounts(
          prev.decks,
          nextQuestions,
          Date.now(),
        );
        return {
          ...prev,
          decks,
          questions: nextQuestions,
          stats: { ...prev.stats, total, due, new: newCount },
        };
      }

      if (op === "move") {
        const movedIds = Array.isArray(result.movedIds)
          ? (result.movedIds as unknown[]).filter(
              (x): x is string => typeof x === "string",
            )
          : result.updated === 0
            ? []
            : ids;
        if (!movedIds.length) return prev;
        const movedSet = new Set(movedIds);
        const targetDeckId =
          typeof body.deckId === "string" ? body.deckId : null;
        const updatedAt =
          typeof result.updatedAt === "string"
            ? result.updatedAt
            : new Date().toISOString();
        const folderIndex = buildFolderIndex(prev.decks);
        const folder = targetDeckId
          ? folderIndex.ownedById.get(targetDeckId)
          : undefined;
        const deckTitle = folder ? folder.title : ROOT_FOLDER_LABEL;
        const folderPath = folderIndex.formatPath(targetDeckId, null);
        const nextQuestions = prev.questions.map((q) =>
          movedSet.has(q.id)
            ? { ...q, deckId: targetDeckId, deckTitle, folderPath, updatedAt }
            : q,
        );
        const { decks, total, due, newCount } = recomputeDeckCounts(
          prev.decks,
          nextQuestions,
          Date.now(),
        );
        return {
          ...prev,
          decks,
          questions: nextQuestions,
          stats: { ...prev.stats, total, due, new: newCount },
        };
      }
    }

    const id = typeof body.id === "string" ? body.id : "";
    if (!id) return null;
    if (action === "delete") {
      const nextQuestions = prev.questions.filter((q) => q.id !== id);
      const { decks, total, due, newCount } = recomputeDeckCounts(
        prev.decks,
        nextQuestions,
        Date.now(),
      );
      return {
        ...prev,
        decks,
        questions: nextQuestions,
        stats: {
          ...prev.stats,
          total,
          due,
          new: newCount,
        },
      };
    }
    if (action === "move") {
      if (result.updated === 0) return prev;
      const targetDeckId = typeof body.deckId === "string" ? body.deckId : null;
      const updatedAt =
        typeof result.updatedAt === "string"
          ? result.updatedAt
          : new Date().toISOString();
      const folderIndex = buildFolderIndex(prev.decks);
      const folder = targetDeckId
        ? folderIndex.ownedById.get(targetDeckId)
        : undefined;
      const deckTitle = folder ? folder.title : ROOT_FOLDER_LABEL;
      const folderPath = folderIndex.formatPath(targetDeckId, null);
      const nextQuestions = prev.questions.map((q) =>
        q.id === id
          ? {
              ...q,
              deckId: targetDeckId,
              deckTitle,
              folderPath,
              ...(typeof result.position === "number"
                ? { position: result.position }
                : {}),
              updatedAt,
            }
          : q,
      );
      const { decks, total, due, newCount } = recomputeDeckCounts(
        prev.decks,
        nextQuestions,
        Date.now(),
      );
      return {
        ...prev,
        decks,
        questions: nextQuestions,
        stats: {
          ...prev.stats,
          total,
          due,
          new: newCount,
        },
      };
    }
    if (action === "favorite" && typeof body.favorite === "boolean") {
      const favorite =
        typeof result.favorite === "boolean" ? result.favorite : body.favorite;
      return applyWorkspaceFavorites(prev, new Map([[id, favorite]]));
    }
    if (
      action === "note" &&
      typeof body.note === "string" &&
      typeof result.version === "number" &&
      Number.isFinite(result.version)
    ) {
      return {
        ...prev,
        questions: prev.questions.map((q) =>
          q.id === id
            ? {
                ...q,
                note: body.note as string,
                ...(prev.compact
                  ? { noteLength: (body.note as string).trim().length }
                  : {}),
                noteVersion: result.version as number,
              }
            : q,
        ),
      };
    }
    if (
      (action === "addAnnotation" ||
        action === "editAnnotation" ||
        action === "deleteAnnotation") &&
      Array.isArray(result.annotations) &&
      typeof result.version === "number" &&
      Number.isFinite(result.version)
    ) {
      let nextQuestions = prev.questions.map((q) =>
        q.id === id
          ? {
              ...q,
              annotations: result.annotations as QuestionAnnotation[],
              ...(prev.compact
                ? {
                    annotationCount: (
                      result.annotations as QuestionAnnotation[]
                    ).length,
                  }
                : {}),
              annotationsVersion: result.version as number,
            }
          : q,
      );
      let nextConcepts = prev.concepts ?? [];
      let nextConceptFolders = prev.conceptFolders ?? [];
      if (result.concept && typeof result.concept === "object") {
        const savedConcept = result.concept as ConceptView;
        if (result.conceptFolder && typeof result.conceptFolder === "object") {
          nextConceptFolders = upsertById(
            nextConceptFolders,
            result.conceptFolder as ConceptFolderView,
          );
        }
        const recomputed = recomputeConceptFolderState(
          nextConceptFolders,
          upsertById(nextConcepts, savedConcept),
        );
        nextConceptFolders = recomputed.conceptFolders;
        nextConcepts = recomputed.concepts;
        if (
          action === "editAnnotation" ||
          (action === "addAnnotation" && body.updateExistingConcept === true)
        ) {
          nextQuestions = syncAnnotationsForConcept(
            nextQuestions,
            savedConcept.id,
            {
              comment: savedConcept.definition,
              color: savedConcept.color,
              updatedAt: savedConcept.updatedAt,
            },
            id,
          );
        }
      }
      return {
        ...prev,
        questions: nextQuestions,
        concepts: nextConcepts,
        conceptFolders: nextConceptFolders,
      };
    }
    if (
      action === "edit" &&
      typeof body.title === "string" &&
      typeof result.revision === "number"
    ) {
      const answer = typeof body.answer === "string" ? body.answer : undefined;
      const hasAnswer = typeof result.hasAnswer === "boolean"
        ? result.hasAnswer
        : answer === undefined ? undefined : Boolean(answer.trim());
      const nextQuestions = prev.questions.map((q) =>
        q.id === id
          ? {
              ...q,
              title: body.title as string,
              answer: answer ?? q.answer,
              tags: Array.isArray(result.tags)
                ? (result.tags as string[])
                : q.tags,
              ...(Object.hasOwn(result, "validation")
                ? {
                    validation: result.validation as QuestionView["validation"],
                  }
                : {}),
              revision: result.revision as number,
              majorRevision:
                typeof result.majorRevision === "number"
                  ? result.majorRevision
                  : q.majorRevision,
              ...(hasAnswer === undefined ? {} : { needsEditing: !hasAnswer }),
              ...(prev.compact
                ? {
                    hasAnswer: hasAnswer ?? hasQuestionAnswer(q),
                    duplicateKey:
                      typeof result.duplicateKey === "string"
                        ? result.duplicateKey
                        : q.duplicateKey,
                  }
                : {}),
              updatedAt:
                typeof result.updatedAt === "string"
                  ? result.updatedAt
                  : new Date().toISOString(),
            }
          : q,
      );
      const { decks, total, due, newCount } = recomputeDeckCounts(
        prev.decks,
        nextQuestions,
        Date.now(),
      );
      return {
        ...prev,
        decks,
        questions: nextQuestions,
        stats: {
          ...prev.stats,
          total,
          due,
          new: newCount,
        },
      };
    }
    if (action === "archive" && typeof body.archived === "boolean") {
      const archived = body.archived;
      const nowIso = new Date().toISOString();
      const nextQuestions = prev.questions.map((q) =>
        q.id === id ? { ...q, archived, updatedAt: nowIso } : q,
      );
      const { decks, total, due, newCount } = recomputeDeckCounts(
        prev.decks,
        nextQuestions,
        Date.now(),
      );
      return {
        ...prev,
        decks,
        questions: nextQuestions,
        stats: {
          ...prev.stats,
          total,
          due,
          new: newCount,
        },
      };
    }
  }

  if (url === "/api/settings") {
    if (action === "preferences") {
      return {
        ...prev,
        settings: {
          ...prev.settings,
          ...(typeof body.dailyGoal === "number"
            ? { dailyGoal: body.dailyGoal }
            : {}),
          ...(typeof body.dailyNewLimit === "number"
            ? { dailyNewLimit: body.dailyNewLimit }
            : {}),
          ...(typeof body.theme === "string" ? { theme: body.theme } : {}),
          ...(typeof body.timeZone === "string"
            ? { timeZone: body.timeZone }
            : {}),
        },
      };
    }
    if (action === "model" && typeof body.model === "string") {
      return {
        ...prev,
        settings: {
          ...prev.settings,
          model: body.model,
        },
      };
    }
  }

  return null;
}

export type WorkspaceBootstrap = Extract<
  WorkspaceSyncResponse,
  { workspace: Workspace }
>;

export function browserWorkspaceViewport(): WorkspaceViewport | null {
  if (typeof window === "undefined") return null;
  const search = window.location.search;
  return extractSubscribeParam(search)
    ? null
    : viewportFromRoute(parseRouteFromSearch(search, true));
}

function viewportRequestQuery(view: WorkspaceViewport | null) {
  const query = viewportQuery(view);
  if (view?.kind === "library") {
    query.set("shell", "1");
    if (view.limit) query.set("limit", String(view.limit));
  }
  return query.toString();
}

export async function loadWorkspaceBootstrap(
  userId?: string,
  signal?: AbortSignal,
  view = browserWorkspaceViewport(),
): Promise<WorkspaceBootstrap> {
  const params = viewportRequestQuery(view);
  try {
    return await api<WorkspaceBootstrap>(
      "/api/workspace/bootstrap" + (params ? "?" + params : ""),
      undefined,
      { userId, signal },
    );
  } catch (error) {
    if (!(error instanceof RequestError) || error.status !== 404) throw error;
    const workspace = await api<Workspace>(
      "/api/workspace?history=summary",
      undefined,
      { userId, signal },
    );
    return { cursor: "", workspace };
  }
}

type QuestionDetail = Pick<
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

function detailVersions(question: QuestionView): QuestionDetailVersions {
  const { revision, noteVersion, annotationsVersion } = question;
  return { revision, noteVersion, annotationsVersion };
}

function questionLoadKey(sessionId: string, q: QuestionView): string {
  const target = q.detailTarget ?? q;
  return [
    sessionId,
    q.id,
    target.revision,
    q.releaseVersion ?? "",
    q.duplicateKey ?? "",
    target.noteVersion,
    target.annotationsVersion,
    q.studyVersion,
  ].join(":");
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

function keepLoadedDetail(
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

type CreatedQuestionSync = { id: string; onError: () => void };

export function useWorkspaceSync(
  sessionId: string,
  preload?: () => Promise<WorkspaceBootstrap | null>,
) {
  const [data, setWorkspace] = useState<Workspace | null>(null);
  const dataRef = useRef<Workspace | null>(null);
  const setData = useCallback((value: Workspace | null) => {
    dataRef.current = value;
    setWorkspace(value);
  }, []);
  const [error, setError] = useState("");
  const [syncError, setSyncError] = useState(false);
  const [pending, setPending] = useState(0);
  const [libraryUpdate, setLibraryUpdate] = useState<{
    revision: number;
    onRevalidated?: (success: boolean) => void;
  }>({ revision: 0 });
  const pendingCount = useRef(0);
  const lifetime = useRef<AbortController | null>(null);
  const refreshAbort = useRef<AbortController | null>(null);
  const mutationEpoch = useRef(0);
  const lastSyncedAt = useRef(0);
  const cursor = useRef("");
  const firstLoad = useRef(true);
  const reconcile = useRef(false);
  const indexRequest = useRef<Promise<Workspace | null> | null>(null);
  const questionLoads = useRef(
    new Map<string, { key: string; promise: Promise<boolean> }>(),
  );
  // Incoming workspace snapshots update the confirmed state while clicks are pending.
  const favoriteWrites = useRef(new Map<string, boolean>());
  const [favoriteOverrides, setFavoriteOverrides] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());
  const visibleData = useMemo(
    () => (data ? applyWorkspaceFavorites(data, favoriteOverrides) : null),
    [data, favoriteOverrides],
  );

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const loads = questionLoads.current;
    return () => {
      controller.abort();
      refreshAbort.current?.abort();
      loads.clear();
      lifetime.current = null;
    };
  }, []);

  const refresh = useCallback(
    async (silent = false, complete = false, creation?: CreatedQuestionSync) => {
      const lifeSignal = lifetime.current?.signal;
      if (!lifeSignal || lifeSignal.aborted) return null;
      if (
        !complete &&
        !creation &&
        indexRequest.current &&
        !refreshAbort.current?.signal.aborted
      )
        return indexRequest.current;
      refreshAbort.current?.abort();
      const controller = new AbortController();
      refreshAbort.current = controller;
      const epoch = mutationEpoch.current;
      const signal = AbortSignal.any([lifeSignal, controller.signal]);
      try {
        const current = dataRef.current;
        const createOrigin = creation ? current?.preview : undefined;
        const destination =
          complete || (current && !current.preview)
            ? null
            : createOrigin ?? browserWorkspaceViewport();
        // Library switches only replace the folder list. Keep the account shell
        // and its change cursor on library or today (never question, which filters
        // out changes on other questions).
        const view =
          destination?.kind === "library" &&
          current?.preview &&
          (current.preview.kind === "library" ||
            (current.preview.kind === "today" && Boolean(current.libraryCounts)))
            ? current.preview
            : destination;
        const currentParams = viewportQuery(
          current?.preview ?? null,
        ).toString();
        const sameView = currentParams === viewportQuery(view).toString();
        const viewParams = viewportRequestQuery(view);
        let response: WorkspaceSyncResponse | undefined;
        if (current && cursor.current && sameView) {
          try {
            response = await api<WorkspaceSyncResponse>(
              "/api/workspace/changes" + (viewParams ? "?" + viewParams : ""),
              undefined,
              {
                userId: sessionId,
                signal,
                workspaceCursor: cursor.current,
              },
            );
          } catch (error) {
            if (
              creation ||
              !(error instanceof RequestError) ||
              error.status !== 404
            )
              throw error;
          }
        } else if (!current && firstLoad.current && preload) {
          const loaded = await preload();
          if (
            loaded?.workspace.user.id === sessionId &&
            (!loaded.workspace.preview ||
              viewportQuery(loaded.workspace.preview).toString() ===
                viewportQuery(view).toString())
          )
            response = loaded;
        }
        if (signal.aborted) return null;
        firstLoad.current = false;
        response ??= await loadWorkspaceBootstrap(sessionId, signal, view);
        if (signal.aborted || epoch !== mutationEpoch.current) return null;
        if (
          "workspace" in response &&
          response.workspace.user.id !== sessionId
        ) {
          window.location.reload();
          return null;
        }
        const latest = dataRef.current;
        const next = latest
          ? applyWorkspaceChanges(latest, response, creation?.id)
          : "workspace" in response
            ? response.workspace
            : null;
        if (!next) return null;
        cursor.current = response.cursor;
        reconcile.current = false;
        lastSyncedAt.current = Date.now();
        if (next !== latest) {
          setData(next);
        }
        if (
          !creation &&
          latest &&
          (next !== latest || ("cards" in response && !!response.cards?.length))
        )
          setLibraryUpdate(({ revision }) => ({ revision: revision + 1 }));
        setError("");
        setSyncError(false);
        return next;
      } catch (error) {
        if (signal.aborted) return null;
        if (
          error instanceof RequestError &&
          (error.code === "ACCOUNT_CHANGED" || error.status === 401)
        ) {
          setData(null);
          window.location.reload();
        } else if (creation) {
          creation.onError();
        } else if (silent) {
          setSyncError(true);
        } else {
          setError(
            error instanceof Error ? error.message : "资料暂时无法读取。",
          );
        }
        return null;
      } finally {
        if (refreshAbort.current === controller) refreshAbort.current = null;
      }
    },
    [sessionId, preload, setData],
  );

  const syncCreatedQuestion = useCallback((id: string) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    let warned = false;
    const warn = () => {
      if (warned || signal.aborted) return;
      warned = true;
      toast.warning("已保存，列表未更新");
    };
    let listingSettled = false;
    setLibraryUpdate(({ revision }) => ({
      revision: revision + 1,
      onRevalidated: (success) => {
        if (listingSettled) return;
        listingSettled = true;
        if (!success) warn();
      },
    }));
    void refresh(true, false, { id, onError: warn });
  }, [refresh]);

  const loadWorkspaceIndex = useCallback(() => {
    const current = dataRef.current;
    if (!current?.preview) return Promise.resolve(current);
    if (indexRequest.current) return indexRequest.current;
    const loading = refresh(true, true);
    indexRequest.current = loading;
    void loading.finally(() => {
      if (indexRequest.current === loading) indexRequest.current = null;
    });
    return loading;
  }, [refresh]);

  const rememberLibraryQuestion = useCallback((row: QuestionView) => {
    const current = dataRef.current;
    if (!current) return;
    const previous = current.questions.find((q) => q.id === row.id);
    const previousRelease = previous?.releaseVersion ?? 0;
    const nextRelease = row.releaseVersion ?? 0;
    if (previous === row || previousRelease > nextRelease ||
        (previous && previousRelease === nextRelease && (previous.detailTarget?.revision ?? previous.revision) > row.revision)) return;
    const next = keepLoadedDetail(previous, row);
    setData({ ...current, questions: previous
      ? current.questions.map((q) => q === previous ? next : q)
      : [...current.questions, next] });
  }, [setData]);

  const syncLibraryFavorites = useCallback((rows: QuestionView[]) => {
    const current = dataRef.current;
    if (!current || !rows.length) return;
    const favorites = new Map(rows.map((row) => [row.id, row.favorite]));
    let changed = false;
    const questions = current.questions.map((q) => {
      const favorite = favorites.get(q.id);
      if (favorite === undefined || favorite === q.favorite || favoriteWrites.current.has(q.id)) return q;
      changed = true;
      return { ...q, favorite };
    });
    if (changed) setData({ ...current, questions });
  }, [setData]);

  const loadQuestion = useCallback(
    async (id: string, force = false) => {
      const signal = lifetime.current?.signal;
      const before = dataRef.current?.questions.find(
        (question) => question.id === id,
      );
      if (!signal || signal.aborted || !before) return false;
      if (!force && before.detailLoaded !== false && !before.detailStale) {
        return true;
      }
      const key = questionLoadKey(sessionId, before);
      if (!force) {
        const existing = questionLoads.current.get(id);
        if (existing && existing.key === key) return existing.promise;
      }
      const epoch = mutationEpoch.current;
      const promise = (async () => {
        try {
          const detail = await api<QuestionDetail>(
            "/api/questions?id=" + encodeURIComponent(id),
            undefined,
            {
              userId: sessionId,
              signal,
            },
          );
          const current = dataRef.current;
          if (signal.aborted || !current) return false;
          const latest = current.questions.find(
            (question) => question.id === id,
          );
          if (
            !latest ||
            !detailCoversWorkspaceState(latest, detail) ||
            latest.releaseVersion !== before.releaseVersion ||
            latest.duplicateKey !== before.duplicateKey
          )
            return Boolean(latest && latest.detailLoaded !== false);
          if (
            !force &&
            latest.detailLoaded === true &&
            !latest.detailStale &&
            latest !== before
          )
            return true;
          const hydrated: QuestionView = {
            ...latest,
            ...detail,
            detailLoaded: true,
            detailStale: false,
            detailTarget: undefined,
            deckId: latest.deckId,
            groupId: latest.groupId,
            position: latest.position,
            favorite:
              epoch !== mutationEpoch.current ||
              latest.favorite !== before.favorite
                ? latest.favorite
                : detail.favorite,
            hasAnswer: Boolean(detail.answer.trim()),
            noteLength: detail.note.trim().length,
            annotationCount: detail.annotations.length,
          };
          setData({
            ...current,
            questions: current.questions.map((question) =>
              question === latest ? hydrated : question,
            ),
          });
          return true;
        } catch (error) {
          if (!signal.aborted && error instanceof RequestError) {
            if (error.status === 401 || error.code === "ACCOUNT_CHANGED")
              window.location.reload();
            if (error.status === 404) void refresh(true);
          }
          return false;
        }
      })();
      questionLoads.current.set(id, { key, promise });
      void promise.finally(() => {
        if (questionLoads.current.get(id)?.promise === promise) {
          questionLoads.current.delete(id);
        }
      });
      return promise;
    },
    [refresh, sessionId, setData],
  );

  useEffect(() => {
    void refresh();
    function onFocus() {
      if (document.visibilityState !== "visible" || pendingCount.current > 0)
        return;
      if (Date.now() - lastSyncedAt.current >= FOCUS_STALE_MS)
        void refresh(true);
    }
    function onOnline() {
      if (!pendingCount.current && document.visibilityState === "visible")
        void refresh(true);
    }
    const timer = window.setInterval(() => {
      if (
        !pendingCount.current &&
        document.visibilityState === "visible" &&
        navigator.onLine
      )
        void refresh(true);
    }, POLL_INTERVAL_MS);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      window.clearInterval(timer);
    };
  }, [refresh]);

  const reconcileWhenIdle = useCallback(() => {
    if (
      !pendingCount.current &&
      !favoriteWrites.current.size &&
      reconcile.current
    )
      void refresh(true);
  }, [refresh]);

  const mutate: WorkspaceMutate = useCallback(
    async (url, payload, options) => {
      const signal = lifetime.current?.signal;
      if (!signal || signal.aborted) return null;
      const action = (payload as { action?: string } | null)?.action;
      const createsQuestion = url === "/api/questions" && action === "create";
      let savedQuestion = false;
      pendingCount.current += 1;
      setPending((n) => n + 1);
      mutationEpoch.current += 1;
      refreshAbort.current?.abort();
      try {
        const result = await api<Record<string, unknown>>(url, payload, {
          userId: sessionId,
          signal,
          workspaceSync: dataRef.current?.compact,
        });
        if (signal.aborted) return null;
        mutationEpoch.current += 1;
        refreshAbort.current?.abort();
        const previous = dataRef.current;
        if (createsQuestion) {
          const patched = applyLocalWorkspacePatch(
            previous,
            url,
            payload,
            result,
          );
          if (!patched || typeof result.id !== "string") {
            throw new Error("服务器未返回新建资料，请检查资料库。");
          }
          setData(patched);
          savedQuestion = true;
          return result;
        }
        setLibraryUpdate(({ revision }) => ({ revision: revision + 1 }));
        reconcile.current = true;
        const patchVisibleRecord =
          url === "/api/questions" &&
          ["favorite", "note", "edit"].includes(action ?? "");
        const patched =
          !previous?.preview || patchVisibleRecord
            ? applyLocalWorkspacePatch(previous, url, payload, result)
            : null;
        if (patched)
          setData(
            previous?.preview
              ? { ...patched, stats: previous.stats, decks: previous.decks }
              : patched,
          );
        else {
          const refreshed = await refresh(true);
          if (!refreshed && !signal.aborted)
            toast.warning("操作已保存，但刷新列表失败，请稍后重试同步。");
        }
        return result;
      } catch (error) {
        if (signal.aborted) return null;
        if (
          error instanceof RequestError &&
          (error.status === 401 || error.code === "ACCOUNT_CHANGED")
        ) {
          window.location.reload();
          return null;
        }
        if (
          error instanceof RequestError &&
          error.code &&
          options?.throwOnCodes?.includes(error.code)
        )
          throw error;
        toast.error(
          error instanceof Error ? error.message : "操作失败，请重试。",
        );
        if (
          !createsQuestion &&
          error instanceof RequestError &&
          error.status === 409
        ) {
          const input = payload as
            { id?: string; questionId?: string } | undefined;
          const id = input?.id ?? input?.questionId;
          if (id && (url === "/api/questions" || url === "/api/reviews")) {
            if (!(await loadQuestion(id, true))) await refresh(true);
          } else await refresh(true);
        }
        return null;
      } finally {
        pendingCount.current = Math.max(0, pendingCount.current - 1);
        setPending((n) => Math.max(0, n - 1));
        if (!signal.aborted && !savedQuestion) reconcileWhenIdle();
      }
    },
    [loadQuestion, reconcileWhenIdle, refresh, sessionId, setData],
  );

  const toggleFavorite = useCallback(
    async (question: Pick<QuestionView, "id" | "favorite">) => {
      const signal = lifetime.current?.signal;
      if (!signal || signal.aborted) return;
      const { id } = question;
      const writes = favoriteWrites.current;
      const queued = writes.get(id);
      const current =
        queued ??
        dataRef.current?.questions.find((item) => item.id === id)?.favorite ??
        question.favorite;
      let favorite = !current;
      writes.set(id, favorite);
      setFavoriteOverrides(new Map(writes));
      if (queued !== undefined) return;

      try {
        while (!signal.aborted) {
          const result = await mutate("/api/questions", {
            action: "favorite",
            id,
            favorite,
          });
          const latest = writes.get(id);
          if (latest === undefined || latest === favorite) {
            if (!result) reconcile.current = true;
            return;
          }
          favorite = latest;
        }
      } finally {
        writes.delete(id);
        if (!signal.aborted) {
          setFavoriteOverrides(new Map(writes));
          reconcileWhenIdle();
        }
      }
    },
    [mutate, reconcileWhenIdle],
  );

  return {
    data: visibleData,
    setData,
    error,
    syncError,
    pending,
    pendingCount,
    lifetime,
    refresh,
    mutate,
    toggleFavorite,
    loadQuestion,
    loadWorkspaceIndex,
    rememberLibraryQuestion,
    syncLibraryFavorites,
    syncCreatedQuestion,
    libraryRevision: libraryUpdate.revision,
    onLibraryRevalidated: libraryUpdate.onRevalidated,
  };
}
