/**
 * Decision use cases shared by every Precedent surface.
 *
 * Rovo actions (and, through rovo:mcp, external agents), the issue-created
 * trigger and the Jira UI resolvers all call these functions, so the rules
 * for finding, checking, recording and superseding decisions are written
 * once (requirement R10.3).
 *
 * This layer combines storage (repo.js) with scoring (engine.js) and returns
 * plain objects that are safe to hand to an agent or a UI. It does not parse
 * free-text action inputs; that is the job of src/actions/.
 *
 * VISIBILITY (requirement R11.1): every read goes through loadAll(), which asks
 * visibility.js, as the calling user, which decisions they may see. Decisions
 * whose sources the person cannot open are replaced by a text-free stand-in
 * BEFORE any search, ranking or counting, so their words cannot leak through
 * scores, matched words or verdicts. The one exception is `asApp: true`, for
 * code that runs with no user (the issue-created trigger).
 */

import { MAX_RESULTS } from './config.js';
import { checkConflict as scoreConflict, findMatches } from './engine.js';
import { graphSync as defaultGraphSync, isEligible as isGraphEligible } from './graphSync.js';
import { repo as defaultRepo, ValidationError } from './repo.js';
import { getSiteUrl as defaultGetSiteUrl, presentSource } from './site.js';
import { blockedMessage, hiddenCountSentence, isRedacted, presentRedacted, visibility as defaultVisibility } from './visibility.js';

/**
 * Sentence included with every conflict check (requirement R3.2). The engine
 * only compares words, so the caller must judge the meaning.
 */
export const LEXICAL_NOTE =
  'Lexical match only: these decisions share distinctive words with the proposal. ' +
  'Judge whether the proposal really contradicts a decision before acting on it.';

/**
 * Sentence added to a conflict check when some decisions were left out because
 * the person cannot open their sources. Without it, "no conflict" could be
 * mistaken for "nothing exists". It says "wasn't checked", never "related":
 * hidden decisions are redacted before scoring, so relevance is unknown.
 * @param {number} count - Decisions left out.
 */
export function restrictedNote(count) {
  return count > 0 ? ` ${hiddenCountSentence(count)}` : '';
}

/** How a source is named to a person: the issue key, or "Confluence page 123". */
function sourceLabel(source) {
  return source.type === 'jira-issue' ? source.id : `Confluence page ${source.id}`;
}

