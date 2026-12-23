/**
 * Decision and alert persistence for Precedent.
 *
 * This is the ONLY file in the app that imports `@forge/kvs`. Every other part
 * of the app (Rovo actions, the issue-created trigger, the UI resolvers) calls
 * the functions exported here, so storage rules live in one place.
 *
 * Storage backend: the Forge Custom Entity Store. The entities `decision` and
 * `alert`, their attributes and their indexes are declared in `manifest.yml`
 * under `app.storage.entities`. Keep the two in sync: the store rejects
 * attributes whose type does not match the manifest.
 *
 * Rules of the Custom Entity Store that shape this code (Forge docs):
 * - A `string` attribute must not be empty or whitespace-only, and `null` is
 *   never allowed. We therefore drop empty optional values before writing and
 *   put sensible defaults back when reading.
 * - Keys must match /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/ and be at most 500 chars.
 * - `get` is strongly consistent. `query` is eventually consistent, so a record
 *   written a moment ago may not appear in a list straight away.
 * - A query returns at most 100 results per page, so lists are paginated with
 *   a cursor.
 *
 * Testing: `createRepo` accepts a fake store so the logic can be unit-tested
 * without the Forge runtime (see tests/repo.test.js).
 */

import { kvs, Filter, FilterConditions, Sort } from '@forge/kvs';

/** Entity names, as declared in manifest.yml. */
export const DECISION_ENTITY = 'decision';
export const ALERT_ENTITY = 'alert';

/** Allowed values for `decision.status`. */
export const DECISION_STATUSES = Object.freeze(['active', 'superseded', 'reversed']);

/** Allowed values for `alert.verdict`. A `none` verdict never creates an alert. */
export const ALERT_VERDICTS = Object.freeze(['possible', 'likely']);

/** Allowed values for `alert.state`. */
export const ALERT_STATES = Object.freeze(['open', 'reaffirmed', 'superseded', 'dismissed']);

/** Allowed values for `decision.sources[].type`. */
export const SOURCE_TYPES = Object.freeze(['confluence-page', 'jira-issue', 'demo']);

/** Key format enforced by the Custom Entity Store (copied from the Forge docs). */
const KEY_PATTERN = /^(?!\s+$)[a-zA-Z0-9:._\s\-#]+$/;
const MAX_KEY_LENGTH = 500;

/** Largest page size the Custom Entity Store allows for a query. */
const PAGE_SIZE = 100;

/**
 * Safety cap on pages read by one list call (100 x 50 = 5,000 records). The
 * design assumes tens to a few hundred decisions per site, so hitting this cap
 * means something is wrong and we fail loudly rather than loop for a long time.
 */
const MAX_PAGES = 50;

/**
 * How long an alert must have had no comment before a repeat event retries it.
 * See claimAlertForRetry. Forge functions time out after 25 seconds by default.
 */
export const RETRY_AFTER_MS = 60 * 1000;

/** Fields a caller may change on an existing decision via `updateDecision`. */
const DECISION_UPDATABLE_FIELDS = Object.freeze([
  'title',
  'decision',
  'rationale',
  'alternatives',
  'status',
  'supersededBy',
  'supersedeReason',
  'projectKey',
  'decidedAt',
  'tags',
  'sources',
  'inheritedSources',
  'isDemo',
]);

/** Fields a caller may change on an existing alert via `updateAlert`. */
const ALERT_UPDATABLE_FIELDS = Object.freeze(['score', 'verdict', 'state', 'commentId']);

/**
 * Thrown when input is missing or malformed. `field` names the offending input
 * so actions can tell the user exactly what to fix (requirement R1.3).
 */
export class ValidationError extends Error {
  /**
   * @param {string} field - Name of the invalid input field.
   * @param {string} message - Human-readable explanation.
   */
  constructor(field, message) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
  }
}

/** Thrown when an update targets a record that does not exist. */
export class NotFoundError extends Error {
  /**
   * @param {string} entity - Entity name, e.g. 'decision'.
   * @param {string} id - The id or key that was looked up.
   */
  constructor(entity, id) {
    super(`No ${entity} found with id "${id}".`);
    this.name = 'NotFoundError';
    this.entity = entity;
    this.id = id;
  }
}

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

