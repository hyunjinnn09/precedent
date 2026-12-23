/**
 * Resolver for the Jira issue panel (manifest `jira:issueContext`).
 *
 * The panel (UI Kit, runs in the browser) cannot touch storage, so it calls
 * these functions through `invoke()` from @forge/bridge. Each call receives
 * `{ payload, context }`: `payload` is whatever the panel sent (untrusted), and
 * `context.accountId` is the signed-in user (trusted, set by Forge).
 *
 * Every function returns a plain object and NEVER throws: failures come back
 * as `{ error, field? }` with a message the panel can show.
 */

import Resolver from '@forge/resolver';
import { issueInsights } from '../core/issueInsights.js';
import { LIMITS, accountIdFrom, asText, optionalText, requiredText } from '../actions/inputs.js';
import { ValidationError } from '../core/repo.js';
import { safeAction } from '../actions/safe.js';

/** Jira issue key, e.g. PLAT-123. */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/**
 * Reads and checks the issue key the panel sent.
 * @param {Record<string, unknown>} payload
 */
function issueKeyFrom(payload) {
  const issueKey = asText(payload.issueKey).toUpperCase();
  if (!ISSUE_KEY.test(issueKey)) throw new ValidationError('issueKey', 'The panel did not send a valid issue key.');
  return issueKey;
}

/** Related decisions and alerts for the issue. */
export const getIssueInsights = safeAction('getIssueInsights', async (payload) =>
  issueInsights.getIssueInsights({ issueKey: issueKeyFrom(payload) }),
);

/** "We keep this decision": marks the issue's alert as reaffirmed. */
export const reaffirmAlert = safeAction('reaffirmAlert', async (payload, context) => {
  accountIdFrom(context); // must be a signed-in user
  return issueInsights.reaffirmAlert({
    issueKey: issueKeyFrom(payload),
    decisionId: requiredText(payload, 'decisionId', 100),
  });
});

/** Replaces the decision with a new one. The reason is required. */
export const supersedeFromIssue = safeAction('supersedeFromIssue', async (payload, context) => {
  const accountId = accountIdFrom(context);
  return issueInsights.supersedeFromIssue(
    {
      issueKey: issueKeyFrom(payload),
      decisionId: requiredText(payload, 'decisionId', 100),
      title: requiredText(payload, 'title', LIMITS.title),
      decision: requiredText(payload, 'decision', LIMITS.text),
      reason: requiredText(payload, 'reason', LIMITS.text),
      rationale: optionalText(payload, 'rationale', LIMITS.text),
    },
    { accountId },
  );
});

const resolver = new Resolver();
resolver.define('getIssueInsights', ({ payload, context }) => getIssueInsights(payload, context));
resolver.define('reaffirmAlert', ({ payload, context }) => reaffirmAlert(payload, context));
resolver.define('supersedeFromIssue', ({ payload, context }) => supersedeFromIssue(payload, context));

/** Entry point named in manifest.yml (function `issue-resolver`). */
export const handler = resolver.getDefinitions();
