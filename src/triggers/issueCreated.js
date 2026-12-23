/**
 * Forge trigger for `avi:jira:created:issue` (see manifest.yml, module `trigger`).
 *
 * Jira delivers the event in the background, up to a few minutes after the
 * issue is created, and may deliver it more than once. The work is done in
 * src/core/issueOverlap.js, which is safe to run twice and never throws.
 *
 * @param {object} event - Event payload; `event.issue.key` identifies the issue.
 * @param {object} context - Forge context (no user: the trigger runs as the app).
 */

import { issueOverlap } from '../core/issueOverlap.js';

export async function handler(event, context) {
  // Ignore events caused by this app itself (it does not create issues, but
  // this keeps it from ever reacting to its own changes).
  if (event?.selfGenerated === true) return;

  // handleIssueCreated catches its own errors; nothing is returned to Forge.
  await issueOverlap.handleIssueCreated(event);
}
