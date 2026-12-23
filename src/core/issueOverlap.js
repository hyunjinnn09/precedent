/**
 * Automatic overlap alert for newly created Jira issues (requirements R5, R11.2).
 *
 * When an issue is created, Precedent compares its summary and description with
 * the active decisions. For every decision that looks like a possible overlap
 * it stores an alert and posts ONE comment on the issue.
 *
 * Order matters, because Jira can deliver the same event more than once:
 *   1. Store an alert per matching decision. The alert key is
 *      "alert#<issueKey>#<decisionId>", and the write refuses to overwrite, so
 *      a repeat delivery finds the alerts already there (`created: false`).
 *   2. Post the comment for the alerts created by THIS call. A repeat
 *      delivery creates none, so normally it posts nothing.
 *   3. Save the new comment's id on those alerts.
 *
 * If posting the comment fails, the error is logged and the alerts are kept
 * (their `commentId` stays empty). A later repeat delivery then retries: it
 * finds alerts without a comment id and claims them, provided they are more
 * than a minute old (so a delivery that is still posting is never doubled).
 * The claim is a conditional write, so of several simultaneous retries only
 * one posts.
 *
 * The comment is minimal on purpose: decision title, a match label and source
 * links. No rationale and no raw scores. The labels ("Strong match", "Possible
 * match") come from vocabulary.js, the same file the issue panel uses. The
 * comment never claims the issue contradicts a decision, because the engine
 * only compares words (R5.4).
 *
 * This function never throws. It returns a `status` so callers and tests can
 * see what happened.
 */

import { decisions as defaultDecisions } from './decisions.js';
import { adfToText } from './adf.js';
import * as defaultJira from './jiraIssues.js';
import { repo as defaultRepo } from './repo.js';
import { alertVerdictOfScore, matchLabel, strengthOfScore, strongestOf } from './vocabulary.js';

/** Jira issue key, e.g. PLAT-123. */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** Same cap as the actions: only the words matter for scoring. */
const MAX_TEXT = 5000;

/** Most sources shown per decision in the comment. */
const MAX_SOURCES_SHOWN = 3;

/** Plain-text bold, italic and link marks for ADF text nodes. */
const text = (value, marks) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });

/**
 * ADF nodes that show a decision's sources as links, or a plain note when it
 * has none. Uses the decision's own sources, else the ones it inherited.
 *
 * @param {object} match - Presented decision (see decisions.js).
 */
function sourceNodes(match) {
  const sources = (match.sources.length > 0 ? match.sources : match.inheritedSources ?? []).slice(0, MAX_SOURCES_SHOWN);
  if (sources.length === 0) return [text(' – no linked source')];

  const nodes = [text(' – source: ')];
  sources.forEach((source, index) => {
    if (index > 0) nodes.push(text(', '));
    nodes.push(
      source.url ? text(source.title, [{ type: 'link', attrs: { href: source.url } }]) : text(source.title),
    );
  });
  return nodes;
}

/**
 * Builds the ADF body of the comment.
 *
 * Only the decision title, a match label and source links are shown. The
 * heading names the strongest match in the list; each line names its own.
 * The score is used to pick the label and is never shown.
 * Text nodes are literal, so a decision title cannot inject formatting.
 *
 * @param {object[]} matches - Presented decisions to name (at least one),
 *   each with a `score` (see decisions.js).
 * @returns {object} ADF document.
 */
