import { NextResponse } from "next/server";
import type { BackupPreview } from "@/lib/backup-format";
import { route } from "@/server/api";
import {
  readBackupPayload,
  withBackupOperation,
} from "@/server/backup-archive";
import {
  parsePersonalBackup,
  restorePersonalBackup,
} from "@/server/backup-restore";
import { withWorkspaceEtag } from "@/server/workspace";

export const runtime = "nodejs";

export const POST = route(
  async (request, user) =>
    withBackupOperation(user.id, async () => {
      const data = parsePersonalBackup(await readBackupPayload(request));
      if (new URL(request.url).searchParams.get("preview") === "1") {
        const preview: BackupPreview = {
          exportedAt:
            typeof data.exportedAt === "string" ? data.exportedAt : "",
          decks: data.decks.length,
          questions: data.questions.length,
          reviews: data.reviews.length,
          followedAuthors: data.followedAuthors.length,
        };
        return NextResponse.json(preview);
      }
      return withWorkspaceEtag(
        user.id,
        NextResponse.json(await restorePersonalBackup(user.id, data)),
        request,
      );
    }),
  true,
);
