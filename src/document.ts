/** Director ranges use the textarea's UTF-16 offsets, never code-point offsets. */
export interface Performance {
  mode: 'none' | 'instruct' | 'emotion-text' | 'emotion-vector';
  instruction: string;
  emotionText: string;
  emotionVector: number[];
  emotionAlpha: number;
  speed: number;
  pauseAfterMs: number;
}

export interface Annotation {
  id: string;
  start: number;
  end: number;
  quote: string;
  performance: Performance;
}

export interface DirectorDocument {
  version: 1;
  text: string;
  annotations: Annotation[];
  defaultPerformance: Performance;
}

export interface Segment {
  id: string;
  text: string;
  start: number;
  end: number;
  performance: Performance;
}

export const MAX_TEXT_LENGTH = 100_000;
export const MAX_ANNOTATIONS = 2_000;
export const MAX_DIRECTION_LENGTH = 500;
export const MAX_PAUSE_MS = 10_000;
export const DEFAULT_PERFORMANCE: Performance = {
  mode: 'none',
  instruction: '',
  emotionText: '',
  emotionVector: [0, 0, 0, 0, 0, 0, 0, 0],
  emotionAlpha: 0.6,
  speed: 1,
  pauseAfterMs: 0,
};

// Fix the locale so changing the app language does not change existing plans.
// ICU's sentence rules also recognize CJK terminators and closing quotes.
const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
const performanceModes = new Set(['none', 'instruct', 'emotion-text', 'emotion-vector']);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

/** Also used for in-memory edits: JSON import is not the only input boundary. */
export function validatePerformance(value: unknown): Performance {
  if (
    !record(value) ||
    typeof value.mode !== 'string' ||
    !performanceModes.has(value.mode) ||
    typeof value.instruction !== 'string' ||
    value.instruction.length > MAX_DIRECTION_LENGTH ||
    typeof value.emotionText !== 'string' ||
    value.emotionText.length > MAX_DIRECTION_LENGTH ||
    !Array.isArray(value.emotionVector) ||
    value.emotionVector.length !== 8 ||
    !Array.from(value.emotionVector).every((weight) => finiteInRange(weight, 0, 1)) ||
    !finiteInRange(value.emotionAlpha, 0, 0.6) ||
    !finiteInRange(value.speed, 0.5, 2) ||
    !finiteInRange(value.pauseAfterMs, 0, MAX_PAUSE_MS) ||
    !Number.isInteger(value.pauseAfterMs)
  ) {
    throw new Error('director.invalid_performance');
  }
  return {
    mode: value.mode as Performance['mode'],
    instruction: value.instruction,
    emotionText: value.emotionText,
    emotionVector: [...value.emotionVector],
    emotionAlpha: value.emotionAlpha,
    speed: value.speed,
    pauseAfterMs: value.pauseAfterMs,
  };
}

function validateText(text: unknown): asserts text is string {
  if (typeof text !== 'string' || text.length > MAX_TEXT_LENGTH)
    throw new Error('director.invalid_text');
}

function isBoundary(text: string, offset: number): boolean {
  const previous = text.charCodeAt(offset - 1);
  const current = text.charCodeAt(offset);
  return !(previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff);
}

function validateRange(text: string, start: number, end: number): void {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start ||
    end > text.length ||
    !isBoundary(text, start) ||
    !isBoundary(text, end) ||
    !text.slice(start, end).trim()
  ) {
    throw new Error('director.invalid_range');
  }
}

export function createDocument(text = ''): DirectorDocument {
  validateText(text);
  return {
    version: 1,
    text,
    annotations: [],
    defaultPerformance: validatePerformance(DEFAULT_PERFORMANCE),
  };
}

/** A contiguous edit migrates untouched ranges; any intersecting range expires. */
export function reconcileText(
  document: DirectorDocument,
  text: string,
): { document: DirectorDocument; removed: number } {
  validateText(text);
  const before = document.text;
  if (text === before) return { document, removed: 0 };
  let start = 0;
  while (start < before.length && start < text.length && before[start] === text[start]) start++;
  let oldEnd = before.length;
  let newEnd = text.length;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === text[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const delta = newEnd - oldEnd;
  const annotations: Annotation[] = [];
  for (const annotation of document.annotations) {
    // With repeated dialogue, before/after strings cannot identify which copy
    // was edited (e.g. deleting either line of "Wait. Wait." yields "Wait.").
    // Expire ambiguous ranges rather than attaching direction to another take.
    const firstOccurrence = before.indexOf(annotation.quote);
    if (
      before.indexOf(annotation.quote, firstOccurrence + 1) !== -1 ||
      text.indexOf(annotation.quote, text.indexOf(annotation.quote) + 1) !== -1
    )
      continue;
    let moved: Annotation;
    if (annotation.end <= start) moved = annotation;
    else if (annotation.start >= oldEnd)
      moved = { ...annotation, start: annotation.start + delta, end: annotation.end + delta };
    else continue;
    // A repeated phrase or a stale caller must never silently move a direction.
    if (
      text.slice(moved.start, moved.end) === moved.quote &&
      isBoundary(text, moved.start) &&
      isBoundary(text, moved.end)
    )
      annotations.push(moved);
  }
  return {
    document: { ...document, text, annotations },
    removed: document.annotations.length - annotations.length,
  };
}

interface Range {
  start: number;
  end: number;
}

function sentenceRanges(text: string, base = 0): Range[] {
  const ranges: Range[] = [];
  for (const sentence of sentenceSegmenter.segment(text)) {
    // A script's explicit line break is also a boundary, even without punctuation.
    const lines = sentence.segment.matchAll(/[^\r\n\u2028\u2029]+/g);
    for (const line of lines) {
      const leading = line[0].length - line[0].trimStart().length;
      const trimmed = line[0].trim();
      if (!trimmed) continue;
      const start = base + sentence.index + line.index + leading;
      ranges.push({ start, end: start + trimmed.length });
    }
  }
  return ranges;
}

/** Whitespace between sentences selects the next sentence; end-of-text selects the last. */
export function sentenceRange(text: string, offset: number): Range {
  validateText(text);
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length)
    throw new Error('director.invalid_range');
  const ranges = sentenceRanges(text);
  return ranges.find((range) => offset < range.end) ?? ranges.at(-1) ?? { start: 0, end: 0 };
}

