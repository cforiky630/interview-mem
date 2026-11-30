import { AudioLines, Loader2, Mic, Square } from "lucide-react";
import { MAX_ORAL_RECORDING_SECONDS } from "@/lib/oral-audio";
import type { useOralRecording } from "./use-oral-recording";
import { Button } from "./ui/button";

export function OralRecordingControls({
  recording,
  revealed,
  hasDraft,
  onStart,
  onApplyTranscript,
}: {
  recording: ReturnType<typeof useOralRecording>;
  revealed: boolean;
  hasDraft: boolean;
  onStart: () => void;
  onApplyTranscript: (text: string) => boolean;
}) {
  const { phase, playbackUrl, transcript, transcribing, error } = recording;
  const asking = phase === "requesting";
  const capturing = phase === "recording";
  const stopping = phase === "stopping";
  const recordLabel = asking
    ? "取消等待"
    : capturing
      ? "结束录音"
      : stopping
        ? "正在结束录音…"
        : playbackUrl
          ? "重新录音"
          : "开始录音";

  if (revealed && !playbackUrl) return null;

  return (
    <div className="oral-recording">
      {playbackUrl && (
        <audio controls src={playbackUrl} aria-label="回放本次录音" />
      )}
      {!revealed && (
        <>
          <div className="oral-recording-actions">
            <Button
              type="button"
              size="sm"
              variant={playbackUrl || asking ? "outline" : "default"}
              disabled={stopping || transcribing}
              title={
                phase === "idle"
                  ? `每段最多 ${MAX_ORAL_RECORDING_SECONDS / 60} 分钟`
                  : undefined
              }
              onClick={asking || capturing ? recording.stop : onStart}
            >
              {capturing ? <Square size={14} /> : <Mic size={14} />}
              {recordLabel}
            </Button>
            {playbackUrl && !transcript && phase === "idle" && (
              <Button
                type="button"
                size="sm"
                disabled={transcribing}
                title="将本次录音发送到已配置的转写服务"
                onClick={() => void recording.transcribe()}
              >
                {transcribing ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <AudioLines size={14} />
                )}
                {transcribing ? "正在转写…" : "转成文字"}
              </Button>
            )}
          </div>
          {(asking || capturing || transcript?.applied) && (
            <div className="oral-recording-status" role="status">
              {asking && "等待麦克风权限…"}
              {capturing && "录音中"}
              {transcript?.applied && "已填入作答，可直接编辑。"}
            </div>
          )}
          {error && (
            <div className="oral-recording-error" role="alert">
              {error}
            </div>
          )}
          {transcript && !transcript.applied && (
            <>
              <div
                className="oral-transcript"
                role="region"
                aria-label="转写结果"
                tabIndex={0}
              >
                {transcript.text}
              </div>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  if (onApplyTranscript(transcript.text))
                    recording.markTranscriptApplied();
                }}
              >
                {hasDraft ? "追加到作答" : "填入作答"}
              </Button>
            </>
          )}
        </>
      )}
    </div>
  );
}
