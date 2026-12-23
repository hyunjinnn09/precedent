/**
 * What the Jira issue panel shows and does (requirement R6).
 *
 * Three operations, all for ONE issue and all on behalf of the person looking
 * at it:
 *   - getIssueInsights: the decisions related to the issue and its alerts.
 *   - reaffirmAlert:    "we keep this decision": marks the alert reaffirmed.
 *   - supersedeFromIssue: replace the decision with a new one, using the same
 *     supersede logic as the Rovo action, then marks the alert superseded.
 *
 * Permissions: the issue is read WITH THE VIEWING USER'S PERMISSIONS, so Jira
 * itself refuses an issue the person cannot see. The same read guards the two
 * write operations. Storage writes then run as the app, as everywhere else.
 *
 * Output is shaped for display and deliberately has no scores: the panel shows
 * a verdict label, never a number. Matching is by shared words only.
 */

import { decisions as defaultDecisions } from './decisions.js';
import * as defaultJira from './jiraIssues.js';
import { ValidationError, repo as defaultRepo } from './repo.js';

/** Jira issue key, e.g. PLAT-123. */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** Same cap as the actions: only the words matter for scoring. */
const MAX_TEXT = 5000;

/** Most decision cards shown at once. */
const MAX_CARDS = 10;

/** HTTP statuses from Jira that mean "this person may not see this issue". */
const NO_ACCESS_STATUSES = new Set([401, 403, 404]);

/**
 * Shapes a source for display: where it points and what to call it.
 * @param {{ type: string, id: string, title: string, url: string }} source
 */
function shapeSource({ type, id, title, url }) {
  return { type, id, title, url };
}

/**
 * Shapes a presented decision (see decisions.js) for the panel, with the
 * alert for this issue attached. Scores and confidence are left out on purpose.
 *
 * @param {object} decision - Presented decision.
 * @param {object|undefined} alert - Alert for (this issue, this decision).
 */
function shapeCard(decision, alert) {
  // A decision the viewer may not see (visibility.js): no text, no sources and
  // no buttons, only the sentence that says one exists.
  if (decision.redacted) {
    return {
      decisionId: decision.decisionId,
      title: decision.title,
      status: decision.status,
      redacted: true,
      message: decision.message,
      rationale: '',
      matchedTerms: [],
      sources: [],
      inheritedSources: [],
      inheritedFrom: null,
      replacedBy: null,
      alertState: alert ? alert.state : null,
      canAct: false,
    };
  }
  return {
    decisionId: decision.decisionId,
    title: decision.title,
    status: decision.status,
    rationale: decision.rationale,
    matchedTerms: decision.matchedTerms ?? [],
    sources: decision.sources.map(shapeSource),
    inheritedSources: decision.inheritedSources.map(shapeSource),
    inheritedFrom: decision.inheritedFrom ?? null,
    replacedBy: decision.replacedBy ?? null,
    alertState: alert ? alert.state : null,
    // The buttons only make sense for an open alert on a decision that is
    // still active. (A decision superseded elsewhere cannot be acted on.)
    canAct: Boolean(alert && alert.state === 'open' && decision.status === 'active'),
  };
}

/**
 * Creates the panel logic bound to its dependencies.
 *
 * @param {object} [deps]
 * @param {typeof defaultDecisions} [deps.decisions]
 * @param {ReturnType<import('./repo.js').createRepo>} [deps.repo]
 * @param {typeof defaultJira} [deps.jira]
 */
