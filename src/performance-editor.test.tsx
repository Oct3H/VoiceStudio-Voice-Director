import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import '@/i18n';
import type { EngineBackend } from '@/lib/api/types';
import { DEFAULT_PERFORMANCE } from './document';
import { PerformanceEditor } from './performance-editor';

beforeEach(async () => {
  await i18next.changeLanguage('en');
});
afterEach(cleanup);

describe('PerformanceEditor model capabilities', () => {
  it('allows pauses but disables unverified performance modes and numeric speed', () => {
    const onSave = vi.fn();
    const engine: EngineBackend = {
      id: 'unknown',
      display_name: 'Unverified engine',
      available: true,
      reason: null,
      instruct_vocabulary: 'freeform',
    };
    render(
      <PerformanceEditor
        value={DEFAULT_PERFORMANCE}
        quote="Only this line."
        engine={engine}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('dialog')).toHaveAttribute('data-director-editor', 'quick');
    expect(screen.queryByRole('spinbutton', { name: 'Native speaking speed' })).toBeNull();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Silence after (ms)' }), {
      target: { value: '350' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'More settings' }));
    for (const name of ['Performance instruction', 'Emotion description', 'Emotion vector']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({ ...DEFAULT_PERFORMANCE, pauseAfterMs: 350 });
    expect(DEFAULT_PERFORMANCE.pauseAfterMs).toBe(0);
  });

  it('uses IndexTTS native emotion-vector ordering without enabling free-form instructions', async () => {
    const onSave = vi.fn();
    const engine: EngineBackend = {
      id: 'indextts2',
      display_name: 'IndexTTS 2',
      available: true,
      reason: null,
      supports_emotion: true,
    };
    render(
      <PerformanceEditor
        value={DEFAULT_PERFORMANCE}
        quote="Only this line."
        engine={engine}
        model="IndexTeam/IndexTTS-2.5"
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Emotion description' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Sad' }));
    expect(screen.queryAllByRole('slider')).toHaveLength(0);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'More settings' })));
    expect(screen.getByRole('button', { name: 'Performance instruction' })).toBeDisabled();
    // As in the host's EmotionControls tests, jsdom does not measure Base UI thumbs.
    expect(document.querySelectorAll('[data-slot="slider"]')).toHaveLength(8);
    expect(screen.getByText('Sad · 0.50')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({
      ...DEFAULT_PERFORMANCE,
      mode: 'emotion-vector',
      emotionVector: [0, 0, 0.5, 0, 0, 0, 0, 0],
    });
    expect(DEFAULT_PERFORMANCE.emotionVector).toEqual(Array(8).fill(0));
  });

  it('preserves the draft when moving between quick dialog and detailed side panel', () => {
    const onSave = vi.fn();
    render(
      <PerformanceEditor
        value={DEFAULT_PERFORMANCE}
        quote="My line."
        engine={{
          id: 'cosyvoice',
          display_name: 'CosyVoice',
          available: true,
          reason: null,
          instruct_vocabulary: 'freeform',
        }}
        model="Fun-CosyVoice3-0.5B"
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Performance instruction' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Performance instruction' }), {
      target: { value: 'Speak softly.' },
    });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Silence after (ms)' }), {
      target: { value: '400' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'More settings' }));
    expect(screen.getByRole('dialog')).toHaveAttribute('data-director-editor', 'advanced');
    expect(screen.getByRole('textbox', { name: 'Performance instruction' })).toHaveValue(
      'Speak softly.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Back to quick direction' }));
    expect(screen.getByRole('dialog')).toHaveAttribute('data-director-editor', 'quick');
    expect(screen.getByRole('spinbutton', { name: 'Silence after (ms)' })).toHaveValue(400);
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({
      ...DEFAULT_PERFORMANCE,
      mode: 'instruct',
      instruction: 'Speak softly.',
      pauseAfterMs: 400,
    });
  });

  it('does not erase unsupported saved directions and permits an explicit timing-only reset', () => {
    const onSave = vi.fn();
    render(
      <PerformanceEditor
        value={{
          ...DEFAULT_PERFORMANCE,
          mode: 'instruct',
          instruction: 'Whisper.',
          pauseAfterMs: 300,
        }}
        quote="My line."
        engine={null}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('unavailable on the current model');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'No direction' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'none', pauseAfterMs: 300 }),
    );
  });

  it('cancels without saving edits from the side panel', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    render(
      <PerformanceEditor
        value={DEFAULT_PERFORMANCE}
        quote="My line."
        engine={null}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Silence after (ms)' }), {
      target: { value: '700' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'More settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('clears an unsupported native speed explicitly while retaining the pause', () => {
    const onSave = vi.fn();
    render(
      <PerformanceEditor
        value={{ ...DEFAULT_PERFORMANCE, speed: 1.5, pauseAfterMs: 300 }}
        quote="My line."
        engine={null}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'No direction' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ ...DEFAULT_PERFORMANCE, pauseAfterMs: 300 });
  });
});
