/**
 * Parsing and validation of Rovo action inputs.
 *
 * Rovo action inputs can only be string, integer, number or boolean (Forge
 * docs), so lists arrive as delimited text, for example:
 *   tags:          "auth, sso"
 *   alternatives:  "Auth0: too expensive; Build our own: security risk"
 *   sourceUrls:    "https://site.atlassian.net/browse/PLAT-12, PLAT-14"
 *
 * Inputs are filled in by a language model (or an external MCP client), so
 * treat every value as untrusted: it may be missing, have the wrong type, or
 * be badly formatted. Anything invalid raises a ValidationError naming the
 * input, which the action returns to the agent as a readable message.
 */

import { ValidationError } from '../core/repo.js';
import { parseSourceReference } from '../core/sourceRef.js';

/** Maximum lengths, to keep records readable and well under storage limits. */
export const LIMITS = Object.freeze({
  title: 200,
  text: 5000, // decision, rationale, reason
  query: 5000, // query and proposal text (longer input is cut, not rejected)
  listItems: 20, // tags, alternatives, sources
});

/** Jira project key, e.g. PLAT. */
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,49}$/;

/**
 * Returns a trimmed string. Numbers are accepted (models sometimes send them);
 * anything else becomes ''.
 * @param {unknown} value
 */
export function asText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * Required text input with a maximum length.
 * @param {Record<string, unknown>} payload
 * @param {string} field
 * @param {number} max
 */
export function requiredText(payload, field, max) {
  const value = asText(payload[field]);
  if (!value) throw new ValidationError(field, `The "${field}" input is required and cannot be empty.`);
  if (value.length > max) {
    throw new ValidationError(field, `The "${field}" input is too long (${value.length} characters, maximum ${max}).`);
  }
  return value;
}

/**
 * Optional text input with a maximum length. Returns '' when it is missing or
 * blank, and rejects (rather than cuts) text that is too long.
 * @param {Record<string, unknown>} payload
 * @param {string} field
 * @param {number} max
 */
export function optionalText(payload, field, max) {
  const value = asText(payload[field]);
  if (value.length > max) {
    throw new ValidationError(field, `The "${field}" input is too long (${value.length} characters, maximum ${max}).`);
  }
  return value;
}

/**
 * Free text used for matching. Long text is cut to LIMITS.query rather than
 * rejected, because only the words matter for scoring.
 * @param {unknown} value
 */
export function queryText(value) {
  return asText(value).slice(0, LIMITS.query);
}

/**
 * Accepts true/false and their common text forms ("true", "yes").
 * @param {unknown} value
 */
export function asBoolean(value) {
  if (typeof value === 'boolean') return value;
  return ['true', 'yes', '1'].includes(asText(value).toLowerCase());
}

/**
 * Project key from the input, falling back to the Jira context of the chat
 * (present when Rovo is opened on an issue). Returns '' when neither exists.
 * @param {Record<string, any>} payload
 */
export function projectKeyFrom(payload) {
  const raw = asText(payload.projectKey) || asText(payload.context?.jira?.projectKey);
  if (!raw) return '';
  const key = raw.toUpperCase();
  if (!PROJECT_KEY.test(key)) {
    throw new ValidationError('projectKey', `"${raw}" is not a valid Jira project key (for example PLAT).`);
  }
  return key;
}

/**
 * Splits delimited text into trimmed, non-empty items.
 * @param {unknown} value
 * @param {RegExp} separator
 * @param {string} field - For the error message.
 */
function splitList(value, separator, field) {
  const items = asText(value)
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
  if (items.length > LIMITS.listItems) {
    throw new ValidationError(field, `The "${field}" input has ${items.length} items; the maximum is ${LIMITS.listItems}.`);
  }
  return items;
}

/** "auth, SSO" -> ["auth", "sso"] (repo.js lowercases and de-duplicates). */
export function parseTags(value) {
  return splitList(value, /[,;\n]/, 'tags');
}

/**
 * "Auth0: too expensive; Build our own" ->
 *   [{ option: "Auth0", reason: "too expensive" }, { option: "Build our own" }]
 * Items are separated by ";" or new lines; the first ":" separates the
 * option from the reason.
 */
export function parseAlternatives(value) {
  return splitList(value, /[;\n]/, 'alternatives').map((item) => {
    const colon = item.indexOf(':');
    if (colon === -1) return { option: item };
    return { option: item.slice(0, colon).trim(), reason: item.slice(colon + 1).trim() };
  });
}

/**
 * "https://site.atlassian.net/browse/PLAT-1, PLAT-2" -> source objects,
 * de-duplicated by type and id.
 * @param {unknown} value - Raw `sourceUrls` input.
 * @param {string} [siteUrl] - Real site origin, see parseSourceReference.
 */
export function parseSources(value, siteUrl = '') {
  const seen = new Set();
  const sources = [];
  for (const reference of splitList(value, /[\s,;]+/, 'sourceUrls')) {
    const source = parseSourceReference(reference, { siteUrl, field: 'sourceUrls', allowPageId: true });
    const id = `${source.type}:${source.id}`;
    if (!seen.has(id)) {
      seen.add(id);
      sources.push(source);
    }
  }
  return sources;
}

/**
 * The calling user's Atlassian account id, from the Forge invocation context.
 * Never taken from inputs: the model fills inputs and could get it wrong
 * (Forge docs advise reading the accountId from the context).
 *
 * @param {Record<string, any>} context - Second argument of the handler.
 */
export function accountIdFrom(context) {
  const accountId = asText(context?.principal?.accountId) || asText(context?.accountId);
  if (!accountId) {
    throw new ValidationError('accountId', 'Precedent could not identify the signed-in user, so nothing was saved.');
  }
  return accountId;
}
