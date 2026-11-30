import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { api, RequestError } from "@/lib/client";
import { openMicrophone, stopMicrophone } from "@/lib/microphone";
import {
  MAX_ORAL_RECORDING_BYTES,
  MAX_ORAL_RECORDING_SECONDS,
  ORAL_RECORDING_TOO_LARGE,
} from "@/lib/oral-audio";

type Capture = { controller: AbortController; stop?: () => void };
type Phase = "idle" | "requesting" | "recording" | "stopping";

const RECORDING_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
  "audio/ogg",
];

function microphoneError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError")
      return "麦克风权限未开启，你可以继续计时或手动作答。";
    if (error.name === "NotFoundError") return "没有找到麦克风。";
    if (error.name === "NotReadableError")
      return "麦克风暂时不可用，请检查设备是否被占用。";
    return "无法开始录音，请重试。";
  }
  return error instanceof Error ? error.message : "无法开始录音，请重试。";
}

export function useOralRecording(
  draftKey: string,
  userId: string,
  canRecord: boolean,
) {
  const captureRef = useRef<Capture | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [liveSeconds, setLiveSeconds] = useState<number | null>(null);
  const [recorded, setRecorded] = useState<{
    blob: Blob;
    seconds: number;
  } | null>(null);
  const [playbackUrl, setPlaybackUrl] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [transcript, setTranscript] = useState<{
    text: string;
    applied: boolean;
  } | null>(null);
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    setPhase("idle");
    setLiveSeconds(null);
    setRecorded(null);
    setTranscribing(false);
    setTranscript(null);
    setError("");
    return () => {
      // 按答题草稿的账号、题目和版本隔离录音及转写请求。
      captureRef.current?.controller.abort();
      requestRef.current?.abort();
      captureRef.current = null;
      requestRef.current = null;
    };
  }, [draftKey]);

  useEffect(() => {
    if (!recorded) {
      setPlaybackUrl(null);
      return;
    }
    const url = URL.createObjectURL(recorded.blob);
    setPlaybackUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [recorded]);

  const stop = useCallback(() => {
    const capture = captureRef.current;
    if (!capture) return;
    if (capture.stop) {
      capture.stop();
    } else {
      // 取消等待权限时，浏览器仍可能稍后返回一条麦克风音轨。
      captureRef.current = null;
      capture.controller.abort();
      setPhase("idle");
    }
  }, []);

  useLayoutEffect(() => {
    if (!canRecord) stop();
  }, [canRecord, stop]);

  async function start() {
    if (!canRecord || captureRef.current || requestRef.current) return;
    setError("");
    const mimeType =
      typeof MediaRecorder !== "undefined" &&
      typeof MediaRecorder.isTypeSupported === "function"
        ? RECORDING_TYPES.find((type) => MediaRecorder.isTypeSupported(type))
        : undefined;
    if (!mimeType) {
      setError("当前浏览器无法录制受支持的音频，你可以继续计时或手动作答。");
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const capture: Capture = { controller };
    captureRef.current = capture;
    setPhase("requesting");
    function finish() {
      captureRef.current = null;
      controller.abort();
      setLiveSeconds(null);
      setPhase("idle");
    }
    function fail(message: string) {
      if (signal.aborted) return;
      finish();
      setError(message);
    }

    try {
      const stream = await openMicrophone(signal);
      if (signal.aborted) {
        stopMicrophone(stream);
        return;
      }
      let recorder: MediaRecorder | undefined;
      let timer: number | undefined;
      signal.addEventListener(
        "abort",
        () => {
          window.clearInterval(timer);
          if (recorder && recorder.state !== "inactive") recorder.stop();
          stopMicrophone(stream);
        },
        { once: true },
      );

      const mediaRecorder = new MediaRecorder(stream, {
        mimeType,
        audioBitsPerSecond: 64_000,
      });
      recorder = mediaRecorder;
      const startedAt = performance.now();
      let stoppedAt: number | undefined;
      const elapsed = () =>
        Math.min(
          MAX_ORAL_RECORDING_SECONDS,
          Math.floor(((stoppedAt ?? performance.now()) - startedAt) / 1000),
        );
      const chunks: Blob[] = [];
      let size = 0;
      mediaRecorder.ondataavailable = ({ data }) => {
        if (signal.aborted) return;
        size += data.size;
        if (size > MAX_ORAL_RECORDING_BYTES) {
          fail(ORAL_RECORDING_TOO_LARGE);
          return;
        }
        if (data.size) chunks.push(data);
      };
      mediaRecorder.onerror = () => fail("录音中断，请检查麦克风后重录。");
      mediaRecorder.onstop = () => {
        if (signal.aborted) return;
        if (!chunks.length) {
          fail("没有录到音频，请重录。");
          return;
        }
        const blob = new Blob(chunks, {
          type: mediaRecorder.mimeType || chunks[0].type || mimeType,
        });
        const seconds = elapsed();
        finish();
        setRecorded({ blob, seconds });
      };
      capture.stop = () => {
        if (mediaRecorder.state === "inactive") return;
        stoppedAt = performance.now();
        window.clearInterval(timer);
        setPhase("stopping");
        mediaRecorder.stop();
        stopMicrophone(stream);
      };
      mediaRecorder.start(1000);
      setRecorded(null);
      setTranscript(null);
      setLiveSeconds(0);
      setPhase("recording");
      // 编码器回调的触发间隔可能变化，计时以实际经过的时间为准。
      timer = window.setInterval(() => {
        const seconds = elapsed();
        setLiveSeconds(seconds);
        if (seconds >= MAX_ORAL_RECORDING_SECONDS) stop();
      }, 1000);
    } catch (error) {
      fail(microphoneError(error));
    }
  }

  async function transcribe() {
    if (
      !canRecord ||
      !recorded ||
      captureRef.current ||
      requestRef.current ||
      transcript
    )
      return;
    const controller = new AbortController();
    requestRef.current = controller;
    setError("");
    setTranscribing(true);
    try {
      const { text } = await api<{ text: string }>(
        "/api/reviews/transcribe",
        recorded.blob,
        { userId, signal: controller.signal },
      );
      if (!controller.signal.aborted) setTranscript({ text, applied: false });
    } catch (error) {
      if (!controller.signal.aborted)
        setError(
          error instanceof RequestError
            ? error.message
            : "暂时无法连接转写服务，请重试。",
        );
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setTranscribing(false);
      }
    }
  }

  return {
    phase,
    seconds: liveSeconds ?? recorded?.seconds ?? null,
    playbackUrl: recorded ? playbackUrl : null,
    error,
    transcript,
    transcribing,
    start,
    stop,
    transcribe,
    markTranscriptApplied: () =>
      setTranscript((value) => value && { ...value, applied: true }),
  };
}
