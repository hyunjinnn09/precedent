/**
 * The Atlassian REST calls behind get-source-content (requirement R4).
 *
 * Every call runs as THE CALLING USER (`asUser()`), never as the app: Jira and
 * Confluence themselves decide whether that person may see the page or issue,
 * and answer 403 or 404 when they may not. The app never reads content on
 * someone's behalf that they could not open themselves (R4.2).
 *
 * APIs and scopes (checked against the Atlassian docs):
 *   Confluence page   GET /wiki/api/v2/pages/{id}?body-format=atlas_doc_format
 *                     scope read:page:confluence
 *   Jira issue        GET /rest/api/3/issue/{key}?fields=summary,description,comment
 *                     scope read:jira-work (already granted)
 *
 * Confluence needs more than a scope: the app must be declared compatible with
 * Confluence in the manifest AND be connected to Confluence on the site,
 * otherwise Forge refuses the call (see platformProblem below).
 */

import { NeedsAuthenticationError, RequestProductNotAllowedError, asUser, route } from '@forge/api';

/** A page id is digits only; checked before the id goes into a URL. */
const PAGE_ID = /^\d{1,19}$/;

/** Jira issue key, e.g. PLAT-123. */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** An answer from Atlassian that was not a success. `status` is the HTTP status. */
export class SourceRequestError extends Error {
  /**
   * @param {number} status
   * @param {string} what - For example "reading Confluence page 123".
   */
  constructor(status, what) {
    super(`${what} returned HTTP ${status}`);
    this.name = 'SourceRequestError';
    this.status = status;
  }
}

/**
 * Tells two failures that happen BEFORE a request is answered apart from a
 * real error, so the person gets a useful message for them:
 *   'needs-consent'  - the person has not yet allowed Precedent to act as them
 *   'not-connected'  - the app is not connected to that product on this site
 * @param {unknown} error
 * @returns {'needs-consent'|'not-connected'|null}
 */
export function platformProblem(error) {
  if (error instanceof NeedsAuthenticationError) return 'needs-consent';
  if (error instanceof RequestProductNotAllowedError) return 'not-connected';
  return null;
}

/**
 * Parses an ADF document that Confluence returns as a JSON string. Returns
 * null for anything that is not a usable document.
 * @param {unknown} value
 */
function parseAdf(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Reads one Confluence page as the calling user.
 *
 * @param {string} pageId - Digits only.
 * @returns {Promise<{ title: string, status: string, adf: object|null }>}
 *   `adf` is null when the page has no body.
 */
export async function readConfluencePage(pageId) {
  if (!PAGE_ID.test(pageId)) throw new Error(`"${pageId}" is not a Confluence page id`);

  const response = await asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=atlas_doc_format`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new SourceRequestError(response.status, `reading Confluence page ${pageId}`);

  const page = await response.json();
  return {
    title: typeof page.title === 'string' ? page.title.trim() : '',
    status: typeof page.status === 'string' ? page.status : 'current',
    adf: parseAdf(page.body?.atlas_doc_format?.value),
  };
}

/**
 * Asks Confluence whether the CALLING USER may open a page, WITHOUT reading
 * its text. Used by the visibility filter (requirement R11.1).
 *
 * `GET /wiki/api/v2/pages/{id}` with no `body-format` returns only the page's
 * metadata, so the call is small. Confluence answers 403 or 404 when the person
 * may not see the page. Same scope as readConfluencePage (read:page:confluence).
 *
 * @param {string} pageId - Digits only.
 * @returns {Promise<void>} Resolves when the person can open the page.
 * @throws {SourceRequestError} For any answer that is not a success.
 */
export async function checkConfluencePageAccess(pageId) {
  if (!PAGE_ID.test(pageId)) throw new SourceRequestError(400, `checking Confluence page "${pageId}"`);

  const response = await asUser().requestConfluence(route`/wiki/api/v2/pages/${pageId}`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new SourceRequestError(response.status, 'checking a Confluence page');
}

/**
 * Asks Jira whether the CALLING USER may open an issue, asking only for the
 * summary field to keep the answer small. Jira answers 404 (or 403) when the
 * person lacks the Browse permission or the issue does not exist. Scope
 * read:jira-work (already granted).
 *
 * @param {string} issueKey
 * @returns {Promise<void>} Resolves when the person can open the issue.
 * @throws {SourceRequestError} For any answer that is not a success.
 */
export async function checkJiraIssueAccess(issueKey) {
  if (!ISSUE_KEY.test(issueKey)) throw new SourceRequestError(400, `checking Jira issue "${issueKey}"`);

  const response = await asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new SourceRequestError(response.status, 'checking a Jira issue');
}

/**
 * Reads one Jira issue with its comments as the calling user.
 *
 * @param {string} issueKey
 * @returns {Promise<{ summary: string, descriptionAdf: object|null, comments: Array<{ author: string, created: string, bodyAdf: object|null }>, totalComments: number }>}
 */
export async function readJiraIssueWithComments(issueKey) {
  if (!ISSUE_KEY.test(issueKey)) throw new Error(`"${issueKey}" is not a Jira issue key`);

  const response = await asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary,description,comment`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new SourceRequestError(response.status, `reading Jira issue ${issueKey}`);

  const { fields = {} } = await response.json();
  const comments = Array.isArray(fields.comment?.comments) ? fields.comment.comments : [];
  return {
    summary: typeof fields.summary === 'string' ? fields.summary.trim() : '',
    descriptionAdf: parseAdf(fields.description),
    comments: comments.map((comment) => ({
      author: typeof comment.author?.displayName === 'string' ? comment.author.displayName : 'Someone',
      created: typeof comment.created === 'string' ? comment.created : '',
      bodyAdf: parseAdf(comment.body),
    })),
    totalComments: Number.isInteger(fields.comment?.total) ? fields.comment.total : comments.length,
  };
}
