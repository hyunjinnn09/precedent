/**
 * Does the Teamwork Graph stay consistent with the ledger? (Task 10)
 *
 * A stateful fake graph (a map of documents; last write wins by sequence number;
 * deletes remove) is driven through the REAL services: record, supersede (the
 * action path and the ledger path), ledger delete, remove demo data and Sync.
 * After each step the test reads the graph and compares it with the ledger.
 *
 * Rules being checked:
 *   - a deleted decision leaves the graph
 *   - a superseded decision stays, with its status changed to Superseded
 *   - a decision with a real source is never in the graph
 *   - when the graph is down, nothing in Precedent breaks, and the next Sync
 *     repairs the graph (including deletes that failed)
 * Run with: npm test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

vi.mock('@forge/api', () => ({
  route: (s) => s.join(''),
  asApp: () => ({}),
  asUser: () => ({}),
  getAppContext: () => ({ appAri: { appId: 'APP' }, environmentAri: { environmentId: 'ENV' }, environmentType: 'DEVELOPMENT' }),
  NeedsAuthenticationError: class extends Error {},
  RequestProductNotAllowedError: class extends Error {},
}));

const { createRepo } = await import('../src/core/repo.js');
const { createDecisionService } = await import('../src/core/decisions.js');
const { createLedger } = await import('../src/core/ledger.js');
const { createGraphSync, OBJECT_TYPE, isEligible } = await import('../src/core/graphSync.js');
const { createGraphSpike } = await import('../src/core/graphSpike.js');
const { allowAll } = await import('./helpers/visibility.js');
const { memoryConnectionStore } = await import('./helpers/graph.js');

const SITE = 'https://one-atlas-wbpu.atlassian.net';
const USER = { accountId: '557058:author' };
const REAL_SOURCE = { type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1' };

/** A fake graph that behaves like the real one where it matters here. */
function statefulSdk() {
  const store = new Map();
  const sdk = { store, down: false, calls: [] };
  const guard = (name) => {
    sdk.calls.push(name);
    if (sdk.down) throw new Error('graph is down');
  };
  sdk.setObjects = async ({ objects }) => {
    guard('setObjects');
    const accepted = [];
    for (const object of objects) {
      const current = store.get(object.id);
      // "Last write wins": a document with a smaller sequence number is ignored.
      if (!current || object.updateSequenceNumber >= current.updateSequenceNumber) store.set(object.id, structuredClone(object));
      accepted.push({ entityType: OBJECT_TYPE, entityId: { entityId: object.id } });
    }
    return { success: true, results: { accepted, rejected: [] } };
  };
  sdk.deleteObjectsByExternalId = async ({ externalIds }) => {
    guard('deleteObjectsByExternalId');
    for (const id of externalIds) store.delete(id);
    return { success: true };
  };
  sdk.getObjectIndexStatusByExternalId = async ({ externalId }) => {
    guard('getObjectIndexStatusByExternalId');
    return { success: true, status: store.has(externalId) ? 'INDEXED' : 'NOT_INDEXED', checkedAt: '2026-12-18T10:00:00.000Z' };
  };
  sdk.getObjectByExternalId = async () => ({ success: true, object: {} });
  return sdk;
}

let clock;
let sdk;
let repo;
let decisions;
let ledger;
let graphSync;
let connectionStore;

beforeEach(() => {
  clock = Date.parse('2026-12-18T08:00:00.000Z');
  let counter = 0;
  // Every write gets a later time, like real life, so sequence numbers increase.
  repo = createRepo({ store: createFakeKvs(), now: () => new Date((clock += 1000)), newDecisionId: () => `d_c${++counter}` });
  sdk = statefulSdk();
  connectionStore = memoryConnectionStore({ connectionId: 'ds:conn-1', name: 'Precedent' });
  const quiet = { error() {}, log() {}, warn() {} };
  graphSync = createGraphSync({ sdk, connectionStore, getLedgerUrl: async () => `${SITE}/jira/apps/APP/ENV`, logger: quiet, hookTimeoutMs: 40, syncTimeoutMs: 40 });
  decisions = createDecisionService({ repo, getSiteUrl: async () => SITE, visibility: allowAll, graphSync });
  ledger = createLedger({ decisions, repo, graphSync });
});