/**
 * Returns a trimmed string, or '' for anything that is not a string.
 * @param {unknown} value
 * @returns {string}
 */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Removes properties the Custom Entity Store would reject or that carry no
 * information: undefined, null, empty strings and empty arrays.
 * @param {Record<string, unknown>} record
 * @returns {Record<string, unknown>} A new object.
 */
function compact(record) {
  const result = {};
  for (const [name, value] of Object.entries(record)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    result[name] = value;
  }
  return result;
}

/**
 * Validates that a required text field is present and returns it trimmed.
 * @param {Record<string, unknown>} input
 * @param {string} field
 * @returns {string}
 */
function requireText(input, field) {
  const value = text(input[field]);
  if (!value) {
    throw new ValidationError(field, `The "${field}" field is required and cannot be empty.`);
  }
  return value;
}

/**
 * Validates that `value` is one of `allowed`.
 * @param {string} field
 * @param {unknown} value
 * @param {readonly string[]} allowed
 * @returns {string}
 */
function requireOneOf(field, value, allowed) {
  if (!allowed.includes(value)) {
    throw new ValidationError(
      field,
      `The "${field}" field must be one of: ${allowed.join(', ')}. Received "${value}".`,
    );
  }
  return /** @type {string} */ (value);
}

/**
 * Converts a date-like input into a full ISO 8601 string, so that dates sort
 * correctly as strings in the `decidedAt` / `createdAt` index ranges.
 * An empty input returns `fallback`.
 * @param {string} field
 * @param {unknown} value
 * @param {string} fallback - ISO string to use when no value is given.
 * @returns {string}
 */
function toIsoString(field, value, fallback) {
  const raw = text(value);
  if (!raw) return fallback;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError(field, `The "${field}" field must be a valid date. Received "${raw}".`);
  }
  return parsed.toISOString();
}

/**
 * Throws if `key` cannot be used as a Custom Entity Store key.
 * @param {string} field - Input name to report in the error.
 * @param {string} key
 */
function assertValidKey(field, key) {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH || !KEY_PATTERN.test(key)) {
    throw new ValidationError(field, `The "${field}" value "${key}" contains characters that cannot be stored.`);
  }
}

// ---------------------------------------------------------------------------
// Decision normalisation
// ---------------------------------------------------------------------------

/**
 * Cleans the `alternatives` list: keeps entries that name an option.
 * Parsing the "option: reason; option: reason" text format is the job of the
 * action layer; the repository only accepts arrays.
 * @param {unknown} value
 * @returns {{ option: string, reason?: string }[]}
 */
function normaliseAlternatives(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ValidationError('alternatives', 'The "alternatives" field must be a list.');
  }
  return value
    .map((item) => compact({ option: text(item?.option), reason: text(item?.reason) }))
    .filter((item) => item.option);
}

/**
 * Cleans the `tags` list: lowercase, trimmed, no blanks, no duplicates.
 * @param {unknown} value
 * @returns {string[]}
 */
function normaliseTags(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ValidationError('tags', 'The "tags" field must be a list.');
  }
  const tags = value.map((tag) => text(tag).toLowerCase()).filter(Boolean);
  return [...new Set(tags)];
}

/**
 * Cleans the `sources` list. Each source needs a known type and at least an
 * id or a url, otherwise nobody could follow it.
 * @param {unknown} value
 * @returns {{ type: string, id?: string, title?: string, url?: string }[]}
 */
function normaliseSources(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ValidationError('sources', 'The "sources" field must be a list.');
  }
  return value.map((item, index) => {
    // Only the identity of a source is stored, never a URL. Links are built
    // from the real site URL when displayed (see src/core/site.js), so a
    // wrong host can never be saved. A `url` in the input is ignored.
    const source = compact({
      type: text(item?.type),
      id: text(item?.id),
      title: text(item?.title),
    });
    requireOneOf(`sources[${index}].type`, source.type, SOURCE_TYPES);
    if (!source.id) {
      throw new ValidationError(`sources[${index}]`, 'Each source needs an id (Jira issue key or Confluence page id).');
    }
    if (source.type === 'jira-issue') {
      source.id = source.id.toUpperCase();
      if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(source.id)) {
        throw new ValidationError(`sources[${index}].id`, `"${source.id}" is not a Jira issue key.`);
      }
    }
    if (source.type === 'confluence-page' && !/^\d+$/.test(source.id)) {
      throw new ValidationError(`sources[${index}].id`, `"${source.id}" is not a Confluence page id.`);
    }
    return source;
  });
}

