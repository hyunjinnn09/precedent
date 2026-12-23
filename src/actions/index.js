/**
 * Rovo action handlers (manifest `action` modules).
 *
 * The same handlers serve:
 * - the "Precedent" Rovo agent (rovo:agent -> actions), and
 * - Rovo Studio agents and external MCP clients (rovo:mcp -> tools),
 * so each action is implemented exactly once (requirement R10.3).
 *
 * Forge calls each handler with (payload, context):
 * - payload: the action inputs, plus `payload.context` with Jira/Confluence
 *   identifiers when the chat was opened on an issue or page.
 * - context: invocation details; `context.principal.accountId` is the user.
 *
 * Every handler returns a plain JSON object and NEVER throws. Invalid input
 * returns `{ error, field }`; unexpected failures are logged and return a
 * generic `{ error }` without internal details (design.md section 10).
 */

import { decisions } from '../core/decisions.js';
import { ValidationError } from '../core/repo.js';
import { hiddenCountSentence } from '../core/visibility.js';
import {
  LIMITS,
  accountIdFrom,
  asBoolean,
  asText,
  parseAlternatives,
  parseSources,
  parseTags,
  projectKeyFrom,
  queryText,
  requiredText,
} from './inputs.js';
import { createSourceReader } from '../core/sources.js';
import { safeAction } from './safe.js';

/** Reads Confluence pages and Jira issues as the calling user. */
const sourceReader = createSourceReader({ getSiteUrl: () => decisions.getSiteUrl() });

/** "1 decision" / "3 decisions". */
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * find-decisions: search past decisions in plain language (R2).
 * With no query, lists the most recent active decisions (browse mode).
 */
export const findDecisions = safeAction('find-decisions', async (payload) => {
  const query = queryText(payload.query);
  const projectKey = projectKeyFrom(payload);
  const includeSuperseded = asBoolean(payload.includeSuperseded);

  const { matches, total, restrictedCount } = await decisions.findDecisions({ query, projectKey, includeSuperseded });

  let message;
  if (matches.length === 0) {
    message = query
      ? 'No matching decision was found. Offer to record one if the user has made a decision.'
      : 'No decisions have been recorded yet. Offer to record one.';
  } else if (query) {
    message = `Found ${plural(matches.length, 'matching decision')}, best match first. Cite the sources of each decision you mention.`;
  } else {
    message = `Showing the ${plural(matches.length, 'most recent decision')} of ${total}.`;
  }
  // Decisions whose sources this user cannot open are neither searched nor
  // shown (visibility.js). Say that they exist, so "nothing found" is not read
  // as "nothing exists". Hidden decisions are redacted BEFORE scoring, so nobody
  // knows whether they are relevant: say "weren't checked", never "related".
  if (restrictedCount > 0) {
    message +=
      ` ${hiddenCountSentence(restrictedCount)}` +
      ' Tell the user this in those words. Do not say or imply that they are related to the question, and never guess what they say.';
  }
  return { matches, restrictedCount, message };
});

/**
 * check-conflict: was this proposal already decided? (R3)
 */
export const checkConflict = safeAction('check-conflict', async (payload) => {
  const proposal = queryText(payload.proposal);
  if (!proposal) throw new ValidationError('proposal', 'The "proposal" input is required and cannot be empty.');
  return decisions.checkConflict({ proposal, projectKey: projectKeyFrom(payload) });
});

/**
 * get-source-content: read a Confluence page or a Jira issue (with its
 * comments) as the calling user, so the agent can propose decisions from it
 * (R4). Returns the plain text, cut to a documented maximum with a `truncated`
 * flag, and readable messages for a missing page or missing permission.
 * Not exposed through rovo:mcp: it is for the Precedent agent's extraction flow.
 */
export const getSourceContent = safeAction('get-source-content', async (payload) => {
  const source = requiredText(payload, 'source', 2000);
  return sourceReader.readSource({ source });
});

/**
 * record-decision: store a new decision and return the stored record (R1).
 */
