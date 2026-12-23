/**
 * Teamwork Graph sync (Task 10).
 *
 * Sends a minimal copy of some decisions to Atlassian's Teamwork Graph, so they
 * can show up in Rovo Search and Rovo Chat. It is strictly BEST EFFORT: a
 * problem here must never stop record-decision, supersede-decision, delete or
 * the ledger from working.
 *
 * WHICH DECISIONS (the ingestion rule)
 * Only decisions that are visible to EVERYONE in Precedent: demo decisions, and
 * decisions that have no real source. A decision with a Jira issue or Confluence
 * page as a source (own or inherited) is never sent. Reason: a connector cannot
 * check who is looking, so what it stores is visible to every user of the site
 * (`replicatesPermissions: false`). Task 5's per-source visibility rules cannot
 * be applied to it, so we only send what needs no such rule.
 *
 * WHAT IS SENT
 * The title and the status. Nothing else: no rationale, no decision text, no
 * alternatives, no tags, no owner. Plus a link back to the Decision Ledger.
 *
 * BEST EFFORT, HOW
 *   - Every public function catches everything and never throws or rejects.
 *   - Every SDK call has a short timeout; a call that hangs is abandoned.
 *   - With no connection (nobody has created one in Atlassian Administration),
 *     NO network call is made at all.
 *   - A response is always inspected: `success: false` and rejected objects are
 *     counted and reported, never ignored (Atlassian's own advice).
 *   - Logs carry counts and error kinds only, never a title.
 *   - Writes are idempotent (`updateSequenceNumber` comes from the decision's
 *     own `updatedAt`), so "sync all" repairs anything a failed call missed.
 */

import { getAppContext } from '@forge/api';
import { kvs } from '@forge/kvs';
import { graph as defaultSdk } from '@forge/teamwork-graph';
import { getSiteUrl } from './site.js';

/** The one object type this connector sends (see `objectTypes` in manifest.yml). */
export const OBJECT_TYPE = 'atlassian:document';

/** Where the connection (created by an admin) is remembered. */
export const CONNECTION_KEY = 'graph:connection';

/** The SDK accepts at most 100 objects, or 100 ids, per call. */
export const BATCH_SIZE = 100;

/** Time allowed for one SDK call made while someone waits (record, delete...). */
export const HOOK_TIMEOUT_MS = 3000;

/** Time allowed for one SDK call of a "sync all" or a backfill. */
export const SYNC_TIMEOUT_MS = 8000;

/** What a timed-out race resolves to. */
const TIMED_OUT = Symbol('timed-out');

/**
 * The allowed values of a document's `type.category`, UPPER CASE.
 *
 * Source: the installed SDK's own type, node_modules/@forge/teamwork-graph/
 * out/types/objects/document.d.ts (`DocumentCategory`), version 5.5.0. The
 * service reads the field as an enum called AtlassianDocumentCategory and
 * rejects anything else, including the lower case "document" that the connector
 * docs show. The SDK does not change the case: it sends the objects as given
 * (`JSON.stringify({ entities: objects, ... })`).
 */
export const DOCUMENT_CATEGORIES = Object.freeze([
  'FOLDER', 'DOCUMENT', 'PRESENTATION', 'SPREADSHEET', 'IMAGE', 'AUDIO', 'VIDEO', 'PDF',
  'SHORTCUT', 'CODE', 'ARCHIVE', 'FORM', 'WEB_PAGE', 'PAGE', 'BLOGPOST', 'OTHER',
]);

/** What a decision is sent as. */
export const DOCUMENT_CATEGORY = 'DOCUMENT';

/**
 * How much of an error message is kept. Atlassian's messages can be long (the
 * "not one of the values" message ends with the list of allowed values), and the
 * part that matters is often at the end, so reports keep a lot. Logs keep less.
 */
const MAX_REPORT_ERROR = 1500;
const MAX_LOG_ERROR = 200;

/** Cuts a message for a log line. */
const forLog = (message) => String(message ?? '').slice(0, MAX_LOG_ERROR);

/** Every test document ("probe") an earlier development version could have sent (for the one-time cleanup). */
export const PROBE_IDS = Object.freeze([
  'precedent-probe-plain',
  'precedent-probe-category-lower',
  'precedent-probe-category-upper',
  'precedent-probe-assoc-array',
  'precedent-probe-assoc-object',
]);

