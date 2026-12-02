import { z } from "zod";
import { RECENT_MAX_ITEMS } from "@/lib/folders";
import { route } from "@/server/api";
import { readLibraryPage } from "@/server/library-pages";
import { deckIdSchema, questionIdSchema } from "@/server/resource-ids";

export const runtime = "nodejs";

const querySchema = z
  .object({
    folder: deckIdSchema.optional(),
    group: deckIdSchema.optional(),
    quick: z.enum(["favorites", "inbox", "archived", "recent"]).optional(),
    recent: z.array(questionIdSchema).max(RECENT_MAX_ITEMS),
    q: z.string().trim().max(4000).default(""),
    tag: z.string().trim().min(1).max(160).optional(),
    global: z.literal("1").optional(),
    sort: z.enum(["name", "updated", "due"]).default("name"),
    listing: z.string().max(24_000).optional(),
    after: questionIdSchema.optional(),
    around: questionIdSchema.optional(),
    outline: z.literal("1").optional(),
  })
  .refine(
    ({ after, around, outline }) =>
      Number(!!after) + Number(!!around) + Number(!!outline) <= 1,
  );

export const GET = route(async (request, user) => {
  const query = new URL(request.url).searchParams;
  const params = querySchema.parse(
    { ...Object.fromEntries(query), recent: query.getAll("recent") },
  );
  const start = performance.now();
  const result = await readLibraryPage(
    user.id,
    {
      folderId: params.quick ? null : (params.folder ?? null),
      groupId: params.quick ? null : (params.group ?? null),
      quick: params.quick ?? null,
      recentIds: params.quick === "recent" ? [...new Set(params.recent)] : undefined,
      search: params.q,
      tag: params.tag ?? null,
      global: !params.quick && params.global === "1",
      sort: params.sort,
    },
    {
      listing: params.listing,
      after: params.after,
      around: params.around,
      outline: params.outline === "1",
    },
  );
  const read = performance.now();
  const response = Response.json(result);
  response.headers.set(
    "Server-Timing",
    `library;dur=${(read - start).toFixed(1)}, json;dur=${(performance.now() - read).toFixed(1)}`,
  );
  return response;
});
