/**
 * Tests for src/core/vocabulary.js: the one place that decides what a match is
 * called. Run with: npm test
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HIGH_CONFIDENCE, LIKELY, POSSIBLE } from '../src/core/config.js';
import {
  alertVerdictOfScore,
  matchLabel,
  strengthOfScore,
  strengthOfVerdict,
  strongestOf,
  verdictLabel,
} from '../src/core/vocabulary.js';
import { verdictInfo } from '../src/frontend/view.js';

const source = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

describe('strength and labels', () => {
  it('calls a score at or above LIKELY strong, and anything weaker possible', () => {
    expect(strengthOfScore(LIKELY)).toBe('strong');
    expect(strengthOfScore(LIKELY + 0.2)).toBe('strong');
    expect(strengthOfScore(LIKELY - 0.001)).toBe('possible');
    expect(strengthOfScore(POSSIBLE)).toBe('possible');
  });

  it('reproduces the ITO-9642 case: a "medium confidence" score is a STRONG match', () => {
    // The old comment said "Possible overlap (confidence: medium)" for scores
    // in this band, while the engine (and the panel) said "likely".
    const mediumScore = (LIKELY + HIGH_CONFIDENCE) / 2;
    expect(strengthOfScore(mediumScore)).toBe('strong');
    expect(alertVerdictOfScore(mediumScore)).toBe('likely');
  });

  it('maps the engine verdicts to the same strengths and labels', () => {
    expect(strengthOfVerdict('likely')).toBe('strong');
    expect(strengthOfVerdict('possible')).toBe('possible');
    expect(strengthOfVerdict('none')).toBe('none');
    expect(strengthOfVerdict('anything else')).toBe('none');

    expect(verdictLabel('likely')).toBe('Strong match');
    expect(verdictLabel('possible')).toBe('Possible match');
    expect(verdictLabel('none')).toBe('No current match');
    for (const verdict of ['likely', 'possible', 'none']) {
      expect(verdictLabel(verdict)).toBe(matchLabel(strengthOfVerdict(verdict)));
    }
  });

  it('stores the alert verdict from the same rule that picks the label', () => {
    for (const score of [POSSIBLE, 0.25, LIKELY - 0.01, LIKELY, 0.45, 0.9]) {
      expect(strengthOfVerdict(alertVerdictOfScore(score))).toBe(strengthOfScore(score));
    }
  });

  it('finds the strongest of several strengths', () => {
    expect(strongestOf([])).toBe('none');
    expect(strongestOf(['possible', 'possible'])).toBe('possible');
    expect(strongestOf(['possible', 'strong', 'possible'])).toBe('strong');
    expect(strongestOf(['none', 'possible'])).toBe('possible');
  });

  it('falls back to "No current match" for an unknown strength', () => {
    expect(matchLabel('mystery')).toBe('No current match');
    expect(matchLabel(undefined)).toBe('No current match');
  });
});

describe('one source of truth', () => {
  it('gives the panel exactly the labels of the vocabulary', () => {
    for (const verdict of ['likely', 'possible', 'none']) {
      expect(verdictInfo(verdict).label).toBe(verdictLabel(verdict));
    }
  });

  it('keeps the label words out of the comment builder and the panel helpers', () => {
    // If someone types a label into either file again, the two could drift
    // apart. The words must live in vocabulary.js only.
    const words = ['Strong match', 'Possible match', 'No current match', 'Possible overlap', 'Likely overlap'];
    for (const file of ['../src/core/issueOverlap.js', '../src/frontend/view.js', '../src/frontend/PrecedentPanel.jsx']) {
      const text = source(file);
      for (const word of words) {
        // Comments may mention the words; code (quotes or template text) may not.
        const inCode = text
          .split('\n')
          .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//') && !line.trim().startsWith('/*'))
          .some((line) => line.includes(word));
        expect(inCode, `${word} found in code of ${file}`).toBe(false);
      }
    }
    expect(source('../src/core/vocabulary.js')).toContain('Strong match');
  });
});
