export interface RemoteAudioSink {
  pause(): void;
  play(): Promise<void>;
  load(): void;
  muted: boolean;
  srcObject: MediaProvider | null;
}

/**
 * Detach and reset the remote audio sink on call teardown.
 * Fixes the "second call is silent" bug: the previous stream was never detached,
 * so a fresh call could not reliably re-attach playback.
 */
export function resetRemoteAudioSink(sink: RemoteAudioSink | null | undefined): void {
  if (!sink) return;
  sink.pause();
  sink.srcObject = null;
  sink.load();
}

/**
 * Attach a fresh remote stream to the sink and start playback.
 * Retries once after a short delay to absorb browsers that reject the first
 * play() while the sink is being (re)attached.
 */
export function attachRemoteAudioSink(
  sink: RemoteAudioSink | null | undefined,
  stream: MediaStream,
): void {
  if (!sink) return;
  sink.srcObject = stream;
  sink.muted = false;
  const attempt = () => sink.play().catch(() => {});
  attempt();
  setTimeout(() => {
    if (sink.srcObject === stream) attempt();
  }, 300);
}
