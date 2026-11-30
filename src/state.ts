import { useSyncExternalStore } from 'react';
import { cloneSettingsStore, setCloneSetting } from '@/lib/store/clone-settings';
import {
  createDocument,
  MAX_TEXT_LENGTH,
  parseDocument,
  planSegments,
  reconcileText,
  type DirectorDocument,
} from './document';
import type { DirectorClip } from './generation';

interface State {
  document: DirectorDocument;
  past: DirectorDocument[];
  future: DirectorDocument[];
  clips: DirectorClip[];
  renderedSignature: string;
  removed: number;
  /** Host text is preserved, but this document must not be rendered while invalid. */
  inputError: 'director.invalid_text' | null;
}
const validHostText = (text: unknown): text is string =>
  typeof text === 'string' && text.length <= MAX_TEXT_LENGTH;
const initialText = cloneSettingsStore.state.text;
let hasAcceptedText = validHostText(initialText);
let state: State = {
  document: createDocument(validHostText(initialText) ? initialText : ''),
  past: [],
  future: [],
  clips: [],
  renderedSignature: '',
  removed: 0,
  inputError: validHostText(initialText) ? null : 'director.invalid_text',
};
const listeners = new Set<() => void>();
function publish(next: State) {
  state = next;
  for (const listener of listeners) listener();
}
export function useDirectorState() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => state,
  );
}
export function directorSnapshot() {
  return state;
}
function audioAfterTextChange(document: DirectorDocument) {
  if (document.text === state.document.text)
    return { clips: state.clips, renderedSignature: state.renderedSignature };
  // Plain segment IDs are offsets. After a text edit, identical lines may
  // occupy another occurrence's old offset. Keep content-only reuse only when
  // it identifies one take; never silently pick among independently kept takes.
  for (const candidate of [state.document, document]) {
    const texts = new Set<string>();
    for (const segment of planSegments(candidate)) {
      // Even one cached take is ambiguous if only one of several identical
      // occurrences was rendered. Without stable text-edit identities, expire
      // the cache rather than assigning that take to another occurrence.
      if (texts.has(segment.text)) return { clips: [], renderedSignature: '' };
      texts.add(segment.text);
    }
  }
  const counts = new Map<string, number>();
  for (const clip of state.clips) counts.set(clip.key, (counts.get(clip.key) ?? 0) + 1);
  return {
    clips: state.clips.filter((clip) => counts.get(clip.key) === 1),
    renderedSignature: '',
  };
}
export function editDocument(document: DirectorDocument, removed = 0) {
  const checked = parseDocument(JSON.stringify(document));
  hasAcceptedText = true;
  const changed = JSON.stringify(checked) !== JSON.stringify(state.document);
  if (!changed && !state.inputError) return;
  publish({
    ...state,
    ...audioAfterTextChange(checked),
    document: checked,
    past: changed ? [...state.past.slice(-49), state.document] : state.past,
    future: changed ? [] : state.future,
    removed,
    inputError: null,
  });
  setCloneSetting('text', checked.text);
}
/** Return whether a keyboard caller should suppress the host's native undo. */
export function travelHistory(direction: 'undo' | 'redo'): boolean {
  if (state.inputError) {
    if (direction === 'redo' || !hasAcceptedText) return false;
    // An oversized paste is outside the director's history format. Undo just
    // that paste by restoring the last accepted text, without truncating it.
    publish({ ...state, inputError: null, removed: 0 });
    setCloneSetting('text', state.document.text);
    return true;
  }
  const source = direction === 'undo' ? state.past : state.future;
  const document = source.at(-1);
  if (!document) return false;
  publish({
    ...state,
    ...audioAfterTextChange(document),
    document,
    removed: 0,
    past: direction === 'undo' ? state.past.slice(0, -1) : [...state.past, state.document],
    future: direction === 'redo' ? state.future.slice(0, -1) : [...state.future, state.document],
  });
  setCloneSetting('text', document.text);
  return true;
}
export function retainClip(clip: DirectorClip) {
  // Identical dialogue can have independently accepted takes; replacing one
  // segment must not discard another segment merely because their inputs match.
  publish({
    ...state,
    clips: [
      ...state.clips
        .filter((item) => item.key !== clip.key || item.segmentId !== clip.segmentId)
        .slice(-499),
      { ...clip },
    ],
  });
}
export function restoreProject(document: DirectorDocument, clips: DirectorClip[]) {
  editDocument(document);
  publish({ ...state, clips: clips.map((clip) => ({ ...clip })), renderedSignature: '' });
}
export function markRendered(clips: DirectorClip[], signature: string) {
  publish({ ...state, clips: clips.map((clip) => ({ ...clip })), renderedSignature: signature });
}
// Synchronous subscription includes host import/paste and native undo, not just typing.
cloneSettingsStore.subscribe((settings) => {
  if (!validHostText(settings.text)) {
    if (!state.inputError) publish({ ...state, inputError: 'director.invalid_text', removed: 0 });
    return;
  }
  hasAcceptedText = true;
  if (settings.text === state.document.text) {
    if (state.inputError) publish({ ...state, inputError: null, removed: 0 });
    return;
  }
  const result = reconcileText(state.document, settings.text);
  editDocument(result.document, result.removed);
});
