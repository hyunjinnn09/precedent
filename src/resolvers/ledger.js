/**
 * Resolver for the Decision Ledger page (manifest `jira:globalPage`).
 *
 * The page (UI Kit, runs in the browser) calls these functions through
 * `invoke()` from @forge/bridge. Each receives `{ payload, context }`:
 * `payload` is whatever the page sent (untrusted), `context.accountId` is the
 * signed-in user (trusted, set by Forge).
 *
 * Every function returns a plain object and NEVER throws: a failure comes back
 * as `{ error, field? }` with a message the page can show.
 */

import Resolver from '@forge/resolver';
import { LIMITS, accountIdFrom, optionalText, requiredText } from '../actions/inputs.js';
import { safeAction } from '../actions/safe.js';
import { graphSpike } from '../core/graphSpike.js';
import { ledger } from '../core/ledger.js';

/** All decisions and alerts. */
export const getLedger = safeAction('getLedger', async () => ledger.getLedger());

/** Creates the demo decisions. Safe to call twice. */
export const loadDemoData = safeAction('loadDemoData', async (_payload, context) =>
  ledger.loadDemoData({ accountId: accountIdFrom(context) }),
);

/** Deletes the demo decisions and their alerts. */
export const removeDemoData = safeAction('removeDemoData', async (_payload, context) => {
  accountIdFrom(context); // must be a signed-in user
  return ledger.removeDemoData();
});

/** Deletes one decision and its alerts. */
export const deleteDecision = safeAction('deleteDecision', async (payload, context) => {
  accountIdFrom(context);
  return ledger.deleteDecision({ decisionId: requiredText(payload, 'decisionId', 100) });
});

/** Replaces a decision with a new one. The reason is required. */
export const supersedeFromLedger = safeAction('supersedeFromLedger', async (payload, context) => {
  const accountId = accountIdFrom(context);
  return ledger.supersede(
    {
      decisionId: requiredText(payload, 'decisionId', 100),
      title: requiredText(payload, 'title', LIMITS.title),
      decision: requiredText(payload, 'decision', LIMITS.text),
      reason: requiredText(payload, 'reason', LIMITS.text),
      rationale: optionalText(payload, 'rationale', LIMITS.text),
    },
    { accountId },
  );
});

/**
 * "Sync to Teamwork Graph": sends the decisions that may be sent to Teamwork Graph and
 * runs the diagnostics. Never throws; the report is for the person to read.
 */
export const syncGraph = safeAction('syncGraph', async (_payload, context) => {
  accountIdFrom(context); // must be a signed-in user
  return graphSpike.run();
});

const resolver = new Resolver();
resolver.define('syncGraph', ({ payload, context }) => syncGraph(payload, context));
resolver.define('getLedger', ({ payload, context }) => getLedger(payload, context));
resolver.define('loadDemoData', ({ payload, context }) => loadDemoData(payload, context));
resolver.define('removeDemoData', ({ payload, context }) => removeDemoData(payload, context));
resolver.define('deleteDecision', ({ payload, context }) => deleteDecision(payload, context));
resolver.define('supersedeFromLedger', ({ payload, context }) => supersedeFromLedger(payload, context));

/** Entry point named in manifest.yml (function `ledger-resolver`). */
export const handler = resolver.getDefinitions();
