"use client";

import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/client";

export function useWorkspaceMatches(
  userId: string,
  search: string,
  mode: "library" | "ai",
  compact: boolean | undefined,
  revision?: unknown,
) {
  const [matches, setMatches] = useState<{
    search: string;
    revision: unknown;
    ids: Set<string>;
  }>();
  useEffect(() => {
    if (!compact || !search) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ mode, q: search });
      void api<{ ids: string[] }>("/api/workspace/search?" + query, undefined, {
        userId,
        signal: controller.signal,
      })
        .then((result) => {
          if (!controller.signal.aborted)
            setMatches({ search, revision, ids: new Set(result.ids) });
        })
        .catch(() => {});
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [compact, mode, revision, search, userId]);
  return useMemo(
    () =>
      matches?.search === search && matches.revision === revision
        ? matches.ids
        : undefined,
    [matches, revision, search],
  );
}