export const recordDecision = safeAction('record-decision', async (payload, context) => {
  const accountId = accountIdFrom(context);
  const input = {
    title: requiredText(payload, 'title', LIMITS.title),
    decision: requiredText(payload, 'decision', LIMITS.text),
    rationale: requiredText(payload, 'rationale', LIMITS.text),
    alternatives: parseAlternatives(payload.alternatives),
    tags: parseTags(payload.tags),
    projectKey: projectKeyFrom(payload),
    // The real site URL lets the parser reject links to other hosts.
    sources: parseSources(payload.sourceUrls, await decisions.getSiteUrl()),
    decidedAt: asText(payload.decidedAt),
  };

  const { record, overlap } = await decisions.recordDecision(input, { accountId });
  let message = `Recorded decision "${record.title}" (id ${record.decisionId}).`;
  if (overlap.verdict !== 'none') {
    const titles = overlap.matches.map((match) => `"${match.title}" (id ${match.decisionId})`).join(', ');
    message +=
      ` It was saved, but it may overlap ${plural(overlap.matches.length, 'active decision')} (${overlap.verdict}): ${titles}.` +
      ' Mention each one by title with its sources, say the match is based on shared words only,' +
      ' and ask whether the new decision replaces it. If the user agrees, call supersede-decision with' +
      ` decisionId set to the older decision's id and replacementId "${record.decisionId}".` +
      ' If not, leave both active.';
  }
  return {
    id: record.decisionId,
    record,
    overlapVerdict: overlap.verdict,
    // Active decisions that share distinctive words with the new one. Empty
    // when the verdict is 'none'.
    overlaps: overlap.matches,
    message,
  };
});

/** Inputs that only apply when supersede-decision creates a new record. */
const NEW_RECORD_INPUTS = ['newTitle', 'newDecision', 'newRationale', 'sourceUrls'];

/**
 * supersede-decision: replace an active decision (R7.3). The old record is
 * kept, marked superseded and linked to its replacement. Two modes:
 * - replacementId given: link to that EXISTING active decision (for example
 *   one just recorded that overlaps). Nothing new is created and the
 *   replacement keeps its own sources. new* inputs and sourceUrls are ignored.
 * - otherwise: create the replacement from newTitle, newDecision and
 *   newRationale (all required in this mode) plus optional sourceUrls.
 * Returns both records as stored.
 */
export const supersedeDecision = safeAction('supersede-decision', async (payload, context) => {
  const accountId = accountIdFrom(context);
  const decisionId = requiredText(payload, 'decisionId', 100);
  const reason = requiredText(payload, 'reason', LIMITS.text);
  const replacementId = asText(payload.replacementId);

  let replacement;
  if (!replacementId) {
    replacement = {
      title: requiredText(payload, 'newTitle', LIMITS.title),
      decision: requiredText(payload, 'newDecision', LIMITS.text),
      rationale: requiredText(payload, 'newRationale', LIMITS.text),
      // Optional, parsed exactly like record-decision. When empty, repo.js
      // keeps the old decision's sources as `inheritedSources`.
      sources: parseSources(payload.sourceUrls, await decisions.getSiteUrl()),
    };
  }

  const { newRecord, oldRecord } = await decisions.supersedeDecision(
    { decisionId, replacementId, replacement, reason },
    { accountId },
  );

  if (replacementId) {
    const ignored = NEW_RECORD_INPUTS.filter((field) => asText(payload[field]));
    let message =
      `Decision "${oldRecord.title}" is now superseded by the existing decision "${newRecord.title}"` +
      ` (id ${newRecord.decisionId}). No new record was created.`;
    if (ignored.length > 0) {
      message += ` These inputs were ignored because replacementId was given: ${ignored.join(', ')}.`;
    }
    return { newId: newRecord.decisionId, oldId: oldRecord.decisionId, linkedExisting: true, newRecord, oldRecord, message };
  }

  let message = `Decision "${oldRecord.title}" is now superseded by "${newRecord.title}" (id ${newRecord.decisionId}).`;
  if (newRecord.inheritedSources.length > 0) {
    message +=
      ' No new sources were given, so the new decision keeps the old decision\'s sources as inheritedSources.' +
      ' Show them separately, labelled as inherited from the old decision.';
  }
  return {
    newId: newRecord.decisionId,
    oldId: oldRecord.decisionId,
    linkedExisting: false,
    newRecord,
    oldRecord,
    message,
  };
});