const input = (title, extra = {}) => ({ title, decision: `We decided: ${title}.`, rationale: 'Because.', alternatives: [], tags: [], projectKey: '', sources: [], decidedAt: '', ...extra });
const record = async (title, extra) => (await decisions.recordDecision(input(title, extra), USER)).record;

/** The graph as a person would read it: title and status per document id. */
const graphView = () =>
  Object.fromEntries([...sdk.store.values()].map((doc) => [doc.id, `${doc.displayName} | ${doc[OBJECT_TYPE].content.text}`]));

/** What the graph SHOULD hold: every eligible decision in the ledger, with its status. */
async function expectedView() {
  const all = await repo.listDecisions();
  return Object.fromEntries(
    all.filter(isEligible).map((d) => [d.id, `${d.title} | Status: ${d.status.charAt(0).toUpperCase()}${d.status.slice(1)}`]),
  );
}

const expectConsistent = async () => expect(graphView()).toEqual(await expectedView());

describe('the graph follows the ledger', () => {
  it('has a recorded decision, with its status, and not one that has a real source', async () => {
    const plain = await record('Use PostgreSQL');
    await record('Keep SSO', { sources: [REAL_SOURCE] });

    expect(graphView()).toEqual({ [plain.decisionId]: 'Use PostgreSQL | Status: Active' });
    await expectConsistent();
  });

  it('loads the 10 demo decisions with their real statuses (8 active, 2 superseded)', async () => {
    await ledger.loadDemoData({ accountId: USER.accountId });
    const statuses = Object.values(graphView()).map((view) => view.split(' | ')[1]);
    expect(statuses.filter((s) => s === 'Status: Active')).toHaveLength(8);
    expect(statuses.filter((s) => s === 'Status: Superseded')).toHaveLength(2);
    await expectConsistent();
  });

  describe('supersede', () => {
    it('updates the old decision to Superseded and adds the new one (the action path)', async () => {
      const old = await record('Use Memcached');
      const { newRecord } = await decisions.supersedeDecision(
        { decisionId: old.decisionId, reason: 'Redis does more', replacement: { title: 'Use Redis', decision: 'Use Redis.', rationale: 'It does more.' } },
        USER,
      );
      expect(graphView()).toEqual({
        [old.decisionId]: 'Use Memcached | Status: Superseded',
        [newRecord.decisionId]: 'Use Redis | Status: Active',
      });
      await expectConsistent();
    });

    it('updates both through the ledger as well', async () => {
      const old = await record('Use Memcached');
      const { newRow } = await ledger.supersede({ decisionId: old.decisionId, title: 'Use Redis', decision: 'Use Redis.', reason: 'Redis does more' }, USER);
      expect(graphView()[old.decisionId]).toBe('Use Memcached | Status: Superseded');
      expect(graphView()[newRow.decisionId]).toBe('Use Redis | Status: Active');
      await expectConsistent();
    });

    it('links an existing decision as the replacement, and both are right in the graph', async () => {
      const old = await record('Use Memcached');
      const keep = await record('Use Redis');
      await decisions.supersedeDecision({ decisionId: old.decisionId, replacementId: keep.decisionId, reason: 'Redis does more' }, USER);
      expect(graphView()[old.decisionId]).toBe('Use Memcached | Status: Superseded');
      expect(graphView()[keep.decisionId]).toBe('Use Redis | Status: Active');
      await expectConsistent();
    });

    it('keeps the old decision in the graph as Superseded when the new one has a real source (which is not sent)', async () => {
      const old = await record('Use Memcached');
      const { newRecord } = await decisions.supersedeDecision(
        { decisionId: old.decisionId, reason: 'Redis does more', replacement: { title: 'Use Redis', decision: 'Use Redis.', rationale: 'It does more.', sources: [REAL_SOURCE] } },
        USER,
      );
      expect(Object.keys(graphView())).toEqual([old.decisionId]);
      expect(graphView()[old.decisionId]).toBe('Use Memcached | Status: Superseded');
      expect(graphView()[newRecord.decisionId]).toBeUndefined(); // never sent
      await expectConsistent();
    });

    it('a later status always wins over an earlier one (sequence numbers increase)', async () => {
      const old = await record('Use Memcached');
      const first = sdk.store.get(old.decisionId).updateSequenceNumber;
      await decisions.supersedeDecision({ decisionId: old.decisionId, reason: 'r', replacement: { title: 'Use Redis', decision: 'd', rationale: 'r' } }, USER);
      expect(sdk.store.get(old.decisionId).updateSequenceNumber).toBeGreaterThan(first);
      expect(sdk.store.get(old.decisionId)[OBJECT_TYPE].content.text).toBe('Status: Superseded');
    });
  });

  describe('delete', () => {
    it('removes a deleted decision from the graph (the ledger Delete)', async () => {
      const keep = await record('Keep me');
      const gone = await record('Delete me');
      await ledger.deleteDecision({ decisionId: gone.decisionId });
      expect(Object.keys(graphView())).toEqual([keep.decisionId]);
      await expectConsistent();
    });

    it('leaves the replaced decision in the graph as Superseded when its replacement is deleted', async () => {
      const old = await record('Use Memcached');
      const { newRecord } = await decisions.supersedeDecision({ decisionId: old.decisionId, reason: 'r', replacement: { title: 'Use Redis', decision: 'd', rationale: 'r' } }, USER);
      await ledger.deleteDecision({ decisionId: newRecord.decisionId });
      expect(graphView()).toEqual({ [old.decisionId]: 'Use Memcached | Status: Superseded' });
      await expectConsistent();
    });

    it('removes a decision with a real source without ever calling the graph (it was never there)', async () => {
      const real = await record('Has a source', { sources: [REAL_SOURCE] });
      sdk.calls.length = 0;
      await ledger.deleteDecision({ decisionId: real.decisionId });
      expect(sdk.calls).toEqual([]);
    });
  });

  describe('remove demo data', () => {
    it('removes exactly the demo decisions and leaves the real ones', async () => {
      const mine = await record('My own decision');
      await ledger.loadDemoData({ accountId: USER.accountId });
      expect(Object.keys(graphView())).toHaveLength(11);

      await ledger.removeDemoData();

      expect(graphView()).toEqual({ [mine.decisionId]: 'My own decision | Status: Active' });
      await expectConsistent();
    });

    it('can load, remove and load again without leftovers or duplicates', async () => {
      await ledger.loadDemoData({ accountId: USER.accountId });
      await ledger.removeDemoData();
      await ledger.loadDemoData({ accountId: USER.accountId });
      await ledger.loadDemoData({ accountId: USER.accountId }); // twice is fine
      expect(Object.keys(graphView())).toHaveLength(10);
      await expectConsistent();
    });
  });

  describe('when the graph is down', () => {
    it('keeps every Precedent operation working, then Sync repairs the graph, deletes included', async () => {
      const kept = await record('Kept');
      const willDelete = await record('Will be deleted');
      const willSupersede = await record('Will be superseded');
      expect(Object.keys(graphView())).toHaveLength(3);

      sdk.down = true; // the outage
      const added = await record('Added during the outage');
      await ledger.deleteDecision({ decisionId: willDelete.decisionId });
      const { newRecord } = await decisions.supersedeDecision({ decisionId: willSupersede.decisionId, reason: 'r', replacement: { title: 'Replacement', decision: 'd', rationale: 'r' } }, USER);
      await ledger.loadDemoData({ accountId: USER.accountId });
      await ledger.removeDemoData();

      // Precedent is right...
      expect((await repo.getDecision(willDelete.decisionId))).toBeNull();
      expect((await repo.getDecision(willSupersede.decisionId)).status).toBe('superseded');
      expect((await repo.getDecision(added.decisionId)).title).toBe('Added during the outage');
      // ...and the graph is stale: it still has the deleted decision and the old status.
      expect(graphView()[willDelete.decisionId]).toBeDefined();
      expect(graphView()[willSupersede.decisionId]).toMatch(/Status: Active/);
      expect(graphView()[added.decisionId]).toBeUndefined();
      expect((await connectionStore.get()).pendingDeletes).toContain(willDelete.decisionId);

      sdk.down = false; // the graph is back
      const spike = createGraphSpike({ decisions, graphSync });
      const report = await spike.run();

      expect(report.lines.join(' ')).toMatch(/Sync: ok\. Sent \d+, accepted \d+, rejected 0\./);
      // 11 = the deleted decision, plus the 10 demo decisions removed during the outage (they never reached the graph, but a failed delete cannot tell).
      expect(report.lines.join(' ')).toContain('Deleted 11 document(s) from the graph whose delete had failed earlier.');
      expect(graphView()[willDelete.decisionId]).toBeUndefined(); // the delete was retried
      expect(graphView()[willSupersede.decisionId]).toMatch(/Status: Superseded/); // the status repaired
      expect(graphView()[added.decisionId]).toBe('Added during the outage | Status: Active');
      expect(graphView()[kept.decisionId]).toBeDefined();
      expect(graphView()[newRecord.decisionId]).toBeDefined();
      await expectConsistent();
      expect((await connectionStore.get()).pendingDeletes).toBeUndefined();
    });
  });

  it('is consistent after a long mixed sequence', async () => {
    await ledger.loadDemoData({ accountId: USER.accountId });
    const a = await record('A');
    const b = await record('B');
    const c = await record('C', { sources: [REAL_SOURCE] });
    await decisions.supersedeDecision({ decisionId: a.decisionId, reason: 'r', replacement: { title: 'A2', decision: 'd', rationale: 'r' } }, USER);
    await ledger.deleteDecision({ decisionId: b.decisionId });
    await ledger.supersede({ decisionId: 'd_demo_database', title: 'Use MySQL', decision: 'd', reason: 'r' }, USER);
    await ledger.deleteDecision({ decisionId: c.decisionId });
    await ledger.removeDemoData();
    await record('Z');
    await expectConsistent();
    // A second Sync changes nothing.
    const before = JSON.stringify(graphView());
    await graphSync.sync(await decisions.listForGraph());
    expect(JSON.stringify(graphView())).toBe(before);
  });
});

