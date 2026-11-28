import assert from 'node:assert/strict';
import test from 'node:test';
import { buildIntelligentReadingQueue } from './readingQueue';
import {
  detectChaptersFromPages,
  extractPageStructure,
  markHeadersAndFooters,
} from './textExtraction';
import { SpeechPreprocessor } from './tts/speechPreprocessor';
import type { RawTextSpan } from '../types';

function makeSpan(
  text: string,
  x: number,
  y: number,
  width: number,
  fontSize = 12,
  height = 14
): RawTextSpan {
  return { text, x, y, width, height, fontSize };
}

test('preserves mixed full-width title/abstract + 2-column reading order + table & footnote classification without altering original text', () => {
  const W = 612;
  const H = 792;
  const spans: RawTextSpan[] = [
    makeSpan('Journal of Neural Audio Systems', 180, 30, 220, 9, 11),
    makeSpan('Neural Speech Processing for Scientific Papers', 90, 95, 420, 18, 22),
    makeSpan('Abstract', 60, 145, 70, 13, 15),
    makeSpan(
      'This paper studies attention models (O(n^2) to O(n)) across large benchmarks.',
      60,
      170,
      480,
      11,
      13
    ),
    makeSpan('benchmark suite.', 60, 190, 95, 11, 13),

    // Left column (starts at y=240 alongside right column)
    makeSpan('1. Introduction', 60, 240, 130, 13, 15),
    makeSpan('Smith et al. showed convergence holds.', 60, 265, 210, 11, 13),
    makeSpan('Results appear in Sec. 2.1.', 60, 285, 180, 11, 13),
    makeSpan('More left column explanation follows.', 60, 315, 200, 11, 13),
    makeSpan('Even more left column text.', 60, 335, 175, 11, 13),

    // Right column
    makeSpan('2. Methodology', 340, 240, 120, 13, 15),
    makeSpan('We optimize loss α + β ≤ γ.', 340, 265, 190, 11, 13),
    makeSpan('Measurements use i.i.d. sampling.', 340, 285, 205, 11, 13),
    makeSpan('More right column derivation.', 340, 315, 195, 11, 13),
    makeSpan('Closing right column statement.', 340, 335, 200, 11, 13),

    // Full-width coordinate table
    makeSpan('Model', 90, 420, 60, 11, 13),
    makeSpan('Accuracy', 260, 420, 65, 11, 13),
    makeSpan('Speed', 430, 420, 50, 11, 13),
    makeSpan('Piper', 90, 445, 50, 11, 13),
    makeSpan('98.4%', 260, 445, 45, 11, 13),
    makeSpan('12ms', 430, 445, 42, 11, 13),

    // Bottom smaller-font footnote
    makeSpan('1 Code is available in the supplementary appendix.', 60, 660, 300, 8.5, 10),
    makeSpan('- 1 -', 295, 748, 30, 9, 11),
  ];

  const page1 = extractPageStructure(1, spans, W, H);
  const page2 = extractPageStructure(
    2,
    [
      makeSpan('Journal of Neural Audio Systems', 180, 30, 220, 9, 11),
      makeSpan('2.1 Continuation', 60, 120, 130, 13, 15),
      makeSpan('Continued body prose on page two.', 60, 150, 260, 11, 13),
      makeSpan('- 2 -', 295, 748, 30, 9, 11),
    ],
    W,
    H
  );

  markHeadersAndFooters([page1, page2]);
  const chapters = detectChaptersFromPages([page1, page2]);

  assert.ok(chapters.some((c) => c.title === '1. Introduction' && c.level === 0));
  assert.ok(chapters.some((c) => c.title === '2.1 Continuation' && c.level === 1));

  const defaultBuild = buildIntelligentReadingQueue([page1, page2], chapters);
  const spokenTexts = defaultBuild.queue.map((q) => q.text);

  const titleIdx = spokenTexts.findIndex((t) => t.includes('Neural Speech Processing'));
  const tailIdx = spokenTexts.findIndex((t) => t.includes('benchmark suite'));
  const leftIdx = spokenTexts.findIndex((t) => t.includes('Smith et al.'));
  const rightIdx = spokenTexts.findIndex((t) => t.includes('2. Methodology'));
  const tableIdx = spokenTexts.findIndex((t) => t.includes('Piper'));
  assert.ok(titleIdx >= 0);
  assert.ok(tailIdx > titleIdx);
  assert.ok(leftIdx > tailIdx);
  assert.ok(rightIdx > leftIdx);
  assert.ok(tableIdx > rightIdx);

  // Original text preserved intact everywhere
  assert.ok(page1.rawText.includes('- 1 -'));
  assert.ok(page1.rawText.includes('Journal of Neural Audio Systems'));
  assert.ok(page1.rawText.includes('1 Code is available'));

  assert.ok(defaultBuild.decisions.some((d) => d.action === 'skipped' && d.contentKind === 'header_footer'));
  assert.ok(defaultBuild.decisions.some((d) => d.action === 'skipped' && d.contentKind === 'footnote'));
  const tableDecision = defaultBuild.decisions.find(
    (d) => d.contentKind === 'table' && d.originalText.includes('Piper')
  );
  assert.ok(tableDecision?.spokenText?.includes('Model: Piper'));
  assert.ok(tableDecision?.spokenText?.includes('Accuracy: 98.4%'));

  const allEnabled = buildIntelligentReadingQueue([page1, page2], chapters, {
    includeFootnotes: true,
    includeHeadersFooters: true,
  });
  assert.ok(allEnabled.queue.some((q) => q.text.includes('1 Code is available')));
  assert.ok(allEnabled.queue.some((q) => q.text.includes('Journal of Neural Audio Systems')));
});

test('SpeechPreprocessor handles academic math symbols & scholarly abbreviations while preserving original char map', () => {
  const prep = new SpeechPreprocessor();
  const res = prep.process(
    'See Sec. 3.2 (Smith et al., cf. Eq. (4)): O(n log n) with ∑ x_i ≤ α^T.'
  );
  assert.equal(
    res.originalText,
    'See Sec. 3.2 (Smith et al., cf. Eq. (4)): O(n log n) with ∑ x_i ≤ α^T.'
  );
  assert.ok(res.spokenText.includes('Section 3.2'));
  assert.ok(res.spokenText.includes('compare Equation 4'));
  assert.ok(res.spokenText.includes('big O of n log n'));
  assert.ok(res.spokenText.includes('sum x sub i is less than or equal to alpha transpose'));
  assert.ok(res.appliedRules.includes('mathExpressions'));
  assert.ok(res.appliedRules.includes('abbreviations'));

  const secIdx = res.spokenText.indexOf('Section');
  const origRange = prep.mapBackToOriginal(res, secIdx, 'Section'.length);
  assert.ok(res.originalText.slice(origRange.start, origRange.end).includes('Sec.'));
});
