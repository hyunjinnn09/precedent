/**
 * Per-user visibility of decisions (requirement R11.1, design section 8).
 *
 * THE RULE
 * A decision is only shown to a person when that person can open every source
 * it points to: the Confluence page (by id) or the Jira issue (by key). The
 * check runs AS THE CALLING USER (`asUser()`), so Confluence and Jira
 * themselves decide, with the person's own permissions. When the person cannot
 * open a source, the decision is replaced by a "redacted" stand-in that carries
 * no text at all.
 *
 *   - `sources` AND `inheritedSources` both count. An inherited source is where
 *     an older, replaced decision came from; hiding it matters just as much.
 *   - ALL sources must pass. One restricted source hides the decision.
 *   - Sources of type `demo` always pass (they point at nothing real).
 *   - A decision with no sources at all has nothing to check and is shown.
 *
 * FAIL CLOSED
 * Only a clear "yes" lets a decision through. A 403 or 404 means the person has
 * no access ("no-access"). Anything else (a 500, a timeout, a 429, a missing
 * Confluence connection, a missing consent, an unknown source type, or a source
 * over the per-request limit) means "we could not confirm it" ("not-verified")
 * and the decision is redacted too. Showing a decision by mistake is worse
 * than hiding one by mistake.
 *
 * REDACTION COMES FIRST
 * Callers run `partition()` on the full list BEFORE they search, filter, rank
 * or count. The text of a restricted decision therefore never reaches the
 * scoring engine, so it cannot show up in a match, a matched word, a score or
 * a verdict.
 *
 * PER REQUEST
 * `forViewer()` creates a fresh checker for ONE request. It remembers each
 * answer in a Map, so a source used by ten decisions is checked once, and it
 * stops after MAX_SOURCE_CHECKS distinct sources. Sources over the limit are
 * marked "not-verified" (so their decisions are redacted, never skipped, and
 * never shown unchecked). Nothing is cached between requests, because a
 * person's permissions can change at any time.
 *
 * NOT COVERED
 * The issue-created trigger runs as the app with no user, so it cannot check a
 * viewer. It posts a minimal comment instead (title, match label, link) and is
 * the one caller that skips this module on purpose.
 */

import { MAX_SOURCE_CHECKS, SOURCE_CHECK_CONCURRENCY } from './config.js';
import { checkConfluencePageAccess, checkJiraIssueAccess } from './sourceApis.js';

/** What a redacted decision is called wherever a title is needed. */
export const REDACTED_TITLE = 'Restricted decision';

/** The `status` of a redacted decision. It is not a real decision status. */
export const REDACTED_STATUS = 'restricted';

/** The person has no access to a source (HTTP 403 or 404). */
export const NO_ACCESS = 'no-access';

/** Access could not be confirmed (an error, a limit, or a missing connection). */
export const NOT_VERIFIED = 'not-verified';

/**
 * The sentence shown in place of a redacted decision.
 *
 * It must NEVER say the decision is "related" to anything. A hidden decision is
 * redacted before it is scored, so Precedent cannot know whether it has
 * anything to do with what the person asked. All it can honestly say is that
 * it exists and was not checked.
 */
export const REDACTED_MESSAGES = Object.freeze({
  [NO_ACCESS]: "A decision exists that you can't access, so it wasn't checked.",
  [NOT_VERIFIED]: "A decision exists, but Precedent could not confirm that you can access its source, so it wasn't checked.",
});

/**
 * The sentence for a refused change (supersede, delete, reaffirm).
 * @param {'no-access'|'not-verified'} reason
 * @param {string} [what] - What was refused, finishing "so it can't be ...".
 */
export function blockedMessage(reason, what = 'changed from here') {
  return reason === NO_ACCESS
    ? `You can't access this decision's source, so it can't be ${what}.`
    : `Precedent could not confirm that you can access this decision's source, so it can't be ${what}.`;
}

/**
 * The sentence that says how many decisions were left out, shared by every
 * answer that searches or compares (find-decisions, check-conflict, the
 * overlap warning). Same words everywhere, and never "related".
 * @param {number} count
 */
export function hiddenCountSentence(count) {
  return count === 1
    ? "1 decision exists that you can't access, so it wasn't checked."
    : `${count} decisions exist that you can't access, so they weren't checked.`;
}

/** Internal answer for a source the person can open. */
const VISIBLE = 'visible';

/** Source types that are checked against Atlassian. `demo` is deliberately absent. */
const CHECKED_TYPES = new Set(['jira-issue', 'confluence-page']);

