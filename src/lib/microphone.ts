export function stopMicrophone(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop();
}

export async function openMicrophone(signal: AbortSignal) {
  if (!globalThis.isSecureContext)
    throw new Error("请通过 HTTPS 或 localhost 打开页面后使用麦克风。");
  if (!navigator.mediaDevices?.getUserMedia)
    throw new Error("当前浏览器无法使用麦克风，你可以继续计时或手动作答。");
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  // 权限窗口可能在用户切题之后才关闭，迟到的音轨也要立即释放。
  if (signal.aborted) {
    stopMicrophone(stream);
    signal.throwIfAborted();
  }
  return stream;
}
