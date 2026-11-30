import { useEffect, useImperativeHandle, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import {
  ClapperboardIcon,
  RefreshCwIcon,
  Undo2Icon,
  Redo2Icon,
  DownloadIcon,
  PencilIcon,
  XIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useEngines } from '@/hooks/use-engines';
import { useProfiles } from '@/hooks/use-profiles';
import { useGenerateClone } from '@/hooks/use-generate';
import { useCloneSettings, patchCloneSettings } from '@/lib/store/clone-settings';
import { useReference, setReferenceFile, clearReference } from '@/lib/store/reference';
import { queryKeys } from '@/lib/query';
import { isAbortError } from '@/lib/api/client';
import { useDirectorCapabilities } from './use-director-capabilities';
import {
  annotate,
  removeAnnotation,
  sentenceRange,
  planSegments,
  parseDocument,
  type Performance,
} from './document';
import { prepareGeneration, runGeneration, clipKey, type DirectorClip } from './generation';
import { mergeClips } from './audio';
import { saveProject, loadProject } from './storage';
import {
  directorSnapshot,
  useDirectorState,
  editDocument,
  travelHistory,
  retainClip,
  markRendered,
  restoreProject,
} from './state';
import { directorErrorMessage } from './errors';
import { PerformanceEditor } from './performance-editor';

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
function ClipPlayer({ clip }: { clip: DirectorClip }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const next = URL.createObjectURL(clip.blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [clip.blob]);
  return <audio controls preload="none" src={url || undefined} className="h-8 w-full max-w-80" />;
}

export function ModelStatus() {
  const { t } = useTranslation();
  const { activeTts, activeTtsReady, data, isError, retry } = useEngines();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { caps } = useDirectorCapabilities(
    isError ? null : activeTts,
    data?.tts.active_model ?? null,
  );
  const capabilityStatus = {
    verified: 'statusVerified',
    limited: 'statusLimited',
    unverified: 'statusUnverified',
  }[caps.status];
  // Poll while this workspace is visible; the host only polls unready engines.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible')
        void queryClient.invalidateQueries({ queryKey: queryKeys.engines });
    }, 5000);
    return () => clearInterval(timer);
  }, [queryClient]);
  const device = !isError && activeTts?.execution_evidence?.actual_execution_device;
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
      data-director-model
    >
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">{t('voiceDirector.model')}</span>
          <strong>
            {!isError && activeTts ? activeTts.display_name : t('voiceDirector.unknown')}
          </strong>
          <span
            className={
              activeTtsReady && !isError
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-muted-foreground'
            }
          >
            {t(activeTtsReady && !isError ? 'voiceDirector.ready' : 'voiceDirector.unavailable')}
          </span>
        </div>
        <div className="break-all text-muted-foreground">
          {(!isError && data?.tts.active_model) || t('voiceDirector.unknown')} ·{' '}
          {t('voiceDirector.device')}: {device || t('voiceDirector.unknown')}
        </div>
        <div className="text-muted-foreground">
          {t('voiceDirector.capabilityTitle')}: {t('voiceDirector.' + capabilityStatus)}
        </div>
      </div>
      <div className="flex gap-1">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t('voiceDirector.refresh')}
          onClick={retry}
        >
          <RefreshCwIcon />
        </Button>
        <Button
          size="xs"
          variant="outline"
          onClick={() => void navigate({ to: '/settings/models' })}
        >
          {t('voiceDirector.models')}
        </Button>
      </div>
    </div>
  );
}

