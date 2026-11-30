import { describe, expect, it } from 'vitest';
import {
  annotate,
  createDocument,
  DEFAULT_PERFORMANCE,
  MAX_ANNOTATIONS,
  MAX_TEXT_LENGTH,
  parseDocument,
  planSegments,
  reconcileText,
  removeAnnotation,
  sentenceRange,
  validatePerformance,
  type DirectorDocument,
  type Performance,
} from './document';

function performance(patch: Partial<Performance> = {}): Performance {
  return validatePerformance({ ...DEFAULT_PERFORMANCE, ...patch });
}

function annotated(text: string, quote: string, guidance = performance()): DirectorDocument {
  const start = text.indexOf(quote);
  return annotate(createDocument(text), start, start + quote.length, guidance);
}

describe('sentenceRange and planSegments', () => {
  it('keeps Japanese punctuation, closing quotes and emoji at UTF-16 boundaries', () => {
    const text = '「早く！」😀今すぐ逃げて。\n「待って……。」';
    const segments = planSegments(createDocument(text));
    expect(segments.map((segment) => segment.text)).toEqual([
      '「早く！」',
      '😀今すぐ逃げて。',
      '「待って……。」',
    ]);
    expect(sentenceRange(text, text.indexOf('すぐ'))).toEqual({ start: 5, end: 14 });
    for (const segment of segments)
      expect(text.slice(segment.start, segment.end)).toBe(segment.text);
  });

  it('uses explicit lines and handles Chinese text and English decimal points', () => {
    const text = '先别走。\r\n我还有话要说\nThe value is 3.14. Next!';
    expect(planSegments(createDocument(text)).map((segment) => segment.text)).toEqual([
      '先别走。',
      '我还有话要说',
      'The value is 3.14.',
      'Next!',
    ]);
    expect(sentenceRange(text, 4)).toEqual({ start: 6, end: 12 });
    const last = sentenceRange(text, text.length);
    expect(text.slice(last.start, last.end)).toBe('Next!');
    expect(sentenceRange(' \n\t', 1)).toEqual({ start: 0, end: 0 });
  });

  it('respects partial and multi-sentence annotations without dropping spoken text', () => {
    const text = '今天，我很高兴。明天也一样！但是……谁知道呢？';
    const quote = '我很高兴。明天也一样！';
    const guidance = performance({ mode: 'instruct', instruction: 'Speak with restrained joy.' });
    const doc = annotated(text, quote, guidance);
    const segments = planSegments(doc);
    expect(segments.map((segment) => segment.text).join('')).toBe(text);
    expect(segments.filter((segment) => segment.performance.mode === 'instruct')).toEqual([
      expect.objectContaining({ text: quote, start: 3, end: 14, performance: guidance }),
    ]);
    expect(segments.map((segment) => segment.text).join('')).not.toContain(guidance.instruction);
    segments[0].performance.emotionVector[0] = 1;
    expect(doc.defaultPerformance.emotionVector[0]).toBe(0);
  });

  it('refuses stale ranges before producing a generation plan', () => {
    const doc = annotated('Hello there.', 'Hello');
    doc.text = 'Other there.';
    expect(() => planSegments(doc)).toThrow('director.stale_annotation');
  });
});