/**
 * True for a stand-in made by redactedRecord().
 * @param {object} record
 */
export function isRedacted(record) {
  return record?.redacted === true;
}

/**
 * The stand-in for a decision the viewer may not see. It has the same shape as
 * a stored decision (so existing code does not crash on it) but carries NONE of
 * the original text, dates, owner, project, tags or sources. Only the id stays,
 * so the page can key rows and the person can still refer to it.
 *
 * @param {{ id: string }} decision
 * @param {'no-access'|'not-verified'} reason
 */
export function redactedRecord(decision, reason) {
  return {
    id: decision.id,
    redacted: true,
    redactedReason: reason,
    title: REDACTED_TITLE,
    decision: '',
    rationale: '',
    alternatives: [],
    status: REDACTED_STATUS,
    supersededBy: '',
    supersedeReason: '',
    projectKey: '',
    ownerAccountId: '',
    decidedAt: '',
    tags: [],
    sources: [],
    inheritedSources: [],
    isDemo: false,
  };
}

/**
 * Shapes a redacted stand-in for output (the counterpart of `present()` in
 * decisions.js for real decisions). Safe defaults keep the UI from crashing.
 * @param {ReturnType<typeof redactedRecord>} record
 */
export function presentRedacted(record) {
  return {
    decisionId: record.id,
    redacted: true,
    redactedReason: record.redactedReason,
    message: REDACTED_MESSAGES[record.redactedReason] ?? REDACTED_MESSAGES[NOT_VERIFIED],
    title: REDACTED_TITLE,
    decision: '',
    rationale: '',
    alternatives: [],
    status: REDACTED_STATUS,
    decidedAt: '',
    ownerAccountId: '',
    projectKey: '',
    tags: [],
    sources: [],
    inheritedSources: [],
    isDemo: false,
  };
}

/** Every source a decision shows, own and inherited. */
function sourcesOf(decision) {
  return [...(decision.sources ?? []), ...(decision.inheritedSources ?? [])];
}

/** One key per distinct source, used for caching and counting. */
const keyOf = (source) => `${source.type}:${source.id}`;

/** A short, safe description of an error for the log (no ids, no content). */
function describe(error) {
  if (Number.isInteger(error?.status)) return `HTTP ${error.status}`;
  return error?.name ?? 'Error';
}

/**
 * Creates the visibility service.
 *
 * @param {object} [options]
 * @param {{ checkJiraIssueAccess: (key: string) => Promise<void>,
 *           checkConfluencePageAccess: (id: string) => Promise<void> }} [options.apis]
 *   Each resolves when the calling user can open the source and throws an error
 *   with a numeric `status` when not. Injectable for tests.
 * @param {number} [options.maxChecks] - Distinct source checks per request.
 * @param {number} [options.concurrency] - Checks running at the same time.
 * @param {{ error: Function, warn: Function }} [options.logger]
 */
