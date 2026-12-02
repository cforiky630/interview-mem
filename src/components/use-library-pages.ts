"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, RequestError } from "@/lib/client";
import type { QuestionView } from "@/lib/types";
import {
  libraryListParams,
  type LibraryListQuery,
  type LibraryPage,
  type LibraryReadingScope,
  type LibraryReadingPosition,
  type ReadingOutlineItem,
} from "@/lib/library-pages";

type Entry = { page: LibraryPage; revision: number; checkedAt: number };
export type LibraryPageCache = Map<string, Entry>;

const maxCachedFolders = 10;
const revalidateAfter = 30_000;

function libraryRequest<T>(
  userId: string,
  key: string,
  options: Record<string, string>,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams(key);
  for (const [name, value] of Object.entries(options))
    if (value) params.set(name, value);
  return api<T>("/api/workspace/library?" + params.toString(), undefined, {
    userId,
    signal,
  });
}

export function fetchLibraryPosition(
  userId: string,
  scope: LibraryReadingScope,
  question: string,
  signal?: AbortSignal,
) {
  return libraryRequest<LibraryReadingPosition>(
    userId,
    libraryListParams(scope.query).toString(),
    { listing: scope.listing, around: question },
    signal,
  );
}

export function fetchLibraryOutline(
  userId: string,
  scope: LibraryReadingScope,
  signal?: AbortSignal,
) {
  return libraryRequest<{ rows: ReadingOutlineItem[] }>(
    userId,
    libraryListParams(scope.query).toString(),
    { listing: scope.listing, outline: "1" },
    signal,
  );
}

export function useLibraryPages(
  userId: string,
  query: LibraryListQuery | null,
  active: boolean,
  revision: number,
  cache: LibraryPageCache,
  onRows: (rows: QuestionView[]) => void,
  onRevalidated?: (success: boolean) => void,
) {
  const key = query ? libraryListParams(query).toString() : "";
  const searching = Boolean(query?.search);
  const request = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<{
    key: string;
    loading: boolean;
    error?: string;
  }>();

  const load = useCallback(
    async (append: boolean) => {
      if (!active || !key || request.current) return;
      const cached = cache.get(key);
      const saved = cached?.page;
      if (append && !saved?.next) return;
      const revalidated =
        !append && cached?.revision !== revision ? onRevalidated : undefined;
      const controller = new AbortController();
      request.current = controller;
      setStatus({ key, loading: true });
      try {
        let page: LibraryPage;
        try {
          page = await libraryRequest<LibraryPage>(
            userId,
            key,
            {
              listing: saved?.listing ?? "",
              after: append ? (saved?.next ?? "") : "",
            },
            controller.signal,
          );
        } catch (error) {
          if (
            !append ||
            !(error instanceof RequestError) ||
            error.code !== "LIBRARY_PAGE_CHANGED"
          )
            throw error;
          page = await libraryRequest<LibraryPage>(
            userId,
            key,
            {},
            controller.signal,
          );
          append = false;
        }
        if (controller.signal.aborted) return;
        onRows(page.rows);
        if (saved?.listing === page.listing) {
          if (append) {
            const seen = new Set(saved.rows.map(({ id }) => id));
            page.rows = [
              ...saved.rows,
              ...page.rows.filter(({ id }) => !seen.has(id)),
            ];
          } else if (saved.rows.length > page.rows.length) {
            page.rows = [...page.rows, ...saved.rows.slice(page.rows.length)];
            page.next = saved.next;
          }
        }
        cache.delete(key);
        cache.set(key, { page, revision, checkedAt: Date.now() });
        if (cache.size > maxCachedFolders)
          cache.delete(cache.keys().next().value!);
        setStatus({ key, loading: false });
        revalidated?.(true);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (
          error instanceof RequestError &&
          (error.status === 401 || error.code === "ACCOUNT_CHANGED")
        ) {
          window.location.reload();
          return;
        }
        setStatus({
          key,
          loading: false,
          error: error instanceof Error ? error.message : "暂时无法读取资料。",
        });
        revalidated?.(false);
      } finally {
        if (request.current === controller) request.current = null;
      }
    },
    [active, cache, key, onRows, onRevalidated, revision, userId],
  );

  useEffect(() => {
    if (!key || !active) return;
    const cached = cache.get(key);
    const stale =
      !cached ||
      cached.revision !== revision ||
      Date.now() - cached.checkedAt >= revalidateAfter;
    const timer = stale
      ? window.setTimeout(() => void load(false), searching ? 150 : 0)
      : undefined;
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [active, cache, key, load, revision, searching]);

  const cached = key ? cache.get(key) : undefined;
  return {
    page: !searching || cached?.revision === revision ? cached?.page : undefined,
    loading: status?.key === key && status.loading && request.current !== null,
    error: status?.key === key ? status.error : undefined,
    load,
  };
}