export function annotate(
  document: DirectorDocument,
  start: number,
  end: number,
  performance: Performance,
): DirectorDocument {
  validateRange(document.text, start, end);
  const checked = validatePerformance(performance);
  if (document.annotations.some((annotation) => start < annotation.end && end > annotation.start))
    throw new Error('director.overlapping_annotation');
  if (document.annotations.length >= MAX_ANNOTATIONS)
    throw new Error('director.too_many_annotations');
  const annotation: Annotation = {
    id: crypto.randomUUID(),
    start,
    end,
    quote: document.text.slice(start, end),
    performance: checked,
  };
  return {
    ...document,
    annotations: [...document.annotations, annotation].sort((a, b) => a.start - b.start),
  };
}

export function removeAnnotation(document: DirectorDocument, id: string): DirectorDocument {
  return {
    ...document,
    annotations: document.annotations.filter((annotation) => annotation.id !== id),
  };
}

/** Annotation boundaries take precedence over automatic sentence boundaries. */
export function planSegments(document: DirectorDocument): Segment[] {
  const segments: Segment[] = [];
  const appendGap = (start: number, end: number) => {
    for (const range of sentenceRanges(document.text.slice(start, end), start)) {
      segments.push({
        id: `plain:${range.start}:${range.end}`,
        ...range,
        text: document.text.slice(range.start, range.end),
        performance: validatePerformance(document.defaultPerformance),
      });
    }
  };
  let cursor = 0;
  for (const annotation of [...document.annotations].sort((a, b) => a.start - b.start)) {
    if (
      annotation.start < cursor ||
      document.text.slice(annotation.start, annotation.end) !== annotation.quote
    )
      throw new Error('director.stale_annotation');
    validateRange(document.text, annotation.start, annotation.end);
    appendGap(cursor, annotation.start);
    segments.push({
      id: `annotation:${annotation.id}`,
      start: annotation.start,
      end: annotation.end,
      text: annotation.quote,
      performance: validatePerformance(annotation.performance),
    });
    cursor = annotation.end;
  }
  appendGap(cursor, document.text.length);
  return segments;
}

/** Strict versioned import; reconstruct known fields instead of merging arbitrary JSON. */
export function parseDocument(raw: string): DirectorDocument {
  if (raw.length > 4_000_000) throw new Error('director.invalid_document');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('director.invalid_document');
  }
  if (
    !record(value) ||
    value.version !== 1 ||
    !Array.isArray(value.annotations) ||
    value.annotations.length > MAX_ANNOTATIONS
  )
    throw new Error('director.invalid_document');
  validateText(value.text);
  const text = value.text;
  const ids = new Set<string>();
  const annotations = value.annotations
    .map((entry): Annotation => {
      if (
        !record(entry) ||
        typeof entry.id !== 'string' ||
        !entry.id ||
        entry.id.length > 100 ||
        ids.has(entry.id) ||
        typeof entry.start !== 'number' ||
        typeof entry.end !== 'number' ||
        typeof entry.quote !== 'string'
      )
        throw new Error('director.invalid_document');
      validateRange(text, entry.start, entry.end);
      if (text.slice(entry.start, entry.end) !== entry.quote)
        throw new Error('director.stale_annotation');
      ids.add(entry.id);
      return {
        id: entry.id,
        start: entry.start,
        end: entry.end,
        quote: entry.quote,
        performance: validatePerformance(entry.performance),
      };
    })
    .sort((a, b) => a.start - b.start);
  for (let i = 1; i < annotations.length; i++) {
    if (annotations[i].start < annotations[i - 1].end)
      throw new Error('director.overlapping_annotation');
  }
  return {
    version: 1,
    text,
    annotations,
    defaultPerformance: validatePerformance(value.defaultPerformance),
  };
}
