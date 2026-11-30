import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  annotate,
  createDocument,
  DEFAULT_PERFORMANCE,
  MAX_TEXT_LENGTH,
  planSegments,
} from './document';
import type { DirectorClip } from './generation';

const host = vi.hoisted(() => {
  const listeners = new Set<(settings: { text: string }) => void>();
  return {
    listeners,
    store: {
      state: { text: '' },
      subscribe: (listener: (settings: { text: string }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
});

const reactStore = vi.hoisted(() => ({
  subscribe: null as null | ((listener: () => void) => () => void),
}));

vi.mock('@/lib/store/clone-settings', () => ({
  cloneSettingsStore: host.store,
  setCloneSetting: (_key: string, text: string) => {
    if (host.store.state.text === text) return;
    host.store.state = { text };
    for (const listener of host.listeners) listener(host.store.state);
  },
}));
vi.mock('react', () => ({
  useSyncExternalStore: (
    subscribe: (listener: () => void) => () => void,
    snapshot: () => unknown,
  ) => {
    reactStore.subscribe = subscribe;
    return snapshot();
  },
}));

function setHostText(text: string) {
  host.store.state = { text };
  for (const listener of host.listeners) listener(host.store.state);
}

async function loadState(text = '') {
  host.store.state = { text };
  return import('./state');
}

function clip(key = 'a'.repeat(64)): DirectorClip {
  return {
    segmentId: 'plain:0:5',
    key,
    blob: new Blob(['audio']),
    durationSeconds: 1,
    genTimeSeconds: 2,
    seed: 1,
    engineId: 'cosyvoice',
    model: 'test-model',
  };
}

beforeEach(() => {
  vi.resetModules();
  host.listeners.clear();
  host.store.state = { text: '' };
  reactStore.subscribe = null;
});

describe('document and host history', () => {
  it('starts from the host draft and records external edits without recursive duplicate entries', async () => {
    const state = await loadState('First.');
    expect(state.directorSnapshot().document.text).toBe('First.');
    setHostText('Second.');
    expect(state.directorSnapshot().past.map((doc) => doc.text)).toEqual(['First.']);
    expect(state.directorSnapshot().document.text).toBe('Second.');
    setHostText('Second.');
    state.editDocument(createDocument('Second.'));
    expect(state.directorSnapshot().past).toHaveLength(1);
  });

  it('undoes and redoes text and annotation changes together with the host textarea', async () => {
    const state = await loadState('Hello.');
    const doc = annotate(createDocument('Hello.'), 0, 6, {
      ...DEFAULT_PERFORMANCE,
      pauseAfterMs: 500,
    });
    state.editDocument(doc);
    setHostText('Hello again.');
    expect(state.directorSnapshot().document.annotations).toEqual([]);
    expect(state.directorSnapshot().removed).toBe(1);
    expect(state.travelHistory('undo')).toBe(true);
    expect(host.store.state.text).toBe('Hello.');
    expect(state.directorSnapshot().document.annotations).toHaveLength(1);
    expect(state.directorSnapshot().past).toHaveLength(1);
    expect(state.travelHistory('undo')).toBe(true);
    expect(state.directorSnapshot().document.annotations).toEqual([]);
    expect(state.travelHistory('undo')).toBe(false);
    expect(state.travelHistory('redo')).toBe(true);
    expect(state.directorSnapshot().document.annotations).toHaveLength(1);
    expect(state.travelHistory('redo')).toBe(true);
    expect(host.store.state.text).toBe('Hello again.');
    expect(state.travelHistory('redo')).toBe(false);
  });

  it('retains redo after a no-op and discards it after a new edit', async () => {
    const state = await loadState('A.');
    setHostText('B.');
    setHostText('C.');
    state.travelHistory('undo');
    state.editDocument(createDocument('B.'));
    setHostText('B.');
    expect(state.directorSnapshot().future.map((doc) => doc.text)).toEqual(['C.']);
    setHostText('D.');
    expect(state.directorSnapshot().future).toEqual([]);
    expect(state.travelHistory('redo')).toBe(false);
  });

  it('bounds undo history and preserves it across subscriber unmount and remount', async () => {
    const state = await loadState('0');
    state.useDirectorState();
    const changed = vi.fn();
    const unmount = reactStore.subscribe!(changed);
    setHostText('1');
    expect(changed).toHaveBeenCalledTimes(1);
    unmount();
    for (let index = 2; index <= 60; index++) setHostText(String(index));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(state.directorSnapshot().past).toHaveLength(50);
    expect(state.useDirectorState().document.text).toBe('60');
    const remounted = vi.fn();
    const unsubscribe = reactStore.subscribe!(remounted);
    state.travelHistory('undo');
    expect(remounted).toHaveBeenCalledTimes(1);
    expect(host.store.state.text).toBe('59');
    unsubscribe();
  });

  it('copies documents at the state boundary so caller edits cannot corrupt undo snapshots', async () => {
    const state = await loadState('Before.');
    const doc = createDocument('After.');
    state.editDocument(doc);
    doc.text = 'Mutated.';
    doc.defaultPerformance.emotionVector[0] = 1;
    expect(state.directorSnapshot().document.text).toBe('After.');
    expect(state.directorSnapshot().document.defaultPerformance.emotionVector[0]).toBe(0);
    state.travelHistory('undo');
    expect(state.directorSnapshot().document.text).toBe('Before.');
  });
});

describe('oversized host drafts', () => {
  const oversized = 'x'.repeat(MAX_TEXT_LENGTH + 1);

  it('does not crash module initialization or truncate the existing host draft', async () => {
    const state = await loadState(oversized);
    expect(state.directorSnapshot()).toMatchObject({
      inputError: 'director.invalid_text',
      document: { text: '' },
    });
    expect(host.store.state.text).toBe(oversized);
    // There was no previous valid draft, so Undo must not clear the original.
    expect(state.travelHistory('undo')).toBe(false);
    expect(host.store.state.text).toBe(oversized);
  });

  it('isolates invalid host edits without throwing from a global store subscriber', async () => {
    const state = await loadState('Valid.');
    expect(() => setHostText(oversized)).not.toThrow();
    expect(state.directorSnapshot().inputError).toBe('director.invalid_text');
    expect(state.directorSnapshot().document.text).toBe('Valid.');
    expect(host.store.state.text).toBe(oversized);
    expect(state.travelHistory('redo')).toBe(false);
    expect(state.travelHistory('undo')).toBe(true);
    expect(host.store.state.text).toBe('Valid.');
    expect(state.directorSnapshot().inputError).toBeNull();
    expect(state.directorSnapshot().past).toEqual([]);
  });

  it('recovers when host text returns to its previous value without polluting history', async () => {
    const state = await loadState('Valid.');
    setHostText(oversized);
    setHostText('Valid.');
    expect(state.directorSnapshot().inputError).toBeNull();
    expect(state.directorSnapshot().past).toEqual([]);
    setHostText(oversized);
    setHostText('Different.');
    expect(state.directorSnapshot().past.map((doc) => doc.text)).toEqual(['Valid.']);
    expect(state.directorSnapshot().document.text).toBe('Different.');
  });

  it('allows a validated import to replace an invalid draft, but rejects invalid director edits atomically', async () => {
    const state = await loadState(oversized);
    state.restoreProject(createDocument('Imported.'), []);
    expect(host.store.state.text).toBe('Imported.');
    expect(state.directorSnapshot().inputError).toBeNull();
    const snapshot = state.directorSnapshot();
    expect(() => state.editDocument({ ...createDocument(), text: oversized })).toThrow(
      'director.invalid_text',
    );
    expect(state.directorSnapshot()).toBe(snapshot);
    expect(host.store.state.text).toBe('Imported.');
  });
});

describe('restored audio and completion state', () => {
  it('restores document and clips without declaring them current under another synthesis context', async () => {
    const state = await loadState('Old.');
    const saved = [clip()];
    state.markRendered([clip('b'.repeat(64))], 'old-context');
    state.restoreProject(createDocument('Saved.'), saved);
    expect(host.store.state.text).toBe('Saved.');
    expect(state.directorSnapshot().renderedSignature).toBe('');
    expect(state.directorSnapshot().clips).toEqual(saved);
    saved[0].engineId = 'mutated';
    saved.length = 0;
    expect(state.directorSnapshot().clips).toHaveLength(1);
    expect(state.directorSnapshot().clips[0].engineId).toBe('cosyvoice');
    state.travelHistory('undo');
    expect(host.store.state.text).toBe('Old.');
  });

  it('replaces clips by content key, retains distinct takes and snapshots submitted arrays', async () => {
    const state = await loadState('Draft.');
    const original = clip();
    state.retainClip(original);
    original.engineId = 'mutated';
    expect(state.directorSnapshot().clips[0].engineId).toBe('cosyvoice');
    state.retainClip({ ...clip(), seed: 2 });
    state.retainClip(clip('b'.repeat(64)));
    expect(state.directorSnapshot().clips).toHaveLength(2);
    expect(state.directorSnapshot().clips[0].seed).toBe(2);
    const completed = [clip()];
    state.markRendered(completed, 'current');
    completed[0].seed = 99;
    completed.length = 0;
    expect(state.directorSnapshot().clips).toHaveLength(1);
    expect(state.directorSnapshot().clips[0].seed).toBe(1);
    expect(state.directorSnapshot().renderedSignature).toBe('current');
  });

  it('keeps independently accepted takes for repeated dialogue with the same content key', async () => {
    const state = await loadState('Same. Same.');
    state.retainClip({ ...clip(), segmentId: 'plain:0:5', seed: 10 });
    state.retainClip({ ...clip(), segmentId: 'plain:6:11', seed: 20 });
    state.retainClip({ ...clip(), segmentId: 'plain:0:5', seed: 30 });
    expect(state.directorSnapshot().clips).toHaveLength(2);
    expect(
      state.directorSnapshot().clips.find((item) => item.segmentId === 'plain:6:11')?.seed,
    ).toBe(20);
    expect(
      state.directorSnapshot().clips.find((item) => item.segmentId === 'plain:0:5')?.seed,
    ).toBe(30);
    // Changing the first line's recipe retains its older take as a bounded cache entry.
    state.retainClip({ ...clip('b'.repeat(64)), segmentId: 'plain:0:5', seed: 40 });
    expect(state.directorSnapshot().clips).toHaveLength(3);
  });

  it('expires ambiguous repeated takes when deleting the first occurrence', async () => {
    const state = await loadState('Wait. Wait.');
    const segments = planSegments(state.directorSnapshot().document);
    state.markRendered(
      segments.map((segment, index) => ({ ...clip(), segmentId: segment.id, seed: index + 1 })),
      'before-deletion',
    );
    setHostText('Wait.');
    // Offsets now match the deleted first occurrence, not the surviving second.
    expect(planSegments(state.directorSnapshot().document)[0].id).toBe(segments[0].id);
    expect(state.directorSnapshot().clips).toEqual([]);
    expect(state.directorSnapshot().renderedSignature).toBe('');
  });

  it('expires the cache on prefix insertion when repeated text makes offsets ambiguous', async () => {
    const state = await loadState('Wait. Wait. Goodbye.');
    const segments = planSegments(state.directorSnapshot().document);
    const unique = { ...clip('b'.repeat(64)), segmentId: segments[2].id };
    state.markRendered(
      [{ ...clip(), segmentId: segments[0].id }, { ...clip(), segmentId: segments[1].id }, unique],
      'before-insertion',
    );
    state.editDocument(createDocument('Wait. Wait. Wait. Goodbye.'));
    expect(state.directorSnapshot().clips).toEqual([]);
    expect(state.directorSnapshot().renderedSignature).toBe('');
  });

  it('expires a single rendered take when its repeated occurrence cannot be identified', async () => {
    const state = await loadState('Wait. Wait.');
    const second = planSegments(state.directorSnapshot().document)[1];
    state.retainClip({ ...clip(), segmentId: second.id });
    setHostText('Wait.');
    expect(state.directorSnapshot().clips).toEqual([]);
  });

  it('keeps unique content available for verified reuse after ordinary text edits', async () => {
    const state = await loadState('Goodbye.');
    const saved = { ...clip(), segmentId: 'plain:0:8' };
    state.markRendered([saved], 'before-prefix');
    setHostText('Hello. Goodbye.');
    expect(state.directorSnapshot().clips).toEqual([saved]);
    expect(state.directorSnapshot().renderedSignature).toBe('');
  });

  it('does not reattach saved repeated takes through undo and redo', async () => {
    const state = await loadState('Wait.');
    const repeated = createDocument('Wait. Wait.');
    const takes = planSegments(repeated).map((segment, index) => ({
      ...clip(),
      segmentId: segment.id,
      seed: index + 1,
    }));
    state.restoreProject(repeated, takes);
    state.markRendered(takes, 'repeated-complete');
    expect(state.travelHistory('undo')).toBe(true);
    expect(state.directorSnapshot().clips).toEqual([]);
    expect(state.directorSnapshot().renderedSignature).toBe('');
    expect(state.travelHistory('redo')).toBe(true);
    expect(state.directorSnapshot().document.text).toBe(repeated.text);
    expect(state.directorSnapshot().clips).toEqual([]);
    expect(state.directorSnapshot().renderedSignature).toBe('');
    // Explicit restoration still reinstates the saved document's own takes.
    state.restoreProject(repeated, takes);
    expect(state.directorSnapshot().clips).toEqual(takes);
  });

  it('rejects an invalid restored document before touching valid audio state', async () => {
    const state = await loadState('Good.');
    state.markRendered([clip()], 'good-context');
    const before = state.directorSnapshot();
    expect(() =>
      state.restoreProject({ ...createDocument('Bad.'), version: 2 } as never, []),
    ).toThrow('director.invalid_document');
    expect(state.directorSnapshot()).toBe(before);
  });
});
