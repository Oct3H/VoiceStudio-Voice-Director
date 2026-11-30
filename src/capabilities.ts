import { expressionCaps } from '@/lib/expression';
import type { CloneGenerateInput, EngineBackend } from '@/lib/api/types';
import { validatePerformance, type Performance } from './document';

export interface DirectorCapabilities {
  instruction: boolean;
  emotion: boolean;
  speed: boolean;
  reason: 'cosyvoice' | 'indextts2' | 'omnivoice' | 'unknown' | 'no_engine';
  /** Evidence for the adapter contract, not a guarantee of acoustic quality. */
  status: 'verified' | 'limited' | 'unverified';
  detail:
    | 'matched'
    | 'managed_default'
    | 'unknown_model'
    | 'unknown_engine'
    | 'host_mismatch'
    | 'no_engine';
}

export interface CapabilityEvidence {
  /** Only from a successful sidecar status response: installed === true && managed === true. */
  managedDefault?: boolean;
}

/** Pinned 0.5.7 installer recipes; arbitrary directories never imply these identities. */
export function managedModelFor(engineId: string): string | null {
  if (engineId === 'cosyvoice') return 'Fun-CosyVoice3-0.5B';
  if (engineId === 'indextts2') return 'IndexTeam/IndexTTS-2.5';
  return null;
}

/** The host can call a legacy Index install managed while probing the new recipe. */
export function installedManagedDefault(
  engineId: string,
  status: { installed?: unknown; managed?: unknown; install_dir?: unknown },
): boolean {
  if (!managedModelFor(engineId) || status.installed !== true || status.managed !== true)
    return false;
  if (engineId !== 'indextts2') return true;
  return (
    typeof status.install_dir === 'string' &&
    status.install_dir.split(/[\\/]/).filter(Boolean).at(-1) === 'index-tts-2.5'
  );
}

/** Known adapter + exact model identity + host capability declaration must agree. */
export function capabilitiesFor(
  engine: EngineBackend | null,
  model?: string | null,
  evidence: CapabilityEvidence = {},
): DirectorCapabilities {
  const none = { instruction: false, emotion: false, speed: false, status: 'unverified' as const };
  if (!engine) return { ...none, reason: 'no_engine', detail: 'no_engine' };
  const reason = engine.id;
  if (reason !== 'cosyvoice' && reason !== 'indextts2' && reason !== 'omnivoice') {
    return { ...none, reason: 'unknown', detail: 'unknown_engine' };
  }
  const managedDefault = model == null && evidence.managedDefault === true;
  const identity = managedDefault ? managedModelFor(reason) : model;
  const known =
    reason === 'cosyvoice'
      ? identity === 'Fun-CosyVoice3-0.5B' || identity === 'FunAudioLLM/Fun-CosyVoice3-0.5B-2512'
      : reason === 'indextts2'
        ? identity === 'IndexTeam/IndexTTS-2' || identity === 'IndexTeam/IndexTTS-2.5'
        : identity === 'k2-fsa/OmniVoice';
  if (!known) return { ...none, reason, detail: 'unknown_model' };
  const hostEmotion = expressionCaps(engine).emotion;
  const declared =
    reason === 'cosyvoice'
      ? engine.instruct_vocabulary === 'freeform' &&
        (!engine.expression_caps || hostEmotion === 'direction')
      : reason === 'indextts2'
        ? engine.supports_emotion === true && hostEmotion === 'graded'
        : engine.instruct_vocabulary === 'tags';
  if (!declared) return { ...none, reason, detail: 'host_mismatch' };
  return {
    instruction: reason === 'cosyvoice',
    emotion: reason === 'indextts2',
    speed: reason === 'omnivoice',
    reason,
    status: managedDefault || reason === 'omnivoice' ? 'limited' : 'verified',
    detail: managedDefault ? 'managed_default' : 'matched',
  };
}

/** Inactive modes remain editable drafts; only the selected mode is submitted. */
export function performanceFields(
  performance: Performance,
  engine: EngineBackend | null,
  model?: string | null,
  evidence: CapabilityEvidence = {},
): Partial<CloneGenerateInput> {
  const checked = validatePerformance(performance);
  const capabilities = capabilitiesFor(engine, model, evidence);
  if (checked.speed !== 1 && !capabilities.speed) throw new Error('director.unsupported_speed');
  const fields: Partial<CloneGenerateInput> = capabilities.speed ? { speed: checked.speed } : {};
  if (checked.mode === 'instruct') {
    if (!capabilities.instruction) throw new Error('director.unsupported_instruction');
    if (!checked.instruction.trim()) throw new Error('director.empty_instruction');
    fields.instruct = checked.instruction.trim();
    fields.instructVocabulary = 'freeform';
  } else if (checked.mode === 'emotion-text') {
    if (!capabilities.emotion) throw new Error('director.unsupported_emotion');
    if (!checked.emotionText.trim()) throw new Error('director.empty_emotion');
    fields.emoText = checked.emotionText.trim();
    fields.emoAlpha = checked.emotionAlpha;
  } else if (checked.mode === 'emotion-vector') {
    if (!capabilities.emotion) throw new Error('director.unsupported_emotion');
    fields.emoVector = [...checked.emotionVector];
  }
  // pauseAfterMs is applied to decoded audio. It is never serialized into text.
  return fields;
}
