import { useId, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeftIcon, SlidersHorizontalIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Slider } from '@/components/ui/slider';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import type { EngineBackend } from '@/lib/api/types';
import { capabilitiesFor, performanceFields, type CapabilityEvidence } from './capabilities';
import { DEFAULT_PERFORMANCE, type Performance } from './document';

const emotions = [
  'happy',
  'angry',
  'sad',
  'afraid',
  'disgusted',
  'melancholic',
  'surprised',
  'calm',
];
export function PerformanceEditor({
  value,
  quote,
  engine,
  model = null,
  evidence,
  modelChanged = false,
  returnFocus,
  onSave,
  onClose,
}: {
  value: Performance;
  quote: string;
  engine: EngineBackend | null;
  model?: string | null;
  evidence?: CapabilityEvidence;
  modelChanged?: boolean;
  returnFocus?: RefObject<HTMLElement | null>;
  onSave: (value: Performance) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [draft, setDraft] = useState(() => structuredClone(value));
  const [advanced, setAdvanced] = useState(false);
  const caps = capabilitiesFor(engine, model, evidence);
  const patch = (update: Partial<Performance>) => setDraft((old) => ({ ...old, ...update }));
  let preview: unknown;
  let valid = true;
  try {
    preview = {
      ...performanceFields(draft, engine, model, evidence),
      pauseAfterMs: draft.pauseAfterMs,
    };
  } catch {
    valid = false;
  }
  const modes: Performance['mode'][] = advanced
    ? ['none', 'instruct', 'emotion-text', 'emotion-vector']
    : [
        'none',
        ...(caps.instruction ? ['instruct' as const] : []),
        ...(caps.emotion ? ['emotion-text' as const] : []),
      ];
  const supportedDraft =
    draft.mode === 'none' || (draft.mode === 'instruct' ? caps.instruction : caps.emotion);
  const unsupportedSaved = !supportedDraft || (!caps.speed && draft.speed !== 1);
  const statusKey = {
    verified: 'statusVerified',
    limited: 'statusLimited',
    unverified: 'statusUnverified',
  }[caps.status];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        finalFocus={returnFocus}
        className={
          advanced
            ? 'flex w-full max-w-[30rem] flex-col rounded-none p-0 sm:max-w-lg'
            : 'flex max-h-[85dvh] flex-col gap-0 p-0 sm:max-w-md'
        }
        style={
          advanced
            ? {
                top: 0,
                left: 'auto',
                right: 0,
                height: '100dvh',
                maxHeight: '100dvh',
                translate: 'none',
              }
            : undefined
        }
        data-director-editor={advanced ? 'advanced' : 'quick'}
        showCloseButton={false}
      >
        <div className="shrink-0 space-y-2 border-b border-border p-4">
          {advanced && (
            <Button size="xs" variant="ghost" onClick={() => setAdvanced(false)}>
              <ArrowLeftIcon />
              {t('voiceDirector.backQuick')}
            </Button>
          )}
          <DialogTitle>
            {t(advanced ? 'voiceDirector.advancedTitle' : 'voiceDirector.quickTitle')}
          </DialogTitle>
          <DialogDescription className="max-h-20 overflow-auto whitespace-pre-wrap break-words">
            {quote || t('voiceDirector.default')}
          </DialogDescription>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          <div className="space-y-1 rounded-lg bg-muted/50 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">
                {engine?.display_name || t('voiceDirector.unknown')}
              </span>
              <span className="text-muted-foreground">{t('voiceDirector.' + statusKey)}</span>
            </div>
            <p className="text-muted-foreground">
              {t(
                caps.detail === 'managed_default'
                  ? caps.reason === 'cosyvoice'
                    ? 'voiceDirector.cosy'
                    : 'voiceDirector.index'
                  : 'voiceDirector.' + caps.status + 'Help',
              )}
            </p>
          </div>
          {modelChanged && (
            <p role="alert" className="text-xs text-destructive">
              {t('voiceDirector.modelChanged')}
            </p>
          )}
          {(advanced || caps.instruction || caps.emotion || unsupportedSaved) && (
            <div className="flex flex-wrap gap-2" role="group" aria-label={t('voiceDirector.edit')}>
              {modes.map((mode) => (
                <Button
                  key={mode}
                  size="sm"
                  variant={draft.mode === mode ? 'secondary' : 'outline'}
                  aria-pressed={draft.mode === mode}
                  disabled={
                    mode === 'instruct'
                      ? !caps.instruction
                      : mode.startsWith('emotion')
                        ? !caps.emotion
                        : false
                  }
                  onClick={() =>
                    patch({ mode, ...(mode === 'none' && !caps.speed ? { speed: 1 } : {}) })
                  }
                >
                  {t('voiceDirector.' + mode)}
                </Button>
              ))}
            </div>
          )}
          {(caps.instruction || caps.emotion) && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">{t('voiceDirector.presets')}</span>
              {(['calm', 'sad', 'angry'] as const).map((emotion) => (
                <Button
                  key={emotion}
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    if (caps.instruction)
                      patch({
                        mode: 'instruct',
                        instruction: t(
                          {
                            calm: 'voiceDirector.speakCalm',
                            sad: 'voiceDirector.speakSad',
                            angry: 'voiceDirector.speakAngry',
                          }[emotion],
                        ),
                      });
                    else {
                      const vector = Array<number>(8).fill(0);
                      vector[emotions.indexOf(emotion)] = 0.5;
                      patch({ mode: 'emotion-vector', emotionVector: vector });
                    }
                  }}
                >
                  {t('voiceDirector.' + emotion)}
                </Button>
              ))}
            </div>
          )}
          {supportedDraft && (draft.mode === 'instruct' || draft.mode === 'emotion-text') && (
            <label className="block space-y-2 text-xs" htmlFor={id + '-instruction'}>
              <span>{t('voiceDirector.' + draft.mode)}</span>
              <Textarea
                id={id + '-instruction'}
                rows={3}
                maxLength={500}
                value={draft.mode === 'instruct' ? draft.instruction : draft.emotionText}
                onChange={(event) =>
                  patch(
                    draft.mode === 'instruct'
                      ? { instruction: event.target.value }
                      : { emotionText: event.target.value },
                  )
                }
              />
            </label>
          )}
          {!advanced && supportedDraft && draft.mode === 'emotion-vector' && (
            <p className="text-xs text-muted-foreground">
              {t('voiceDirector.emotion-vector')} ·{' '}
              {draft.emotionVector
                .map((v, index) =>
                  v ? `${t('cloneEmotion.' + emotions[index])} ${v.toFixed(2)}` : '',
                )
                .filter(Boolean)
                .join(' / ') || t('voiceDirector.none')}
            </p>
          )}
          {advanced && caps.emotion && draft.mode === 'emotion-text' && (
            <div className="space-y-3 text-xs">
              <span id={id + '-alpha'}>
                {t('audiobook.emotion_alpha')} · {draft.emotionAlpha.toFixed(2)}
              </span>
              <Slider
                min={0}
                max={0.6}
                step={0.05}
                value={[draft.emotionAlpha]}
                thumbProps={{ 'aria-labelledby': id + '-alpha' }}
                onValueChange={(values) =>
                  patch({ emotionAlpha: Array.isArray(values) ? values[0] : values })
                }
              />
            </div>
          )}
          {advanced && caps.emotion && draft.mode === 'emotion-vector' && (
            <div className="grid grid-cols-2 gap-x-6 gap-y-4">
              {emotions.map((emotion, index) => (
                <div key={emotion} className="space-y-3 text-xs">
                  <span id={id + '-' + emotion}>
                    {t('cloneEmotion.' + emotion)} · {draft.emotionVector[index].toFixed(2)}
                  </span>
                  <Slider
                    min={0}
                    max={1}
                    step={0.05}
                    value={[draft.emotionVector[index]]}
                    thumbProps={{ 'aria-labelledby': id + '-' + emotion }}
                    onValueChange={(values) => {
                      const vector = [...draft.emotionVector];
                      vector[index] = Array.isArray(values) ? values[0] : values;
                      patch({ emotionVector: vector });
                    }}
                  />
                </div>
              ))}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-2 text-xs">
              <span>{t('voiceDirector.pause')}</span>
              <Input
                type="number"
                min={0}
                max={10000}
                step={50}
                value={draft.pauseAfterMs}
                onChange={(event) => patch({ pauseAfterMs: Number(event.target.value) })}
              />
            </label>
            {caps.speed && (
              <label className="space-y-2 text-xs">
                <span>{t('voiceDirector.speed')}</span>
                <Input
                  type="number"
                  min={0.5}
                  max={2}
                  step={0.05}
                  value={draft.speed}
                  onChange={(event) => patch({ speed: Number(event.target.value) })}
                />
              </label>
            )}
          </div>
          {!valid && (
            <p role="alert" className="text-xs text-destructive">
              {t(unsupportedSaved ? 'voiceDirector.unsupportedDraft' : 'voiceDirector.unsupported')}
            </p>
          )}
          {advanced && (
            <>
              <p className="text-xs text-muted-foreground">{t('voiceDirector.guidance')}</p>
              <details className="text-xs">
                <summary className="cursor-pointer">{t('voiceDirector.preview')}</summary>
                <pre className="mt-2 overflow-x-auto rounded bg-muted p-3">
                  {valid ? JSON.stringify(preview, null, 2) : t('voiceDirector.unsupported')}
                </pre>
              </details>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setDraft(structuredClone(DEFAULT_PERFORMANCE))}
              >
                {t('voiceDirector.neutral')}
              </Button>
            </>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border p-4">
          {!advanced && (
            <Button size="sm" variant="ghost" className="mr-auto" onClick={() => setAdvanced(true)}>
              <SlidersHorizontalIcon />
              {t('voiceDirector.more')}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={onClose}>
            {t('voiceDirector.cancel')}
          </Button>
          <Button size="sm" disabled={!valid || modelChanged} onClick={() => onSave(draft)}>
            {t('voiceDirector.save')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
