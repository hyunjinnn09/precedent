/**
 * The words Precedent uses to say how well a decision matches an issue.
 *
 * The automatic Jira comment (src/core/issueOverlap.js) and the issue panel
 * (src/frontend/view.js) both take their wording from this one file, so they
 * can never disagree about what to call the same match:
 *
 *   strong   -> "Strong match"    (score at or above the LIKELY threshold)
 *   possible -> "Possible match"  (above the POSSIBLE threshold, below LIKELY)
 *   none     -> "No current match"
 *
 * The engine's own verdict names are `likely` and `possible`; this file maps
 * them. The thresholds live in config.js and nowhere else. Scores are never
 * shown to people, only these labels.
 *
 * Pure functions, no Forge imports, so the front end can use them too.
 */

import { LIKELY } from './config.js';

/** Label for each strength. */
const LABELS = Object.freeze({
  strong: 'Strong match',
  possible: 'Possible match',
  none: 'No current match',
});

/** Order of strength, weakest first. */
const ORDER = Object.freeze(['none', 'possible', 'strong']);

/**
 * Strength of ONE match from its score.
 * @param {number} score
 * @returns {'strong'|'possible'}
 */
export function strengthOfScore(score) {
  return score >= LIKELY ? 'strong' : 'possible';
}

/**
 * Strength for the engine's overall verdict (`none`, `possible`, `likely`).
 * Unknown values count as no match.
 * @param {string} verdict
 * @returns {'strong'|'possible'|'none'}
 */
export function strengthOfVerdict(verdict) {
  if (verdict === 'likely') return 'strong';
  if (verdict === 'possible') return 'possible';
  return 'none';
}

/**
 * The verdict word stored on alerts (`likely` or `possible`) for one match.
 * Keeps the stored vocabulary and the displayed one derived from the same rule.
 * @param {number} score
 * @returns {'likely'|'possible'}
 */
export function alertVerdictOfScore(score) {
  return strengthOfScore(score) === 'strong' ? 'likely' : 'possible';
}

/**
 * The label to show for a strength.
 * @param {'strong'|'possible'|'none'} strength
 * @returns {string}
 */
export function matchLabel(strength) {
  return LABELS[strength] ?? LABELS.none;
}

/**
 * The label to show for the engine's overall verdict.
 * @param {string} verdict
 * @returns {string}
 */
export function verdictLabel(verdict) {
  return matchLabel(strengthOfVerdict(verdict));
}

/**
 * The strongest of several strengths ('none' for an empty list).
 * @param {Array<'strong'|'possible'|'none'>} strengths
 */
export function strongestOf(strengths) {
  return strengths.reduce((best, current) => (ORDER.indexOf(current) > ORDER.indexOf(best) ? current : best), 'none');
}