describe('a site where nobody created a connection', () => {
  it('never calls the graph, and every Precedent operation works', async () => {
    connectionStore = memoryConnectionStore(null);
    const sdkNone = statefulSdk();
    const quiet = { error() {}, log() {}, warn() {} };
    const none = createGraphSync({ sdk: sdkNone, connectionStore, getLedgerUrl: async () => SITE, logger: quiet });
    decisions = createDecisionService({ repo, getSiteUrl: async () => SITE, visibility: allowAll, graphSync: none });
    ledger = createLedger({ decisions, repo, graphSync: none });

    const made = await record('No connection here');
    await ledger.loadDemoData({ accountId: USER.accountId });
    await decisions.supersedeDecision({ decisionId: made.decisionId, reason: 'r', replacement: { title: 'Next', decision: 'd', rationale: 'r' } }, USER);
    await ledger.deleteDecision({ decisionId: made.decisionId });
    await ledger.removeDemoData();

    expect(sdkNone.calls).toEqual([]);
    expect((await repo.listDecisions()).length).toBe(1); // "Next"
    const report = await createGraphSpike({ decisions, graphSync: none }).run();
    expect(report.lines[0]).toMatch(/^Not connected yet\. An organization admin creates the connection/);
    expect(sdkNone.calls).toEqual([]);
  });
});
