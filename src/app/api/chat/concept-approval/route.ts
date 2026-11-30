import { NextResponse } from "next/server";
import { z } from "zod";
import { body, route } from "@/server/api";
import { decideConceptApproval } from "@/server/concept-approval";
import { withWorkspaceEtag } from "@/server/workspace";

const schema = z.strictObject({
  messageId: z.string().uuid(),
  decision: z.enum(["approve", "reject"]),
});

export const POST = route(async (request, user) => {
  const { messageId, decision } = await body(request, schema, 256);
  const approval = await decideConceptApproval(user.id, messageId, decision);
  return withWorkspaceEtag(user.id, NextResponse.json({ approval }), request);
}, true);
