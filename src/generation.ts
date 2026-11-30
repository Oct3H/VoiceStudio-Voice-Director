import { apiFetch, apiJson } from '@/lib/api/client';
import { generateClone } from '@/lib/api/generate';
import type { CloneGenerateInput, EngineBackend, EnginesResponse, Profile } from '@/lib/api/types';
import type { CloneSettings } from '@/lib/store/clone-settings';
import { acquireSynthesis } from '@/lib/synthesis-lock';
import {
  capabilitiesFor,
  installedManagedDefault,
  managedModelFor,
  performanceFields,
  type CapabilityEvidence,
} from './capabilities';
import type { Segment } from './document';

export interface DirectorClip {
  segmentId: string;
  key: string;
  blob: Blob;
  durationSeconds: number | null;
  genTimeSeconds: number | null;
  seed: number | null;
  engineId: string;
  model: string | null;
}

export interface GenerationContext {
  engine: EngineBackend;
  model: string | null;
  baseInput: CloneGenerateInput;
  referenceHash: string;
  capabilityEvidence?: CapabilityEvidence;
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
}

async function digest(bytes: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function verifyEngine(
  context: Pick<GenerationContext, 'engine' | 'model' | 'capabilityEvidence'>,
  signal?: AbortSignal,
): Promise<void> {
  const latest = await apiJson<EnginesResponse>('/engines', { signal });
  const engine = latest.tts.backends.find((item) => item.id === context.engine.id);
  if (!engine?.available || engine.supports_cloning === false) {
    throw new Error('director_engine_unavailable');
  }
  let managedDefault = false;
  if (managedModelFor(engine.id)) {
    const status = await apiJson<{
      installed: boolean;
      managed: boolean;
      install_dir?: string | null;
    }>(`/engines/sidecar/${engine.id}/install/status`, { signal });
    if (!installedManagedDefault(engine.id, status)) {
      throw new Error('director_model_unverified');
    }
    managedDefault = true;
  }
  // `engine` pins the backend, but 0.5.7 cannot pin its selected checkpoint in
  // /generate. A selection change must therefore stop the batch, including a
  // change while an individual request is in flight.
  const observedModel =
    latest.tts.active_model ?? (managedDefault ? managedModelFor(engine.id) : null);
  if (latest.tts.active !== context.engine.id || observedModel !== context.model) {
    throw new Error('director_engine_changed');
  }
  const expected = capabilitiesFor(context.engine, context.model, context.capabilityEvidence);
  const observed = capabilitiesFor(engine, observedModel, { managedDefault });
  if (
    (expected.instruction && !observed.instruction) ||
    (expected.emotion && !observed.emotion) ||
    (expected.speed && !observed.speed)
  ) {
    throw new Error('director_engine_changed');
  }
}

/** Capture identity and reference bytes once; never submit profile_id. */
export async function prepareGeneration(options: {
  engine: EngineBackend;
  model: string | null;
  settings: CloneSettings;
  referenceFile?: File | null;
  profile?: Profile | null;
  signal?: AbortSignal;
}): Promise<GenerationContext> {
  checkAbort(options.signal);
  const engine = structuredClone(options.engine);
  const settings = { ...options.settings };
  let model = options.model;
  const capabilityEvidence: CapabilityEvidence = {};
  if (engine.id === 'cosyvoice' || engine.id === 'indextts2') {
    const status = await apiJson<{
      installed: boolean;
      managed: boolean;
      install_dir?: string | null;
    }>(`/engines/sidecar/${engine.id}/install/status`, { signal: options.signal });
    if (!installedManagedDefault(engine.id, status)) throw new Error('director_model_unverified');
    capabilityEvidence.managedDefault = model == null;
    model ??= managedModelFor(engine.id);
    if (engine.id === 'cosyvoice') {
      if (model !== 'Fun-CosyVoice3-0.5B' && model !== 'FunAudioLLM/Fun-CosyVoice3-0.5B-2512') {
        throw new Error('director_model_unverified');
      }
    }
  } else {
    const catalogue = await apiJson<{
      models: { repo_id: string; installed: boolean; incomplete?: boolean }[];
    }>('/models', { signal: options.signal });
    const selected = catalogue.models.find((item) => item.repo_id === model);
    if (!selected?.installed || selected.incomplete) throw new Error('director_model_unverified');
  }
  await verifyEngine({ engine, model, capabilityEvidence }, options.signal);
  checkAbort(options.signal);
  let reference: Blob;
  let name: string;
  let refText: string;
  if (options.referenceFile) {
    reference = options.referenceFile;
    name = options.referenceFile.name;
    refText = settings.refText;
  } else {
    const profile = options.profile;
    // A design profile audio GET may lazily generate and save its first sample.
    // ClonePage only selects clone profiles; keep this boundary explicit.
    if (!profile || profile.kind !== 'clone' || !profile.ref_audio_path || !profile.audio_url) {
      throw new Error('director_reference_required');
    }
    const response = await apiFetch(`/profiles/${encodeURIComponent(profile.id)}/audio`, {
      signal: options.signal,
      cache: 'no-store',
    });
    reference = await response.blob();
    name = 'reference.wav';
    refText = profile.ref_text ?? '';
  }
  checkAbort(options.signal);
  if (!reference.size || reference.size > 64 * 1024 * 1024) {
    throw new Error('director_invalid_reference');
  }
  const referenceHash = await digest(await reference.arrayBuffer());
  checkAbort(options.signal);
  return {
    engine,
    model,
    referenceHash,
    capabilityEvidence,
    baseInput: {
      engine: engine.id,
      text: '',
      language: settings.language,
      refAudio: reference,
      refAudioName: name,
      refText,
      steps: settings.steps,
      cfg: settings.cfg,
      speed: 1,
      tShift: settings.tShift,
      posTemp: settings.posTemp,
      classTemp: settings.classTemp,
      layerPenalty: settings.layerPenalty,
      denoise: settings.denoise,
      postprocess: settings.postprocess,
      // A whole-script duration would be applied independently to every line.
      duration: '',
      wavBits: settings.wavBits,
      effectPreset: settings.effectPreset,
    },
  };
}

/** Content identity excludes offsets/IDs, so moving an unchanged line can reuse its take. */
export async function clipKey(context: GenerationContext, segment: Segment): Promise<string> {
  const { refAudio: _reference, refAudioName: _name, ...parameters } = context.baseInput;
  const fields = performanceFields(
    segment.performance,
    context.engine,
    context.model,
    context.capabilityEvidence,
  );
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      version: 1,
      engine: context.engine.id,
      model: context.model,
      reference: context.referenceHash,
      parameters,
      text: segment.text,
      fields,
    }),
  );
  return digest(bytes.buffer);
}

