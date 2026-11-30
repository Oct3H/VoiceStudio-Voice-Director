import { describe, expect, it } from 'vitest';
import type { EngineBackend } from '@/lib/api/types';
import { capabilitiesFor, installedManagedDefault, performanceFields } from './capabilities';
import { DEFAULT_PERFORMANCE, validatePerformance, type Performance } from './document';

const engine = (id: string, patch: Partial<EngineBackend> = {}): EngineBackend => ({
  id,
  display_name: id,
  available: true,
  reason: null,
  instruct_vocabulary: id === 'omnivoice' ? 'tags' : 'freeform',
  ...patch,
});
const cosyModel = 'Fun-CosyVoice3-0.5B';
const indexModel = 'IndexTeam/IndexTTS-2.5';
const omniModel = 'k2-fsa/OmniVoice';
const performance = (patch: Partial<Performance> = {}): Performance =>
  validatePerformance({ ...DEFAULT_PERFORMANCE, ...patch });

describe('verified engine capabilities', () => {
  it('honors an explicit host expression restriction even with a recognized model', () => {
    const none = { emotion: 'none' as const, tags: [] };
    expect(
      capabilitiesFor(engine('cosyvoice', { expression_caps: none }), cosyModel).instruction,
    ).toBe(false);
    expect(
      capabilitiesFor(
        engine('indextts2', { supports_emotion: true, expression_caps: none }),
        indexModel,
      ).emotion,
    ).toBe(false);
  });
  it('requires the current Index install directory instead of a legacy managed checkout', () => {
    const installed = { installed: true, managed: true };
    for (const install_dir of ['/managed/index-tts-2.5', 'C:\\managed\\index-tts-2.5\\']) {
      expect(installedManagedDefault('indextts2', { ...installed, install_dir })).toBe(true);
    }
    for (const install_dir of [
      undefined,
      null,
      '/managed/index-tts',
      '/managed/custom-index-tts-2.5',
    ]) {
      expect(installedManagedDefault('indextts2', { ...installed, install_dir })).toBe(false);
    }
    expect(installedManagedDefault('unknown', installed)).toBe(false);
    expect(installedManagedDefault('cosyvoice', installed)).toBe(true);
  });
  it('does not infer expressivity from a generic freeform or emotion declaration', () => {
    expect(
      capabilitiesFor(
        engine('new-engine', { instruct_vocabulary: 'freeform', supports_emotion: true }),
      ),
    ).toEqual({
      instruction: false,
      emotion: false,
      speed: false,
      reason: 'unknown',
      status: 'unverified',
      detail: 'unknown_engine',
    });
    expect(capabilitiesFor(null).reason).toBe('no_engine');
  });

  it('distinguishes native speed, freeform direction and native emotions', () => {
    expect(capabilitiesFor(engine('omnivoice'), omniModel)).toMatchObject({
      instruction: false,
      emotion: false,
      speed: true,
      status: 'limited',
    });
    expect(capabilitiesFor(engine('cosyvoice'), cosyModel)).toMatchObject({
      instruction: true,
      emotion: false,
      speed: false,
      status: 'verified',
    });
    expect(
      capabilitiesFor(engine('indextts2', { supports_emotion: true }), indexModel),
    ).toMatchObject({
      instruction: false,
      emotion: true,
      speed: false,
      status: 'verified',
    });
    expect(capabilitiesFor(engine('indextts2'), indexModel).emotion).toBe(false);
  });

  it('does not extend known engine controls to unknown, renamed or future checkpoints', () => {
    for (const [id, model] of [
      ['cosyvoice', 'CosyVoice-300M-SFT'],
      ['cosyvoice', 'my/Fun-CosyVoice3-0.5B'],
      ['cosyvoice', '/local/Fun-CosyVoice3-0.5B'],
      ['indextts2', 'IndexTeam/IndexTTS-1.5'],
      ['indextts2', 'someone/IndexTTS-2.5-finetuned'],
      ['omnivoice', 'k2-fsa/OmniVoice-next'],
      ['omnivoice', ''],
    ]) {
      expect(capabilitiesFor(engine(id, { supports_emotion: true }), model)).toMatchObject({
        instruction: false,
        emotion: false,
        speed: false,
        status: 'unverified',
        detail: 'unknown_model',
      });
    }
  });

  it('requires explicit installed-managed evidence for missing sidecar model identities', () => {
    for (const id of ['cosyvoice', 'indextts2']) {
      const target = engine(id, { supports_emotion: true });
      expect(capabilitiesFor(target, null).status).toBe('unverified');
      expect(capabilitiesFor(target, null, { managedDefault: false }).status).toBe('unverified');
      expect(capabilitiesFor(target, null, { managedDefault: true })).toMatchObject({
        instruction: id === 'cosyvoice',
        emotion: id === 'indextts2',
        speed: false,
        status: 'limited',
        detail: 'managed_default',
      });
      expect(capabilitiesFor(target, 'external/model', { managedDefault: true }).status).toBe(
        'unverified',
      );
    }
    expect(capabilitiesFor(engine('omnivoice'), null, { managedDefault: true }).speed).toBe(false);
  });

  it('requires the expected host capability even for a known checkpoint', () => {
    for (const [target, model] of [
      [engine('cosyvoice', { instruct_vocabulary: 'tags' }), cosyModel],
      [engine('cosyvoice', { instruct_vocabulary: undefined }), cosyModel],
      [engine('indextts2', { supports_emotion: false }), indexModel],
      [engine('omnivoice', { instruct_vocabulary: 'freeform' }), omniModel],
    ] as const) {
      expect(capabilitiesFor(target, model)).toMatchObject({
        instruction: false,
        emotion: false,
        speed: false,
        status: 'unverified',
        detail: 'host_mismatch',
      });
    }
  });
});

