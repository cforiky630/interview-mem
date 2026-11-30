import { route } from "@/server/api";
import { questionIdSchema } from "@/server/resource-ids";
import {
  bootstrapWorkspace,
  readWorkspaceViewport,
} from "@/server/workspace-sync";

export const runtime = "nodejs";
export const GET = route(async (request, user) => {
  const params = new URL(request.url).searchParams;
  const questionId = questionIdSchema.safeParse(params.get("questionId"));
  const start = performance.now();
  const result = await bootstrapWorkspace(
    user,
    questionId.success ? questionId.data : undefined,
    readWorkspaceViewport(params),
  );
  const read = performance.now();
  const response = Response.json(result);
  response.headers.set(
    "Server-Timing",
    `workspace;dur=${(read - start).toFixed(1)}, json;dur=${(performance.now() - read).toFixed(1)}`,
  );
  return response;
});
