import type { ItemSortKey } from "./folders";
import type { QuestionView } from "./types";

export type LibraryListQuery = {
  folderId: string | null;
  groupId: string | null;
  quick: "favorites" | "inbox" | "archived" | "recent" | null;
  recentIds?: string[];
  search: string;
  tag: string | null;
  global: boolean;
  sort: ItemSortKey;
};

export type ReadingOutlineItem = Pick<
  QuestionView,
  "id" | "title" | "folderPath" | "deckTitle"
>;

export type LibraryPage = {
  listing: string;
  rows: QuestionView[];
  next: string | null;
  total: number;
  tags: string[];
  groupDirectCounts: [string, number][];
  practice: { active: number; due: number; new: number } | null;
};

export type LibraryReadingPosition = {
  listing: string;
  total: number;
  index: number;
  question: QuestionView;
  previous?: QuestionView;
  next?: QuestionView;
};

export type LibraryReadingScope = {
  query: LibraryListQuery;
  listing: string;
  loaded?: { rows: QuestionView[]; total: number };
};

export function positionInLoadedLibrary(
  scope: LibraryReadingScope | null,
  questionId: string | null,
): LibraryReadingPosition | undefined {
  if (!scope?.loaded || !questionId) return;
  const { rows, total } = scope.loaded;
  const index = rows.findIndex((row) => row.id === questionId);
  if (index < 0 || (index === rows.length - 1 && rows.length < total)) return;
  return {
    listing: scope.listing,
    total,
    index,
    question: rows[index],
    previous: rows[index - 1],
    next: rows[index + 1],
  };
}

export function libraryListParams(query: LibraryListQuery) {
  const params = new URLSearchParams({ sort: query.sort });
  if (query.folderId) params.set("folder", query.folderId);
  if (query.groupId) params.set("group", query.groupId);
  if (query.quick) params.set("quick", query.quick);
  if (query.quick === "recent")
    for (const id of query.recentIds ?? []) params.append("recent", id);
  if (query.search) params.set("q", query.search);
  if (query.tag) params.set("tag", query.tag);
  if (query.global) params.set("global", "1");
  return params;
}
