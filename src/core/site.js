/**
 * Site URL and source links.
 *
 * Decisions store only the identity of a source (a Jira issue key or a
 * Confluence page id), never a full URL. Links are built at display time from
 * the real site URL. That way a made-up or outdated host (for example the
 * "your-domain.atlassian.net" placeholder that language models copy from
 * Atlassian's docs) can never end up in a stored record or in a link.
 *
 * Where the site URL comes from: Forge function contexts and getAppContext()
 * only carry ids (cloudId, installation ARI), not the site URL. Jira's
 * "Get Jira instance info" endpoint (GET /rest/api/3/serverInfo) returns it
 * as `baseUrl`. The call is made as the app because it is site metadata, not
 * user data, and it needs no user permission.
 */

import { asApp, route } from '@forge/api';

/**
 * The site URL rarely changes, so it is cached for the lifetime of the
 * function container. A failed lookup is not cached, so the next call retries.
 * @type {Promise<string> | undefined}
 */
let cachedSiteUrl;

/**
 * Reads the site URL from Jira.
 * @returns {Promise<string>} Origin such as "https://example.atlassian.net".
 */
async function fetchSiteUrl() {
  const response = await asApp().requestJira(route`/rest/api/3/serverInfo`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`serverInfo returned HTTP ${response.status}`);
  const { baseUrl } = await response.json();
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:') throw new Error('serverInfo baseUrl is not https');
  return url.origin;
}

/**
 * Returns the site URL, or '' if it cannot be read. Callers must cope with ''
 * by showing sources without links; a missing link is better than a wrong one.
 * @returns {Promise<string>}
 */
export async function getSiteUrl() {
  if (!cachedSiteUrl) {
    cachedSiteUrl = fetchSiteUrl().catch((error) => {
      cachedSiteUrl = undefined;
      console.error(`[site] could not read the site URL: ${error.message}`);
      return '';
    });
  }
  return cachedSiteUrl;
}

/** Test helper: forget the cached site URL. */
export function resetSiteUrlCache() {
  cachedSiteUrl = undefined;
}

/**
 * Builds the link for a stored source, or '' when there is none.
 * @param {{ type: string, id?: string }} source
 * @param {string} siteUrl - From getSiteUrl().
 */
export function sourceUrl(source, siteUrl) {
  if (!siteUrl || !source?.id) return '';
  const id = encodeURIComponent(source.id);
  if (source.type === 'jira-issue') return `${siteUrl}/browse/${id}`;
  if (source.type === 'confluence-page') return `${siteUrl}/wiki/pages/viewpage.action?pageId=${id}`;
  return ''; // 'demo' sources have nothing to link to
}

/** Escapes characters that would break markdown link text. */
function markdownText(value) {
  return String(value).replace(/([\\[\]])/g, '\\$1');
}

/**
 * Shapes a stored source for output. Any `url` saved by older versions is
 * ignored and rebuilt from the site URL.
 *
 * `markdown` is a ready-made link such as "[PLAT-12](https://.../browse/PLAT-12)"
 * so the agent never has to assemble links (or invent hosts) itself.
 *
 * @param {{ type: string, id?: string, title?: string }} source
 * @param {string} siteUrl
 */
export function presentSource(source, siteUrl) {
  const title = source.title || source.id || 'Untitled source';
  const url = sourceUrl(source, siteUrl);
  return {
    type: source.type,
    id: source.id ?? '',
    title,
    url,
    markdown: url ? `[${markdownText(title)}](${url})` : markdownText(title),
  };
}