export function buildOverlapComment(matches) {
  const count = matches.length;
  const headline = matchLabel(strongestOf(matches.map((match) => strengthOfScore(match.score))));
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'panel',
        attrs: { panelType: 'info' },
        content: [
          {
            type: 'paragraph',
            content: [text(`${headline} with ${count} earlier decision${count === 1 ? '' : 's'}`, [{ type: 'strong' }])],
          },
          {
            type: 'bulletList',
            content: matches.map((match) => ({
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    text(match.title, [{ type: 'strong' }]),
                    text(` (${matchLabel(strengthOfScore(match.score))})`),
                    ...sourceNodes(match),
                  ],
                },
              ],
            })),
          },
          {
            type: 'paragraph',
            content: [
              text(
                'Precedent matched words in this issue against earlier decisions. It may not apply, so please check the decision before acting on it.',
                [{ type: 'em' }],
              ),
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Creates the handler bound to its dependencies.
 *
 * @param {object} [deps]
 * @param {typeof defaultDecisions} [deps.decisions] - Needs checkConflict and getSiteUrl.
 * @param {ReturnType<import('./repo.js').createRepo>} [deps.repo] - Needs createAlert and updateAlert.
 * @param {typeof defaultJira} [deps.jira] - Needs readIssue and postComment.
 * @param {{ log: Function, error: Function }} [deps.logger]
 */
export function createIssueOverlap({
  decisions = defaultDecisions,
  repo = defaultRepo,
  jira = defaultJira,
  logger = console,
} = {}) {
  /**
   * Handles one avi:jira:created:issue event.
   *
   * @param {object} event - Forge event payload (`event.issue.key` is used).
   * @returns {Promise<{ status: string, issueKey?: string, alerts?: number, retried?: number, commentId?: string }>}
   *   status is one of: invalid-event, no-text, no-overlap, duplicate,
   *   alert-failed, commented, comment-failed, error.
   */
  async function handleIssueCreated(event) {
    let issueKey = '';
    try {
      issueKey = typeof event?.issue?.key === 'string' ? event.issue.key : '';
      if (!ISSUE_KEY.test(issueKey)) {
        logger.error(`[issue-created] ignoring event without a valid issue key`);
        return { status: 'invalid-event' };
      }

      // 1. The text to compare: summary + description.
      let issue;
      try {
        issue = await jira.readIssue(issueKey);
      } catch (error) {
        // Fall back to what the event itself carried, if anything.
        logger.error(`[issue-created] ${issueKey}: could not read the issue (${error.message}); using the event payload`);
        const fields = event.issue.fields ?? {};
        issue = {
          summary: typeof fields.summary === 'string' ? fields.summary.trim() : '',
          description: adfToText(fields.description),
          projectKey: typeof fields.project?.key === 'string' ? fields.project.key : '',
        };
      }
      const proposal = [issue.summary, issue.description].filter(Boolean).join('\n\n').slice(0, MAX_TEXT);
      if (!proposal) {
        logger.log(`[issue-created] ${issueKey}: no summary or description to compare`);
        return { status: 'no-text', issueKey };
      }

      // 2. Compare with active decisions (same scoring as check-conflict).
      // `asApp: true` skips the per-user source check (visibility.js), because
    // this event has no signed-in user to check. That is why the comment below
    // is minimal: a decision title, a match label and source links, never the
    // rationale. This is the ONLY caller that skips the check.
    const { verdict, matches } = await decisions.checkConflict({ proposal, projectKey: issue.projectKey, asApp: true });
      if (verdict === 'none' || matches.length === 0) {
        logger.log(`[issue-created] ${issueKey}: no overlap`);
        return { status: 'no-overlap', issueKey };
      }

      // 3. Store an alert per match. Only newly created alerts get a comment.
      //    An alert that exists but never got a comment (an earlier comment
      //    failed) is claimed and retried, unless another delivery is still
      //    working on it (see repo.claimAlertForRetry).
      const created = [];
      let retried = 0;
      let failedToStore = 0;
      for (const match of matches) {
        try {
          const result = await repo.createAlert({
            issueKey,
            decisionId: match.decisionId,
            score: match.score,
            verdict: alertVerdictOfScore(match.score),
          });
          if (result.created) {
            created.push(match);
          } else if (!result.alert.commentId && (await repo.claimAlertForRetry(issueKey, match.decisionId))) {
            created.push(match);
            retried += 1;
          }
        } catch (error) {
          // Without a stored alert we cannot tell a repeat from a first
          // delivery, so skip this decision rather than risk a second comment.
          failedToStore += 1;
          logger.error(`[issue-created] ${issueKey}: could not store the alert for ${match.decisionId}: ${error.message}`);
        }
      }
      if (created.length === 0) {
        if (failedToStore > 0) return { status: 'alert-failed', issueKey, alerts: 0 };
        logger.log(`[issue-created] ${issueKey}: alerts already exist (repeat delivery), no comment posted`);
        return { status: 'duplicate', issueKey, alerts: 0 };
      }
      if (retried > 0) logger.log(`[issue-created] ${issueKey}: retrying the comment for ${retried} alert(s) that never got one`);

      // 4. One comment for the new alerts. A failure keeps the alerts.
      let commentId;
      try {
        commentId = await jira.postComment(issueKey, buildOverlapComment(created));
      } catch (error) {
        logger.error(`[issue-created] ${issueKey}: comment failed, alerts kept for a retry: ${error.message}`);
        return { status: 'comment-failed', issueKey, alerts: created.length };
      }

      // 5. Remember which comment belongs to which alert.
      for (const match of created) {
        try {
          await repo.updateAlert(issueKey, match.decisionId, { commentId });
        } catch (error) {
          logger.error(`[issue-created] ${issueKey}: comment ${commentId} posted but not saved on alert ${match.decisionId}: ${error.message}`);
        }
      }
      logger.log(`[issue-created] ${issueKey}: posted comment ${commentId} for ${created.length} decision(s)`);
      return { status: 'commented', issueKey, alerts: created.length, retried, commentId };
    } catch (error) {
      // Last resort: never let an exception reach the platform.
      logger.error(`[issue-created] ${issueKey || 'unknown issue'}: unexpected error: ${error?.message ?? error}`);
      return { status: 'error', issueKey };
    }
  }

  return { handleIssueCreated };
}

/** Handler bound to real Forge storage and Jira. */
export const issueOverlap = createIssueOverlap();
