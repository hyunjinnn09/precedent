/**
 * Test helpers for the Teamwork Graph client (src/core/graphSync.js).
 *
 * `noGraph` is a client that does nothing, for tests about something else that
 * build a decision service directly. `fakeSdk()` is a stand-in for the
 * @forge/teamwork-graph `graph` object whose behaviour a test chooses.
 */
import { DOCUMENT_CATEGORIES, createGraphSync } from '../../src/core/graphSync.js';

/** A client that never sends anything and never fails. */
export const noGraph = {
  getConnection: async () => null,
  saveConnection: async () => true,
  clearConnection: async () => true,
  upsert: async () => ({ status: 'nothing' }),
  sync: async () => ({ status: 'nothing' }),
  remove: async () => ({ status: 'nothing' }),
  diagnose: async () => ({ status: 'disabled', probes: [], index: [], read: null }),
  diagnosticsAllowed: () => false,
};

/** An in-memory connection store. */
export function memoryConnectionStore(initial = null) {
  let value = initial;
  return {
    get: async () => value,
    set: async (next) => {
      value = next;
    },
    clear: async () => {
      value = null;
    },
  };
}

/**
 * A fake SDK. `mode` decides what every call does:
 *   'ok'        resolves { success: true, results: { accepted: [...] } }
 *   'throw'     throws synchronously
 *   'reject'    returns a rejected promise
 *   'hang'      returns a promise that never settles
 *   'fail'      resolves { success: false, error: 'boom' }
 *   'rejected'  resolves success but rejects every object (validation errors)
 *   'garbage'   resolves undefined
 * Every call is recorded in `calls`.
 */
export function fakeSdk(initialMode = 'ok') {
  const sdk = { mode: initialMode, calls: [] };

  const respond = (name, request) => {
    sdk.calls.push({ name, request });

    // Like the live service: an unknown document category fails the WHOLE request
    // (it is read as an enum while the request is parsed), with this message. The
    // message is long on purpose: the allowed values are at the END of it.
    if (name === 'setObjects' && sdk.mode === 'ok') {
      for (const object of request.objects ?? []) {
        const category = object?.['atlassian:document']?.type?.category;
        if (category !== undefined && !DOCUMENT_CATEGORIES.includes(category)) {
          return Promise.resolve({
            success: false,
            error:
              `Failed to set objects: Bad Request - Cannot deserialize value of type \`AtlassianDocumentCategory\` from String "${category}": ` +
              `not one of the values accepted for Enum class: [${DOCUMENT_CATEGORIES.join(', ')}] (Trace ID: 0a1b2c3d)`,
          });
        }
      }
    }

    switch (sdk.mode) {
      case 'throw':
        throw new Error('sdk exploded');
      case 'reject':
        return Promise.reject(new Error('sdk rejected'));
      case 'hang':
        return new Promise(() => {});
      case 'fail':
        return Promise.resolve({ success: false, error: 'boom' });
      case 'garbage':
        return Promise.resolve(undefined);
      case 'rejected':
        return Promise.resolve({
          success: true,
          results: {
            accepted: [],
            rejected: (request.objects ?? []).map((object) => ({
              key: { entityType: 'atlassian:document', entityId: { entityId: object.id } },
              errors: [{ message: 'displayName is invalid', key: 'displayName' }],
            })),
          },
        });
      default:
        return Promise.resolve(
          name === 'setObjects'
            ? { success: true, results: { accepted: request.objects.map((object) => ({ entityType: 'atlassian:document', entityId: { entityId: object.id } })), rejected: [] } }
            : name === 'getObjectIndexStatusByExternalId'
              ? { success: true, objectType: request.objectType, externalId: request.externalId, entityId: request.externalId, status: 'INDEXED', checkedAt: '2026-12-16T00:00:00.000Z' }
              : name === 'getObjectByExternalId'
                ? { success: true, object: { id: request.externalId, associations: { set: [{ associationType: 'issueIdOrKeys', values: ['ITO-1'] }] } } }
                : { success: true },
        );
    }
  };

  for (const name of ['setObjects', 'deleteObjectsByExternalId', 'getObjectIndexStatusByExternalId', 'getObjectByExternalId']) {
    sdk[name] = (request) => respond(name, request);
  }
  return sdk;
}

/**
 * A real graph client over a fake SDK, with a short timeout so a hanging call
 * is abandoned quickly in a test.
 *
 * @param {object} [options]
 * @param {string} [options.mode] - See fakeSdk.
 * @param {boolean} [options.connected] - Whether a connection already exists.
 */
export function graphWith({ mode = 'ok', connected = true, timeoutMs = 30, extra = {} } = {}) {
  const sdk = fakeSdk(mode);
  const errors = [];
  const logger = { error: (message) => errors.push(String(message)), warn: () => {}, log: () => {} };
  const connectionStore = memoryConnectionStore(connected ? { connectionId: 'ds:conn-1', name: 'Precedent' } : null);
  const graphSync = createGraphSync({
    sdk,
    connectionStore,
    getLedgerUrl: async () => 'https://one-atlas-wbpu.atlassian.net/jira/apps/APP/ENV',
    logger,
    hookTimeoutMs: timeoutMs,
    syncTimeoutMs: timeoutMs,
    ...extra,
  });
  return { sdk, graphSync, connectionStore, errors, logger };
}