/** Most ids kept for a retry after a failed delete. */
const MAX_PENDING_DELETES = 500;

/** How many times a cleanup or a retry is attempted before it is dropped. */
const MAX_CLEANUP_ATTEMPTS = 3;
/** Fields whose VALUE is safe to show in a shape (a fixed word, never a person's text). */
const LITERAL_KEYS = new Set(['category', 'mimeType', 'associationType', 'schemaVersion', 'type']);

/**
 * Describes the structure of a request body WITHOUT any of its text: keys, value
 * types, the length of strings, and the value of a few fixed-word fields
 * (category, mime type, association type, principal type). Used for logs and for
 * the report, so a rejected request can be understood without ever printing a
 * decision title.
 *
 * Arrays are `{ array: n, of: <shape of the first item> }`.
 *
 * @param {unknown} value
 * @param {string} [key] - The key the value was found under.
 */
export function shapeOf(value, key = '') {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return { array: value.length, of: value.length > 0 ? shapeOf(value[0], key) : null };
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shapeOf(item, name)]));
  }
  if (typeof value === 'string') {
    return LITERAL_KEYS.has(key) && /^[A-Za-z0-9_:./-]{1,40}$/.test(value) ? value : `string(${value.length})`;
  }
  return typeof value; // number, boolean
}

// ---------------------------------------------------------------------------
// Which decisions, and what is sent
// ---------------------------------------------------------------------------

/**
 * True when the decision may be sent: every source it shows, own and inherited,
 * is a demo source. That includes a decision with no sources at all.
 *
 * @param {{ sources?: object[], inheritedSources?: object[] }} decision - Stored decision.
 */
export function isEligible(decision) {
  const sources = [...(decision?.sources ?? []), ...(decision?.inheritedSources ?? [])];
  return sources.every((source) => source?.type === 'demo');
}

/** "Active" / "Superseded" / "Reversed": the status as people read it. */
const statusText = (status) => (typeof status === 'string' && status ? status.charAt(0).toUpperCase() + status.slice(1) : 'Unknown');

/**
 * Builds the Teamwork Graph document for one decision.
 *
 * Only the title and the status leave Precedent. `permissions` grants everyone
 * on the site read access, which is why only decisions visible to everyone are
 * ever sent (see the top of this file).
 *
 * @param {object} decision - Stored decision.
 * @param {string} url - Where the title links to (the Decision Ledger).
 * @returns {object} A `types.DocumentObject`.
 */