describe('annotation editing', () => {
  it('shifts untouched annotations after insertions and replacements', () => {
    const doc = annotated('前句。后句。', '后句。');
    const updated = reconcileText(doc, '更长的前句。后句。');
    expect(updated.removed).toBe(0);
    expect(updated.document.annotations[0]).toMatchObject({
      id: doc.annotations[0].id,
      start: 6,
      end: 9,
      quote: '后句。',
    });
    expect(doc.text).toBe('前句。后句。');
    expect(doc.annotations[0].start).toBe(3);
  });

  it('invalidates an edited annotation while retaining independent directions', () => {
    let doc = annotated('第一句。第二句。第三句。', '第一句。');
    doc = annotate(doc, 8, 12, performance({ pauseAfterMs: 500 }));
    const updated = reconcileText(doc, '第一新句。第二句。第三句。');
    expect(updated.removed).toBe(1);
    expect(updated.document.annotations).toHaveLength(1);
    expect(updated.document.annotations[0]).toMatchObject({ start: 9, end: 13, quote: '第三句。' });
  });

  it('treats insertion at the start as before and insertion at the end as after', () => {
    const doc = annotated('A. B.', 'B.');
    expect(reconcileText(doc, 'A. New B.').document.annotations[0]).toMatchObject({
      start: 7,
      end: 9,
    });
    expect(reconcileText(doc, 'A. B. End').document.annotations[0]).toMatchObject({
      start: 3,
      end: 5,
    });
    expect(reconcileText(doc, doc.text).document).toBe(doc);
  });

  it('does not attach a deleted repeated line to its identical neighbour', () => {
    const doc = annotated('等等。等等。', '等等。');
    const updated = reconcileText(doc, '等等。');
    expect(updated.removed).toBe(1);
    expect(updated.document.annotations).toEqual([]);
  });

  it('rejects overlap, empty ranges and ranges through a surrogate pair', () => {
    const doc = annotated('😀Hello!', 'Hello');
    expect(() => annotate(doc, 1, 2, performance())).toThrow('director.invalid_range');
    expect(() => annotate(doc, 2, 2, performance())).toThrow('director.invalid_range');
    expect(() => annotate(doc, 4, 8, performance())).toThrow('director.overlapping_annotation');
    expect(() => annotate(createDocument(' \n'), 0, 2, performance())).toThrow(
      'director.invalid_range',
    );
    expect(removeAnnotation(doc, doc.annotations[0].id).annotations).toEqual([]);
    expect(doc.annotations).toHaveLength(1);
  });
});

describe('project import boundary', () => {
  it('round-trips validated documents and copies nested arrays', () => {
    const doc = annotated(
      'Test.',
      'Test.',
      performance({ mode: 'emotion-vector', emotionVector: [0, 0.2, 0, 0, 0, 0, 0, 0] }),
    );
    expect(parseDocument(JSON.stringify(doc))).toEqual(doc);
    const first = createDocument();
    first.defaultPerformance.emotionVector[0] = 1;
    expect(createDocument().defaultPerformance.emotionVector[0]).toBe(0);
  });

  it.each(['{', 'null', '[]', '{"version":2}', '{"version":1,"annotations":[]}'])(
    'rejects malformed or incompatible documents: %s',
    (raw) => {
      expect(() => parseDocument(raw)).toThrow();
    },
  );

  it('rejects shifted quotes, duplicate identifiers and overlapping imported ranges', () => {
    const doc = annotated('First. Second.', 'First.');
    expect(() => parseDocument(JSON.stringify({ ...doc, text: 'Other. Second.' }))).toThrow(
      'director.stale_annotation',
    );
    expect(() =>
      parseDocument(
        JSON.stringify({ ...doc, annotations: [doc.annotations[0], doc.annotations[0]] }),
      ),
    ).toThrow('director.invalid_document');
    expect(() =>
      parseDocument(
        JSON.stringify({
          ...doc,
          annotations: [doc.annotations[0], { ...doc.annotations[0], id: 'other' }],
        }),
      ),
    ).toThrow('director.overlapping_annotation');
  });

  it('bounds document size, annotation count and direction parameters', () => {
    expect(() => createDocument('x'.repeat(MAX_TEXT_LENGTH + 1))).toThrow('director.invalid_text');
    const doc = createDocument('x');
    expect(() =>
      parseDocument(JSON.stringify({ ...doc, annotations: Array(MAX_ANNOTATIONS + 1).fill(null) })),
    ).toThrow('director.invalid_document');
    for (const patch of [
      { speed: NaN },
      { speed: Infinity },
      { speed: 0 },
      { pauseAfterMs: -1 },
      { pauseAfterMs: 10001 },
      { pauseAfterMs: 0.5 },
      { emotionAlpha: 0.7 },
      { emotionVector: [0, 1] },
      { emotionVector: Array(8) },
      { emotionVector: [0, 0, 0, 0, 0, 0, 0, NaN] },
      { instruction: 'x'.repeat(501) },
      { emotionText: 'x'.repeat(501) },
    ])
      expect(() => validatePerformance({ ...DEFAULT_PERFORMANCE, ...patch })).toThrow(
        'director.invalid_performance',
      );
  });
});
