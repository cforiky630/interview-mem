import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { concepts } from "@/db/schema";
import {
  buildConceptMatcherPattern,
  findConceptMatchesInText,
} from "@/lib/concepts";
import {
  linkedQuestionIds,
  matchesQuestionSearch,
  searchTerms,
  searchWorkspace,
} from "@/lib/workspace-search";
import { route } from "@/server/api";
import { listConcepts, loadUserConceptSnapshotInTx } from "@/server/concepts";
import { readSearchQuestions } from "@/server/workspace-search";

const querySchema = z.object({
  q: z.string().trim().max(4000),
  mode: z
    .enum(["global", "library", "ai", "link", "concept"])
    .default("global"),
  filter: z.enum(["all", "question", "concept"]).default("all"),
});

export const GET = route(async (request, user) => {
  const params = new URL(request.url).searchParams;
  const { q, mode, filter } = querySchema.parse({
    q: params.get("q") ?? "",
    mode: params.get("mode") ?? undefined,
    filter: params.get("filter") ?? undefined,
  });
  if (!q) return Response.json({ results: [], ids: [] });
  if (mode === "global" && filter === "concept")
    return Response.json({
      results: searchWorkspace(
        { questions: [], concepts: await listConcepts(user.id) },
        q,
        filter,
      ),
    });

  const db = await getDb();
  const result = await db.transaction(
    async (tx) => {
      if (mode === "concept") {
        const [concept] = await tx
          .select({
            id: concepts.id,
            term: concepts.term,
            aliases: concepts.aliases,
            color: concepts.color,
          })
          .from(concepts)
          .where(and(eq(concepts.userId, user.id), eq(concepts.id, q)));
        if (!concept) return { ids: [] };
        const terms = [concept];
        const pattern = buildConceptMatcherPattern(terms);
        const rows = await readSearchQuestions(tx, user.id, mode);
        return {
          ids: rows
            .filter(
              (question) =>
                findConceptMatchesInText(question.title, terms, pattern)
                  .length > 0 ||
                findConceptMatchesInText(question.answer, terms, pattern)
                  .length > 0,
            )
            .map((question) => question.id),
        };
      }
      const questions = await readSearchQuestions(tx, user.id, mode, q);
      if (mode === "link") return { ids: linkedQuestionIds(questions, q) };
      if (mode === "global") {
        const snapshot =
          filter === "all"
            ? await loadUserConceptSnapshotInTx(tx, user.id)
            : undefined;
        return {
          results: searchWorkspace(
            { questions, concepts: snapshot?.concepts },
            q,
            filter,
          ),
        };
      }
      const terms = searchTerms(q);
      return {
        ids: questions
          .filter((question) => matchesQuestionSearch(question, terms, mode))
          .map((question) => question.id),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  return Response.json(result);
});
