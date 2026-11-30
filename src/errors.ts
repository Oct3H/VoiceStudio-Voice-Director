import type { TFunction } from 'i18next';
import { describeError } from '@/lib/api/client';

export function directorErrorMessage(error: unknown, t: TFunction): string {
  const code = describeError(error);
  const key =
    code === 'director.invalid_text'
      ? 'errorText'
      : /director[._](?:invalid_document|invalid_project|invalid_range|overlapping_annotation|too_many_annotations|stale_annotation)/.test(
            code,
          )
        ? 'errorDocument'
        : code === 'director_model_unverified'
          ? 'errorModel'
          : code === 'director_engine_unavailable'
            ? 'unavailable'
            : /director_(?:engine_changed|inputs_changed)/.test(code)
              ? 'stale'
              : /director_(?:incomplete_audio|audio_too_large|invalid_audio)/.test(code)
                ? 'errorAudio'
                : /director_(?:storage_|project_too_large)/.test(code)
                  ? 'errorStorage'
                  : code === 'director_synthesis_busy'
                    ? 'errorBusy'
                    : /director\.(?:invalid_performance|unsupported_|empty_)/.test(code)
                      ? 'errorPerformance'
                      : /director_(?:reference_required|invalid_reference)/.test(code)
                        ? 'errorReference'
                        : code === 'director_empty_script'
                          ? 'empty'
                          : null;
  return key ? t('voiceDirector.' + key) : code;
}
