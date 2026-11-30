import { route } from "@/server/api";
import {
  readWorkspaceChanges,
  readWorkspaceViewport,
} from "@/server/workspace-sync";

export const runtime = "nodejs";
export const GET = route(async (request, user) => {
  const start = performance.now();
  const result = await readWorkspaceChanges(
    user,
    request.headers.get("X-Workspace-Cursor") ?? "",
    readWorkspaceViewport(new URL(request.url).searchParams),
  );
  const read = performance.now();
  const response = Response.json(result);
  response.headers.set(
    "Server-Timing",
    `workspace;dur=${(read - start).toFixed(1)}, json;dur=${(performance.now() - read).toFixed(1)}`,
  );
  return response;
});