export interface RunGenerationOptions {
  context: GenerationContext;
  segments: Segment[];
  cached?: DirectorClip[];
  forceIds?: string[];
  signal?: AbortSignal;
  onClip?: (clip: DirectorClip, reused: boolean) => void;
  onProgress?: (completed: number, total: number) => void;
}

/** A result is returned only when every requested segment has a valid take. */
export async function runGeneration(options: RunGenerationOptions): Promise<DirectorClip[]> {
  const release = acquireSynthesis();
  if (!release) throw new Error('director_synthesis_busy');
  try {
    checkAbort(options.signal);
    // Snapshot all editable values before the first asynchronous operation.
    const context: GenerationContext = {
      ...options.context,
      engine: structuredClone(options.context.engine),
      baseInput: { ...options.context.baseInput },
      capabilityEvidence: { ...options.context.capabilityEvidence },
    };
    const segments = structuredClone(options.segments);
    if (!segments.length || segments.some((segment) => !segment.text.trim())) {
      throw new Error('director_empty_script');
    }
    const force = new Set(options.forceIds ?? []);
    const cached = [...(options.cached ?? [])];
    // Validate every direction before spending time on any model request.
    const keys = await Promise.all(segments.map((segment) => clipKey(context, segment)));
    const result: DirectorClip[] = [];
    for (let index = 0; index < segments.length; index += 1) {
      checkAbort(options.signal);
      await verifyEngine(context, options.signal);
      checkAbort(options.signal);
      const segment = segments[index];
      const key = keys[index];
      const matching = cached.filter((clip) => clip.key === key && clip.blob.size);
      // Repeated identical lines may have separately approved takes. Keep each
      // occurrence's chosen take; content-only reuse is safe only when unique.
      const previous =
        !force.has(segment.id) &&
        (matching.find((clip) => clip.segmentId === segment.id) ??
          (matching.length === 1 ? matching[0] : undefined));
      let clip: DirectorClip;
      if (previous) {
        clip = { ...previous, segmentId: segment.id };
      } else {
        const generated = await generateClone(
          {
            ...context.baseInput,
            ...performanceFields(
              segment.performance,
              context.engine,
              context.model,
              context.capabilityEvidence,
            ),
            text: segment.text,
            engine: context.engine.id,
            profileId: undefined,
          },
          { signal: options.signal },
        );
        checkAbort(options.signal);
        await verifyEngine(context, options.signal);
        checkAbort(options.signal);
        if (generated.dropped?.count || !generated.blob.size) {
          throw new Error('director_incomplete_audio');
        }
        clip = {
          segmentId: segment.id,
          key,
          blob: generated.blob,
          durationSeconds: generated.durationSeconds,
          genTimeSeconds: generated.genTimeSeconds,
          seed: generated.seed,
          engineId: context.engine.id,
          model: context.model,
        };
      }
      result.push(clip);
      options.onClip?.(clip, Boolean(previous));
      options.onProgress?.(result.length, segments.length);
    }
    return result;
  } finally {
    release();
  }
}
