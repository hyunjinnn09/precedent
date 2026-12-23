/**
 * What the Decision Ledger page does (requirements R7 and R8).
 *
 *   getLedger        every decision and every alert, for the tables
 *   loadDemoData     create the sample decisions (safe to click twice)
 *   removeDemoData   delete the sample decisions and their alerts
 *   deleteDecision   delete one decision and its alerts
 *   supersede        replace a decision, using the shared supersede logic
 *
 * Every write returns exactly what it created, changed or removed, so the page
 * can update its list without another read. A list read right after a write
 * can miss the new record (storage lists are eventually consistent); reading a
 * single record by id and writing or deleting by id are always up to date, so
 * this file uses those wherever correctness matters.
 *
 * Visibility (requirement R11.1): the page is open to everyone who can use Jira,
 * but a decision is only shown in full to a person who can open all its sources
 * (see visibility.js). Hidden decisions appear as text-free "restricted" rows,
 * their alerts are left out (an alert names an issue and a decision), and nobody
 * can delete or replace a decision they cannot see.
 */

import { decisions as defaultDecisions } from './decisions.js';
import { graphSync as defaultGraphSync } from './graphSync.js';
import { NotFoundError, repo as defaultRepo } from './repo.js';
import { DEMO_DECISIONS, DEMO_IDS, DEMO_ID_SET } from './seed.js';
import { matchLabel, strengthOfVerdict } from './vocabulary.js';

/** "1 decision" / "3 decisions". */
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * Marks a decision row as demo data only when it IS the seeded decision. A row
 * that carries the flag but has no seed id (made by an older version of the app)
 * is the user's own work, so it is shown, counted and treated as a normal decision.
 *
 * @param {object} row - Presented decision.
 */
function shapeRow(row) {
  return { ...row, isDemo: row.isDemo === true && DEMO_ID_SET.has(row.decisionId) };
}

/**
 * Shapes an alert for the Alerts tab. The score is never sent: only the match
 * label from vocabulary.js, the same words the Jira comment uses. The page finds
 * the alert's decision (title, status) in the decision list by decisionId.
 *
 * @param {object} alert - Stored alert.
 * @param {string} siteUrl - '' when unknown (then there is no issue link).
 */
function shapeAlert(alert, siteUrl) {
  return {
    issueKey: alert.issueKey,
    issueUrl: siteUrl ? `${siteUrl}/browse/${encodeURIComponent(alert.issueKey)}` : '',
    decisionId: alert.decisionId,
    state: alert.state,
    match: matchLabel(strengthOfVerdict(alert.verdict)),
    createdAt: alert.createdAt,
  };
}

/**
 * Creates the ledger operations bound to their dependencies.
 *
 * @param {object} [deps]
 * @param {typeof defaultDecisions} [deps.decisions]
 * @param {ReturnType<import('./repo.js').createRepo>} [deps.repo]
 */
