/**
 * Shared PCM16 mono WAV utilities for merging streamed/segmented Piper TTS audio blobs
 * and decoding base64 NDJSON audio chunks in the browser without external dependencies.
 */

export interface DecodedPcm16Wav {
  sampleRate: number;
  monoPcm16: Int16Array;
}

export function decodeBase64WavToBlob(base64Audio: string): Blob {
  const binary = atob(base64Audio);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

export function parsePcm16MonoWav(buffer: ArrayBuffer): DecodedPcm16Wav | null {
  if (buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const tag = (offset: number) =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;

  let sampleRate = 22050;
  let numChannels = 1;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let dataOffset = -1;
  let dataBytes = 0;

  let cursor = 12;
  while (cursor + 8 <= buffer.byteLength) {
    const chunkId = tag(cursor);
    const chunkSize = view.getUint32(cursor + 4, true);
    const payloadStart = cursor + 8;
    const clampedSize = Math.min(chunkSize, buffer.byteLength - payloadStart);
    if (chunkId === 'fmt ' && clampedSize >= 16) {
      audioFormat = view.getUint16(payloadStart, true);
      numChannels = Math.max(1, view.getUint16(payloadStart + 2, true));
      sampleRate = Math.max(8000, view.getUint32(payloadStart + 4, true));
      bitsPerSample = view.getUint16(payloadStart + 14, true);
    } else if (chunkId === 'data' && clampedSize > 0) {
      dataOffset = payloadStart;
      dataBytes = clampedSize;
      break;
    }
    cursor = payloadStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || audioFormat !== 1 || bitsPerSample !== 16) return null;
  const frameBytes = numChannels * 2;
  const frameCount = Math.floor(dataBytes / frameBytes);
  if (frameCount <= 0) return null;

  const monoPcm16 = new Int16Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    const base = dataOffset + i * frameBytes;
    for (let ch = 0; ch < numChannels; ch++) {
      sum += view.getInt16(base + ch * 2, true);
    }
    monoPcm16[i] = Math.round(sum / numChannels);
  }
  return { sampleRate, monoPcm16 };
}

export function resamplePcm16Linear(
  samples: Int16Array,
  fromRate: number,
  toRate: number
): Int16Array {
  if (fromRate === toRate || samples.length <= 1) return samples;
  const outLength = Math.max(1, Math.round((samples.length * toRate) / fromRate));
  const out = new Int16Array(outLength);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(samples.length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const interpolated = samples[idx0] * (1 - frac) + samples[idx1] * frac;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(interpolated)));
  }
  return out;
}

export async function mergePcm16WavBlobs(blobs: readonly Blob[]): Promise<Blob> {
  if (blobs.length === 0) {
    throw new Error('Cannot merge an empty list of WAV blobs.');
  }
  if (blobs.length === 1) return blobs[0];
  const buffers = await Promise.all(blobs.map((b) => b.arrayBuffer()));
  const decodedClips: DecodedPcm16Wav[] = [];
  for (const buf of buffers) {
    const parsed = parsePcm16MonoWav(buf);
    if (parsed) decodedClips.push(parsed);
  }
  if (decodedClips.length === 0) return blobs[0];
  if (decodedClips.length === 1) return blobs[0];

  const targetSampleRate = decodedClips[0].sampleRate;
  const resampled = decodedClips.map((clip) =>
    resamplePcm16Linear(clip.monoPcm16, clip.sampleRate, targetSampleRate)
  );
  const totalSamples = resampled.reduce((sum, arr) => sum + arr.length, 0);
  const totalPcmBytes = totalSamples * 2;
  const outBuffer = new ArrayBuffer(44 + totalPcmBytes);
  const view = new DataView(outBuffer);
  const writeTag = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };
  writeTag(0, 'RIFF');
  view.setUint32(4, 36 + totalPcmBytes, true);
  writeTag(8, 'WAVE');
  writeTag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, targetSampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeTag(36, 'data');
  view.setUint32(40, totalPcmBytes, true);

  const pcmOut = new Int16Array(outBuffer, 44, totalSamples);
  let offset = 0;
  for (const chunk of resampled) {
    pcmOut.set(chunk, offset);
    offset += chunk.length;
  }
  return new Blob([outBuffer], { type: 'audio/wav' });
}
