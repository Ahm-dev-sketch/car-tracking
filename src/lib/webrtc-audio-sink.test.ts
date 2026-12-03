import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachRemoteAudioSink, resetRemoteAudioSink } from './webrtc-audio-sink';

function createMockSink() {
  return {
    pause: vi.fn(),
    play: vi.fn().mockResolvedValue(undefined),
    load: vi.fn(),
    muted: false,
    srcObject: null as MediaStream | null,
  };
}

describe('webrtc-audio-sink lifecycle (Call #1 -> Hangup -> Call #2)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('detaches the stream and stops playback on hangup', () => {
    const sink = createMockSink();
    const stream1 = {} as MediaStream;
    sink.srcObject = stream1;

    resetRemoteAudioSink(sink);

    expect(sink.pause).toHaveBeenCalledTimes(1);
    expect(sink.load).toHaveBeenCalledTimes(1);
    expect(sink.srcObject).toBeNull();
  });

  it('attaches a fresh stream and starts playback on the next call', () => {
    const sink = createMockSink();
    const stream2 = {} as MediaStream;

    attachRemoteAudioSink(sink, stream2);

    expect(sink.srcObject).toBe(stream2);
    expect(sink.muted).toBe(false);
    expect(sink.play).toHaveBeenCalledTimes(1);
  });

  it('retries playback once if the first play() is rejected (autoplay)', () => {
    const sink = createMockSink();
    const stream = {} as MediaStream;
    (sink.play as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('NotAllowedError'));

    attachRemoteAudioSink(sink, stream);
    vi.advanceTimersByTime(300);

    expect(sink.play).toHaveBeenCalledTimes(2);
  });

  it('re-attaches a fresh stream across a full Call #1 -> Hangup -> Call #2 cycle', () => {
    const sink = createMockSink();
    const stream1 = {} as MediaStream;
    const stream2 = {} as MediaStream;

    attachRemoteAudioSink(sink, stream1);
    expect(sink.srcObject).toBe(stream1);

    resetRemoteAudioSink(sink);
    expect(sink.srcObject).toBeNull();
    expect(sink.pause).toHaveBeenCalledTimes(1);

    attachRemoteAudioSink(sink, stream2);
    expect(sink.srcObject).toBe(stream2);
    expect(sink.muted).toBe(false);
  });

  it('is a no-op when no sink is attached', () => {
    expect(() => resetRemoteAudioSink(null)).not.toThrow();
    expect(() => attachRemoteAudioSink(null, {} as MediaStream)).not.toThrow();
  });
});