export function createVisibility({
  apis = { checkJiraIssueAccess, checkConfluencePageAccess },
  maxChecks = MAX_SOURCE_CHECKS,
  concurrency = SOURCE_CHECK_CONCURRENCY,
  logger = console,
} = {}) {
  /**
   * Starts a checker for ONE request. Create a new one for every action, resolver
   * call or page load; never keep one between requests.
   */
  function forViewer() {
    /** Answer per source key: 'visible', 'no-access' or 'not-verified'. */
    const answers = new Map();
    /** How many sources this request has started to check. */
    let started = 0;
    /** How many sources were NOT checked because the limit was reached. */
    let overflow = 0;

    /** Checks one source as the calling user and turns the outcome into an answer. */
    async function checkOne(source) {
      try {
        if (source.type === 'jira-issue') await apis.checkJiraIssueAccess(source.id);
        else await apis.checkConfluencePageAccess(source.id);
        return VISIBLE;
      } catch (error) {
        // 403 and 404 are Atlassian's answer "you cannot open this".
        if (error?.status === 403 || error?.status === 404) return NO_ACCESS;
        // Anything else is "we do not know", which is treated as a no.
        logger.error(`[visibility] could not check a ${source.type}: ${describe(error)}`);
        return NOT_VERIFIED;
      }
    }

    /** Checks every source in the list that has no answer yet, within the limit. */
    async function checkSources(decisions) {
      const toCheck = [];
      for (const decision of decisions) {
        for (const source of sourcesOf(decision)) {
          if (source.type === 'demo') continue; // demo sources always pass
          const key = keyOf(source);
          if (answers.has(key)) continue;

          if (!CHECKED_TYPES.has(source.type) || !source.id) {
            answers.set(key, NOT_VERIFIED); // unknown kind of source: fail closed
          } else if (started >= maxChecks) {
            answers.set(key, NOT_VERIFIED); // over the limit: redact, do not skip
            overflow += 1;
          } else {
            started += 1;
            answers.set(key, NOT_VERIFIED); // placeholder, replaced below
            toCheck.push(source);
          }
        }
      }

      // A few at a time, so a long list does not fire everything at once.
      for (let index = 0; index < toCheck.length; index += concurrency) {
        const batch = toCheck.slice(index, index + concurrency);
        const results = await Promise.all(batch.map(checkOne));
        batch.forEach((source, position) => answers.set(keyOf(source), results[position]));
      }

      if (overflow > 0) {
        logger.warn(`[visibility] ${overflow} source(s) were over the limit of ${maxChecks} checks and were treated as unconfirmed`);
      }
    }

    /**
     * Why this decision is hidden, or null when it may be shown. Needs the
     * sources to have been checked first.
     */
    function restrictionFor(decision) {
      let reason = null;
      for (const source of sourcesOf(decision)) {
        if (source.type === 'demo') continue;
        const answer = answers.get(keyOf(source)) ?? NOT_VERIFIED;
        if (answer === NO_ACCESS) return NO_ACCESS; // a clear "no" wins
        if (answer !== VISIBLE) reason = NOT_VERIFIED;
      }
      return reason;
    }

    /**
     * Splits decisions into what the viewer may see and stand-ins for the rest.
     *
     * @param {object[]} decisions - Stored decisions (as returned by repo.js).
     * @returns {Promise<{ visible: object[], all: object[], restrictedCount: number }>}
     *   `visible`: the decisions to search, rank and show.
     *   `all`: the same list in the same order, with a redacted stand-in in
     *   place of each hidden decision (for listings and for id lookups).
     */
    async function partition(decisions) {
      await checkSources(decisions);
      const visible = [];
      const all = decisions.map((decision) => {
        const reason = restrictionFor(decision);
        if (!reason) {
          visible.push(decision);
          return decision;
        }
        return redactedRecord(decision, reason);
      });
      return { visible, all, restrictedCount: all.length - visible.length };
    }

    /**
     * WRITE-TIME CHECK (Task 5b). Before a decision is saved with sources, ask
     * whether the person saving it can open each one. A source that fails is
     * returned, and the caller refuses to save, because a decision whose source
     * cannot be opened would look restricted to everyone, its author included.
     *
     * It uses the same per-request cache, the same cap and the same fail-closed
     * rules as partition(), and it runs as the calling user like everything
     * else here. Demo sources need no check.
     *
     * `alreadyVerified` lists sources this request has ALREADY confirmed as the
     * same person (for example the Jira issue the person is looking at, which
     * was read as them a moment ago). They are not asked about again, and are
     * remembered as visible for the rest of the request.
     *
     * @param {Array<{ type: string, id: string }>} sources - Sources about to be saved.
     * @param {{ alreadyVerified?: Array<{ type: string, id: string }> }} [options]
     * @returns {Promise<Array<{ source: object, outcome: 'no-access'|'not-verified' }>>}
     *   One entry per distinct source that is not confirmed; empty when all pass.
     */
    async function verifySources(sources, { alreadyVerified = [] } = {}) {
      for (const source of alreadyVerified) answers.set(keyOf(source), VISIBLE);

      const wanted = [];
      const seen = new Set();
      for (const source of sources ?? []) {
        if (source.type === 'demo') continue;
        const key = keyOf(source);
        if (seen.has(key)) continue;
        seen.add(key);
        wanted.push(source);
      }

      // checkSources() takes decisions, so wrap the sources in one.
      await checkSources([{ sources: wanted, inheritedSources: [] }]);

      return wanted
        .map((source) => ({ source, outcome: answers.get(keyOf(source)) ?? NOT_VERIFIED }))
        .filter((entry) => entry.outcome !== VISIBLE);
    }

    /**
     * Why ONE decision is hidden from this viewer, or null when it may be shown.
     * Used before a change (supersede, delete, reaffirm) so nobody can act on a
     * decision they cannot see.
     * @param {object} decision
     * @returns {Promise<'no-access'|'not-verified'|null>}
     */
    async function restrictionOf(decision) {
      await checkSources([decision]);
      return restrictionFor(decision);
    }

    return { partition, restrictionOf, verifySources };
  }

  return { forViewer };
}

/** The visibility service bound to the real Atlassian APIs. */
export const visibility = createVisibility();
