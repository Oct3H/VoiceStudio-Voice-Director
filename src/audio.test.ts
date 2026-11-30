// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { encodeWav, joinPcm, mergeClips } from './audio';
import { DEFAULT_PERFORMANCE, type Segment } from './document';
import type { DirectorClip } from './generation';

describe('director WAV assembly', () => {
  it('inserts the exact requested silence after each segment', () => {
    const output = joinPcm(
      [
        { samples: new Float32Array([0.5, -0.5]), pauseAfterMs: 10 },
        { samples: new Float32Array([1]), pauseAfterMs: 0 },
      ],
      24_000,
    );
    expect(output.length).toBe(243);
    expect(Array.from(output.slice(0, 2))).toEqual([0.5, -0.5]);
    expect(output.slice(2, 242).every((value) => value === 0)).toBe(true);
    expect(output[242]).toBe(1);
  });

  it('writes a playable PCM16 header and saturates values without wrapping', async () => {
    const wav = encodeWav(new Float32Array([-2, -1, 0, 1, 2]), 24_000);
    const bytes = await wav.arrayBuffer();
    const view = new DataView(bytes);
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(bytes.byteLength - 8);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint32(40, true)).toBe(10);
    expect(Array.from({ length: 5 }, (_, index) => view.getInt16(44 + index * 2, true))).toEqual([
      -32768, -32768, 0, 32767, 32767,
    ]);
  });

  it('refuses corrupt samples, invalid pauses, and memory-heavy output', () => {
    expect(() => joinPcm([{ samples: new Float32Array([NaN]), pauseAfterMs: 0 }])).toThrow(
      'director_invalid_audio',
    );
    expect(() => joinPcm([{ samples: new Float32Array([1]), pauseAfterMs: -1 }])).toThrow(
      'director_invalid_audio',
    );
    expect(() => encodeWav(new Float32Array([Infinity]))).toThrow('director_invalid_audio');
    expect(() =>
      joinPcm([{ samples: new Float32Array(8_000 * 901), pauseAfterMs: 0 }], 8_000),
    ).toThrow('director_audio_too_large');
  });

  it('uses the Web Audio resampling context and refuses missing takes', async () => {
    const decodeAudioData = vi.fn().mockResolvedValue({
      length: 2,
      numberOfChannels: 2,
      getChannelData: (channel: number) => new Float32Array(channel ? [0, -1] : [1, 0]),
    });
    const constructors: number[][] = [];
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        constructor(...args: number[]) {
          constructors.push(args);
        }
        decodeAudioData = decodeAudioData;
      },
    );
    const segment = {
      id: 's0',
      text: 'Hello.',
      start: 0,
      end: 6,
      performance: { ...DEFAULT_PERFORMANCE },
    } as Segment;
    try {
      await expect(mergeClips([segment], [])).rejects.toMatchObject({
        message: 'director_incomplete_audio',
      });
      const clip = { segmentId: 's0', blob: new Blob(['header']) } as DirectorClip;
      const wav = await mergeClips([segment], [clip]);
      const view = new DataView(await wav.arrayBuffer());
      expect(constructors[1]).toEqual([1, 1, 48_000]);
      expect(decodeAudioData).toHaveBeenCalledTimes(1);
      expect(view.getInt16(44, true)).toBe(16384);
      expect(view.getInt16(46, true)).toBe(-16384);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
