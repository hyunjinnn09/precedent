/**
 * Understanding what a person (or an agent) means by "this page" or "this issue".
 *
 * Used by BOTH record-decision (to store where a decision came from) and
 * get-source-content (to read it), so the two accept exactly the same things.
 *
 * Accepted:
 *   - a Jira issue key:            PLAT-12
 *   - a Jira issue link:           https://SITE/browse/PLAT-12
 *                                  https://SITE/...?selectedIssue=PLAT-12
 *                                  https://SITE/jira/software/projects/PLAT/issues/PLAT-12
 *   - a Confluence page link:      https://SITE/wiki/spaces/ENG/pages/12345/Title
 *                                  https://SITE/wiki/pages/viewpage.action?pageId=12345
 *   - a Confluence page id (only when `allowPageId` is set): 12345
 *
 * A link must point at THIS site. A link to another host is refused, because
 * its key or page id would be treated as if it were from this site, and the
 * commonest wrong host is the "your-domain.atlassian.net" placeholder that
 * language models copy from Atlassian's documentation.
 *
 * Pure functions apart from throwing ValidationError, so they are easy to test.
 */

import { ValidationError } from './repo.js';

/** Jira issue key, e.g. PLAT-123. */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** A Confluence page id: digits only. */
const PAGE_ID = /^\d{1,19}$/;

/**
 * Turns one reference into a source: its type, id and a short title. No URL is
 * stored or returned here; links are built from the real site URL when shown
 * (see site.js).
 *
 * @param {string} reference - What the person gave.
 * @param {object} [options]
 * @param {string} [options.siteUrl] - Real site origin, or '' when unknown. When
 *   unknown, any https *.atlassian.net host is accepted (only the id is kept).
 * @param {string} [options.field] - Input name for error messages.
 * @param {boolean} [options.allowPageId] - Accept a bare Confluence page id.
 * @returns {{ type: 'jira-issue'|'confluence-page', id: string, title: string }}
 * @throws {ValidationError}
 */
export function parseSourceReference(reference, { siteUrl = '', field = 'source', allowPageId = false } = {}) {
  const value = typeof reference === 'string' ? reference.trim() : '';
  const fail = (message) => {
    throw new ValidationError(
      field,
      message ?? `Could not recognise "${value}" as a Confluence page URL, Jira issue URL or Jira issue key.`,
    );
  };
  if (!value) return fail(`The "${field}" input is required and cannot be empty.`);

  if (ISSUE_KEY.test(value.toUpperCase())) {
    const key = value.toUpperCase();
    return { type: 'jira-issue', id: key, title: key };
  }
  if (allowPageId && PAGE_ID.test(value)) {
    return { type: 'confluence-page', id: value, title: `Confluence page ${value}` };
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    return fail();
  }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.atlassian.net')) return fail();
  if (siteUrl && url.origin !== siteUrl) {
    return fail(
      `The link "${value}" points to ${url.hostname}, not this site (${new URL(siteUrl).hostname}). ` +
        'Pass the Jira issue key (for example PLAT-12) or a link copied from this site.',
    );
  }

  if (url.pathname.startsWith('/wiki/')) {
    // Short links such as /wiki/x/AbCdE hide the page id; it cannot be found without opening the page.
    if (/^\/wiki\/x\//.test(url.pathname)) {
      return fail(
        `"${value}" is a short link, and its page cannot be identified from it. Open the page and copy its full address, or give the page id.`,
      );
    }
    // /wiki/spaces/KEY/pages/12345/Title, /wiki/spaces/KEY/pages/edit-v2/12345, or ?pageId=12345
    const pageId = url.pathname.match(/\/pages\/(?:edit-v2\/)?(\d+)/)?.[1] ?? url.searchParams.get('pageId');
    if (!pageId || !PAGE_ID.test(pageId)) return fail();
    return { type: 'confluence-page', id: pageId, title: `Confluence page ${pageId}` };
  }

  const issueKey = (
    url.pathname.match(/\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/)?.[1] ??
    url.pathname.match(/\/issues\/([A-Za-z][A-Za-z0-9_]*-\d+)/)?.[1] ??
    url.searchParams.get('selectedIssue') ??
    ''
  ).toUpperCase();
  if (!ISSUE_KEY.test(issueKey)) return fail();
  return { type: 'jira-issue', id: issueKey, title: issueKey };
}
