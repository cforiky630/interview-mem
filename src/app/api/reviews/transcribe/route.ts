import { NextResponse } from "next/server";
import {
  MAX_ORAL_RECORDING_BYTES,
  ORAL_RECORDING_TOO_LARGE,
  oralAudioFormat,
} from "@/lib/oral-audio";
import { acquireAi } from "@/server/ai";
import { transcribeAudio } from "@/server/ai-transcription";
import { readBodyBytes, route } from "@/server/api";
import { AppError } from "@/server/errors";

export const runtime = "nodejs";

export const POST = route(async (request, user) => {
  const format = oralAudioFormat(request.headers.get("content-type"));
  if (!format)
    throw new AppError(415, "录音格式不受支持，请更换浏览器或手动记录作答。");

  const release = acquireAi(user.id);
  try {
    const bytes = await readBodyBytes(
      request,
      MAX_ORAL_RECORDING_BYTES,
      ORAL_RECORDING_TOO_LARGE,
    );
    if (!bytes.length) throw new AppError(400, "录音为空，请重录。");
    const file = new File([bytes], `answer.${format.extension}`, {
      type: format.mimeType,
    });
    const text = await transcribeAudio(user.id, file, request.signal);
    return NextResponse.json({ text });
  } finally {
    release();
  }
}, true);
