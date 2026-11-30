// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloneSettings } from '@/lib/store/clone-settings';
import type { EngineBackend, GenerateResult, Profile } from '@/lib/api/types';
import { DEFAULT_PERFORMANCE, type Segment } from './document';
import { clipKey, prepareGeneration, runGeneration, type GenerationContext } from './generation';

const { getEngines, generateClone, apiFetch, apiJson } = vi.hoisted(() => ({
  getEngines: vi.fn(),
  generateClone: vi.fn(),
  apiFetch: vi.fn(),
  apiJson: vi.fn(),
}));
vi.mock('@/lib/api/generate', () => ({ generateClone }));
vi.mock('@/lib/api/client', () => ({ apiFetch, apiJson }));

const engine: EngineBackend = {
  id: 'cosyvoice',
  display_name: 'CosyVoice',
  available: true,
  reason: null,
  instruct_vocabulary: 'freeform',
};
const settings: CloneSettings = {
  text: '',
  language: 'Japanese',
  refText: 'reference words',
  instruct: 'stored style',
  direction: '',
  emotionMode: 'none',
  emotionText: '',
  emotionAlpha: 0.6,
  emotionVector: Array(8).fill(0),
  steps: 16,
  wavBits: 16,
  effectPreset: 'raw',
  presetVoice: '',
  cfg: 2,
  speed: 1,
  tShift: 0.1,
  posTemp: 5,
  classTemp: 0,
  layerPenalty: 5,
  denoise: true,
  postprocess: true,
  duration: '20',
  showOverrides: false,
  selectedProfileId: null,
  autoPlay: false,
};
const segments: Segment[] = ['One.', 'Two.'].map((text, index) => ({
  id: `s${index}`,
  text,
  start: index * 4,
  end: index * 4 + 4,
  performance: {
    ...DEFAULT_PERFORMANCE,
    emotionVector: Array(8).fill(0),
    mode: 'instruct',
    instruction: 'Speak gently.',
  },
}));
const output: GenerateResult = {
  blob: new Blob(['audio'], { type: 'audio/wav' }),
  id: 'take',
  audioPath: 'take.wav',
  durationSeconds: 1,
  genTimeSeconds: 2,
  seed: 42,
  routing: null,
  dropped: null,
};

