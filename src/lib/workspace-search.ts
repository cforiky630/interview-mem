import { CONCEPT_ROOT_LABEL } from "./concepts";
import { compareNaturalNames, ROOT_FOLDER_LABEL } from "./folders";
import type { ConceptView, QuestionView } from "./types";

export type SearchKind = "question" | "concept";
export type SearchFilter = "all" | SearchKind;

type SearchQuestion = Pick<
  QuestionView,
  | "id"
  | "title"
  | "answer"
  | "note"
  | "tags"
  | "folderPath"
  | "deckTitle"
  | "isOwner"
  | "archived"
>;
type SearchConcept = Pick<
  ConceptView,
  "id" | "term" | "definition" | "aliases" | "folderPath"
>;

export type WorkspaceSearchResult = {
  kind: SearchKind;
  id: string;
  title: string;
  location: string;
  source: "资料" | "订阅" | "概念";
  archived?: boolean;
  snippet: string;
};

export function searchTerms(query: string) {
  return [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))];
}

function matchSnippet(field: string, terms: string[]) {
  const text = field.trim().replace(/\s+/g, " ");
  const lower = text.toLowerCase();
  const matches = terms
    .map((term) => lower.indexOf(term))
    .filter((index) => index >= 0);
  const first = matches.length ? Math.min(...matches) : 0;
  const start = Math.max(0, first - 16);
  const end = start + 144;
  return (
    (start ? "…" : "") + text.slice(start, end) + (text.length > end ? "…" : "")
  );
}

export function searchWorkspace(
  data: {
    questions: readonly SearchQuestion[];
    concepts?: readonly SearchConcept[];
  },
  query: string,
  filter: SearchFilter,
): WorkspaceSearchResult[] {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const phrase = query.trim().toLowerCase();
  const results: (WorkspaceSearchResult & { rank: number })[] = [];

  function add(
    result: Omit<WorkspaceSearchResult, "snippet">,
    fields: string[],
  ) {
    const title = result.title.toLowerCase();
    const searchable = fields.map((field) => field.toLowerCase());
    const missing = terms.filter((term) => !title.includes(term));
    if (
      missing.some((term) => !searchable.some((field) => field.includes(term)))
    )
      return;
    const match = searchable.findIndex((field) =>
      missing.some((term) => field.includes(term)),
    );
    results.push({
      ...result,
      snippet: match < 0 ? "" : matchSnippet(fields[match], missing),
      rank:
        title === phrase
          ? 0
          : title.startsWith(phrase)
            ? 1
            : missing.length
              ? 3
              : 2,
    });
  }

  if (filter !== "concept") {
    for (const question of data.questions) {
      const location =
        question.folderPath || question.deckTitle || ROOT_FOLDER_LABEL;
      add(
        {
          kind: "question",
          id: question.id,
          title: question.title,
          location,
          source: question.isOwner ? "资料" : "订阅",
          archived: question.archived,
        },
        [question.answer, question.note, question.tags.join(" · "), location],
      );
    }
  }
  if (filter !== "question") {
    for (const concept of data.concepts ?? []) {
      const location = concept.folderPath || CONCEPT_ROOT_LABEL;
      add(
        {
          kind: "concept",
          id: concept.id,
          title: concept.term,
          location,
          source: "概念",
        },
        [concept.aliases.join(" · "), concept.definition, location],
      );
    }
  }

  return results.sort(
    (a, b) =>
      a.rank - b.rank ||
      compareNaturalNames(a.title, b.title) ||
      compareNaturalNames(a.location, b.location),
  );
}