describe('request adaptation', () => {
  it('sends CosyVoice directions through instruct, never through text or unimplemented speed', () => {
    const fields = performanceFields(
      performance({ mode: 'instruct', instruction: '  Speak quietly.  ', pauseAfterMs: 500 }),
      engine('cosyvoice'),
      cosyModel,
    );
    expect(fields).toEqual({ instruct: 'Speak quietly.', instructVocabulary: 'freeform' });
    expect(fields).not.toHaveProperty('text');
    expect(fields).not.toHaveProperty('speed');
    expect(fields).not.toHaveProperty('pauseAfterMs');
  });

  it('maps IndexTTS text and vector modes exclusively, respecting eight-weight order', () => {
    const target = engine('indextts2', { supports_emotion: true });
    expect(
      performanceFields(
        performance({ mode: 'emotion-text', emotionText: 'Sad.', emotionAlpha: 0.4 }),
        target,
        indexModel,
      ),
    ).toEqual({ emoText: 'Sad.', emoAlpha: 0.4 });
    const recipe = performance({
      mode: 'emotion-vector',
      emotionText: 'Inactive draft',
      emotionVector: [0.1, 0.2, 0.3, 0.4, 0, 0, 0, 0],
    });
    const fields = performanceFields(recipe, target, indexModel);
    expect(fields).toEqual({ emoVector: [0.1, 0.2, 0.3, 0.4, 0, 0, 0, 0] });
    fields.emoVector![0] = 1;
    expect(recipe.emotionVector[0]).toBe(0.1);
  });

  it('throws on unsupported active controls instead of silently dropping them', () => {
    for (const target of [engine('cosyvoice'), engine('indextts2'), engine('unknown'), null]) {
      expect(() => performanceFields(performance({ speed: 1.2 }), target)).toThrow(
        'director.unsupported_speed',
      );
    }
    expect(() =>
      performanceFields(
        performance({ mode: 'instruct', instruction: 'Angry.' }),
        engine('omnivoice'),
        omniModel,
      ),
    ).toThrow('director.unsupported_instruction');
    expect(() =>
      performanceFields(
        performance({ mode: 'emotion-text', emotionText: 'Sad.' }),
        engine('cosyvoice'),
        cosyModel,
      ),
    ).toThrow('director.unsupported_emotion');
    expect(() =>
      performanceFields(
        performance({ mode: 'emotion-vector' }),
        engine('indextts2', { supports_emotion: false }),
        indexModel,
      ),
    ).toThrow('director.unsupported_emotion');
    expect(performanceFields(performance({ speed: 1.2 }), engine('omnivoice'), omniModel)).toEqual({
      speed: 1.2,
    });
  });

  it('requires nonblank active text and does not send inactive drafts', () => {
    expect(() =>
      performanceFields(
        performance({ mode: 'instruct', instruction: '  ' }),
        engine('cosyvoice'),
        cosyModel,
      ),
    ).toThrow('director.empty_instruction');
    expect(() =>
      performanceFields(
        performance({ mode: 'emotion-text' }),
        engine('indextts2', { supports_emotion: true }),
        indexModel,
      ),
    ).toThrow('director.empty_emotion');
    expect(
      performanceFields(
        performance({
          instruction: 'Inactive draft',
          emotionText: 'Inactive draft',
          pauseAfterMs: 1000,
        }),
        engine('unknown'),
      ),
    ).toEqual({});
  });
});