export function DirectorWorkbench({
  textareaRef,
  submitRef,
  onBusyChange,
}: {
  submitRef?: RefObject<(() => void) | null>;
  onBusyChange?: (busy: boolean) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useTranslation();
  const state = useDirectorState();
  const settings = useCloneSettings();
  const reference = useReference();
  const profiles = useProfiles();
  const engines = useEngines();
  const hostGeneration = useGenerateClone();
  const engine = engines.isError ? null : engines.activeTts;
  const model = engines.data?.tts.active_model ?? null;
  const modelKey = model ?? (engine?.id === 'cosyvoice' ? 'Fun-CosyVoice3-0.5B' : null);
  const profile = profiles.data?.find((item) => item.id === settings.selectedProfileId);
  const { caps, evidence } = useDirectorCapabilities(engine, model);
  const modelSnapshot = JSON.stringify([
    engine?.id,
    model,
    engine?.instruct_vocabulary,
    engine?.supports_emotion,
  ]);
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState<{
    start: number;
    end: number;
    id?: string;
    value: Performance;
    quote: string;
    textSnapshot: string;
    modelSnapshot: string;
  } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; start: number; end: number } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState({ current: 0, total: 0 });
  const [message, setMessage] = useState('');
  const [previewKeys, setPreviewKeys] = useState<
    Record<string, { signature: string; key: string }>
  >({});
  const [fileOperation, setFileOperation] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const segments = useMemo(
    () => (state.inputError ? [] : planSegments(state.document)),
    [state.document, state.inputError],
  );
  const signature = JSON.stringify({
    document: state.document,
    engine: engine?.id,
    model: modelKey,
    reference: settings.selectedProfileId
      ? {
          id: profile?.id,
          audio: profile?.audio_url,
          path: profile?.ref_audio_path,
          text: profile?.ref_text,
          locked: profile?.locked_audio_path,
        }
      : {
          name: reference.file?.name,
          size: reference.file?.size,
          modified: reference.file?.lastModified,
          text: settings.refText,
        },
    language: settings.language,
    steps: settings.steps,
    cfg: settings.cfg,
    tShift: settings.tShift,
    posTemp: settings.posTemp,
    classTemp: settings.classTemp,
    layerPenalty: settings.layerPenalty,
    denoise: settings.denoise,
    postprocess: settings.postprocess,
    wavBits: settings.wavBits,
    effectPreset: settings.effectPreset,
  });
  const currentSignature = useRef(signature);
  currentSignature.current = signature;
  const complete =
    state.renderedSignature === signature &&
    segments.length > 0 &&
    segments.every((s) => state.clips.some((c) => c.segmentId === s.id));
  const locked = busy || hostGeneration.isGenerating || fileOperation;
  useEffect(() => {
    onBusyChange?.(busy || fileOperation);
    return () => onBusyChange?.(false);
  }, [onBusyChange, busy, fileOperation]);
  const fail = (error: unknown) => {
    const message = t('voiceDirector.error', { message: directorErrorMessage(error, t) });
    setMessage(message);
    toast.error(message);
  };
  const openEditor = (start: number, end: number) => {
    if (locked || state.inputError) return;
    const doc = directorSnapshot().document;
    const range = start === end ? sentenceRange(doc.text, start) : { start, end };
    if (!doc.text.slice(range.start, range.end).trim()) {
      setMessage(t('voiceDirector.empty'));
      return;
    }
    const existing = doc.annotations.find((a) => a.start <= range.start && a.end >= range.end);
    setEditing(
      existing
        ? { ...existing, value: existing.performance, textSnapshot: doc.text, modelSnapshot }
        : {
            ...range,
            value: doc.defaultPerformance,
            quote: doc.text.slice(range.start, range.end),
            textSnapshot: doc.text,
            modelSnapshot,
          },
    );
    setMenu(null);
    setExpanded(true);
  };
  useEffect(() => {
    const field = textareaRef.current;
    if (!field) return;
    let rightSelection: { start: number; end: number; text: string } | null = null;
    const rememberSelection = (event: MouseEvent) => {
      if (event.button !== 2) rightSelection = null;
      else if (!rightSelection && field.selectionStart !== field.selectionEnd) {
        // Capture before the platform's right-click default moves the caret.
        rightSelection = {
          start: field.selectionStart,
          end: field.selectionEnd,
          text: field.value,
        };
      }
    };
    const context = (event: MouseEvent) => {
      if (locked) return;
      event.preventDefault();
      const selection = rightSelection?.text === field.value ? rightSelection : null;
      rightSelection = null;
      setMenu({
        x: Math.min(event.clientX || 16, window.innerWidth - 300),
        y: Math.min(event.clientY || 80, window.innerHeight - 64),
        start: selection?.start ?? field.selectionStart,
        end: selection?.end ?? field.selectionEnd,
      });
    };
    const keys = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z' || locked) return;
      if (travelHistory(event.shiftKey ? 'redo' : 'undo')) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    field.addEventListener('contextmenu', context);
    field.addEventListener('pointerdown', rememberSelection);
    field.addEventListener('mousedown', rememberSelection);
    field.addEventListener('keydown', keys);
    field.readOnly = locked;
    return () => {
      field.removeEventListener('contextmenu', context);
      field.removeEventListener('pointerdown', rememberSelection);
      field.removeEventListener('mousedown', rememberSelection);
      field.removeEventListener('keydown', keys);
      field.readOnly = false;
    };
  }, [textareaRef, locked]);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector('button')?.focus();
    const close = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        setMenu(null);
        textareaRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', key);
    };
  }, [menu, textareaRef]);
  useEffect(() => () => controller.current?.abort(), []);

  const generate = async (onlyId?: string) => {
    if (controller.current || !engine || state.inputError) return;
    const abort = new AbortController();
    controller.current = abort;
    const startSignature = signature;
    const startDocument = JSON.stringify(state.document);
    const inputsMatch = () =>
      currentSignature.current === startSignature &&
      !directorSnapshot().inputError &&
      JSON.stringify(directorSnapshot().document) === startDocument;
    const plan = segments;
    setBusy(true);
    setExpanded(true);
    setMessage('');
    setProgress({ current: 0, total: onlyId ? 1 : plan.length });
    try {
      const context = await prepareGeneration({
        engine,
        model,
        settings,
        profile,
        referenceFile: settings.selectedProfileId ? null : reference.file,
        signal: abort.signal,
      });
      const result = await runGeneration({
        context,
        segments: onlyId ? plan.filter((s) => s.id === onlyId) : plan,
        cached: directorSnapshot().clips,
        forceIds: onlyId ? [onlyId] : [],
        signal: abort.signal,
        onClip: (clip) => {
          // Host imports can update the store despite the textarea being read-only.
          // Do not let a late result repopulate a cache invalidated by that edit.
          if (!inputsMatch()) return;
          retainClip(clip);
          setPreviewKeys((old) => ({
            ...old,
            [clip.segmentId]: { signature: startSignature, key: clip.key },
          }));
        },
        onProgress: (current, total) => setProgress({ current, total }),
      });
      const keys = await Promise.all(plan.map((segment) => clipKey(context, segment)));
      const all = keys.map((key, index) => {
        const candidates = [...result, ...directorSnapshot().clips].filter((c) => c.key === key);
        const clip =
          candidates.find((c) => c.segmentId === plan[index].id) ??
          (candidates.length === 1 ? candidates[0] : null);
        return clip ? { ...clip, segmentId: plan[index].id } : null;
      });
      if (inputsMatch() && all.every((clip): clip is DirectorClip => clip !== null)) {
        markRendered(all, startSignature);
        setMessage(t('voiceDirector.done'));
      } else setMessage(t('voiceDirector.stale'));
    } catch (error) {
      if (isAbortError(error)) setMessage(t('voiceDirector.cancelled'));
      else fail(error);
    } finally {
      setBusy(false);
      controller.current = null;
    }
  };
  useImperativeHandle(submitRef, () => () => {
    if (!locked) void generate();
  });
  const save = async () => {
    if (state.inputError) return;
    setFileOperation(true);
    try {
      await saveProject({
        document: state.document,
        clips: state.clips,
        settings,
        reference:
          !settings.selectedProfileId && reference.file
            ? { blob: reference.file, name: reference.file.name }
            : undefined,
      });
      setMessage(t('voiceDirector.saved'));
    } catch (error) {
      fail(error);
    } finally {
      setFileOperation(false);
    }
  };
  const restore = async () => {
    setFileOperation(true);
    try {
      const project = await loadProject();
      if (!project) setMessage(t('voiceDirector.missingProject'));
      if (project && window.confirm(t('voiceDirector.restoreConfirm'))) {
        if (project.reference) {
          const restored = await setReferenceFile(
            new File([project.reference.blob], project.reference.name),
          );
          if (!restored.ok) throw new Error('director_invalid_reference');
        } else clearReference();
        if (project.settings)
          patchCloneSettings({
            ...(({ text: _savedText, ...saved }) => saved)(project.settings),
            selectedProfileId: project.reference ? null : project.settings.selectedProfileId,
          });
        restoreProject(project.document, project.clips);
        setMessage(t('voiceDirector.restored'));
        setExpanded(true);
      }
    } catch (error) {
      fail(error);
    } finally {
      setFileOperation(false);
    }
  };
  const exportAudio = async () => {
    if (!complete) return;
    setFileOperation(true);
    try {
      if (!engine) throw new Error('director_engine_unavailable');
      const context = await prepareGeneration({
        engine,
        model,
        settings,
        profile,
        referenceFile: settings.selectedProfileId ? null : reference.file,
      });
      const keys = await Promise.all(segments.map((segment) => clipKey(context, segment)));
      const verified = keys.map((key, index) => {
        const candidates = state.clips.filter((item) => item.key === key);
        const clip =
          candidates.find((item) => item.segmentId === segments[index].id) ??
          (candidates.length === 1 ? candidates[0] : null);
        if (!clip) throw new Error('director_inputs_changed');
        return { ...clip, segmentId: segments[index].id };
      });
      const blob = await mergeClips(segments, verified);
      if (currentSignature.current !== signature) throw new Error('director_inputs_changed');
      download(blob, 'voice-director.wav');
    } catch (error) {
      fail(error);
    } finally {
      setFileOperation(false);
    }
  };
  return (
    <section className="rounded-xl border border-border bg-muted/10" data-voice-director>
      {state.inputError && (
        <p role="alert" className="p-3 text-sm text-destructive">
          {directorErrorMessage(new Error(state.inputError), t)}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 p-3">
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ClapperboardIcon />
          {t('voiceDirector.title')}
        </Button>
        <div className="flex flex-wrap gap-1">
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={locked || (!state.past.length && !state.inputError)}
            aria-label={t('voiceDirector.undo')}
            onClick={() => travelHistory('undo')}
          >
            <Undo2Icon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={locked || !state.future.length}
            aria-label={t('voiceDirector.redo')}
            onClick={() => travelHistory('redo')}
          >
            <Redo2Icon />
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={locked || Boolean(state.inputError)}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => {
              const field = textareaRef.current;
              if (field) openEditor(field.selectionStart, field.selectionEnd);
            }}
          >
            <PencilIcon />
            {t('voiceDirector.add')}
          </Button>
        </div>
      </div>
      {state.document.annotations.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pb-3" aria-label={t('voiceDirector.edit')}>
          {state.document.annotations.map((annotation) => (
            <div
              key={annotation.id}
              className="flex max-w-full items-center rounded-full border border-primary/20 bg-primary/5 pl-3 pr-1 text-xs"
            >
              <button
                className="max-w-64 truncate py-1 text-left"
                disabled={locked || Boolean(state.inputError)}
                onClick={() => openEditor(annotation.start, annotation.end)}
              >
                {annotation.quote} · {t('voiceDirector.' + annotation.performance.mode)}
              </button>
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={locked || Boolean(state.inputError)}
                aria-label={t('voiceDirector.remove')}
                onClick={() => editDocument(removeAnnotation(state.document, annotation.id))}
              >
                <XIcon />
              </Button>
            </div>
          ))}
        </div>
      )}
      {expanded && (
        <div className="space-y-3 border-t border-border p-3">
          <p className="text-xs text-muted-foreground">{t('voiceDirector.selectionHelp')}</p>
          <p className="text-xs text-muted-foreground">
            {t(
              caps.status === 'unverified'
                ? 'voiceDirector.unverifiedHelp'
                : caps.reason === 'cosyvoice'
                  ? 'voiceDirector.cosy'
                  : caps.reason === 'indextts2'
                    ? 'voiceDirector.index'
                    : 'voiceDirector.limited',
            )}
          </p>
          <Button
            size="xs"
            variant="outline"
            disabled={locked || Boolean(state.inputError)}
            onClick={() =>
              setEditing({
                start: -1,
                end: -1,
                value: state.document.defaultPerformance,
                quote: '',
                textSnapshot: state.document.text,
                modelSnapshot,
              })
            }
          >
            {t('voiceDirector.default')} ·{' '}
            {t('voiceDirector.' + state.document.defaultPerformance.mode)}
          </Button>
          <p className="text-xs text-muted-foreground">{t('voiceDirector.renderNote')}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={
                locked || !engine?.available || !segments.length || (!reference.file && !profile)
              }
              onClick={() => void generate()}
            >
              {t('voiceDirector.generate')}
            </Button>
            {busy && (
              <Button size="sm" variant="outline" onClick={() => controller.current?.abort()}>
                {t('voiceDirector.cancel')}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={locked || !complete}
              onClick={() => void exportAudio()}
            >
              <DownloadIcon />
              {t('voiceDirector.export')}
            </Button>
          </div>
          {busy && (
            <p role="status" className="text-xs">
              {t('voiceDirector.generating', progress)}
            </p>
          )}
          {state.removed > 0 && (
            <p role="status" className="text-xs text-amber-700 dark:text-amber-300">
              {t('voiceDirector.invalidated', { count: state.removed })}
            </p>
          )}
          {!complete && state.clips.length > 0 && (
            <p className="text-xs text-muted-foreground">{t('voiceDirector.stale')}</p>
          )}
          <ol className="max-h-80 space-y-2 overflow-y-auto" aria-label={t('voiceDirector.title')}>
            {segments.map((segment, index) => {
              const preview = previewKeys[segment.id];
              const clip = complete
                ? state.clips.find((item) => item.segmentId === segment.id)
                : preview?.signature === signature
                  ? state.clips.find(
                      (item) => item.segmentId === segment.id && item.key === preview.key,
                    )
                  : undefined;
              return (
                <li
                  key={segment.id}
                  className="space-y-2 rounded-lg border border-border/70 bg-background/50 p-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <p className="whitespace-pre-wrap text-sm">
                      <span className="mr-2 text-muted-foreground">{index + 1}.</span>
                      {segment.text}
                    </p>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={locked || Boolean(state.inputError)}
                      aria-label={t('voiceDirector.edit')}
                      onClick={() => openEditor(segment.start, segment.end)}
                    >
                      <PencilIcon />
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {clip ? (
                      <ClipPlayer clip={clip} />
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {t('voiceDirector.pending')}
                      </span>
                    )}
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={locked || !engine?.available}
                      onClick={() => void generate(segment.id)}
                    >
                      {t('voiceDirector.regenerate')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
          <div className="flex flex-wrap gap-2 border-t border-border pt-3">
            <Button
              size="xs"
              variant="outline"
              disabled={locked || Boolean(state.inputError)}
              onClick={() => void save()}
            >
              {t('voiceDirector.projectSave')}
            </Button>
            <Button size="xs" variant="ghost" disabled={locked} onClick={() => void restore()}>
              {t('voiceDirector.projectRestore')}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={locked || Boolean(state.inputError)}
              onClick={() =>
                download(
                  new Blob([JSON.stringify(state.document, null, 2)], { type: 'application/json' }),
                  'voice-director.json',
                )
              }
            >
              {t('voiceDirector.projectExport')}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={locked}
              onClick={() => inputRef.current?.click()}
            >
              {t('voiceDirector.projectImport')}
            </Button>
            <input
              ref={inputRef}
              type="file"
              accept=".json"
              className="sr-only"
              aria-label={t('voiceDirector.projectImport')}
              onChange={async (event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                const before = directorSnapshot().document;
                try {
                  if (file.size > 4 * 1024 * 1024) throw new Error('director.invalid_document');
                  const doc = parseDocument(await file.text());
                  if (before !== directorSnapshot().document)
                    throw new Error('director_inputs_changed');
                  if (window.confirm(t('voiceDirector.restoreConfirm'))) {
                    editDocument(doc);
                    setExpanded(true);
                  }
                } catch (error) {
                  fail(error);
                }
              }}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {t('voiceDirector.projectHelp')} {t('voiceDirector.limits')}
          </p>
        </div>
      )}
      {message && (
        <p role="status" className="px-3 pb-3 text-xs">
          {message}
        </p>
      )}
      {menu &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            className="fixed z-50 rounded-lg border border-border bg-popover p-1 shadow-lg"
            style={{ left: Math.max(8, menu.x), top: Math.max(8, menu.y) }}
          >
            <button
              type="button"
              role="menuitem"
              className="rounded px-3 py-2 text-sm hover:bg-muted focus:bg-muted"
              onClick={() => openEditor(menu.start, menu.end)}
            >
              {t('voiceDirector.context')}
            </button>
          </div>,
          document.body,
        )}
      {editing && (
        <PerformanceEditor
          value={editing.value}
          quote={editing.quote}
          engine={engine}
          model={model}
          evidence={evidence}
          modelChanged={editing.modelSnapshot !== modelSnapshot}
          returnFocus={textareaRef}
          onClose={() => setEditing(null)}
          onSave={(performance) => {
            try {
              const doc = directorSnapshot().document;
              if (editing.modelSnapshot !== modelSnapshot) return;
              if (directorSnapshot().inputError || doc.text !== editing.textSnapshot)
                throw new Error('director_inputs_changed');
              editDocument(
                editing.start === -1
                  ? { ...doc, defaultPerformance: performance }
                  : annotate(
                      editing.id ? removeAnnotation(doc, editing.id) : doc,
                      editing.start,
                      editing.end,
                      performance,
                    ),
              );
              setEditing(null);
            } catch (error) {
              fail(error);
            }
          }}
        />
      )}
    </section>
  );
}