export function createIssueInsights({ decisions = defaultDecisions, repo = defaultRepo, jira = defaultJira } = {}) {
  /**
   * Reads the issue as the viewing user. Throws a ValidationError (a message
   * the person can read) when they cannot see it.
   * @param {string} issueKey
   */
  async function readIssueAsViewer(issueKey) {
    if (!ISSUE_KEY.test(issueKey)) {
      throw new ValidationError('issueKey', `"${issueKey}" is not a Jira issue key.`);
    }
    try {
      return await jira.readIssue(issueKey, { asViewingUser: true });
    } catch (error) {
      if (NO_ACCESS_STATUSES.has(error.status)) {
        throw new ValidationError('issueKey', "You don't have access to this issue, or it no longer exists.");
      }
      throw error;
    }
  }

  /**
   * Checks that an alert exists, is open, and that its decision is still
   * active. Used by both write operations, so a stale panel gets a clear
   * message instead of a silent change.
   */
  async function requireActionableAlert(issueKey, decisionId) {
    const alert = await repo.getAlert(issueKey, decisionId);
    if (!alert) throw new ValidationError('decisionId', 'There is no alert for this decision on this issue.');
    if (alert.state !== 'open') {
      throw new ValidationError('decisionId', `This alert is already ${alert.state}. Reload the panel to see the current state.`);
    }
    const decision = await repo.getDecision(decisionId);
    // Nobody reaffirms or replaces (or learns the title of) a decision they
    // cannot see. A missing decision is reported by the check below.
    if (decision) await decisions.assertCanAccess(decision);
    if (!decision || decision.status !== 'active') {
      throw new ValidationError(
        'decisionId',
        `This decision is ${decision ? decision.status : 'no longer available'}, so it cannot be changed here. Reload the panel.`,
      );
    }
    return { alert, decision };
  }

  /**
   * The related decisions and alerts for one issue.
   *
   * @param {object} params
   * @param {string} params.issueKey
   * @returns {Promise<{ issueKey: string, verdict: 'none'|'possible'|'likely',
   *   decisions: object[], openAlerts: number }>}
   */
  async function getIssueInsights({ issueKey }) {
    const issue = await readIssueAsViewer(issueKey);
    const text = [issue.summary, issue.description].filter(Boolean).join('\n\n').slice(0, MAX_TEXT);

    const alerts = await repo.listAlerts({ issueKey });
    const alertByDecision = new Map(alerts.map((alert) => [alert.decisionId, alert]));

    const { verdict, matches, extras } = await decisions.relatedTo({
      text,
      projectKey: issue.projectKey,
      includeIds: alerts.map((alert) => alert.decisionId),
    });

    const cards = [...matches, ...extras].map((decision) => shapeCard(decision, alertByDecision.get(decision.decisionId)));
    // Cards that need a decision first; otherwise keep best-match-first order.
    cards.sort((a, b) => Number(b.canAct) - Number(a.canAct));

    return {
      issueKey,
      verdict,
      decisions: cards.slice(0, MAX_CARDS),
      openAlerts: cards.filter((card) => card.canAct).length,
    };
  }

  /**
   * "We keep this decision": marks the alert for this issue as reaffirmed.
   * @param {object} params
   * @param {string} params.issueKey
   * @param {string} params.decisionId
   */
  async function reaffirmAlert({ issueKey, decisionId }) {
    await readIssueAsViewer(issueKey);
    const { decision } = await requireActionableAlert(issueKey, decisionId);
    await repo.updateAlert(issueKey, decisionId, { state: 'reaffirmed' });
    return { ok: true, message: `Reaffirmed "${decision.title}". It stays active.` };
  }

  /**
   * Replaces the decision with a new one, from this issue. Uses the same
   * supersede logic as the Rovo action (decisions.supersedeDecision).
   *
   * The reason is required and is saved with the old decision. The new
   * decision's rationale is the `rationale` given, or the reason when it is
   * empty, because every decision needs a rationale.
   * This issue becomes the new decision's source.
   *
   * @param {object} params
   * @param {string} params.issueKey
   * @param {string} params.decisionId - The decision being replaced.
   * @param {string} params.title - New decision title.
   * @param {string} params.decision - New decision text.
   * @param {string} [params.rationale] - Why the new decision is right. Optional.
   * @param {string} params.reason - Why the old one is replaced. Required.
   * @param {object} context
   * @param {string} context.accountId - The signed-in user.
   */
  async function supersedeFromIssue({ issueKey, decisionId, title, decision, rationale, reason }, { accountId }) {
    await readIssueAsViewer(issueKey);
    await requireActionableAlert(issueKey, decisionId);

    const { newRecord, oldRecord } = await decisions.supersedeDecision(
      {
        decisionId,
        reason,
        replacement: {
          title,
          decision,
          rationale: rationale && rationale.trim() ? rationale : reason,
          sources: [{ type: 'jira-issue', id: issueKey, title: issueKey }],
        },
        // This issue was read as the viewing user at the top of this call
        // (readIssueAsViewer), so it is already confirmed: no second check.
        verifiedSources: [{ type: 'jira-issue', id: issueKey.toUpperCase() }],
      },
      { accountId },
    );

    try {
      await repo.updateAlert(issueKey, decisionId, { state: 'superseded' });
    } catch (error) {
      // The decision is already replaced; a stale alert state is cosmetic
      // (the panel never offers buttons for a decision that is not active).
      console.error(`[issue-panel] ${issueKey}: superseded ${decisionId} but could not update its alert: ${error.message}`);
    }

    return {
      ok: true,
      message: `Replaced "${oldRecord.title}" with "${newRecord.title}".`,
      newDecisionId: newRecord.decisionId,
    };
  }

  return { getIssueInsights, reaffirmAlert, supersedeFromIssue };
}

/** Panel logic bound to real Forge storage and Jira. */
export const issueInsights = createIssueInsights();
