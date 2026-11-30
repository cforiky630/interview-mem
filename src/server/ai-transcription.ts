import { normalizeAiBaseUrl, OPENAI_BASE_URL } from "@/lib/ai-config";
import { MAX_REVIEW_ANSWER_LENGTH } from "@/lib/review-queue";
import { aiCredential, providerError } from "./ai";
import { aiFetch } from "./ai-transport";
import { AppError } from "./errors";

export async function transcribeAudio(
  userId: string,
  audio: File,
  signal: AbortSignal,
) {
  const dedicatedKey = process.env.AI_TRANSCRIPTION_API_KEY?.trim();
  // 独立转写密钥只发往管理员配置的地址。否则使用当前账号的连接。
  const connection = dedicatedKey
    ? {
        baseUrl:
          process.env.AI_TRANSCRIPTION_BASE_URL?.trim() || OPENAI_BASE_URL,
        key: dedicatedKey,
      }
    : await aiCredential(userId);
  let url: URL;
  try {
    url = new URL(
      `${normalizeAiBaseUrl(connection.baseUrl)}/audio/transcriptions`,
    );
  } catch {
    throw new AppError(503, "语音转写服务的接口地址无效。");
  }
  if (url.hostname === "api.deepseek.com")
    throw new AppError(
      400,
      "当前 DeepSeek 连接仅用于文本，请配置支持音频的转写服务。",
      "TRANSCRIPTION_UNAVAILABLE",
    );

  const form = new FormData();
  form.set("file", audio);
  form.set(
    "model",
    process.env.AI_TRANSCRIPTION_MODEL?.trim() || "gpt-transcribe",
  );
  const timeoutSignal = AbortSignal.timeout(60_000);
  let payload: { text?: unknown };
  try {
    const response = await aiFetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${connection.key}` },
      body: form,
      signal: AbortSignal.any([signal, timeoutSignal]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([404, 405, 501].includes(response.status))
        throw new AppError(
          400,
          "转写接口或模型不可用，请检查语音转写服务的地址和模型。",
          "TRANSCRIPTION_UNAVAILABLE",
        );
      throw providerError(response.status);
    }
    payload = await response.json();
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal.aborted) throw new AppError(499, "转写已取消。");
    if (timeoutSignal.aborted) throw new AppError(504, "转写超时，请重试。");
    throw new AppError(502, "语音转写服务响应异常，请重试。");
  }

  if (typeof payload?.text !== "string")
    throw new AppError(502, "转写服务未返回有效的文字。");
  const text = payload.text.trim();
  if (!text) throw new AppError(422, "没识别到作答内容，请先回放检查或重录。");
  if (text.length > MAX_REVIEW_ANSWER_LENGTH)
    throw new AppError(422, "转写文字过长，请分段录音后重试。");
  return text;
}
