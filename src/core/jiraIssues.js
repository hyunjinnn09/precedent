/**
 * Jira REST calls used by the issue-created trigger.
 *
 * Both calls run as the APP (`asApp()`), because the trigger has no signed-in
 * user: Jira sends the event in the background. That is why the comment is
 * authored by the app and why it only carries minimal information (R11.2).
 *
 * Scopes: read:jira-work (read the issue) and write:jira-work (add a comment).
 */

import { asApp, asUser, route } from '@forge/api';
import { adfToText } from './adf.js';

/** Jira issue key, e.g. PLAT-123. Checked before the key goes into a URL. */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/**
 * Reads the parts of an issue the overlap check needs.
 *
 * @param {string} issueKey
 * @param {object} [options]
 * @param {boolean} [options.asViewingUser] - Read with the signed-in user's
 *   permissions instead of the app's. Use this whenever a person is waiting
 *   for the result (the issue panel): Jira then refuses issues they cannot see.
 * @returns {Promise<{ summary: string, description: string, projectKey: string }>}
 *   `description` is plain text ('' when the issue has none).
 */
export async function readIssue(issueKey, { asViewingUser = false } = {}) {
  if (!ISSUE_KEY.test(issueKey)) throw new Error(`"${issueKey}" is not a Jira issue key`);

  const requester = asViewingUser ? asUser() : asApp();
  const response = await requester.requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,project`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    const error = new Error(`reading ${issueKey} returned HTTP ${response.status}`);
    error.status = response.status; // lets callers tell "not allowed" from "broken"
    throw error;
  }

  const { fields = {} } = await response.json();
  return {
    summary: typeof fields.summary === 'string' ? fields.summary.trim() : '',
    // v3 returns the description as ADF, or null when it is empty.
    description: adfToText(fields.description),
    projectKey: typeof fields.project?.key === 'string' ? fields.project.key : '',
  };
}

/**
 * Finds the key of ANY issue the signed-in person can open (newest first).
 * Used only by the development-only Teamwork Graph diagnostics, to have a real issue to link a probe
 * document to. Runs as the user, so it never shows an issue they cannot see.
 *
 * @returns {Promise<string>} An issue key, or '' when there is none.
 */
export async function findAnyIssueKey() {
  const response = await asUser().requestJira(route`/rest/api/3/search/jql?jql=created%20%3E%3D%20-3650d%20order%20by%20created%20DESC&maxResults=1&fields=summary`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) return '';
  const { issues = [] } = await response.json();
  const key = issues[0]?.key;
  return typeof key === 'string' && ISSUE_KEY.test(key) ? key : '';
}

/**
 * Adds a comment to an issue.
 *
 * @param {string} issueKey
 * @param {object} adfBody - ADF document for the comment body.
 * @returns {Promise<string>} The new comment's id.
 */
export async function postComment(issueKey, adfBody) {
  if (!ISSUE_KEY.test(issueKey)) throw new Error(`"${issueKey}" is not a Jira issue key`);

  const response = await asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ body: adfBody }),
  });
  if (!response.ok) {
    // Include Jira's error text (for example a permission or ADF problem) to
    // make the log useful. It contains no secrets.
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new Error(`commenting on ${issueKey} returned HTTP ${response.status} ${detail}`.trim());
  }
  const { id } = await response.json();
  return id === undefined || id === null ? '' : String(id);
}