/**
 * Validates and cleans a full decision record (everything except its id).
 * Used for both creates and updates, so the rules are the same either way.
 * @param {Record<string, unknown>} raw
 * @returns {Record<string, unknown>} Value ready to write to the store.
 */
function normaliseDecision(raw) {
  const status = requireOneOf('status', raw.status, DECISION_STATUSES);
  if (raw.isDemo !== undefined && raw.isDemo !== null && typeof raw.isDemo !== 'boolean') {
    throw new ValidationError('isDemo', 'The "isDemo" field must be true or false.');
  }

  return compact({
    title: requireText(raw, 'title'),
    decision: requireText(raw, 'decision'),
    rationale: requireText(raw, 'rationale'),
    alternatives: normaliseAlternatives(raw.alternatives),
    status,
    supersededBy: text(raw.supersededBy),
    supersedeReason: text(raw.supersedeReason),
    // Jira project keys are upper case; normalising keeps index lookups exact.
    projectKey: text(raw.projectKey).toUpperCase(),
    ownerAccountId: requireText(raw, 'ownerAccountId'),
    decidedAt: toIsoString('decidedAt', raw.decidedAt, /** @type {string} */ (raw.createdAt)),
    tags: normaliseTags(raw.tags),
    sources: normaliseSources(raw.sources),
    inheritedSources: normaliseSources(raw.inheritedSources),
    // Always store a real boolean so demo clean-up can rely on it.
    isDemo: raw.isDemo === true,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  });
}

/**
 * Turns a stored value back into the shape the rest of the app expects:
 * adds the id and restores defaults for optional values dropped on write.
 * @param {string} id - Entity key.
 * @param {Record<string, unknown>} value - Stored value.
 */
function toDecision(id, value) {
  return {
    id,
    supersededBy: '',
    supersedeReason: '',
    projectKey: '',
    ...value,
    alternatives: Array.isArray(value.alternatives) ? value.alternatives : [],
    tags: Array.isArray(value.tags) ? value.tags : [],
    sources: Array.isArray(value.sources) ? value.sources : [],
    inheritedSources: Array.isArray(value.inheritedSources) ? value.inheritedSources : [],
    isDemo: value.isDemo === true,
  };
}

// ---------------------------------------------------------------------------
// Alert normalisation
// ---------------------------------------------------------------------------

/**
 * Builds the alert key. One key per (issue, decision) pair means writing the
 * same pair twice can never create a duplicate record (requirement R5.3).
 * @param {string} issueKey
 * @param {string} decisionId
 * @returns {string}
 */
export function alertKey(issueKey, decisionId) {
  return `alert#${issueKey}#${decisionId}`;
}

/**
 * Validates and cleans a full alert record.
 * @param {Record<string, unknown>} raw
 * @returns {Record<string, unknown>}
 */
function normaliseAlert(raw) {
  const score = raw.score;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) {
    throw new ValidationError('score', 'The "score" field must be a number of 0 or more.');
  }
  return compact({
    issueKey: requireText(raw, 'issueKey'),
    decisionId: requireText(raw, 'decisionId'),
    score,
    verdict: requireOneOf('verdict', raw.verdict, ALERT_VERDICTS),
    state: requireOneOf('state', raw.state, ALERT_STATES),
    commentId: text(raw.commentId),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  });
}

/**
 * Restores defaults for optional alert values dropped on write.
 * @param {string} key - Entity key.
 * @param {Record<string, unknown>} value - Stored value.
 */
function toAlert(key, value) {
  return { key, commentId: '', ...value };
}

/**
 * Throws a ValidationError if `patch` contains fields that may not be changed.
 * @param {Record<string, unknown>} patch
 * @param {readonly string[]} allowed
 */
