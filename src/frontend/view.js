import { verdictLabel } from '../core/vocabulary.js';

/**
 * Display rules for the issue panel, kept apart from the UI components so they
 * can be unit-tested and so labels and colours stay consistent in one place.
 *
 * Colour rules (the same everywhere in Precedent):
 *   decision status:  green = active, grey = superseded, red = reversed
 *   overlap verdict:  blue = possible, amber = likely, grey = none
 *   alert state:      amber = open, blue = reaffirmed, grey = anything resolved
 * Red is used ONLY for "reversed", so it keeps its meaning.
 *
 * `appearance` values are the UI Kit Lozenge appearances.
 */

/**
 * Colour of the verdict lozenge. The WORDS come from src/core/vocabulary.js,
 * the same file the automatic Jira comment uses, so the two always agree.
 */
const VERDICT_APPEARANCES = {
  none: 'neutral',
  possible: 'information',
  likely: 'warning',
};

/** Decision status lozenge. */
const STATUSES = {
  active: { label: 'Active', appearance: 'success' },
  superseded: { label: 'Superseded', appearance: 'neutral' },
  reversed: { label: 'Reversed', appearance: 'danger' },
  // Not a real status: the stand-in for a decision whose source the viewer
  // cannot open (see src/core/visibility.js). Grey, never red.
  restricted: { label: 'Restricted', appearance: 'neutral' },
};

/** Alert state lozenge, for the alert on this issue. */
const ALERT_STATES = {
  open: { label: 'Alert open', appearance: 'warning' },
  reaffirmed: { label: 'Alert reaffirmed', appearance: 'information' },
  superseded: { label: 'Alert resolved: replaced', appearance: 'neutral' },
  dismissed: { label: 'Alert dismissed', appearance: 'neutral' },
  // An alert still stored as open whose decision has since been replaced,
  // reversed or deleted: nothing is left to reaffirm.
  resolved: { label: 'Resolved: decision changed', appearance: 'neutral' },
};

/** Looks up an entry, falling back to a neutral label for unknown values. */
function lookup(table, key, fallbackLabel) {
  return table[key] ?? { label: fallbackLabel ?? String(key), appearance: 'neutral' };
}

export const verdictInfo = (verdict) => ({
  label: verdictLabel(verdict),
  appearance: VERDICT_APPEARANCES[verdict] ?? VERDICT_APPEARANCES.none,
});
export const statusInfo = (status) => lookup(STATUSES, status);
export const alertInfo = (state) => lookup(ALERT_STATES, state);

/**
 * "2026-05-04" from an ISO timestamp. The date part is shown as stored, so it
 * never shifts with the viewer's time zone. Empty input gives a dash.
 * @param {string} iso
 */
export function isoDate(iso) {
  return typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : '–';
}

/**
 * What the table's Source column shows for a decision: the first source (its
 * own, else an inherited one), as a link when it has a URL, plus how many more
 * there are. Returns null when there is none.
 *
 * @param {{ sources?: object[], inheritedSources?: object[] }} row
 * @returns {{ title: string, url: string, more: number } | null}
 */
export function sourceSummary(row) {
  const all = (row.sources?.length ? row.sources : row.inheritedSources) ?? [];
  if (all.length === 0) return null;
  return { title: all[0].title, url: all[0].url || '', more: all.length - 1 };
}

/** "1 decision" / "3 decisions". */
export const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * One sentence under the verdict. It describes a WORD match and never claims
 * that the issue contradicts a decision.
 *
 * @param {'none'|'possible'|'likely'} verdict
 * @param {number} count - Decisions related to the issue.
 * @param {number} openAlerts - Decisions that still need a response.
 */
export function verdictSummary(verdict, count, openAlerts) {
  if (verdict === 'none') {
    return count === 0
      ? 'No recorded decision matches the wording of this issue.'
      : `Earlier decisions were flagged on this issue, but none match its wording now.`;
  }
  const strength = verdict === 'likely' ? 'many' : 'some';
  const base = `This issue shares ${strength} words with ${plural(count, 'recorded decision')}.`;
  return openAlerts > 0 ? `${base} Reaffirm or supersede ${openAlerts === 1 ? 'it' : 'them'} below.` : base;
}

/**
 * Cuts long text to `max` characters on a word boundary, adding an ellipsis.
 * The panel is a narrow sidebar, so rationales are shown shortened.
 *
 * @param {string} value
 * @param {number} [max]
 */
export function truncate(value, max = 240) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}