export function createLedger({ decisions = defaultDecisions, repo = defaultRepo, graphSync = defaultGraphSync } = {}) {
  /** All alerts that belong to the given decisions. */
  async function alertsOf(decisionIds) {
    const wanted = new Set(decisionIds);
    return (await repo.listAlerts()).filter((alert) => wanted.has(alert.decisionId));
  }

  /**
   * Deletes the alerts of some decisions. Returns how many were deleted.
   * Alerts go first: if this fails half way, the decision still exists and the
   * action can simply be repeated. The other order could leave alerts that
   * point at a decision that is gone.
   */
  async function deleteAlertsOf(decisionIds) {
    const alerts = await alertsOf(decisionIds);
    for (const alert of alerts) await repo.deleteAlert(alert.issueKey, alert.decisionId);
    return alerts.length;
  }

  /**
   * All decisions and alerts, shaped for display.
   * @returns {Promise<{ decisions: object[], alerts: object[] }>}
   */
  async function getLedger() {
    const [{ decisions: rows, siteUrl }, alerts] = await Promise.all([decisions.listAll(), repo.listAlerts()]);
    // Alerts of a restricted decision are not sent: they would name the issue
    // and the decision it matched. The restricted row itself is still listed.
    const restricted = new Set(rows.filter((row) => row.redacted).map((row) => row.decisionId));
    return {
      decisions: rows.map(shapeRow),
      alerts: alerts.filter((alert) => !restricted.has(alert.decisionId)).map((alert) => shapeAlert(alert, siteUrl)),
    };
  }

  /**
   * Creates the demo decisions (requirement R8.1). Safe to run twice: each
   * demo decision has a fixed id and an existing one is left as it is.
   *
   * @param {object} context
   * @param {string} context.accountId - Owner of the new decisions.
   * @returns {Promise<{ created: number, existing: number, decisions: object[], message: string }>}
   *   `decisions` holds ALL demo decisions (new and already there), so the
   *   page can show them without reading the list again.
   */
  async function loadDemoData({ accountId }) {
    const results = await Promise.all(
      DEMO_DECISIONS.map((seed) => repo.createDecisionWithId(seed.id, seed.input, { ownerAccountId: accountId })),
    );
    const created = results.filter((result) => result.created).length;
    const existing = results.length - created;
    // Best effort (Task 10a): copy the demo decisions to Teamwork Graph when a
    // connection exists. It never throws, so the demo data loads regardless.
    await graphSync.upsert(results.map((result) => result.decision));
    const rows = (await decisions.presentRecords(results.map((result) => result.decision))).map(shapeRow);

    let message;
    if (created === 0) message = `Demo data was already loaded (${plural(existing, 'decision')}). Nothing was added.`;
    else if (existing === 0) message = `Loaded ${plural(created, 'demo decision')}.`;
    else message = `Added ${plural(created, 'demo decision')}. ${existing} ${existing === 1 ? 'was' : 'were'} already there.`;
    return { created, existing, decisions: rows, message };
  }

  /**
   * Deletes the demo decisions and their alerts (requirement R8.2).
   *
   * Demo data is exactly the decisions this app seeded: the ids in seed.js,
   * and only while they are still flagged `isDemo`. Each one is looked up BY
   * ID, so the result does not depend on a list read (which can miss records
   * created a moment ago). Nothing else is ever deleted:
   *   - a decision somebody made by replacing a demo decision is their own work
   *     and stays (it is never flagged as demo, and has no seed id);
   *   - a decision flagged by an older version of the app, but not seeded, stays.
   *
   * @returns {Promise<{ removedIds: string[], removedAlerts: number, message: string }>}
   */
  async function removeDemoData() {
    const found = await Promise.all(DEMO_IDS.map((id) => repo.getDecision(id)));
    const ids = found.filter((decision) => decision && decision.isDemo).map((decision) => decision.id);

    if (ids.length === 0) return { removedIds: [], removedAlerts: 0, message: 'There is no demo data to remove.' };

    const removedAlerts = await deleteAlertsOf(ids);
    for (const id of ids) await repo.deleteDecision(id);
    // Best effort: take the same decisions out of Teamwork Graph. Never throws.
    await graphSync.remove(found.filter((decision) => decision && decision.isDemo));

    return {
      removedIds: ids,
      removedAlerts,
      message: `Removed ${plural(ids.length, 'demo decision')} and ${plural(removedAlerts, 'alert')}.`,
    };
  }
  /**
   * Deletes one decision and every alert that points at it.
   *
   * Other decisions that were replaced by this one are not changed; the page
   * shows them as "replaced by a deleted decision".
   *
   * @param {object} params
   * @param {string} params.decisionId
   * @returns {Promise<{ deletedId: string, removedAlerts: number, message: string }>}
   */
  async function deleteDecision({ decisionId }) {
    const decision = await repo.getDecision(decisionId);
    if (!decision) throw new NotFoundError('decision', decisionId);
    // Nobody deletes (or learns the title of) a decision they cannot see.
    await decisions.assertCanAccess(decision);

    const removedAlerts = await deleteAlertsOf([decisionId]);
    await repo.deleteDecision(decisionId);
    // Best effort: remove it from Teamwork Graph as well. Never throws.
    await graphSync.remove([decision]);

    return {
      deletedId: decisionId,
      removedAlerts,
      message: `Deleted "${decision.title}" and ${plural(removedAlerts, 'alert')}.`,
    };
  }

  /**
   * Replaces a decision with a new one, using the same supersede logic as the
   * Rovo action and the issue panel. The old decision is kept and marked
   * superseded. With no sources given, the new decision keeps the old
   * decision's sources as "inherited".
   *
   * @param {object} params
   * @param {string} params.decisionId - The decision being replaced.
   * @param {string} params.title
   * @param {string} params.decision
   * @param {string} [params.rationale] - Optional; the reason is used when empty.
   * @param {string} params.reason - Required.
   * @param {object} context
   * @param {string} context.accountId
   * @returns {Promise<{ oldRow: object, newRow: object, message: string }>}
   */
  async function supersede({ decisionId, title, decision, rationale, reason }, { accountId }) {
    const { newRecord, oldRecord } = await decisions.supersedeDecision(
      {
        decisionId,
        reason,
        replacement: { title, decision, rationale: rationale && rationale.trim() ? rationale : reason },
      },
      { accountId },
    );
    return {
      oldRow: shapeRow(oldRecord),
      newRow: shapeRow(newRecord),
      message: `Replaced "${oldRecord.title}" with "${newRecord.title}".`,
    };
  }

  return { getLedger, loadDemoData, removeDemoData, deleteDecision, supersede };
}

/** Ledger operations bound to real Forge storage. */
export const ledger = createLedger();
