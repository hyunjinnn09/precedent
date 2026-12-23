/**
 * Pure helpers for the Decision Ledger page (requirement R7): searching and
 * filtering decisions, the numbers in the summary strip, and the functions
 * that update the page's list in memory after an action.
 *
 * Why update in memory? Storage lists are eventually consistent: a record
 * written a moment ago may be missing from the next list read. So after
 * "Load demo data", "Delete" or "Supersede", the server sends back exactly
 * what it created, changed or removed, and the page applies that to the list
 * it already has, instead of asking for the whole list again.
 *
 * No Forge imports, so the same code runs in the page and in unit tests.
 *
 * A "decision row" is the shape produced by decisions.js (presented decision).
 * An "alert row" is built in ledger.js: { issueKey, issueUrl, decisionId,
 * state, match, createdAt }. Its decision is found in the decision list by id.
 */

/** Options of the status filter, in display order. */
export const STATUS_FILTERS = Object.freeze([
  { label: 'All statuses', value: 'all' },
  { label: 'Active', value: 'active' },
  { label: 'Superseded', value: 'superseded' },
  { label: 'Reversed', value: 'reversed' },
]);

/** Newest decision first, with the id as a tie-break so the order is stable. */
function newestFirst(a, b) {
  if (a.decidedAt !== b.decidedAt) return a.decidedAt < b.decidedAt ? 1 : -1;
  return a.decisionId < b.decisionId ? -1 : a.decisionId > b.decisionId ? 1 : 0;
}

/** Lower-case text that a search should look through for one decision. */
function searchableText(row) {
  return [
    row.title,
    row.decision,
    row.rationale,
    row.projectKey,
    ...(row.tags ?? []),
    ...(row.alternatives ?? []).map((alternative) => alternative.option),
    ...(row.sources ?? []).map((source) => source.title),
  ]
    .filter((part) => typeof part === 'string')
    .join('\n')
    .toLowerCase();
}

/**
 * Filters decisions by status and by a text search.
 *
 * The search is a plain word match, not the overlap engine: every word typed
 * must appear somewhere in the title, decision, rationale, tags, project,
 * rejected options or source names (case does not matter).
 *
 * @param {object[]} rows - Decision rows.
 * @param {{ status?: string, query?: string }} [filters]
 * @returns {object[]} A new array; the input is not changed.
 */
export function filterDecisions(rows, { status = 'all', query = '' } = {}) {
  const words = String(query ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return rows.filter((row) => {
    if (status !== 'all' && row.status !== status) return false;
    if (words.length === 0) return true;
    const haystack = searchableText(row);
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * The state of an alert as people should see it. An alert stored as `open`
 * is no longer open once its decision has been replaced, reversed or deleted
 * (the decision cannot be reaffirmed any more), so it is shown as `resolved`.
 *
 * The decision's status is passed in, taken from the decision list, so there
 * is one source of truth for it.
 *
 * @param {{ state: string }} alert
 * @param {string} decisionStatus - 'active', 'superseded', 'reversed', or
 *   anything else (such as 'deleted') when the decision no longer exists.
 * @returns {string} open, reaffirmed, superseded, dismissed or resolved.
 */
export function effectiveAlertState(alert, decisionStatus) {
  if (alert.state === 'open' && decisionStatus !== 'active') return 'resolved';
  return alert.state;
}
/**
 * The numbers in the summary strip.
 *
 * @param {object[]} decisions - Decision rows.
 * @param {object[]} alerts - Alert rows.
 * @returns {{ active: number, superseded: number, reversed: number, restricted: number,
 *   openAlerts: number, total: number, demo: number }}
 *
 * Restricted decisions (the viewer cannot open their sources) are counted ONLY
 * under `restricted`: their real status is not sent, so they are not added to
 * active, superseded or reversed, and their alerts are not counted as open.
 * `total` is every row in the table, restricted rows included, so the
 * "Decisions (N)" label matches the rows the person can scroll through.
 */
export function summarize(decisions, alerts) {
  const count = (status) => decisions.filter((row) => row.status === status).length;
  const statusById = new Map(decisions.map((row) => [row.decisionId, row.status]));
  return {
    active: count('active'),
    superseded: count('superseded'),
    reversed: count('reversed'),
    restricted: count('restricted'),
    openAlerts: alerts.filter((alert) => effectiveAlertState(alert, statusById.get(alert.decisionId) ?? 'deleted') === 'open').length,
    total: decisions.length,
    demo: decisions.filter((row) => row.isDemo).length,
  };
}

/**
 * Adds or replaces decisions in a list, newest first.
 * @param {object[]} rows - Current list.
 * @param {object[]} incoming - Rows to add or replace (matched by decisionId).
 */
export function mergeDecisions(rows, incoming) {
  const byId = new Map(rows.map((row) => [row.decisionId, row]));
  for (const row of incoming) byId.set(row.decisionId, row);
  return [...byId.values()].sort(newestFirst);
}

/**
 * Removes decisions from a list.
 * @param {object[]} rows
 * @param {string[]} ids - decisionIds to remove.
 */
export function removeDecisions(rows, ids) {
  const gone = new Set(ids);
  return rows.filter((row) => !gone.has(row.decisionId));
}

/**
 * Removes the alerts that belong to the given decisions.
 * @param {object[]} alerts
 * @param {string[]} ids - decisionIds whose alerts are removed.
 */
export function removeAlertsForDecisions(alerts, ids) {
  const gone = new Set(ids);
  return alerts.filter((alert) => !gone.has(alert.decisionId));
}

/**
 * The alerts that belong to one decision, newest first.
 * @param {object[]} alerts
 * @param {string} decisionId
 */
export function alertsForDecision(alerts, decisionId) {
  return alerts
    .filter((alert) => alert.decisionId === decisionId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}
