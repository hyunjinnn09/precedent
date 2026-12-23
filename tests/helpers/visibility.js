/**
 * Test helpers for the visibility filter (src/core/visibility.js).
 *
 * `allowAll` is the REAL visibility logic wired to API stubs that always say
 * "yes, the user can open it". Tests that are about something else (supersede,
 * the panel, the ledger) use it so their decisions with real sources are shown.
 *
 * `visibilityFor(rules)` builds the real logic over stubs that answer per
 * source, so a test can say "this issue is a 403, that page is a 500".
 */
import { createVisibility } from '../../src/core/visibility.js';

/** API stubs that say yes to everything. */
export const allowAllApis = {
  checkJiraIssueAccess: async () => {},
  checkConfluencePageAccess: async () => {},
};

/** Real visibility logic, every source visible. */
export const allowAll = createVisibility({ apis: allowAllApis });

/** An error shaped like the one sourceApis.js throws for a non-success answer. */
export function httpError(status) {
  return Object.assign(new Error(`HTTP ${status}`), { name: 'SourceRequestError', status });
}

/**
 * Builds a visibility service over per-source stubs.
 *
 * @param {Record<string, number|Error>} [rules] - Keyed `jira-issue:PLAT-1` or
 *   `confluence-page:123`. A number is the HTTP status to answer with; an Error
 *   is thrown as it is (for a network failure). Sources not listed are visible.
 * @param {object} [options] - Passed to createVisibility (maxChecks, concurrency, logger).
 * @returns {{ visibility: ReturnType<typeof createVisibility>, calls: string[] }}
 *   `calls` lists every source check that was made, in order.
 */
export function visibilityFor(rules = {}, options = {}) {
  const calls = [];
  const answer = (key) => {
    calls.push(key);
    const rule = rules[key];
    if (rule === undefined) return;
    if (rule instanceof Error) throw rule;
    throw httpError(rule);
  };
  const visibility = createVisibility({
    apis: {
      checkJiraIssueAccess: async (id) => answer(`jira-issue:${id}`),
      checkConfluencePageAccess: async (id) => answer(`confluence-page:${id}`),
    },
    logger: { error: () => {}, warn: () => {} },
    ...options,
  });
  return { visibility, calls };
}