async function context(): Promise<GenerationContext> {
  return prepareGeneration({
    engine,
    model: null,
    settings,
    referenceFile: new File(['reference'], 'ref.wav'),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  getEngines.mockResolvedValue({
    tts: { active: 'cosyvoice', active_model: null, backends: [engine] },
  });
  apiJson.mockImplementation((path, options) =>
    path === '/engines'
      ? getEngines(options)
      : Promise.resolve({
          installed: true,
          managed: true,
          install_dir: '/models/indextts2/index-tts-2.5',
        }),
  );
  generateClone.mockResolvedValue(output);
});

describe('director generation', () => {
  it('uses an existing clone reference without profile_id or saved Style', async () => {
    apiFetch.mockResolvedValue(new Response(new Blob(['existing'])));
    const profile = {
      id: 'voice/a',
      kind: 'clone',
      ref_audio_path: 'existing.wav',
      audio_url: '/existing',
      ref_text: 'saved transcript',
      instruct: 'stored style',
    } as Profile;
    const prepared = await prepareGeneration({ engine, model: null, settings, profile });
    expect(apiFetch).toHaveBeenCalledWith('/profiles/voice%2Fa/audio', {
      signal: undefined,
      cache: 'no-store',
    });
    expect(prepared.baseInput.refText).toBe('saved transcript');
    expect(prepared.baseInput.profileId).toBeUndefined();
    expect(prepared.baseInput.instruct).toBeUndefined();
    expect(prepared.baseInput.duration).toBe('');
    expect(prepared.model).toBe('Fun-CosyVoice3-0.5B');
  });

  it('does not read an unrendered design profile or synthesize when weights are absent', async () => {
    await expect(
      prepareGeneration({ engine, model: null, settings, profile: { kind: 'design' } as Profile }),
    ).rejects.toMatchObject({ message: 'director_reference_required' });
    expect(apiFetch).not.toHaveBeenCalled();
    apiJson.mockResolvedValue({ installed: false, managed: true });
    await expect(context()).rejects.toMatchObject({ message: 'director_model_unverified' });
    expect(generateClone).not.toHaveBeenCalled();
  });

  it('pins the engine and passes each direction separately from the exact spoken text', async () => {
    const prepared = await context();
    const order: string[] = [];
    let inFlight = false;
    generateClone.mockImplementation(async (request) => {
      expect(inFlight).toBe(false);
      inFlight = true;
      order.push(request.text);
      await Promise.resolve();
      inFlight = false;
      return output;
    });
    const clips = await runGeneration({ context: prepared, segments });
    expect(order).toEqual(['One.', 'Two.']);
    expect(clips).toHaveLength(2);
    for (const [request] of generateClone.mock.calls) {
      expect(request.engine).toBe('cosyvoice');
      expect(request.instruct).toBe('Speak gently.');
      expect(request.text).not.toContain(request.instruct);
      expect(request.profileId).toBeUndefined();
    }
  });

  it('uses verified managed IndexTTS defaults without mistaking emotion for free-form instructions', async () => {
    const index: EngineBackend = {
      id: 'indextts2',
      display_name: 'IndexTTS',
      available: true,
      reason: null,
      supports_emotion: true,
    };
    getEngines.mockResolvedValue({
      tts: { active: index.id, active_model: null, backends: [index] },
    });
    const prepared = await prepareGeneration({
      engine: index,
      model: null,
      settings,
      referenceFile: new File(['reference'], 'ref.wav'),
    });
    expect(prepared.model).toBe('IndexTeam/IndexTTS-2.5');
    expect(prepared.capabilityEvidence).toEqual({ managedDefault: true });
    const directed = [
      {
        ...segments[0],
        performance: {
          ...DEFAULT_PERFORMANCE,
          mode: 'emotion-text' as const,
          emotionText: 'Quiet sadness.',
          emotionAlpha: 0.4,
        },
      },
    ];
    await runGeneration({ context: prepared, segments: directed });
    expect(generateClone.mock.calls[0][0]).toMatchObject({
      engine: 'indextts2',
      text: 'One.',
      emoText: 'Quiet sadness.',
      emoAlpha: 0.4,
    });
    expect(generateClone.mock.calls[0][0].instruct).toBeUndefined();
    generateClone.mockClear();
    await expect(runGeneration({ context: prepared, segments })).rejects.toMatchObject({
      message: 'director.unsupported_instruction',
    });
    expect(generateClone).not.toHaveBeenCalled();
  });

  it('rejects a legacy Index checkout even when a newer managed install is also healthy', async () => {
    const index: EngineBackend = { ...engine, id: 'indextts2', supports_emotion: true };
    getEngines.mockResolvedValue({
      tts: { active: index.id, active_model: null, backends: [index] },
    });
    const options = {
      engine: index,
      model: null,
      settings,
      referenceFile: new File(['reference'], 'ref.wav'),
    };
    const prepared = await prepareGeneration(options);
    apiJson.mockImplementation((path, opts) =>
      path === '/engines'
        ? getEngines(opts)
        : Promise.resolve({
            installed: true,
            managed: true,
            install_dir: '/models/indextts2/index-tts',
          }),
    );
    await expect(prepareGeneration(options)).rejects.toMatchObject({
      message: 'director_model_unverified',
    });
    await expect(
      runGeneration({
        context: prepared,
        segments: [{ ...segments[0], performance: DEFAULT_PERFORMANCE }],
      }),
    ).rejects.toMatchObject({ message: 'director_model_unverified' });
    expect(generateClone).not.toHaveBeenCalled();
  });

  it('allows timing-only renders for an installed unknown adapter but rejects its claimed free-form control', async () => {
    const imported: EngineBackend = { ...engine, id: 'external-tts', display_name: 'External TTS' };
    const model = 'external/new-checkpoint';
    getEngines.mockResolvedValue({
      tts: { active: imported.id, active_model: model, backends: [imported] },
    });
    apiJson.mockImplementation((path, options) =>
      path === '/models'
        ? Promise.resolve({ models: [{ repo_id: model, installed: true }] })
        : getEngines(options),
    );
    const prepared = await prepareGeneration({
      engine: imported,
      model,
      settings,
      referenceFile: new File(['reference'], 'ref.wav'),
    });
    await expect(runGeneration({ context: prepared, segments })).rejects.toMatchObject({
      message: 'director.unsupported_instruction',
    });
    expect(generateClone).not.toHaveBeenCalled();
    await runGeneration({
      context: prepared,
      segments: [{ ...segments[0], performance: { ...DEFAULT_PERFORMANCE, pauseAfterMs: 300 } }],
    });
    expect(generateClone.mock.calls[0][0]).toMatchObject({ engine: imported.id, text: 'One.' });
    expect(generateClone.mock.calls[0][0].instruct).toBeUndefined();
    expect(generateClone.mock.calls[0][0].pauseAfterMs).toBeUndefined();
  });

  it.each([
    { installed: true, managed: false },
    { installed: false, managed: true },
    { installed: 'true', managed: true },
    { installed: true, managed: 'true' },
  ])(
    'requires strict installed and managed evidence before loading a sidecar: %j',
    async (status) => {
      apiJson.mockResolvedValue(status);
      await expect(context()).rejects.toMatchObject({ message: 'director_model_unverified' });
      expect(generateClone).not.toHaveBeenCalled();
      expect(apiFetch).not.toHaveBeenCalled();
    },
  );

  it('does not infer a supported CosyVoice checkpoint from a known engine ID', async () => {
    await expect(
      prepareGeneration({
        engine,
        model: 'custom-finetune',
        settings,
        referenceFile: new File(['reference'], 'ref.wav'),
      }),
    ).rejects.toMatchObject({ message: 'director_model_unverified' });
    expect(generateClone).not.toHaveBeenCalled();
  });

  it('rejects a late result when the host withdraws the captured control declaration', async () => {
    const prepared = await context();
    const onClip = vi.fn();
    generateClone.mockImplementationOnce(async () => {
      getEngines.mockResolvedValue({
        tts: {
          active: engine.id,
          active_model: null,
          backends: [{ ...engine, instruct_vocabulary: 'tags' }],
        },
      });
      return output;
    });
    await expect(runGeneration({ context: prepared, segments, onClip })).rejects.toMatchObject({
      message: 'director_engine_changed',
    });
    expect(generateClone).toHaveBeenCalledTimes(1);
    expect(onClip).not.toHaveBeenCalled();
  });

  it('rechecks managed installation after synthesis and rejects an unverified result', async () => {
    const prepared = await context();
    const onClip = vi.fn();
    generateClone.mockImplementationOnce(async () => {
      apiJson.mockImplementation((path, options) =>
        path === '/engines'
          ? getEngines(options)
          : Promise.resolve({ installed: true, managed: false }),
      );
      return output;
    });
    await expect(runGeneration({ context: prepared, segments, onClip })).rejects.toMatchObject({
      message: 'director_model_unverified',
    });
    expect(generateClone).toHaveBeenCalledTimes(1);
    expect(onClip).not.toHaveBeenCalled();
  });

  it('reuses matching takes, regenerates a forced line, and invalidates changed reference bytes', async () => {
    const prepared = await context();
    const clips = await runGeneration({ context: prepared, segments });
    generateClone.mockClear();
    const reused = await runGeneration({
      context: prepared,
      segments,
      cached: clips,
      forceIds: ['s1'],
    });
    expect(generateClone).toHaveBeenCalledTimes(1);
    expect(generateClone.mock.calls[0][0].text).toBe('Two.');
    expect(reused[0].blob).toBe(clips[0].blob);
    expect(await clipKey({ ...prepared, referenceHash: 'different' }, segments[0])).not.toBe(
      clips[0].key,
    );
    expect(
      await clipKey(
        { ...prepared, baseInput: { ...prepared.baseInput, language: 'English' } },
        segments[0],
      ),
    ).not.toBe(clips[0].key);
  });

  it('preserves independently regenerated takes for repeated identical lines', async () => {
    const prepared = await context();
    const repeated = [segments[0], { ...segments[0], id: 'repeat' }];
    generateClone.mockResolvedValueOnce({ ...output, blob: new Blob(['take one']) });
    generateClone.mockResolvedValueOnce({ ...output, blob: new Blob(['take two']) });
    const clips = await runGeneration({ context: prepared, segments: repeated });
    generateClone.mockClear();
    const restored = await runGeneration({ context: prepared, segments: repeated, cached: clips });
    expect(generateClone).not.toHaveBeenCalled();
    expect(await restored[0].blob.text()).toBe('take one');
    expect(await restored[1].blob.text()).toBe('take two');
  });

  it('rejects unsupported directions before generating any line', async () => {
    const prepared = await context();
    const invalid = structuredClone(segments);
    invalid[1].performance.speed = 1.5;
    await expect(runGeneration({ context: prepared, segments: invalid })).rejects.toMatchObject({
      message: 'director.unsupported_speed',
    });
    expect(generateClone).not.toHaveBeenCalled();
  });

  it('does not accept a late result after cancellation and releases the synthesis slot', async () => {
    const prepared = await context();
    const controller = new AbortController();
    generateClone.mockImplementationOnce(async () => {
      controller.abort();
      return output;
    });
    const onClip = vi.fn();
    await expect(
      runGeneration({ context: prepared, segments, signal: controller.signal, onClip }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(onClip).not.toHaveBeenCalled();
    expect(generateClone).toHaveBeenCalledTimes(1);
    await expect(
      runGeneration({ context: prepared, segments: [segments[0]] }),
    ).resolves.toHaveLength(1);
  });

  it('stops on engine changes or partial speech instead of exporting an incomplete result', async () => {
    const prepared = await context();
    generateClone.mockImplementationOnce(async () => {
      getEngines.mockResolvedValue({ tts: { active: 'omnivoice', backends: [engine] } });
      return output;
    });
    await expect(runGeneration({ context: prepared, segments })).rejects.toMatchObject({
      message: 'director_engine_changed',
    });
    getEngines.mockResolvedValue({
      tts: { active: 'cosyvoice', active_model: 'Fun-CosyVoice3-0.5B', backends: [engine] },
    });
    generateClone.mockResolvedValue({ ...output, dropped: { count: 1, text: 'missing' } });
    await expect(runGeneration({ context: prepared, segments })).rejects.toMatchObject({
      message: 'director_incomplete_audio',
    });
  });

  it('freezes edited directions for a running batch and prevents overlapping synthesis', async () => {
    const prepared = await context();
    const mutable = structuredClone(segments);
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    generateClone.mockImplementationOnce(async () => {
      started();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return output;
    });
    const running = runGeneration({ context: prepared, segments: mutable });
    await startedPromise;
    mutable[1].performance.instruction = 'Changed during generation';
    await expect(runGeneration({ context: prepared, segments })).rejects.toMatchObject({
      message: 'director_synthesis_busy',
    });
    release();
    await running;
    expect(generateClone.mock.calls[1][0].instruct).toBe('Speak gently.');
  });
});
