import { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import '@/i18n';
import {
  cloneSettingsStore,
  DEFAULT_CLONE_SETTINGS,
  patchCloneSettings,
  setCloneSetting,
  useCloneSettings,
} from '@/lib/store/clone-settings';
import { annotate, createDocument, DEFAULT_PERFORMANCE, MAX_TEXT_LENGTH } from './document';
import type { DirectorClip, GenerationContext, RunGenerationOptions } from './generation';
import { directorSnapshot, restoreProject } from './state';
import { DirectorWorkbench } from './workbench';
import { capabilitiesFor } from './capabilities';

const mocks = vi.hoisted(() => ({
  reference: { file: null as File | null },
  prepare: vi.fn(),
  run: vi.fn(),
  key: vi.fn(),
  merge: vi.fn(),
  save: vi.fn(),
  load: vi.fn(),
  setReference: vi.fn(),
  clearReference: vi.fn(),
  error: vi.fn(),
  model: 'Fun-CosyVoice3-0.5B',
}));
vi.mock('@/hooks/use-engines', () => ({
  useEngines: () => ({
    activeTts: {
      id: 'cosyvoice',
      display_name: 'CosyVoice',
      available: true,
      reason: null,
      instruct_vocabulary: 'freeform',
    },
    activeTtsReady: true,
    isError: false,
    data: { tts: { active_model: mocks.model } },
  }),
}));
vi.mock('./use-director-capabilities', () => ({
  useDirectorCapabilities: (
    engine: Parameters<typeof capabilitiesFor>[0],
    model: string | null,
  ) => ({ caps: capabilitiesFor(engine, model), evidence: {} }),
}));
vi.mock('@/hooks/use-profiles', () => ({ useProfiles: () => ({ data: [] }) }));
vi.mock('@/hooks/use-generate', () => ({ useGenerateClone: () => ({ isGenerating: false }) }));
vi.mock('@/lib/store/reference', () => ({
  useReference: () => mocks.reference,
  setReferenceFile: mocks.setReference,
  clearReference: mocks.clearReference,
}));
vi.mock('./generation', () => ({
  prepareGeneration: mocks.prepare,
  runGeneration: mocks.run,
  clipKey: mocks.key,
}));
vi.mock('./audio', () => ({ mergeClips: mocks.merge }));
vi.mock('./storage', () => ({ saveProject: mocks.save, loadProject: mocks.load }));
vi.mock('sonner', () => ({ toast: { error: mocks.error } }));

function Harness() {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const settings = useCloneSettings();
  return (
    <>
      <textarea
        aria-label="Script"
        ref={textareaRef}
        value={settings.text}
        onChange={(event) => setCloneSetting('text', event.target.value)}
      />
      <DirectorWorkbench textareaRef={textareaRef} />
    </>
  );
}

const script = 'First sentence. Second sentence.';
const performance = { ...DEFAULT_PERFORMANCE, mode: 'instruct' as const, instruction: 'Whisper.' };

function expand() {
  fireEvent.click(screen.getByRole('button', { name: 'Voice Director' }));
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.model = 'Fun-CosyVoice3-0.5B';
  await i18next.changeLanguage('en');
  mocks.reference.file = new File(['reference audio'], 'reference.wav', { type: 'audio/wav' });
  mocks.setReference.mockResolvedValue({ ok: true });
  mocks.save.mockResolvedValue(undefined);
  mocks.load.mockResolvedValue(null);
  mocks.merge.mockResolvedValue(new Blob(['merged'], { type: 'audio/wav' }));
  mocks.prepare.mockImplementation(async ({ engine, model, settings }) => ({
    engine,
    model,
    baseInput: { ...settings },
    referenceHash: 'test-reference',
  }));
  mocks.key.mockImplementation(async (context: GenerationContext, segment) =>
    JSON.stringify([segment.text, segment.performance, context.baseInput.cfg]),
  );
  mocks.run.mockImplementation(async ({ context, segments, onClip, onProgress }) => {
    const clips: DirectorClip[] = [];
    for (const segment of segments) {
      const clip: DirectorClip = {
        segmentId: segment.id,
        key: await mocks.key(context, segment),
        blob: new Blob(['line audio'], { type: 'audio/wav' }),
        durationSeconds: 1,
        genTimeSeconds: 1,
        seed: 7,
        engineId: context.engine.id,
        model: context.model,
      };
      clips.push(clip);
      onClip(clip);
      onProgress(clips.length, segments.length);
    }
    return clips;
  });
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => 'blob:test-audio');
      static revokeObjectURL = vi.fn();
    },
  );
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  act(() => {
    patchCloneSettings({ ...DEFAULT_CLONE_SETTINGS, text: script });
    restoreProject(createDocument(script), []);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('DirectorWorkbench', () => {
  it('discards late audio after a host import invalidates repeated occurrences', async () => {
    let finish!: (clips: DirectorClip[]) => void;
    let pending: RunGenerationOptions | undefined;
    mocks.run.mockImplementation((options: RunGenerationOptions) => {
      pending = options;
      return new Promise<DirectorClip[]>((resolve) => {
        finish = resolve;
      });
    });
    act(() => restoreProject(createDocument('Wait. Wait.'), []));
    render(<Harness />);
    expand();
    fireEvent.click(screen.getByRole('button', { name: 'Generate missing / changed lines' }));
    await waitFor(() => expect(pending).toBeDefined());
    const request = pending!;
    const segment = request.segments[0];
    const late: DirectorClip = {
      segmentId: segment.id,
      key: await mocks.key(request.context, segment),
      blob: new Blob(['deleted first occurrence']),
      durationSeconds: 1,
      genTimeSeconds: 1,
      seed: 1,
      engineId: 'cosyvoice',
      model: 'Fun-CosyVoice3-0.5B',
    };
    await act(async () => {
      // Exercise the synchronous store guard before React refreshes its signature.
      setCloneSetting('text', 'Wait.');
      request.onClip?.(late, false);
      finish([late]);
    });
    expect(screen.getByRole('button', { name: 'Export complete WAV' })).toBeDisabled();
    expect(directorSnapshot().clips).toEqual([]);
  });

  it('turns the right-click selection into separate metadata without changing spoken text', async () => {
    render(<Harness />);
    const field = screen.getByRole('textbox', { name: 'Script' }) as HTMLTextAreaElement;
    field.setSelectionRange(0, 15);
    fireEvent(field, new MouseEvent('pointerdown', { button: 2, bubbles: true }));
    // Some platforms move the caret as part of a right-click's default action.
    field.setSelectionRange(script.length, script.length);
    fireEvent.contextMenu(field, { clientX: 30, clientY: 50 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add performance direction' }));
    const editor = within(screen.getByRole('dialog'));
    expect(editor.getByText('First sentence.', { exact: true })).toBeInTheDocument();
    fireEvent.click(editor.getByRole('button', { name: 'Performance instruction' }));
    fireEvent.change(editor.getByRole('textbox', { name: 'Performance instruction' }), {
      target: { value: 'Whisper.' },
    });
    fireEvent.click(editor.getByRole('button', { name: 'Save' }));

    expect(field.value).toBe(script);
    expect(directorSnapshot().document.annotations).toEqual([
      expect.objectContaining({ start: 0, end: 15, quote: 'First sentence.', performance }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Generate missing / changed lines' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Export complete WAV' })).toBeEnabled(),
    );
    const segments = mocks.run.mock.calls[0][0].segments;
    expect(segments.map((segment: { text: string }) => segment.text)).toEqual([
      'First sentence.',
      'Second sentence.',
    ]);
    expect(segments[0].performance.instruction).toBe('Whisper.');
  });

  it('requires reopening the editor after the model changes', () => {
    const view = render(<Harness />);
    const field = screen.getByRole('textbox', { name: 'Script' }) as HTMLTextAreaElement;
    field.setSelectionRange(0, 15);
    fireEvent.click(screen.getByRole('button', { name: 'Direct selection / current sentence' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Silence after (ms)' }), {
      target: { value: '400' },
    });
    mocks.model = 'external/new-model';
    view.rerender(<Harness />);
    const editor = within(screen.getByRole('dialog'));
    expect(editor.getByRole('alert')).toHaveTextContent('model changed');
    expect(editor.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.click(editor.getByRole('button', { name: 'Save' }));
    expect(directorSnapshot().document.annotations).toEqual([]);
  });

  it('uses the right-clicked sentence when there was no dragged selection', () => {
    render(<Harness />);
    const field = screen.getByRole('textbox', { name: 'Script' }) as HTMLTextAreaElement;
    field.setSelectionRange(0, 0);
    fireEvent(field, new MouseEvent('pointerdown', { button: 2, bubbles: true }));
    field.setSelectionRange(16, 16);
    fireEvent.contextMenu(field, { clientX: 30, clientY: 50 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add performance direction' }));
    expect(
      within(screen.getByRole('dialog')).getByText('Second sentence.', { exact: true }),
    ).toBeInTheDocument();
  });

  it('hides old audio and disables export immediately after a generation parameter changes', async () => {
    const view = render(<Harness />);
    expand();
    fireEvent.click(screen.getByRole('button', { name: 'Generate missing / changed lines' }));
    const exportButton = screen.getByRole('button', { name: 'Export complete WAV' });
    await waitFor(() => expect(exportButton).toBeEnabled());
    expect(view.container.querySelectorAll('audio').length).toBeGreaterThan(0);

    act(() => setCloneSetting('cfg', DEFAULT_CLONE_SETTINGS.cfg + 1));

    expect(exportButton).toBeDisabled();
    expect(view.container.querySelectorAll('audio')).toHaveLength(0);
    fireEvent.click(exportButton);
    expect(mocks.merge).not.toHaveBeenCalled();
    expect(directorSnapshot().clips.length).toBeGreaterThan(0);
  });

  it('preserves oversized host text and disables destructive document actions until undo', () => {
    const original = annotate(createDocument(script), 0, 15, performance);
    act(() => restoreProject(original, []));
    render(<Harness />);
    expand();
    const oversized = 'x'.repeat(MAX_TEXT_LENGTH + 1);
    fireEvent.change(screen.getByRole('textbox', { name: 'Script' }), {
      target: { value: oversized },
    });

    expect(screen.getByRole('alert')).toHaveTextContent('100,000');
    for (const name of [
      'Remove direction',
      'Default direction · No direction',
      'Export direction file',
      'Save project on this device',
      'Direct selection / current sentence',
    ]) {
      const action = screen.getByRole('button', { name });
      expect(action).toBeDisabled();
      fireEvent.click(action);
    }
    expect(cloneSettingsStore.state.text).toBe(oversized);
    expect(directorSnapshot().document).toEqual(original);
    expect(mocks.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(cloneSettingsStore.state.text).toBe(script);
    expect(directorSnapshot().document).toEqual(original);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('saves the full document, host generation settings and uploaded reference together', async () => {
    act(() => {
      patchCloneSettings({ refText: 'The reference transcript.', cfg: 3, language: 'English' });
      restoreProject(annotate(createDocument(script), 0, 15, performance), []);
    });
    render(<Harness />);
    expand();
    fireEvent.click(screen.getByRole('button', { name: 'Save project on this device' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Project saved'));

    expect(mocks.save).toHaveBeenCalledWith({
      document: directorSnapshot().document,
      clips: [],
      settings: cloneSettingsStore.state,
      reference: { blob: mocks.reference.file, name: 'reference.wav' },
    });
    expect(mocks.save.mock.calls[0][0].settings).toMatchObject({
      cfg: 3,
      language: 'English',
      refText: 'The reference transcript.',
    });
  });

  it('restores settings and reference while replacing the document in a single undo step', async () => {
    const original = annotate(createDocument(script), 0, 15, performance);
    act(() => restoreProject(original, []));
    const restored = annotate(createDocument('Restored line.'), 0, 14, {
      ...DEFAULT_PERFORMANCE,
      pauseAfterMs: 450,
    });
    mocks.load.mockResolvedValue({
      document: restored,
      clips: [],
      settings: {
        ...DEFAULT_CLONE_SETTINGS,
        text: restored.text,
        cfg: 4,
        refText: 'Saved reference.',
      },
      reference: { blob: new Blob(['saved reference']), name: 'saved.wav' },
    });
    render(<Harness />);
    expand();
    fireEvent.click(screen.getByRole('button', { name: 'Restore saved project' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Project restored'));

    expect(mocks.setReference).toHaveBeenCalledWith(expect.objectContaining({ name: 'saved.wav' }));
    expect(cloneSettingsStore.state).toMatchObject({
      cfg: 4,
      refText: 'Saved reference.',
      selectedProfileId: null,
    });
    expect(directorSnapshot().document).toEqual(restored);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(directorSnapshot().document).toEqual(original);
    expect(cloneSettingsStore.state.text).toBe(script);
  });

  it('rejects an editor save when external text becomes oversized while the dialog is open', () => {
    render(<Harness />);
    const field = screen.getByRole('textbox', { name: 'Script' }) as HTMLTextAreaElement;
    field.setSelectionRange(0, 15);
    fireEvent.click(screen.getByRole('button', { name: 'Direct selection / current sentence' }));
    const editor = within(screen.getByRole('dialog'));
    fireEvent.change(editor.getByRole('spinbutton', { name: 'Silence after (ms)' }), {
      target: { value: '500' },
    });
    const oversized = 'x'.repeat(MAX_TEXT_LENGTH + 1);
    act(() => setCloneSetting('text', oversized));
    fireEvent.click(editor.getByRole('button', { name: 'Save' }));

    expect(cloneSettingsStore.state.text).toBe(oversized);
    expect(directorSnapshot().document.annotations).toEqual([]);
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('Inputs changed'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