function assertPatchFields(patch, allowed) {
  if (!patch || typeof patch !== 'object') {
    throw new ValidationError('patch', 'Updates must be passed as an object.');
  }
  for (const field of Object.keys(patch)) {
    if (!allowed.includes(field)) {
      throw new ValidationError(field, `The "${field}" field cannot be updated.`);
    }
  }
}

/**
 * Sort helper: newest first by an ISO date field, then by key for stability.
 * ISO 8601 strings in UTC sort correctly as plain strings.
 * @param {string} field
 */
function newestFirst(field) {
  return (a, b) => {
    if (a[field] !== b[field]) return a[field] < b[field] ? 1 : -1;
    const aKey = a.id ?? a.key;
    const bKey = b.id ?? b.key;
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
  };
}

// ---------------------------------------------------------------------------
// Repository factory
// ---------------------------------------------------------------------------

/**
 * Creates a repository bound to a storage backend.
 *
 * @param {object} [options]
 * @param {typeof kvs} [options.store] - Storage client. Defaults to the real
 *   Forge `kvs`; tests pass an in-memory fake with the same API.
 * @param {() => Date} [options.now] - Clock, injectable for tests.
 * @param {() => string} [options.newDecisionId] - Id generator, injectable for tests.
 */
export function createRepo({
  store = kvs,
  now = () => new Date(),
  newDecisionId = () => `d_${globalThis.crypto.randomUUID()}`,
} = {}) {
  /**
   * Reads every record of one index partition, following cursors page by page.
   * @param {string} entityName
   * @param {string} indexName
   * @param {unknown[]} partition - Values for the index partition attributes.
   * @returns {Promise<{ key: string, value: object }[]>}
   */
  async function queryAll(entityName, indexName, partition) {
    const results = [];
    let cursor;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      let query = store
        .entity(entityName)
        .query()
        .index(indexName, { partition })
        .sort(Sort.DESC)
        .limit(PAGE_SIZE);
      if (cursor) query = query.cursor(cursor);

      const response = await query.getMany();
      results.push(...response.results);
      cursor = response.nextCursor;
      if (!cursor) return results;
    }
    throw new Error(
      `Stopped reading ${entityName} index ${indexName} after ${MAX_PAGES * PAGE_SIZE} records.`,
    );
  }

  // ----------------------------- decisions --------------------------------

  /**
   * Stores a new decision (requirements R1.1, R1.2).
   *
   * @param {object} input
   * @param {string} input.title - Required.
   * @param {string} input.decision - Required. What was decided.
   * @param {string} input.rationale - Required. Why.
   * @param {{option: string, reason?: string}[]} [input.alternatives]
   * @param {string[]} [input.tags]
   * @param {string} [input.projectKey]
   * @param {{type: string, id?: string, title?: string, url?: string}[]} [input.sources]
   * @param {string} [input.decidedAt] - Any parseable date. Defaults to now.
   * @param {string} [input.status] - Defaults to 'active'. Seed data may pass others.
   * @param {string} [input.supersededBy]
   * @param {string} [input.supersedeReason]
   * @param {boolean} [input.isDemo]
   * @param {object} context
   * @param {string} context.ownerAccountId - Account id of the caller. Taken
   *   from the Forge invocation context, never from user input.
   * @returns {Promise<object>} The stored decision including its `id`.
   */
  async function createDecision(input, { ownerAccountId } = {}) {
    const timestamp = now().toISOString();
    const value = normaliseDecision({
      ...input,
      // Decisions people record are never demo data, whatever the input says.
      // Only the demo seed (createDecisionWithId) can create demo decisions.
      isDemo: false,
      status: input?.status ?? 'active',
      ownerAccountId,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const id = newDecisionId();
    assertValidKey('id', id);
    await store.entity(DECISION_ENTITY).set(id, value);
    return toDecision(id, value);
  }

  /**
   * Stores a decision under a FIXED id, unless that id is already taken.
   * Used by the demo data, so loading it twice (or two people clicking at the
   * same moment) cannot create duplicates: the second write is refused, and
   * the record that is already there is returned instead.
   *
   * Unlike createDecision, `input` may carry a status (`superseded`) and the
   * link to its replacement (`supersededBy`, `supersedeReason`), so a seed can
   * describe a decision history.
   *
   * @param {string} id - Key to store under, e.g. "d_demo_db".
   * @param {object} input - Same fields as createDecision.
   * @param {object} context
   * @param {string} context.ownerAccountId
   * @returns {Promise<{ decision: object, created: boolean }>}
   */
  async function createDecisionWithId(id, input, { ownerAccountId } = {}) {
    assertValidKey('id', id);
    const timestamp = now().toISOString();
    const value = normaliseDecision({
      ...input,
      status: input?.status ?? 'active',
      ownerAccountId,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    try {
      await store.entity(DECISION_ENTITY).set(id, value, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (error) {
      // Refused because the id exists (not an error), or a real storage failure.
      const existing = await store.entity(DECISION_ENTITY).get(id);
      if (existing) return { decision: toDecision(id, existing), created: false };
      throw error;
    }
    return { decision: toDecision(id, value), created: true };
  }

  /**
   * Reads one decision by id (strongly consistent).
   * @param {string} id
   * @returns {Promise<object|null>} The decision, or null if it does not exist.
   */
  async function getDecision(id) {
    const cleanId = text(id);
    if (!cleanId) throw new ValidationError('id', 'The "id" field is required.');
    assertValidKey('id', cleanId);
    const value = await store.entity(DECISION_ENTITY).get(cleanId);
    return value ? toDecision(cleanId, value) : null;
  }

  /**
   * Lists decisions, newest `decidedAt` first.
   *
   * @param {object} [filter]
   * @param {string} [filter.status] - Only this status. Omit for all statuses.
   * @param {string} [filter.projectKey] - Only this project. Omit for all projects.
   * @returns {Promise<object[]>}
   */
  async function listDecisions({ status, projectKey } = {}) {
    const statuses = status ? [requireOneOf('status', status, DECISION_STATUSES)] : DECISION_STATUSES;
    const project = text(projectKey).toUpperCase();

    // One query per status: the indexes partition on status, and a partition
    // value is mandatory when querying a partitioned index.
    const pages = await Promise.all(
      statuses.map((oneStatus) =>
        project
          ? queryAll(DECISION_ENTITY, 'by-project-status', [project, oneStatus])
          : queryAll(DECISION_ENTITY, 'by-status', [oneStatus]),
      ),
    );

    return pages
      .flat()
      .map((result) => toDecision(result.key, result.value))
      .sort(newestFirst('decidedAt'));
  }

  /**
   * Changes fields of an existing decision and bumps `updatedAt`.
   * Pass `null` or '' for an optional field to clear it. Required fields
   * (title, decision, rationale) cannot be cleared.
   *
   * @param {string} id
   * @param {object} patch - Subset of DECISION_UPDATABLE_FIELDS.
   * @returns {Promise<object>} The updated decision.
   */
  async function updateDecision(id, patch) {
    assertPatchFields(patch, DECISION_UPDATABLE_FIELDS);
    const existing = await getDecision(id);
    if (!existing) throw new NotFoundError(DECISION_ENTITY, id);

    const { id: existingId, ...existingValue } = existing;
    const value = normaliseDecision({
      ...existingValue,
      ...patch,
      updatedAt: now().toISOString(),
    });
    await store.entity(DECISION_ENTITY).set(existingId, value);
    return toDecision(existingId, value);
  }

  /**
   * Loads the decision being superseded and checks it is still active.
   * Shared by both supersede paths so the messages are the same.
   * @param {string} oldId
   * @returns {Promise<object>} The active decision.
   */
  async function loadSupersedable(oldId) {
    const old = await getDecision(oldId);
    if (!old) throw new NotFoundError(DECISION_ENTITY, oldId);
    if (old.status !== 'active') {
      let replacedBy = '';
      if (old.supersededBy) {
        const replacement = await getDecision(old.supersededBy).catch(() => null);
        replacedBy = replacement
          ? ` It was already replaced by "${replacement.title}" (id ${replacement.id}).`
          : ` It was already replaced by ${old.supersededBy}.`;
      }
      throw new ValidationError(
        'decisionId',
        `Decision "${old.title}" is already ${old.status} and cannot be superseded again.${replacedBy}`,
      );
    }
    return old;
  }

  /**
   * Marks an active decision as superseded by ANOTHER EXISTING active decision
   * (for example one that was just recorded and turned out to overlap it).
   * No new record is created and the replacement is not changed, so it keeps
   * its own sources.
   *
   * One storage transaction updates the old decision only if it is still
   * active, and also checks that the replacement is still active, so a
   * concurrent change to either record fails the whole operation.
   *
   * @param {string} oldId - Decision being superseded.
   * @param {string} replacementId - Existing active decision that replaces it.
   * @param {object} context
   * @param {string} context.reason - Why it is being replaced. Required.
   * @returns {Promise<{ newDecision: object, oldDecision: object }>}
   *   `newDecision` is the (unchanged) replacement.
   */
  async function supersedeWithExisting(oldId, replacementId, { reason } = {}) {
    const supersedeReason = requireText({ reason }, 'reason');
    const cleanOldId = text(oldId);
    const cleanReplacementId = text(replacementId);
    if (!cleanReplacementId) throw new ValidationError('replacementId', 'The "replacementId" field is required.');
    if (cleanOldId === cleanReplacementId) {
      throw new ValidationError(
        'replacementId',
        'A decision cannot supersede itself. decisionId and replacementId must be different decisions.',
      );
    }

    const old = await loadSupersedable(cleanOldId);
    const replacement = await getDecision(cleanReplacementId);
    if (!replacement) {
      throw new ValidationError(
        'replacementId',
        `No decision found with id "${cleanReplacementId}" to use as the replacement.`,
      );
    }
    if (replacement.status !== 'active') {
      throw new ValidationError(
        'replacementId',
        `The replacement "${replacement.title}" is ${replacement.status}, not active, so it cannot replace another decision.`,
      );
    }

    const { id: existingId, ...oldValue } = old;
    const updatedOldValue = normaliseDecision({
      ...oldValue,
      status: 'superseded',
      supersededBy: replacement.id,
      supersedeReason,
      updatedAt: now().toISOString(),
    });
    const stillActive = () => new Filter().and('status', FilterConditions.equalTo('active'));

    await store
      .transact()
      .set(existingId, updatedOldValue, { entityName: DECISION_ENTITY, conditions: stillActive() })
      .check(replacement.id, { entityName: DECISION_ENTITY, conditions: stillActive() })
      .execute();

    return { newDecision: replacement, oldDecision: toDecision(existingId, updatedOldValue) };
  }

  /**
   * Replaces an active decision with a new one (requirement R7.3).
   *
   * The old record is kept, marked `superseded` and linked to the new record.
   * Both writes run in ONE storage transaction, so either both happen or
   * neither does. The transaction also re-checks that the old decision is
   * still `active`, so two people superseding it at the same moment cannot
   * both succeed.
   *
   * Fields not given for the new decision are inherited from the old one:
   * projectKey and tags. The demo flag is NOT inherited: the new decision is
   * never demo data, even when it replaces a demo decision.
   *
   * Sources: if `input.sources` has entries, they become the new decision's
   * own sources. Otherwise the new decision gets no own sources and keeps the
   * old decision's sources as `inheritedSources`, so the evidence trail is not
   * lost but is never presented as the new decision's own. When the old
   * decision itself only had inherited sources, those are carried forward.
   *
   * @param {string} oldId - Id of the decision being replaced.
   * @param {object} input - New decision fields (title, decision, rationale required).
   * @param {object} context
   * @param {string} context.ownerAccountId - Caller; owns the new decision.
   * @param {string} context.reason - Why it is being replaced. Required.
   * @returns {Promise<{ newDecision: object, oldDecision: object }>}
   */
  async function supersedeDecision(oldId, input, { ownerAccountId, reason } = {}) {
    const supersedeReason = requireText({ reason }, 'reason');
    const old = await loadSupersedable(oldId);

    const timestamp = now().toISOString();
    const newId = newDecisionId();
    assertValidKey('id', newId);
    const ownSources = Array.isArray(input?.sources) ? input.sources : [];
    const inheritedSources =
      ownSources.length > 0 ? [] : old.sources.length > 0 ? old.sources : old.inheritedSources;

    const newValue = normaliseDecision({
      projectKey: old.projectKey,
      tags: old.tags,
      ...input,
      // A decision made by replacing another is somebody's own work, even when
      // the one it replaces is demo data. It must never be flagged as demo, or
      // removing the demo data would delete it.
      isDemo: false,
      sources: ownSources,
      inheritedSources,
      status: 'active',
      supersededBy: undefined,
      supersedeReason: undefined,
      ownerAccountId,
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    const { id: existingId, ...oldValue } = old;
    const updatedOldValue = normaliseDecision({
      ...oldValue,
      status: 'superseded',
      supersededBy: newId,
      supersedeReason,
      updatedAt: timestamp,
    });

    await store
      .transact()
      .set(newId, newValue, { entityName: DECISION_ENTITY })
      .set(existingId, updatedOldValue, {
        entityName: DECISION_ENTITY,
        // Fails the whole transaction if someone changed the status meanwhile.
        conditions: new Filter().and('status', FilterConditions.equalTo('active')),
      })
      .execute();

    return { newDecision: toDecision(newId, newValue), oldDecision: toDecision(existingId, updatedOldValue) };
  }

  /**
   * Deletes a decision by id. Succeeds whether or not the record exists
   * (same behaviour as the Custom Entity Store).
   * @param {string} id
   */
  async function deleteDecision(id) {
    const cleanId = text(id);
    if (!cleanId) throw new ValidationError('id', 'The "id" field is required.');
    assertValidKey('id', cleanId);
    await store.entity(DECISION_ENTITY).delete(cleanId);
  }

  // ------------------------------- alerts ---------------------------------

  /**
   * Reads the alert for one (issue, decision) pair.
   * @param {string} issueKey
   * @param {string} decisionId
   * @returns {Promise<object|null>}
   */
  async function getAlert(issueKey, decisionId) {
    const key = alertKey(text(issueKey), text(decisionId));
    assertValidKey('issueKey', key);
    const value = await store.entity(ALERT_ENTITY).get(key);
    return value ? toAlert(key, value) : null;
  }

  /**
   * Stores an alert unless one already exists for the same issue and decision.
   * The caller uses `created` to decide whether to post a Jira comment, which
   * is how a second comment for the same pair is avoided (requirement R5.3).
   *
   * Safe against the same event being delivered twice at the same moment:
   * the write uses `keyPolicy: 'FAIL_IF_EXISTS'`, so only one of two racing
   * calls can create the record. The loser sees the winner's record and
   * returns `created: false`.
   *
   * @param {object} input
   * @param {string} input.issueKey
   * @param {string} input.decisionId
   * @param {number} input.score
   * @param {'possible'|'likely'} input.verdict
   * @param {string} [input.state] - Defaults to 'open'.
   * @param {string} [input.commentId]
   * @returns {Promise<{ alert: object, created: boolean }>}
   */
  async function createAlert(input) {
    const existing = await getAlert(input?.issueKey, input?.decisionId);
    if (existing) return { alert: existing, created: false };

    const timestamp = now().toISOString();
    const value = normaliseAlert({
      ...input,
      state: input?.state ?? 'open',
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const key = alertKey(value.issueKey, value.decisionId);
    try {
      await store.entity(ALERT_ENTITY).set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (error) {
      // The write was refused. If the record exists now, another delivery
      // created it first, which is not an error. Anything else is.
      const winner = await store.entity(ALERT_ENTITY).get(key);
      if (winner) return { alert: toAlert(key, winner), created: false };
      throw error;
    }
    return { alert: toAlert(key, value), created: true };
  }

  /**
   * Lists alerts, newest first.
   *
   * @param {object} [filter]
   * @param {string} [filter.issueKey] - Only alerts for this issue.
   * @param {string} [filter.state] - Only alerts in this state.
   * @returns {Promise<object[]>}
   */
  async function listAlerts({ issueKey, state } = {}) {
    const issue = text(issueKey);
    const wantedState = state ? requireOneOf('state', state, ALERT_STATES) : undefined;

    let results;
    if (issue) {
      // An issue has only a handful of alerts, so filter state in memory.
      results = (await queryAll(ALERT_ENTITY, 'by-issue', [issue])).filter(
        (result) => !wantedState || result.value.state === wantedState,
      );
    } else {
      const states = wantedState ? [wantedState] : ALERT_STATES;
      results = (
        await Promise.all(states.map((oneState) => queryAll(ALERT_ENTITY, 'by-state', [oneState])))
      ).flat();
    }

    return results.map((result) => toAlert(result.key, result.value)).sort(newestFirst('createdAt'));
  }

  /**
   * Changes fields of an existing alert (for example its state or commentId).
   * @param {string} issueKey
   * @param {string} decisionId
   * @param {object} patch - Subset of ALERT_UPDATABLE_FIELDS.
   * @returns {Promise<object>} The updated alert.
   */
  async function updateAlert(issueKey, decisionId, patch) {
    assertPatchFields(patch, ALERT_UPDATABLE_FIELDS);
    const existing = await getAlert(issueKey, decisionId);
    if (!existing) throw new NotFoundError(ALERT_ENTITY, alertKey(issueKey, decisionId));

    const { key, ...existingValue } = existing;
    const value = normaliseAlert({
      ...existingValue,
      ...patch,
      updatedAt: now().toISOString(),
    });
    await store.entity(ALERT_ENTITY).set(key, value);
    return toAlert(key, value);
  }

  /**
   * Deletes the alert for one (issue, decision) pair. Succeeds whether or not
   * the alert exists.
   * @param {string} issueKey
   * @param {string} decisionId
   */
  async function deleteAlert(issueKey, decisionId) {
    const key = alertKey(text(issueKey), text(decisionId));
    assertValidKey('issueKey', key);
    await store.entity(ALERT_ENTITY).delete(key);
  }

  /**
   * Claims an alert whose Jira comment was never posted, so the caller can
   * try posting it again. Returns the claimed alert, or null when it must
   * not be retried now.
   *
   * An empty `commentId` means either "the comment failed" or "another
   * delivery is posting it right now". Two rules tell them apart safely:
   *   - Age: only alerts last updated more than `minAgeMs` ago qualify. A
   *     Forge function is stopped after 25 seconds by default, so after
   *     60 seconds nothing can still be posting.
   *   - Claim: the claim is a conditional write ("updatedAt is still the value
   *     I read"). Of several deliveries trying at once, only one succeeds, and
   *     the claim also bumps `updatedAt`, so later deliveries see a fresh
   *     alert and wait their turn.
   *
   * Only `open` alerts are claimed: a reaffirmed, superseded or dismissed
   * alert no longer needs a comment.
   *
   * @param {string} issueKey
   * @param {string} decisionId
   * @param {object} [options]
   * @param {number} [options.minAgeMs] - Defaults to RETRY_AFTER_MS.
   * @returns {Promise<object|null>}
   */
  async function claimAlertForRetry(issueKey, decisionId, { minAgeMs = RETRY_AFTER_MS } = {}) {
    const existing = await getAlert(issueKey, decisionId);
    if (!existing || existing.commentId || existing.state !== 'open') return null;
    if (now().getTime() - Date.parse(existing.updatedAt) < minAgeMs) return null;

    const { key, ...existingValue } = existing;
    const claimed = normaliseAlert({ ...existingValue, updatedAt: now().toISOString() });
    try {
      await store
        .transact()
        .set(key, claimed, {
          entityName: ALERT_ENTITY,
          conditions: new Filter().and('updatedAt', FilterConditions.equalTo(existing.updatedAt)),
        })
        .execute();
    } catch {
      // The condition failed (another delivery claimed it first) or storage
      // is unavailable. Either way this call must not post.
      return null;
    }
    return toAlert(key, claimed);
  }

  return {
    createDecision,
    createDecisionWithId,
    getDecision,
    listDecisions,
    updateDecision,
    supersedeDecision,
    supersedeWithExisting,
    deleteDecision,
    createAlert,
    getAlert,
    listAlerts,
    updateAlert,
    deleteAlert,
    claimAlertForRetry,
  };
}

/** Repository bound to the real Forge storage. Use this in app code. */
export const repo = createRepo();
