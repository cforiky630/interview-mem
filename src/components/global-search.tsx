"use client";

import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import {
  searchTerms,
  searchWorkspace,
  type SearchFilter,
  type WorkspaceSearchResult,
} from "@/lib/workspace-search";
import type { Workspace } from "@/lib/types";
import { api } from "@/lib/client";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import "./global-search.css";

const FILTERS = [
  { id: "all", label: "全部" },
  { id: "question", label: "资料" },
  { id: "concept", label: "概念" },
] as const;
const PAGE_SIZE = 40;

export function GlobalSearch({
  open,
  inline,
  data,
  revision = 0,
  onOpenChange,
  onSelect,
}: {
  open: boolean;
  inline: boolean;
  data: Workspace;
  revision?: number;
  onOpenChange: (open: boolean) => void;
  onSelect: (result: WorkspaceSearchResult) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SearchFilter>("all");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const deferredQuery = useDeferredValue(query.trim());
  const input = useRef<HTMLInputElement>(null);
  const { questions, concepts } = data;
  const [remote, setRemote] = useState<{
    key: string;
    revision: number;
    data: Workspace;
    results: WorkspaceSearchResult[];
  }>();
  const searchKey = filter + "\0" + deferredQuery;
  const remoteFresh =
    remote?.key === searchKey &&
    remote.revision === revision &&
    remote.data === data;
  useEffect(() => {
    if (!open || !data.compact || !deferredQuery) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: deferredQuery, filter });
      void api<{ results: WorkspaceSearchResult[] }>("/api/workspace/search?" + params, undefined, {
        userId: data.user.id, signal: controller.signal,
      }).then(({ results }) => {
        if (!controller.signal.aborted)
          setRemote({ key: searchKey, revision, data, results });
      }).catch(() => {});
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [data, data.compact, data.user.id, deferredQuery, filter, open, revision, searchKey]);
  const localResults = useMemo(
    () =>
      open && (!data.compact || !remoteFresh)
        ? searchWorkspace({ questions, concepts }, deferredQuery, filter)
        : [],
    [open, questions, concepts, deferredQuery, filter, data.compact, remoteFresh],
  );
  const results = open && data.compact && remoteFresh ? remote!.results : localResults;
  const highlight = useMemo(() => {
    const terms = searchTerms(deferredQuery).sort(
      (a, b) => b.length - a.length,
    );
    return terms.length
      ? new RegExp(
          "(" +
            terms
              .map((term) => term.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"))
              .join("|") +
            ")",
          "gi",
        )
      : null;
  }, [deferredQuery]);

  useEffect(() => {
    if (open && inline) input.current?.focus();
  }, [open, inline]);

  function mark(text: string) {
    return highlight
      ? text
          .split(highlight)
          .map((part, index) =>
            index % 2 ? <mark key={index}>{part}</mark> : part,
          )
      : text;
  }

  function changeQuery(next: string) {
    setQuery(next);
    setLimit(PAGE_SIZE);
  }

  if (inline && !open) return null;

  const body = (
    <div className="global-search-body">
      <div className="library-search-box">
        <Search size={17} aria-hidden="true" />
        <input
          ref={input}
          type="search"
          aria-label="全局搜索"
          placeholder="搜索我的资料、订阅和概念…"
          value={query}
          onChange={(event) => changeQuery(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.nativeEvent.isComposing &&
              query.trim() === deferredQuery &&
              results.length
            ) {
              event.preventDefault();
              onSelect(results[0]);
            }
          }}
        />
        {query && (
          <button
            type="button"
            className="icon-button"
            aria-label="清空搜索"
            onClick={() => {
              changeQuery("");
              input.current?.focus();
            }}
          >
            <X size={15} />
          </button>
        )}
      </div>
      <div
        className="global-search-filters"
        role="group"
        aria-label="筛选搜索结果"
      >
        {FILTERS.map(({ id, label }) => (
          <Button
            key={id}
            size="sm"
            variant={id === filter ? "secondary" : "ghost"}
            aria-pressed={id === filter}
            onClick={() => {
              setFilter(id);
              setLimit(PAGE_SIZE);
            }}
          >
            {label}
          </Button>
        ))}
        {deferredQuery && (
          <span role="status" className="muted">
            {results.length} 条结果
          </span>
        )}
      </div>
      {deferredQuery &&
        (results.length ? (
          <ul className="global-search-results" aria-label="搜索结果">
            {results.slice(0, limit).map((result) => (
              <li key={result.kind + ":" + result.id}>
                <button
                  type="button"
                  className="global-search-result"
                  onClick={() => onSelect(result)}
                >
                  <span className="global-search-match">
                    <span className="global-search-match-title">
                      <strong>{mark(result.title)}</strong>
                      {(filter === "all" || result.source === "订阅") && (
                        <span className="pill-badge">{result.source}</span>
                      )}
                      {result.archived && (
                        <span className="pill-badge">已归档</span>
                      )}
                    </span>
                    {result.snippet && (
                      <small title={result.snippet}>
                        {mark(result.snippet)}
                      </small>
                    )}
                  </span>
                  <span
                    className="global-search-location"
                    title={result.location}
                  >
                    {result.location}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted global-search-empty">没有匹配的结果。</p>
        ))}
      {results.length > limit && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => setLimit((previous) => previous + PAGE_SIZE)}
        >
          显示更多
        </Button>
      )}
    </div>
  );

  if (inline) {
    return (
      <section
        className="page global-search-page"
        aria-label="全局搜索"
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            onOpenChange(false);
          }
        }}
      >
        {body}
      </section>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="全局搜索"
      className="global-search-dialog"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        input.current?.focus();
      }}
      onKeyDown={(event) => {
        if (
          !event.nativeEvent.isComposing &&
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === "k"
        ) {
          event.preventDefault();
          input.current?.focus();
        }
      }}
    >
      {body}
    </Dialog>
  );
}
