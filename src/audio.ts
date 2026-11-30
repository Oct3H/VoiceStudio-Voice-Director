import type { DirectorClip } from './generation';
import type { Segment } from './document';

export const DIRECTOR_SAMPLE_RATE = 48_000;
const MAX_OUTPUT_SECONDS = 900;

export interface PcmPart {
  samples: Float32Array;
  pauseAfterMs: number;
}

/** Append exact silence; the sample rate describes already-resampled PCM. */
export function joinPcm(parts: PcmPart[], sampleRate = DIRECTOR_SAMPLE_RATE): Float32Array {
  if (!Number.isInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 192_000) {
    throw new Error('director_invalid_audio');
  }
  const pauses = parts.map(({ samples, pauseAfterMs }) => {
    if (
      !samples.length ||
      !Number.isFinite(pauseAfterMs) ||
      pauseAfterMs < 0 ||
      pauseAfterMs > 10_000
    ) {
      throw new Error('director_invalid_audio');
    }
    for (const sample of samples) {
      if (!Number.isFinite(sample)) throw new Error('director_invalid_audio');
    }
    return Math.round((pauseAfterMs / 1000) * sampleRate);
  });
  const length = parts.reduce((sum, part, index) => sum + part.samples.length + pauses[index], 0);
  if (!length || length > sampleRate * MAX_OUTPUT_SECONDS)
    throw new Error('director_audio_too_large');
  const output = new Float32Array(length);
  let position = 0;
  parts.forEach((part, index) => {
    output.set(part.samples, position);
    position += part.samples.length + pauses[index];
  });
  return output;
}

/** Mono PCM16 RIFF/WAVE. Source takes have already passed the host watermark pipeline. */
export function encodeWav(samples: Float32Array, sampleRate = DIRECTOR_SAMPLE_RATE): Blob {
  if (
    !samples.length ||
    samples.length > sampleRate * MAX_OUTPUT_SECONDS ||
    !Number.isInteger(sampleRate) ||
    sampleRate < 8_000 ||
    sampleRate > 192_000
  ) {
    throw new Error('director_invalid_audio');
  }
  const bytes = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(bytes);
  const writeText = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1)
      view.setUint8(offset + index, text.charCodeAt(index));
  };
  writeText(0, 'RIFF');
  view.setUint32(4, bytes.byteLength - 8, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index += 1) {
    if (!Number.isFinite(samples[index])) throw new Error('director_invalid_audio');
    const sample = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(44 + index * 2, Math.round(sample * (sample < 0 ? 0x8000 : 0x7fff)), true);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

/** Decode actual file headers, then resample in Web Audio; never trust model sample-rate labels. */
export async function mergeClips(segments: Segment[], clips: DirectorClip[]): Promise<Blob> {
  if (!segments.length) throw new Error('director_empty_script');
  const context = new OfflineAudioContext(1, 1, DIRECTOR_SAMPLE_RATE);
  const parts: PcmPart[] = [];
  let samples = 0;
  for (const segment of segments) {
    const clip = clips.find((item) => item.segmentId === segment.id);
    if (!clip?.blob.size) throw new Error('director_incomplete_audio');
    const decoded = await context.decodeAudioData(await clip.blob.arrayBuffer());
    samples +=
      decoded.length + Math.round((segment.performance.pauseAfterMs * DIRECTOR_SAMPLE_RATE) / 1000);
    if (samples > DIRECTOR_SAMPLE_RATE * MAX_OUTPUT_SECONDS)
      throw new Error('director_audio_too_large');
    const mono = new Float32Array(decoded.length);
    for (let channel = 0; channel < decoded.numberOfChannels; channel += 1) {
      const data = decoded.getChannelData(channel);
      for (let index = 0; index < data.length; index += 1)
        mono[index] += data[index] / decoded.numberOfChannels;
    }
    parts.push({ samples: mono, pauseAfterMs: segment.performance.pauseAfterMs });
  }
  return encodeWav(joinPcm(parts));
}
