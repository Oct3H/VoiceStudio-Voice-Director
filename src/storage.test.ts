// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createDocument } from './document';
import { loadProject, saveProject, validateSavedProject } from './storage';
import type { DirectorClip } from './generation';

const clip: DirectorClip = {
  segmentId: 's0',
  key: 'a'.repeat(64),
  blob: new Blob(['take']),
  durationSeconds: 1,
  genTimeSeconds: 2,
  seed: 42,
  engineId: 'cosyvoice',
  model: 'Fun-CosyVoice3-0.5B',
};

describe('director local project storage', () => {
  it('validates the document and keeps audio as Blob rather than localStorage/base64 text', () => {
    const document = createDocument('Hello.');
    const project = validateSavedProject({
      document,
      clips: [clip],
      reference: { blob: new Blob(['reference']), name: 'voice.wav' },
    });
    expect(project.document).toEqual(document);
    expect(project.clips[0].blob).toBe(clip.blob);
    expect(project.reference?.name).toBe('voice.wav');
  });

  it('rejects corrupted document ranges and malformed cache identities', () => {
    expect(() => validateSavedProject({ document: { version: 99 }, clips: [] })).toThrow();
    expect(() =>
      validateSavedProject({
        document: createDocument('Hello.'),
        clips: [{ ...clip, key: 'wrong' }],
      }),
    ).toThrow('director_invalid_project');
    expect(() =>
      validateSavedProject({
        document: createDocument('Hello.'),
        clips: [{ ...clip, blob: 'not audio' }],
      }),
    ).toThrow('director_invalid_project');
  });

  it('reports unavailable persistence rather than pretending to save successfully', async () => {
    await expect(
      saveProject({ document: createDocument('Hello.'), clips: [clip] }),
    ).rejects.toMatchObject({ message: 'director_storage_unavailable' });
    await expect(loadProject()).rejects.toMatchObject({ message: 'director_storage_unavailable' });
  });
});