export function toDocument(decision, url) {
  const updated = decision.updatedAt || decision.decidedAt || new Date().toISOString();
  const created = decision.createdAt || decision.decidedAt || updated;
  const sequence = Date.parse(updated);
  return {
    schemaVersion: '1.0',
    id: decision.id,
    // Larger wins ("last write wins"), so a replay of an old write is ignored.
    updateSequenceNumber: Number.isFinite(sequence) ? sequence : Date.now(),
    displayName: decision.title,
    url,
    createdAt: created,
    lastUpdatedAt: updated,
    permissions: [{ accessControls: [{ principals: [{ type: 'ATLASSIAN_WORKSPACE' }] }] }],
    [OBJECT_TYPE]: {
      type: { category: DOCUMENT_CATEGORY },
      content: { mimeType: 'text/plain', text: `Status: ${statusText(decision.status)}` },
      labels: [statusText(decision.status)],
    },
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Splits a list into chunks of `size`. */
function chunk(list, size) {
  const chunks = [];
  for (let index = 0; index < list.length; index += size) chunks.push(list.slice(index, index + size));
  return chunks;
}

/** Races a promise against a timer, and always clears the timer. */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** A short, safe description of an error for the log. */
function describe(error) {
  const name = error?.name ?? 'Error';
  const message = typeof error?.message === 'string' ? error.message.slice(0, 160) : '';
  return message ? `${name}: ${message}` : name;
}

/** The id of an accepted or rejected entry, whatever shape the SDK gave it. */
function idOf(entry) {
  const key = entry?.key ?? entry;
  const entityId = key?.entityId;
  if (typeof entityId === 'string') return entityId;
  if (entityId && typeof entityId === 'object') return entityId.entityId ?? Object.values(entityId)[0];
  return undefined;
}

/**
 * Reads a setObjects response without trusting it.
 * @returns {{ accepted: number, rejected: number, firstError: string, rejectedIds: string[], acceptedIds: string[] }}
 */
function readSetObjectsResponse(response, sent) {
  if (!response || typeof response !== 'object') {
    return { accepted: 0, rejected: sent, firstError: 'no response', rejectedIds: [], acceptedIds: [] };
  }
  if (response.success === false) {
    // A whole-request failure (for example HTTP 400 "Bad Request - Cannot deserialize
    // value of type ... not one of the values accepted for Enum class: [...]").
    // Keep the whole message: the useful part is at the end.
    const error = typeof response.error === 'string' ? response.error.slice(0, MAX_REPORT_ERROR) : 'the request failed';
    return { accepted: 0, rejected: sent, firstError: error, rejectedIds: [], acceptedIds: [] };
  }
  const rejected = Array.isArray(response.results?.rejected) ? response.results.rejected : [];
  const accepted = Array.isArray(response.results?.accepted) ? response.results.accepted : [];
  const firstError = rejected[0]?.errors?.[0]?.message;
  return {
    accepted: accepted.length > 0 ? accepted.length : Math.max(0, sent - rejected.length),
    rejected: rejected.length,
    firstError: typeof firstError === 'string' ? firstError.slice(0, MAX_REPORT_ERROR) : '',
    rejectedIds: rejected.map(idOf).filter(Boolean),
    acceptedIds: accepted.map(idOf).filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

/** Stores the connection in Forge key-value storage (needs the storage:app scope we already have). */
const defaultConnectionStore = {
  get: async () => (await kvs.get(CONNECTION_KEY)) ?? null,
  set: async (value) => kvs.set(CONNECTION_KEY, value),
  clear: async () => kvs.delete(CONNECTION_KEY),
};

/**
 * Where a decision links to: the Decision Ledger, a Jira global page whose URL
 * is `/jira/apps/{appId}/{environmentId}` (Atlassian's Jira global page docs).
 * Falls back to the site's Jira home when the ids cannot be read.
 */
async function defaultGetLedgerUrl() {
  const siteUrl = await getSiteUrl();
  try {
    const context = getAppContext();
    return `${siteUrl}/jira/apps/${context.appAri.appId}/${context.environmentAri.environmentId}`;
  } catch {
    return `${siteUrl}/jira`;
  }
}

/**
 * The development-only switch for the diagnostics. It is true ONLY when the app
 * is running in the DEVELOPMENT environment AND the environment variable
 * PRECEDENT_GRAPH_DIAGNOSTICS is "true". Production and staging can never turn
 * it on, whatever the variable says, and if the environment cannot be read the
 * answer is false.
 *
 * To turn it on in development: forge variables set -e development PRECEDENT_GRAPH_DIAGNOSTICS true
 */
export function defaultDiagnosticsAllowed() {
  try {
    return getAppContext().environmentType === 'DEVELOPMENT' && process.env.PRECEDENT_GRAPH_DIAGNOSTICS === 'true';
  } catch {
    return false;
  }
}
/**
 * Creates the Teamwork Graph client. Every dependency can be replaced in tests.
 *
 * @param {object} [options]
 * @param {typeof defaultSdk} [options.sdk] - The @forge/teamwork-graph `graph` object.
 * @param {{ get: Function, set: Function, clear: Function }} [options.connectionStore]
 * @param {() => Promise<string>} [options.getLedgerUrl]
 * @param {() => boolean} [options.diagnosticsAllowed] - The development-only switch.
 * @param {{ error: Function, warn: Function }} [options.logger]
 * @param {number} [options.hookTimeoutMs]
 * @param {number} [options.syncTimeoutMs]
 */
export function createGraphSync({
  sdk = defaultSdk,
  connectionStore = defaultConnectionStore,
  getLedgerUrl = defaultGetLedgerUrl,
  diagnosticsAllowed = defaultDiagnosticsAllowed,
  logger = console,
  hookTimeoutMs = HOOK_TIMEOUT_MS,
  syncTimeoutMs = SYNC_TIMEOUT_MS,
} = {}) {
  /**
   * Runs one SDK call with a timeout. Never throws.
   * @returns {Promise<{ ok: boolean, response?: any, reason?: 'timeout'|'error' }>}
   */
  async function call(label, run, ms) {
    try {
      const response = await withTimeout(Promise.resolve().then(run), ms);
      if (response === TIMED_OUT) {
        logger.error(`[graph] ${label} did not answer within ${ms} ms and was abandoned`);
        return { ok: false, reason: 'timeout' };
      }
      return { ok: true, response };
    } catch (error) {
      logger.error(`[graph] ${label} failed: ${describe(error)}`);
      return { ok: false, reason: 'error' };
    }
  }

  /** The saved connection, or null. A failing read counts as "no connection". */
  async function getConnection() {
    try {
      const stored = await connectionStore.get();
      return stored && typeof stored.connectionId === 'string' && stored.connectionId ? stored : null;
    } catch (error) {
      logger.error(`[graph] could not read the connection: ${describe(error)}`);
      return null;
    }
  }

  /**
   * Remembers the connection an admin created. Unlike the sync calls this one
   * reports failure, because the connection handler must tell Atlassian.
   * @returns {Promise<boolean>} true when saved.
   */
  async function saveConnection({ connectionId, name }) {
    try {
      await connectionStore.set({ connectionId, name: name ?? '', savedAt: new Date().toISOString() });
      return true;
    } catch (error) {
      logger.error(`[graph] could not save the connection: ${describe(error)}`);
      return false;
    }
  }

  /** Forgets the connection. Never throws. */
  async function clearConnection() {
    try {
      await connectionStore.clear();
      return true;
    } catch (error) {
      logger.error(`[graph] could not clear the connection: ${describe(error)}`);
      return false;
    }
  }

  /** The Decision Ledger link, with a fallback so a failure here never matters. */
  async function ledgerUrl() {
    try {
      return await getLedgerUrl();
    } catch {
      return '';
    }
  }

  /**
   * Saves changes to the stored connection record (the probes marker and the
   * pending deletes live there). Never throws. Returns true when saved.
   */
  async function updateRecord(record, changes) {
    try {
      const next = { ...record, ...changes };
      for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
      await connectionStore.set(next);
      return true;
    } catch (error) {
      logger.error(`[graph] could not update the connection record: ${describe(error)}`);
      return false;
    }
  }

  /**
   * Deletes documents by id, in batches. Never throws.
   * @returns {Promise<{ ok: boolean, removed: number, failedIds: string[], reason?: string }>}
   *   On failure `failedIds` holds every id that was NOT deleted (the failed batch and the rest).
   */
  async function deleteIds(ids, connectionId, ms) {
    let removed = 0;
    const batches = chunk(ids, BATCH_SIZE);
    for (let index = 0; index < batches.length; index += 1) {
      const batch = batches[index];
      const failure = (reason) => ({ ok: false, removed, reason, failedIds: batches.slice(index).flat() });
      const result = await call('deleteObjectsByExternalId', () => sdk.deleteObjectsByExternalId({ objectType: OBJECT_TYPE, externalIds: batch, connectionId }), ms);
      if (!result.ok) return failure(result.reason);
      if (!result.response || result.response.success === false) {
        logger.error(`[graph] deleteObjectsByExternalId was refused${result.response?.error ? `: ${forLog(result.response.error)}` : ''}`);
        return failure('refused');
      }
      removed += batch.length;
    }
    return { ok: true, removed, failedIds: [] };
  }

  /**
   * Remembers ids whose delete failed, so the next sync retries them. Without
   * this a failed delete would leave a stale document in the graph until the
   * connector is disconnected. The list is capped.
   */
  async function queueDeletes(record, ids) {
    if (!record || ids.length === 0) return 0;
    const pending = [...new Set([...(record.pendingDeletes ?? []), ...ids])].slice(-MAX_PENDING_DELETES);
    await updateRecord(record, { pendingDeletes: pending, pendingDeleteAttempts: record.pendingDeleteAttempts ?? 0 });
    return ids.length;
  }

  /**
   * Housekeeping, done at most once per problem, before a send:
   *   - removes test documents ("probes") that an earlier development version left
   *     in the graph (marked in the record), and
   *   - retries deletes that failed earlier.
   * Both give up after a few tries so a refusing service cannot make every
   * request slower. Never throws.
   *
   * @returns {Promise<{ probesRemoved: number, deletesRetried: number, deletesPending: number }>}
   */
  async function housekeeping(record, ms) {
    const done = { probesRemoved: 0, deletesRetried: 0, deletesPending: 0 };
    try {
      if (!record) return done;
      const changes = {};

      if (record.probes) {
        // Only ids that were accepted exist; fall back to every known probe id.
        const known = Array.isArray(record.probes.results) ? record.probes.results.filter((probe) => probe?.accepted).map((probe) => probe.id) : PROBE_IDS;
        const ids = known.filter((id) => PROBE_IDS.includes(id));
        const attempts = (record.probes.attempts ?? 0) + 1;
        const result = ids.length > 0 ? await deleteIds(ids, record.connectionId, ms) : { ok: true, removed: 0 };
        if (result.ok || attempts >= MAX_CLEANUP_ATTEMPTS) {
          done.probesRemoved = result.removed;
          changes.probes = undefined;
          if (!result.ok) logger.error('[graph] gave up removing old test documents');
          else if (result.removed > 0) logger.log?.(`[graph] removed ${result.removed} old test document(s)`);
        } else {
          changes.probes = { ...record.probes, attempts };
        }
      }

      const pending = Array.isArray(record.pendingDeletes) ? record.pendingDeletes : [];
      if (pending.length > 0) {
        const attempts = (record.pendingDeleteAttempts ?? 0) + 1;
        const result = await deleteIds(pending, record.connectionId, ms);
        if (result.ok || attempts >= MAX_CLEANUP_ATTEMPTS) {
          done.deletesRetried = result.removed;
          changes.pendingDeletes = undefined;
          changes.pendingDeleteAttempts = undefined;
          if (!result.ok) logger.error(`[graph] gave up deleting ${result.failedIds.length} document(s) after ${attempts} tries`);
          else logger.log?.(`[graph] deleted ${result.removed} document(s) whose delete had failed earlier`);
        } else {
          done.deletesPending = result.failedIds.length;
          changes.pendingDeletes = result.failedIds;
          changes.pendingDeleteAttempts = attempts;
        }
      }

      if (Object.keys(changes).length > 0) await updateRecord(record, changes);
    } catch (error) {
      logger.error(`[graph] housekeeping failed: ${describe(error)}`);
    }
    return done;
  }

  /**
   * Sends the eligible decisions in batches. Stops at the first timeout, so a
   * hanging service cannot add a delay per batch.
   */
  async function send(decisions, connectionId, ms) {
    const eligible = decisions.filter(isEligible);
    const report = { status: 'nothing', eligible: eligible.length, skipped: decisions.length - eligible.length, sent: 0, accepted: 0, rejected: 0, firstError: '' };
    if (eligible.length === 0) return report;

    const url = await ledgerUrl();
    let timedOut = false;
    let failedCalls = 0;
    for (const batch of chunk(eligible, BATCH_SIZE)) {
      const documents = batch.map((decision) => toDocument(decision, url));
      const result = await call('setObjects', () => sdk.setObjects({ objects: documents, connectionId }), ms);
      report.sent += documents.length;
      if (!result.ok) {
        failedCalls += 1;
        report.rejected += documents.length;
        report.firstError = report.firstError || (result.reason === 'timeout' ? 'the call timed out' : 'the call failed');
        if (result.reason === 'timeout') {
          timedOut = true;
          break;
        }
        continue;
      }
      const read = readSetObjectsResponse(result.response, documents.length);
      report.accepted += read.accepted;
      report.rejected += read.rejected;
      report.firstError = report.firstError || read.firstError;
      if (read.accepted > 0) logger.log?.(`[graph] setObjects accepted ${read.accepted} of ${documents.length} object(s)`);
      if (read.rejected > 0) {
        logger.error(`[graph] setObjects rejected ${read.rejected} of ${documents.length} object(s)${read.firstError ? `: ${forLog(read.firstError)}` : ''}`);
      }
    }
    if (timedOut) report.status = 'timeout';
    else if (report.accepted === 0) report.status = 'failed';
    else if (report.rejected > 0 || failedCalls > 0) report.status = 'partial';
    else report.status = 'ok';
    return report;
  }

  /** A report for a send that did not happen. */
  const notSent = (status, skipped = 0) => ({ status, eligible: 0, skipped, sent: 0, accepted: 0, rejected: 0, firstError: '', probesRemoved: 0, deletesRetried: 0, deletesPending: 0 });

  /**
   * Sends (creates or updates) decisions. Used by the hooks on record and
   * supersede, and by "Sync". Ineligible decisions are skipped. With no
   * connection it makes NO call. Never throws.
   *
   * @param {object[]} decisions - Stored decisions.
   * @param {{ connectionId?: string, timeoutMs?: number }} [options]
   */
  async function upsert(decisions, { connectionId, timeoutMs } = {}) {
    try {
      const list = (decisions ?? []).filter(Boolean);
      if (!list.some(isEligible)) return notSent('nothing', list.length);
      const ms = timeoutMs ?? hookTimeoutMs;
      const record = await getConnection();
      const id = connectionId ?? record?.connectionId;
      if (!id) return notSent('not-connected');
      const cleaned = record && record.connectionId === id ? await housekeeping(record, ms) : { probesRemoved: 0, deletesRetried: 0, deletesPending: 0 };
      return { ...(await send(list, id, ms)), ...cleaned };
    } catch (error) {
      logger.error(`[graph] upsert failed: ${describe(error)}`);
      return notSent('error');
    }
  }

  /**
   * "Sync all": sends every eligible decision it is given, with the longer
   * timeout. Used by the connection handler (backfill) and the ledger button.
   * It also retries deletes that failed earlier.
   */
  function sync(decisions, { connectionId } = {}) {
    return upsert(decisions, { connectionId, timeoutMs: syncTimeoutMs });
  }

  /**
   * Removes decisions from the graph (delete, remove demo data). If the call
   * fails, the ids are remembered and the next sync retries them. Never throws.
   * @param {object[]} decisions - Stored decisions (the ones just deleted).
   * @returns {Promise<{ status: string, removed: number, queued: number }>}
   */
  async function remove(decisions, { connectionId } = {}) {
    try {
      const ids = (decisions ?? []).filter((decision) => decision && isEligible(decision)).map((decision) => decision.id);
      if (ids.length === 0) return { status: 'nothing', removed: 0, queued: 0 };
      const record = await getConnection();
      const id = connectionId ?? record?.connectionId;
      if (!id) return { status: 'not-connected', removed: 0, queued: 0 };

      const result = await deleteIds(ids, id, hookTimeoutMs);
      if (result.ok) return { status: 'ok', removed: result.removed, queued: 0 };
      const queued = await queueDeletes(record, result.failedIds);
      return { status: result.reason === 'timeout' ? 'timeout' : 'failed', removed: result.removed, queued };
    } catch (error) {
      logger.error(`[graph] remove failed: ${describe(error)}`);
      return { status: 'error', removed: 0, queued: 0 };
    }
  }

  // -------------------------------------------------------------------------
  // Development-only diagnostics
  // -------------------------------------------------------------------------

  /**
   * Builds one association probe: a throwaway document, sent on its own, to learn
   * what the service stores for the `associations` field.
   */
  function probeDocument(id, url, now, associations) {
    return {
      schemaVersion: '1.0',
      id,
      updateSequenceNumber: Date.now(),
      displayName: `Precedent probe ${id.replace('precedent-probe-', '')}`,
      url,
      createdAt: now,
      lastUpdatedAt: now,
      permissions: [{ accessControls: [{ principals: [{ type: 'ATLASSIAN_WORKSPACE' }] }] }],
      [OBJECT_TYPE]: { type: { category: DOCUMENT_CATEGORY }, content: { mimeType: 'text/plain', text: 'Probe' } },
      associations,
    };
  }

  /**
   * DEVELOPMENT-ONLY DIAGNOSTICS. They run only when `diagnosticsAllowed()` says
   * so, which needs BOTH the DEVELOPMENT environment AND the variable
   * PRECEDENT_GRAPH_DIAGNOSTICS=true. On any other install (production, staging,
   * or development without the variable) this returns { status: 'disabled' }
   * without making a single call. Never throws.
   *
   * What it does, and then undoes:
   *   - sends two association probes, each in its own request, one per shape the
   *     docs and the SDK disagree about, and reads one back;
   *   - asks for the index status of up to three real decisions;
   *   - DELETES the probes again before returning (a failed delete is queued).
   *
   * @param {object} params
   * @param {string} [params.issueKey] - An existing Jira issue key for the association probes.
   * @param {object[]} [params.decisions] - Eligible decisions to check for indexing.
   */
  async function diagnose({ issueKey = '', decisions = [] } = {}) {
    const result = { status: 'ok', connectionId: '', probes: [], probesRemoved: 0, index: [], read: null };
    if (!diagnosticsAllowed()) return { ...result, status: 'disabled' };
    try {
      const record = await getConnection();
      if (!record) return { ...result, status: 'not-connected' };
      const connectionId = record.connectionId;
      result.connectionId = connectionId;
      const sentIds = [];

      try {
        if (issueKey) {
          const url = await ledgerUrl();
          const now = new Date().toISOString();
          const values = [issueKey];
          const variants = [
            probeDocument('precedent-probe-assoc-array', url, now, { lastUpdatedAt: now, set: [{ associationType: 'issueIdOrKeys', values }] }),
            probeDocument('precedent-probe-assoc-object', url, now, { set: { associationType: 'issueIdOrKeys', values } }),
          ];
          for (const object of variants) {
            // The request, described without any text, so a rejection can be understood from the log.
            logger.log?.(`[graph] probe request ${object.id}: ${JSON.stringify(shapeOf(object))}`);
            const sent = await call(`setObjects (${object.id})`, () => sdk.setObjects({ objects: [object], connectionId }), syncTimeoutMs);
            const sends = { category: DOCUMENT_CATEGORY, associations: JSON.stringify(shapeOf(object.associations)) };
            if (!sent.ok) {
              result.probes.push({ id: object.id, accepted: false, error: sent.reason === 'timeout' ? 'the call timed out' : 'the call failed', sends });
              continue;
            }
            const read = readSetObjectsResponse(sent.response, 1);
            const accepted = read.accepted > 0 && read.rejected === 0;
            result.probes.push({ id: object.id, accepted, error: accepted ? '' : read.firstError || 'rejected', sends });
            if (accepted) sentIds.push(object.id);
            else logger.error(`[graph] probe ${object.id} was not accepted: ${forLog(read.firstError)}`);
          }
        }

        for (const decision of decisions.filter(isEligible).slice(0, 3)) {
          const status = await call('getObjectIndexStatusByExternalId', () => sdk.getObjectIndexStatusByExternalId({ objectType: OBJECT_TYPE, externalId: decision.id, connectionId }), hookTimeoutMs * 2);
          const response = status.ok ? status.response : null;
          result.index.push({
            id: decision.id,
            status: response?.success ? response.status : status.ok ? 'ERROR' : status.reason === 'timeout' ? 'TIMEOUT' : 'ERROR',
            message: response?.success === false ? String(response.error ?? '').slice(0, 600) : String(response?.message ?? '').slice(0, 300),
            checkedAt: response?.success ? response.checkedAt ?? '' : '',
            lastIndexedModifiedDate: response?.success ? response.lastIndexedModifiedDate ?? '' : '',
          });
        }

        const readBack = result.probes.find((entry) => entry.accepted);
        if (readBack) {
          const fetched = await call('getObjectByExternalId', () => sdk.getObjectByExternalId({ objectType: OBJECT_TYPE, externalId: readBack.id, connectionId }), hookTimeoutMs * 2);
          const object = fetched.ok ? fetched.response : null;
          result.read = {
            id: readBack.id,
            success: Boolean(object?.success),
            storedAssociations: JSON.stringify(object?.object?.associations ?? null).slice(0, 500),
            error: object?.success === false ? String(object.error ?? '').slice(0, 600) : '',
          };
        }
      } finally {
        // Undo what was sent. A failed delete is queued, so it is retried by the next sync.
        if (sentIds.length > 0) {
          const removed = await deleteIds(sentIds, connectionId, hookTimeoutMs * 2);
          result.probesRemoved = removed.removed;
          if (!removed.ok) await queueDeletes(record, removed.failedIds);
        }
      }
      return result;
    } catch (error) {
      logger.error(`[graph] diagnose failed: ${describe(error)}`);
      return { ...result, status: 'error' };
    }
  }

  return { getConnection, saveConnection, clearConnection, upsert, sync, remove, diagnose, diagnosticsAllowed };
}

/** The Teamwork Graph client bound to the real SDK and Forge storage. */
export const graphSync = createGraphSync();