/** "A", "A and B", "A, B and C". */
function joinLabels(sources) {
  const labels = sources.map(sourceLabel);
  return labels.length <= 1 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/**
 * The message returned when sources fail the write-time check (Task 5b). It is
 * written for the agent as much as for the person: it names each source, says
 * nothing was saved, and says what to ask the user.
 *
 *   'no-access'    the source does not exist or the person cannot open it
 *                  (Jira and Confluence answer 403 or 404 for both)
 *   'not-verified' Atlassian did not give a clear answer (500, 429, network,
 *                  Confluence not connected), so nothing can be confirmed
 *
 * @param {Array<{ source: object, outcome: string }>} failures - Not empty.
 */
export function unverifiedSourcesMessage(failures) {
  const missing = failures.filter((failure) => failure.outcome === 'no-access').map((failure) => failure.source);
  const unconfirmed = failures.filter((failure) => failure.outcome !== 'no-access').map((failure) => failure.source);

  const parts = [];
  if (missing.length > 0) parts.push(`I couldn't find or open ${joinLabels(missing)}.`);
  if (unconfirmed.length > 0) {
    parts.push(
      `${missing.length > 0 ? 'I also' : 'I'} couldn't confirm ${joinLabels(unconfirmed)} right now ` +
        '(Atlassian did not answer clearly, or Confluence is not connected).',
    );
  }
  parts.push('Nothing was saved.');
  if (missing.length > 0) {
    parts.push(
      'Ask the user whether to correct the source (a Jira issue key or a Confluence page link)' +
        `${unconfirmed.length > 0 ? ', try again' : ''} or save without a source. Do not guess a different key.`,
    );
  } else {
    parts.push('Ask the user whether to try again or save without a source.');
  }
  return parts.join(' ');
}

/**
 * Creates the service bound to a repository.
 * @param {object} [options]
 * @param {ReturnType<import('./repo.js').createRepo>} [options.repo]
 * @param {() => Promise<string>} [options.getSiteUrl] - Real site origin;
 *   injectable for tests.
 * @param {ReturnType<import('./visibility.js').createVisibility>} [options.visibility]
 *   Per-user source checks; injectable for tests.
 * @param {ReturnType<import('./graphSync.js').createGraphSync>} [options.graphSync]
 *   Best-effort Teamwork Graph copy of the decisions that are visible to everyone
 *   (Task 10). It never throws, so a graph problem cannot stop a write.
 */
export function createDecisionService({
  repo = defaultRepo,
  getSiteUrl = defaultGetSiteUrl,
  visibility = defaultVisibility,
  graphSync = defaultGraphSync,
} = {}) {
  /**
   * Shapes a stored decision for output. Adds match details when the
   * decision came from a search, and the replacing decision when it is no
   * longer active, so the agent can say what replaced it.
   *
   * Sources get a `url` built from the real site URL and a ready-made
   * markdown link (`markdown`), so the agent shows "[PLAT-12](https://...)"
   * rather than a bare URL or a host it made up.
   *
   * @param {object} decision - Record from repo.js.
   * @param {string} siteUrl - From getSiteUrl(); '' means "no links".
   * @param {object} [match] - Engine match for this decision.
   * @param {Map<string, object>} [byId] - All loaded decisions, for lookups.
   */
  function present(decision, siteUrl, match, byId) {
    // A stand-in for a decision the viewer may not see: no text, no links.
    if (isRedacted(decision)) return presentRedacted(decision);

    const output = {
      decisionId: decision.id,
      title: decision.title,
      decision: decision.decision,
      rationale: decision.rationale,
      alternatives: decision.alternatives,
      status: decision.status,
      decidedAt: decision.decidedAt,
      ownerAccountId: decision.ownerAccountId,
      projectKey: decision.projectKey,
      tags: decision.tags,
      sources: decision.sources.map((source) => presentSource(source, siteUrl)),
      // Sources carried over from the decision this one replaced. Kept apart
      // from `sources` so nobody mistakes them for this decision's own evidence.
      inheritedSources: decision.inheritedSources.map((source) => presentSource(source, siteUrl)),
      isDemo: decision.isDemo,
    };
    if (decision.inheritedSources.length > 0 && byId) {
      const previous = [...byId.values()].find((other) => other.supersededBy === decision.id);
      if (previous) output.inheritedFrom = { decisionId: previous.id, title: previous.title };
    }
    if (match) {
      output.score = match.score;
      output.confidence = match.confidence;
      output.matchedTerms = match.matchedTerms;
    }
    if (decision.status !== 'active') {
      output.supersedeReason = decision.supersedeReason;
      const replacement = decision.supersededBy ? byId?.get(decision.supersededBy) : undefined;
      if (decision.supersededBy) {
        output.replacedBy = { decisionId: decision.supersededBy, title: replacement?.title ?? '' };
      }
    }
    return output;
  }

  /**
   * Loads every decision (all statuses) and keeps only what the calling user
   * may see. This is the ONLY place decisions are loaded for output, so the
   * visibility rule cannot be skipped by accident.
   *
   * @param {object} [options]
   * @param {boolean} [options.asApp] - Skip the per-user check. Only for code
   *   that runs with no user (the issue-created trigger), whose output is
   *   limited to a title, a match label and links.
   * @returns {Promise<{ decisions: object[], all: object[], restrictedCount: number,
   *   siteUrl: string, byId: Map<string, object> }>}
   *   `decisions` is what to search, rank and show. `all` is the full list with
   *   a text-free stand-in for each hidden decision (for listings and lookups
   *   by id). `byId` is built from `all`, so a stand-in's placeholder title
   *   appears wherever one decision names another ("replaced by ...").
   */
  async function loadAll({ asApp = false, viewer = visibility.forViewer() } = {}) {
    const [stored, siteUrl] = await Promise.all([repo.listDecisions(), getSiteUrl()]);
    // One checker per request: it remembers each answer, so a source used by
    // many decisions is checked once. A caller that already made one (the
    // write-time source check) passes it in so its answers are reused.
    const { visible, all, restrictedCount } = asApp
      ? { visible: stored, all: stored, restrictedCount: 0 }
      : await viewer.partition(stored);
    return { decisions: visible, all, restrictedCount, siteUrl, byId: new Map(all.map((decision) => [decision.id, decision])) };
  }

  /**
   * Write-time source check (Task 5b): throws, naming the sources, when any
   * source about to be saved cannot be opened by the calling user.
   *
   * @param {ReturnType<ReturnType<typeof import('./visibility.js').createVisibility>['forViewer']>} viewer
   * @param {object[]} [sources] - Sources about to be saved.
   * @param {object[]} [verifiedSources] - Sources already confirmed for this
   *   person in THIS request (not asked about again).
   * @throws {ValidationError} Field `sources`; nothing has been written yet.
   */
  async function requireVerifiedSources(viewer, sources, verifiedSources = []) {
    if (!Array.isArray(sources) || sources.length === 0) return;
    const failures = await viewer.verifySources(sources, { alreadyVerified: verifiedSources });
    if (failures.length > 0) throw new ValidationError('sources', unverifiedSourcesMessage(failures));
  }

  /**
   * Stops a change to a decision the calling user cannot see. Used before
   * superseding, deleting or reaffirming, so nobody changes (or learns the
   * title of) a decision whose source they cannot open.
   *
   * @param {object} record - Stored decision.
   * @throws {ValidationError} When the person may not see it.
   */
  async function assertCanAccess(record) {
    const reason = await visibility.forViewer().restrictionOf(record);
    if (reason) {
      throw new ValidationError('decisionId', blockedMessage(reason));
    }
  }

  /**
   * Searches decisions (requirement R2). With an empty query it lists the
   * most recent active decisions instead, which supports "show me our
   * decisions" style browsing.
   *
   * @param {object} params
   * @param {string} [params.query]
   * @param {string} [params.projectKey] - Boost (search) or filter (browse).
   * @param {boolean} [params.includeSuperseded]
   * @returns {Promise<{ matches: object[], total?: number }>}
   */
  async function findDecisions({ query, projectKey, includeSuperseded = false }) {
    // `decisions` holds only what this person may see; hidden ones were
    // replaced BEFORE any filtering or scoring below.
    const { decisions, restrictedCount, siteUrl, byId } = await loadAll();

    if (!query) {
      const shown = decisions
        .filter((decision) => includeSuperseded || decision.status === 'active')
        .filter((decision) => !projectKey || decision.projectKey === projectKey);
      return {
        matches: shown.slice(0, MAX_RESULTS).map((decision) => present(decision, siteUrl, undefined, byId)),
        total: shown.length,
        restrictedCount,
      };
    }

    const matches = findMatches(query, decisions, { projectKey, includeSuperseded });
    return { matches: matches.map((match) => present(byId.get(match.decisionId), siteUrl, match, byId)), restrictedCount };
  }

  /**
   * Overlap check of a proposal against active decisions (requirement R3).
   * Scores are computed over ALL decisions so they match find-decisions.
   *
   * @param {object} params
   * @param {string} params.proposal
   * @param {string} [params.projectKey]
   * @returns {Promise<{ verdict: 'none'|'possible'|'likely', matches: object[], note: string }>}
   */
  async function checkConflict({ proposal, projectKey, asApp = false }) {
    const { decisions, restrictedCount, siteUrl, byId } = await loadAll({ asApp });
    const { verdict, matches } = scoreConflict(proposal, decisions, { projectKey });
    return {
      verdict,
      matches: matches.map((match) => present(byId.get(match.decisionId), siteUrl, match, byId)),
      note: LEXICAL_NOTE + restrictedNote(restrictedCount),
      restrictedCount,
    };
  }

  /**
   * Every decision, newest first, shaped for display (the Decision Ledger).
   * @returns {Promise<{ decisions: object[], siteUrl: string }>}
   */
  async function listAll() {
    // `all` (not `decisions`): the ledger lists hidden decisions too, as
    // text-free "restricted" rows, so the person knows something exists.
    const { all, siteUrl, byId } = await loadAll();
    return { decisions: all.map((decision) => present(decision, siteUrl, undefined, byId)), siteUrl };
  }

  /**
   * Shapes records that were JUST written, without reading the list again
   * (a list read can miss a record written a moment ago).
   * @param {object[]} records - Decisions as returned by repo.js.
   * @returns {Promise<object[]>}
   */
  async function presentRecords(records) {
    const siteUrl = await getSiteUrl();
    const byId = new Map(records.map((record) => [record.id, record]));
    return records.map((record) => present(record, siteUrl, undefined, byId));
  }

  /**
   * Related decisions for a piece of text (an issue's summary and description),
   * for the Jira issue panel. Same scoring as check-conflict; it also returns
   * the decisions named in `includeIds` (those the issue already has alerts
   * for) even when they no longer match or are no longer active, so the panel
   * can still show what happened to them.
   *
   * Everything is read once, so the matches and the extras are consistent.
   *
   * @param {object} params
   * @param {string} params.text - Issue summary + description.
   * @param {string} [params.projectKey]
   * @param {string[]} [params.includeIds] - Decision ids to include regardless of score.
   * @returns {Promise<{ verdict: 'none'|'possible'|'likely', matches: object[], extras: object[] }>}
   */
  async function relatedTo({ text, projectKey, includeIds = [] }) {
    // Scoring uses only what this person may see. `byId` (built from the full
    // list) is used for the extras, so a decision the issue already has an
    // alert for still shows up, as a restricted card, when it is hidden.
    const { decisions, siteUrl, byId } = await loadAll();
    const { verdict, matches } = scoreConflict(text, decisions, { projectKey });
    const matchedIds = new Set(matches.map((match) => match.decisionId));
    return {
      verdict,
      matches: matches.map((match) => present(byId.get(match.decisionId), siteUrl, match, byId)),
      extras: [...new Set(includeIds)]
        .filter((id) => !matchedIds.has(id) && byId.has(id))
        .map((id) => present(byId.get(id), siteUrl, undefined, byId)),
    };
  }

  /**
   * Text used to compare a decision that is about to be recorded with the
   * existing ones: its title, decision, rationale and tags.
   * @param {object} input - Decision fields (as passed to recordDecision).
   */
  function overlapTextFor(input) {
    const tags = Array.isArray(input?.tags) ? input.tags : [];
    return [input?.title, input?.decision, input?.rationale, ...tags]
      .filter((part) => typeof part === 'string' && part.trim() !== '')
      .join('. ');
  }

  /**
   * Overlap check for a decision that has NOT been saved yet: which active
   * decisions does it resemble? Same scoring as check-conflict. Exported so
   * the UI (Task 8 ledger form) can warn before or after saving.
   *
   * @param {object} input - Decision fields: title, decision, rationale, tags, projectKey.
   * @param {object} [loaded] - Result of loadAll(), to avoid a second read.
   * @returns {Promise<{ verdict: 'none'|'possible'|'likely', matches: object[], note: string }>}
   */
  async function checkNewDecisionOverlap(input, loaded) {
    const { decisions, restrictedCount, siteUrl, byId } = loaded ?? (await loadAll());
    const { verdict, matches } = scoreConflict(overlapTextFor(input), decisions, { projectKey: input?.projectKey });
    return {
      verdict,
      matches: matches.map((match) => present(byId.get(match.decisionId), siteUrl, match, byId)),
      note: LEXICAL_NOTE + restrictedNote(restrictedCount),
    };
  }

  /**
   * Stores a new active decision (requirement R1).
   *
   * First checks the new decision against the existing active ones. An
   * overlap never blocks the save (the engine only compares words), but it
   * is returned so the caller can point it out and offer to supersede.
   * The check runs before the save so the new record cannot match itself.
   *
   * @param {object} input - Already-parsed decision fields.
   * @param {object} context
   * @param {string} context.accountId - Caller, from the Forge context.
   * @returns {Promise<{ record: object, overlap: { verdict: string, matches: object[], note: string } }>}
   */
  async function recordDecision(input, { accountId, verifiedSources = [] }) {
    // Refuse BEFORE saving when a source cannot be opened by this person: the
    // decision would otherwise look restricted to everyone, its author included.
    const viewer = visibility.forViewer();
    await requireVerifiedSources(viewer, input.sources, verifiedSources);

    const loaded = await loadAll({ viewer });
    const overlap = await checkNewDecisionOverlap(input, loaded);
    const created = await repo.createDecision(input, { ownerAccountId: accountId });
    // Best effort: sends the title and status to Teamwork Graph when this decision
    // is visible to everyone and a connection exists. Never throws.
    await graphSync.upsert([created]);
    return { record: present(created, loaded.siteUrl), overlap };
  }

  /**
   * Replaces an active decision with a new one (requirement R7.3).
   * @param {object} params
   * @param {string} params.decisionId - Decision being replaced.
   * @param {string} [params.replacementId] - Existing active decision to link
   *   to instead of creating a new one. When given, `replacement` is ignored.
   * @param {object} [params.replacement] - New title, decision, rationale (+ optional fields).
   * @param {string} params.reason - Required.
   * @param {object} context
   * @param {string} context.accountId
   * @returns {Promise<{ newRecord: object, oldRecord: object }>}
   */
  async function supersedeDecision({ decisionId, replacementId, replacement, reason, verifiedSources = [] }, { accountId }) {
    // Nobody may replace (or learn the title of) a decision whose source they
    // cannot open. One checker covers all the lookups, so a shared source is
    // checked once. A missing decision is left to repo.js, which reports it.
    const viewer = visibility.forViewer();
    const old = await repo.getDecision(decisionId);
    if (old) {
      const oldRestriction = await viewer.restrictionOf(old);
      if (oldRestriction) {
        throw new ValidationError('decisionId', blockedMessage(oldRestriction));
      }
      // repo.js names the replacing decision when an old one is already
      // replaced. If that decision is hidden from this person, say less.
      if (old.status !== 'active' && old.supersededBy) {
        const replacer = await repo.getDecision(old.supersededBy).catch(() => null);
        if (replacer && (await viewer.restrictionOf(replacer))) {
          throw new ValidationError('decisionId', `This decision is already ${old.status} and cannot be superseded again.`);
        }
      }
    }
    if (replacementId) {
      const target = await repo.getDecision(replacementId);
      const targetRestriction = target ? await viewer.restrictionOf(target) : null;
      if (targetRestriction) {
        throw new ValidationError('replacementId', blockedMessage(targetRestriction, 'used as the replacement'));
      }
    }

    // Sources given for a NEW replacement are checked before anything is
    // written. Nothing to check when the replacement is an existing decision
    // (it keeps its own, already-saved sources) or when no sources are given:
    // the new decision then inherits the old decision's sources, which the
    // checks above have just confirmed this person can open.
    if (!replacementId) await requireVerifiedSources(viewer, replacement?.sources, verifiedSources);

    // With replacementId: link to an existing decision, create nothing.
    // Without: create a new decision from `replacement`.
    const write = replacementId
      ? repo.supersedeWithExisting(decisionId, replacementId, { reason })
      : repo.supersedeDecision(decisionId, replacement, { ownerAccountId: accountId, reason });
    const [{ newDecision, oldDecision }, siteUrl] = await Promise.all([write, getSiteUrl()]);
    // Best effort (see recordDecision): the new decision, and the old one with its new status.
    await graphSync.upsert([newDecision, oldDecision]);
    const byId = new Map([
      [newDecision.id, newDecision],
      [oldDecision.id, oldDecision],
    ]);
    return {
      newRecord: present(newDecision, siteUrl, undefined, byId),
      oldRecord: present(oldDecision, siteUrl, undefined, byId),
    };
  }

  /**
   * The decisions that may be copied to Teamwork Graph: the ones visible to
   * EVERYONE (demo decisions and decisions with no real source), for the connection
   * backfill and the ledger's "Sync to Teamwork Graph" button.
   *
   * It loads without the per-user check (asApp: true) because it runs with no
   * single viewer in mind, and that is safe only because it keeps the decisions
   * that need no check at all. Anything with a real source is dropped here.
   *
   * @returns {Promise<object[]>} Stored decisions.
   */
  async function listForGraph() {
    const { decisions } = await loadAll({ asApp: true });
    return decisions.filter(isGraphEligible);
  }

  return {
    findDecisions,
    checkConflict,
    listAll,
    presentRecords,
    relatedTo,
    checkNewDecisionOverlap,
    recordDecision,
    supersedeDecision,
    assertCanAccess,
    listForGraph,
    getSiteUrl,
  };
}

/** Service bound to real Forge storage. Use this in app code. */
export const decisions = createDecisionService();
