import { and, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { releases, studyCards } from "@/db/schema";
import type { Database } from "@/db";
import { matchesQuestionSearch, type SearchQuestion } from "@/lib/workspace-search";

export const libraryAnswerExcerpt = (answer: SQLWrapper) => sql`left(${answer}, 1200)`;
export const libraryNoteExcerpt = (note: SQLWrapper) => sql`left(${note}, 400)`;

function isFilterableTerm(term: string) {
  if (!term) return false;
  for (const ch of term) {
    if (/^[\x21-\x7e]$/.test(ch)) continue;
    if (!/[\s\p{M}]/u.test(ch) && ch.toLowerCase() === ch && ch.toUpperCase() === ch)
      continue;
    return false;
  }
  return true;
}

function toCaseInsensitivePattern(term: string) {
  let out = "";
  for (const ch of term.slice(0, 64)) {
    if (ch === "k") out += "[kK\u212a]";
    else if (ch === "i") out += "[iI\u0130]";
    else if (ch >= "a" && ch <= "z") out += `[${ch}${ch.toUpperCase()}]`;
    else if (/[.*+?^$(){}|[\]\\]/.test(ch)) out += `\\${ch}`;
    else out += ch;
  }
  return out;
}

export function librarySearchCandidates(
  terms: readonly string[],
  fields: Record<"title" | "tags" | "path" | "answer" | "note", SQLWrapper>,
) {
  // Conservative across database locales: non-letter terms (including Hanzi and
  // CJK punctuation) use raw strpos(), avoiding PostgreSQL's slow multibyte
  // translate() scan; ASCII-letter terms use locale-independent regex classes.
  // JS still checks full terms and non-ASCII case folding on surviving rows.
  const filterable = terms.filter(isFilterableTerm);
  if (!filterable.length) return undefined;
  const rawText = sql`concat_ws(chr(10), ${fields.title}, (
    select string_agg(tag, ' ') from jsonb_array_elements_text(${fields.tags}) as tags(tag)
  ), ${fields.path}, ${fields.answer}, ${fields.note})`;
  const literalTerms = filterable.filter((term) => !/[a-z]/.test(term));
  const asciiTerms = filterable.filter((term) => /[a-z]/.test(term)).slice(0, 16);
  const predicates: SQL[] = [];
  if (literalTerms.length) {
    predicates.push(sql`not exists (
      select 1 from jsonb_array_elements_text(${JSON.stringify(literalTerms)}::jsonb) as terms(term)
      where strpos(${rawText}, term) = 0
    )`);
  }
  for (const term of asciiTerms) {
    predicates.push(sql`${rawText} ~ ${toCaseInsensitivePattern(term)}`);
  }
  return predicates.length === 1 ? predicates[0] : and(...predicates);
}

type PinnedSearchRow = Omit<SearchQuestion, "answer" | "note"> & {
  deckId: string;
  version: number;
};

export function pinnedSearchKey(row: { deckId: string; version: number; id: string }) {
  return JSON.stringify([row.deckId, row.version, row.id]);
}

export async function matchPinnedLibraryRows(
  db: Pick<Database, "execute">,
  userId: string,
  candidates: PinnedSearchRow[],
  terms: readonly string[],
) {
  if (!candidates.length) return new Set<string>();
  const byKey = new Map(candidates.map((row) => [pinnedSearchKey(row), row]));
  const targets = candidates.map(({ id, deckId, version, title, tags, folderPath }) => ({
    id, deck: deckId, version, title, tags, path: folderPath,
  }));
  const condition = librarySearchCandidates(terms, {
    title: sql`entry.title`, tags: sql`entry.tags`, path: sql`entry.path`,
    answer: sql`entry.answer`, note: sql`entry.note`,
  });
  const result = await db.execute<{
    id: string;
    deckId: string;
    version: number;
    answer: string | null;
    note: string | null;
  }>(sql`
    with targets as materialized (
      select * from jsonb_to_recordset(${JSON.stringify(targets)}::jsonb)
        as target(id text, deck text, version integer, title text, tags jsonb, path text)
    ), snapshots as materialized (
      select refs.deck, refs.version, item ->> 'id' as id,
        item ->> 'answer' as answer
      from (select distinct deck, version from targets) refs
      join ${releases} as release on release.deck_id = refs.deck and release.version = refs.version
      cross join lateral jsonb_array_elements(release.questions) as snapshot(item)
    ), relevant as (
      select target.*, snapshot.answer, card.note as note
      from targets target
      left join snapshots snapshot using (deck, version, id)
      left join ${studyCards} as card on card.user_id = ${userId} and card.question_id = target.id
    )
    select entry.id, entry.deck as "deckId", entry.version, to_json(entry.answer) as answer,
           to_json(entry.note) as note
    from relevant entry where ${condition ?? sql`true`}
  `);
  const matches = new Set<string>();
  for (const row of result.rows) {
    const key = pinnedSearchKey(row);
    const candidate = byKey.get(key)!;
    if (matchesQuestionSearch({ ...candidate, answer: row.answer ?? "", note: row.note ?? "" }, terms, "full"))
      matches.add(key);
  }
  return matches;
}
