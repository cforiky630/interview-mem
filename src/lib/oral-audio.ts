export const MAX_ORAL_RECORDING_SECONDS = 5 * 60;
export const MAX_ORAL_RECORDING_BYTES = 4 * 1024 * 1024;
export const ORAL_RECORDING_TOO_LARGE = "录音超过 4 MB，请分段录制。";

const AUDIO_EXTENSIONS = {
  "audio/webm": "webm",
  "audio/mp4": "mp4",
  "audio/ogg": "ogg",
} as const;

export function oralAudioFormat(contentType: string | null) {
  const type = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (!type || !Object.hasOwn(AUDIO_EXTENSIONS, type)) return null;
  const mimeType = type as keyof typeof AUDIO_EXTENSIONS;
  return { mimeType, extension: AUDIO_EXTENSIONS[mimeType] };
}
