/**
 * Tests for the Teamwork Graph sync (Task 10a spike): what is sent, what is not,
 * and above all that a graph problem NEVER stops record-decision,
 * supersede-decision, delete or the ledger. The SDK is a fake that can work,
 * throw, reject, hang, fail, reject objects, or return nothing.
 * Run with: npm test
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

// The environment the app is "running in", which a test can change.
const app = vi.hoisted(() => ({ environment: 'DEVELOPMENT', broken: false }));
vi.mock('@forge/api', () => ({
  route: (s) => s.join(''),
  asApp: () => ({}),
  asUser: () => ({}),
  getAppContext: () => {
    if (app.broken) throw new Error('no app context');
    return { appAri: { appId: 'APP' }, environmentAri: { environmentId: 'ENV' }, environmentType: app.environment };
  },
  NeedsAuthenticationError: class extends Error {},
  RequestProductNotAllowedError: class extends Error {},
}));

const { createRepo } = await import('../src/core/repo.js');
const { createDecisionService } = await import('../src/core/decisions.js');
const { createLedger } = await import('../src/core/ledger.js');
const { BATCH_SIZE, DOCUMENT_CATEGORIES, DOCUMENT_CATEGORY, OBJECT_TYPE, PROBE_IDS, createGraphSync, defaultDiagnosticsAllowed, isEligible, shapeOf, toDocument } = await import('../src/core/graphSync.js');
const { createConnectionHandler } = await import('../src/graph/connection.js');
const { createGraphSpike, HOW_TO_CONNECT } = await import('../src/core/graphSpike.js');
const { allowAll } = await import('./helpers/visibility.js');
const { graphWith } = await import('./helpers/graph.js');

const SITE = 'https://one-atlas-wbpu.atlassian.net';
const LEDGER_URL = `${SITE}/jira/apps/APP/ENV`;
const USER = { accountId: '557058:author' };
const MODES = ['throw', 'reject', 'hang', 'fail', 'rejected', 'garbage'];

/** Words that must never reach the graph. */
const SECRET = { rationale: 'SECRET-RATIONALE-TEXT', decision: 'SECRET-DECISION-TEXT', option: 'SECRET-OPTION' };

/** A stored decision as the repo returns it. */
const stored = (id, extra = {}) => ({
  id,
  title: `Decision ${id}`,
  decision: SECRET.decision,
  rationale: SECRET.rationale,
  alternatives: [{ option: SECRET.option, reason: 'because' }],
  status: 'active',
  tags: ['secret-tag'],
  ownerAccountId: 'owner-1',
  projectKey: 'PLAT',
  decidedAt: '2026-05-04T00:00:00.000Z',
  createdAt: '2026-05-04T00:00:00.000Z',
  updatedAt: '2026-05-05T10:00:00.000Z',
  sources: [],
  inheritedSources: [],
  isDemo: false,
  ...extra,
});
const jiraSource = { type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1' };
const pageSource = { type: 'confluence-page', id: '123', title: 'Confluence page 123' };
const demoSource = { type: 'demo', id: 'demo-rfc', title: 'Demo RFC' };

// ---------------------------------------------------------------------------
// Which decisions, and exactly what is sent
// ---------------------------------------------------------------------------

describe('which decisions may be sent', () => {
  it('sends a decision with no sources', () => {
    expect(isEligible(stored('a'))).toBe(true);
  });

  it('sends a decision whose only sources are demo sources', () => {
    expect(isEligible(stored('a', { sources: [demoSource], isDemo: true }))).toBe(true);
  });

  it.each([
    ['a Jira issue source', { sources: [jiraSource] }],
    ['a Confluence page source', { sources: [pageSource] }],
    ['a real source next to a demo source', { sources: [demoSource, jiraSource] }],
    ['a real INHERITED source', { inheritedSources: [pageSource] }],
    ['an unknown kind of source', { sources: [{ type: 'slack-thread', id: 'T1' }] }],
  ])('does NOT send a decision with %s', (_name, extra) => {
    expect(isEligible(stored('a', extra))).toBe(false);
  });
});

describe('what is sent for a decision', () => {
  const document = toDocument(stored('d_1', { status: 'superseded' }), LEDGER_URL);

  it('has the title, the status and a link to the ledger, and the fields Atlassian requires', () => {
    expect(document).toMatchObject({
      schemaVersion: '1.0',
      id: 'd_1',
      displayName: 'Decision d_1',
      url: LEDGER_URL,
      createdAt: '2026-05-04T00:00:00.000Z',
      lastUpdatedAt: '2026-05-05T10:00:00.000Z',
      [OBJECT_TYPE]: { type: { category: 'DOCUMENT' }, content: { mimeType: 'text/plain', text: 'Status: Superseded' }, labels: ['Superseded'] },
    });
  });

  it('is visible to everyone on the site, which is why only decisions visible to everyone are sent', () => {
    expect(document.permissions).toEqual([{ accessControls: [{ principals: [{ type: 'ATLASSIAN_WORKSPACE' }] }] }]);
  });

  it('uses the update time as the sequence number, so a replay of an old write loses', () => {
    expect(document.updateSequenceNumber).toBe(Date.parse('2026-05-05T10:00:00.000Z'));
  });

  it('carries NO rationale, decision text, alternatives, tags, owner or project', () => {
    const text = JSON.stringify(document);
    for (const secret of [SECRET.rationale, SECRET.decision, SECRET.option, 'secret-tag', 'owner-1', 'PLAT']) {
      expect(text).not.toContain(secret);
    }
    expect(Object.keys(document).sort()).toEqual(
      ['schemaVersion', 'id', 'updateSequenceNumber', 'displayName', 'url', 'createdAt', 'lastUpdatedAt', 'permissions', OBJECT_TYPE].sort(),
    );
  });

  it('has no associations (a decision with no real source has no issue to link to)', () => {
    expect(document.associations).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The client: connection, batching, the response, and never throwing
// ---------------------------------------------------------------------------

describe('with no connection', () => {
  it('makes NO call to the SDK and says so', async () => {
    const { sdk, graphSync } = graphWith({ connected: false });

    const upsert = await graphSync.upsert([stored('a')]);
    const remove = await graphSync.remove([stored('a')]);
    const sync = await graphSync.sync([stored('a')]);

    expect(upsert.status).toBe('not-connected');
    expect(remove.status).toBe('not-connected');
    expect(sync.status).toBe('not-connected');
    expect(sdk.calls).toEqual([]);
  });

  it('makes no call either when nothing is eligible, even if connected', async () => {
    const { sdk, graphSync } = graphWith();
    const result = await graphSync.upsert([stored('a', { sources: [jiraSource] })]);
    expect(result.status).toBe('nothing');
    expect(sdk.calls).toEqual([]);
  });

  it('treats a broken connection store as "not connected"', async () => {
    const { sdk, graphSync, connectionStore, errors } = graphWith();
    connectionStore.get = async () => {
      throw new Error('storage down');
    };
    expect((await graphSync.upsert([stored('a')])).status).toBe('not-connected');
    expect(sdk.calls).toEqual([]);
    expect(errors.join(' ')).toMatch(/could not read the connection/);
  });
});

describe('sending', () => {
  it('sends the eligible decisions with the connection id, and skips the rest', async () => {
    const { sdk, graphSync } = graphWith();

    const result = await graphSync.upsert([stored('a'), stored('b', { sources: [jiraSource] }), stored('c', { sources: [demoSource] })]);

    expect(result).toMatchObject({ status: 'ok', eligible: 2, skipped: 1, sent: 2, accepted: 2, rejected: 0 });
    expect(sdk.calls).toHaveLength(1);
    expect(sdk.calls[0].name).toBe('setObjects');
    expect(sdk.calls[0].request.connectionId).toBe('ds:conn-1');
    expect(sdk.calls[0].request.objects.map((o) => o.id)).toEqual(['a', 'c']);
    expect(sdk.calls[0].request.objects[0].url).toBe(LEDGER_URL);
  });

  it(`sends at most ${BATCH_SIZE} objects per call`, async () => {
    const { sdk, graphSync } = graphWith();
    const many = Array.from({ length: 250 }, (_, n) => stored(`d${n}`));

    const result = await graphSync.sync(many);

    expect(sdk.calls.map((c) => c.request.objects.length)).toEqual([100, 100, 50]);
    expect(result).toMatchObject({ status: 'ok', sent: 250, accepted: 250 });
  });

  it('removes in batches of 100 as well, and only decisions that were ever sendable', async () => {
    const { sdk, graphSync } = graphWith();
    const many = [...Array.from({ length: 120 }, (_, n) => stored(`d${n}`)), stored('real', { sources: [pageSource] })];

    const result = await graphSync.remove(many);

    expect(sdk.calls.map((c) => c.request.externalIds.length)).toEqual([100, 20]);
    expect(sdk.calls.every((c) => c.name === 'deleteObjectsByExternalId' && c.request.objectType === OBJECT_TYPE)).toBe(true);
    expect(JSON.stringify(sdk.calls)).not.toContain('real');
    expect(result).toEqual({ status: 'ok', removed: 120, queued: 0 });
  });

  it('reports a response that accepted only some of the objects as "partial", with the first reason', async () => {
    const { sdk, graphSync } = graphWith();
    sdk.setObjects = async (request) => ({
      success: true,
      results: {
        accepted: [{ entityType: OBJECT_TYPE, entityId: { entityId: 'a' } }],
        rejected: [{ key: { entityType: OBJECT_TYPE, entityId: { entityId: 'b' } }, errors: [{ message: 'url is not valid', key: 'url' }] }],
      },
      _request: request,
    });

    const result = await graphSync.upsert([stored('a'), stored('b')]);

    expect(result).toMatchObject({ status: 'partial', accepted: 1, rejected: 1, firstError: 'url is not valid' });
  });
});

describe('a graph problem never throws, whatever the SDK does', () => {
  it.each(MODES)('upsert, sync and remove resolve (never reject) when the SDK %ss', async (mode) => {
    const { graphSync, sdk } = graphWith({ mode });
    const started = Date.now();

    const results = [await graphSync.upsert([stored('a')]), await graphSync.sync([stored('a')]), await graphSync.remove([stored('a')])];

    expect(sdk.calls.length).toBeGreaterThan(0); // it did try
    for (const result of results) expect(typeof result.status).toBe('string');
    expect(results[0].status).not.toBe('ok');
    expect(Date.now() - started).toBeLessThan(2000); // a hanging SDK is abandoned after the short timeout
  });

  it('abandons a hanging call after the timeout and reports "timeout"', async () => {
    const { graphSync, errors } = graphWith({ mode: 'hang', timeoutMs: 20 });
    const result = await graphSync.upsert([stored('a')]);
    expect(result.status).toBe('timeout');
    expect(errors.join(' ')).toMatch(/did not answer within 20 ms/);
  });

  it('stops after the first timeout, so many batches do not add many delays', async () => {
    const { graphSync, sdk } = graphWith({ mode: 'hang', timeoutMs: 20 });
    await graphSync.sync(Array.from({ length: 250 }, (_, n) => stored(`d${n}`)));
    expect(sdk.calls).toHaveLength(1);
  });

  it('counts every object as rejected when the SDK rejects them all', async () => {
    const { graphSync } = graphWith({ mode: 'rejected' });
    const result = await graphSync.upsert([stored('a'), stored('b')]);
    expect(result).toMatchObject({ status: 'failed', accepted: 0, rejected: 2, firstError: 'displayName is invalid' });
  });

  it('reports success: false as a failure with the reason', async () => {
    const { graphSync } = graphWith({ mode: 'fail' });
    const result = await graphSync.upsert([stored('a')]);
    expect(result).toMatchObject({ status: 'failed', rejected: 1, firstError: 'boom' });
  });

  it('keeps going to the next batch after a failed one, and reports "partial"', async () => {
    const { graphSync, sdk } = graphWith();
    let calls = 0;
    const ok = sdk.setObjects;
    sdk.setObjects = (request) => (++calls === 1 ? Promise.reject(new Error('flaky')) : ok(request));
    const result = await graphSync.sync(Array.from({ length: 150 }, (_, n) => stored(`d${n}`)));
    expect(result).toMatchObject({ status: 'partial', accepted: 50, rejected: 100 });
  });

  it('logs counts and error kinds, never a title or any decision text', async () => {
    for (const mode of MODES) {
      const { graphSync, errors } = graphWith({ mode });
      await graphSync.upsert([stored('a', { title: 'Zeppelin airship procurement policy' })]);
      await graphSync.remove([stored('a', { title: 'Zeppelin airship procurement policy' })]);
      const log = errors.join('\n');
      expect(log).not.toContain('Zeppelin');
      expect(log).not.toContain(SECRET.rationale);
      expect(log).not.toContain(SECRET.decision);
    }
  });
});

// ---------------------------------------------------------------------------
// The hooks: record, supersede, delete, demo data, the ledger
// ---------------------------------------------------------------------------

describe('the hooks never stop a write', () => {
  let repo;
  let decisions;
  let ledger;
  let graph;

  /** Builds the real services over a graph client with this SDK behaviour. */
  function build(options = {}) {
    let counter = 0;
    repo = createRepo({ store: createFakeKvs(), newDecisionId: () => `d_t${++counter}` });
    graph = graphWith(options);
    decisions = createDecisionService({ repo, getSiteUrl: async () => SITE, visibility: allowAll, graphSync: graph.graphSync });
    ledger = createLedger({ decisions, repo, graphSync: graph.graphSync });
  }
  beforeEach(() => build());

  const input = (extra = {}) => ({
    title: 'Keep our current SSO provider',
    decision: SECRET.decision,
    rationale: SECRET.rationale,
    alternatives: [],
    tags: [],
    projectKey: '',
    sources: [],
    decidedAt: '',
    ...extra,
  });
  const supersedeInput = (old) => ({ decisionId: old.id, reason: 'Replaced', replacement: { title: 'New SSO decision', decision: 'Move.', rationale: 'Cost.' } });

  describe('when the graph works', () => {
    it('record-decision sends a decision that has no source, with title and status only', async () => {
      const { record } = await decisions.recordDecision(input(), USER);

      expect(graph.sdk.calls).toHaveLength(1);
      const sent = graph.sdk.calls[0].request.objects[0];
      expect(sent).toMatchObject({ id: record.decisionId, displayName: 'Keep our current SSO provider', url: LEDGER_URL });
      expect(JSON.stringify(sent)).not.toContain(SECRET.rationale);
      expect(JSON.stringify(sent)).not.toContain(SECRET.decision);
    });

    it('record-decision sends nothing for a decision with a real source', async () => {
      await decisions.recordDecision(input({ sources: [jiraSource] }), USER);
      expect(graph.sdk.calls).toEqual([]);
    });

    it('supersede-decision sends the new decision and the old one with its new status', async () => {
      const old = await repo.createDecision(input(), { ownerAccountId: 'o' });
      graph.sdk.calls.length = 0;

      await decisions.supersedeDecision(supersedeInput(old), USER);

      const sent = graph.sdk.calls[0].request.objects;
      expect(sent).toHaveLength(2);
      expect(sent.find((o) => o.id === old.id)[OBJECT_TYPE].content.text).toBe('Status: Superseded');
      expect(sent.find((o) => o.id !== old.id)[OBJECT_TYPE].content.text).toBe('Status: Active');
    });

    it('deleting a decision removes it from the graph', async () => {
      const made = await repo.createDecision(input(), { ownerAccountId: 'o' });
      await ledger.deleteDecision({ decisionId: made.id });
      const call = graph.sdk.calls.find((c) => c.name === 'deleteObjectsByExternalId');
      expect(call.request.externalIds).toEqual([made.id]);
    });

    it('does not remove a decision with a real source (it was never sent)', async () => {
      const made = await repo.createDecision(input({ sources: [pageSource] }), { ownerAccountId: 'o' });
      await ledger.deleteDecision({ decisionId: made.id });
      expect(graph.sdk.calls).toEqual([]);
    });

    it('loading the demo data sends all 10 demo decisions, and removing it removes them', async () => {
      await ledger.loadDemoData({ accountId: USER.accountId });
      expect(graph.sdk.calls[0].name).toBe('setObjects');
      expect(graph.sdk.calls[0].request.objects).toHaveLength(10);

      graph.sdk.calls.length = 0;
      await ledger.removeDemoData();
      const call = graph.sdk.calls.find((c) => c.name === 'deleteObjectsByExternalId');
      expect(call.request.externalIds).toHaveLength(10);
    });

    it('lists only decisions visible to everyone for the backfill', async () => {
      await repo.createDecision(input({ title: 'No source' }), { ownerAccountId: 'o' });
      await repo.createDecision(input({ title: 'Jira source', sources: [jiraSource] }), { ownerAccountId: 'o' });
      await repo.createDecision(input({ title: 'Page source', sources: [pageSource] }), { ownerAccountId: 'o' });

      const list = await decisions.listForGraph();

      expect(list.map((d) => d.title)).toEqual(['No source']);
    });
  });

  describe.each(MODES)('when the SDK %ss', (mode) => {
    beforeEach(() => build({ mode }));

    it('record-decision still saves the decision', async () => {
      const { record } = await decisions.recordDecision(input(), USER);
      expect(record.title).toBe('Keep our current SSO provider');
      expect(await repo.listDecisions()).toHaveLength(1);
    });

    it('supersede-decision still replaces the decision', async () => {
      const old = await repo.createDecision(input(), { ownerAccountId: 'o' });
      const result = await decisions.supersedeDecision(supersedeInput(old), USER);
      expect(result.oldRecord.status).toBe('superseded');
      expect(result.newRecord.title).toBe('New SSO decision');
      expect((await repo.getDecision(old.id)).status).toBe('superseded');
    });

    it('delete still deletes the decision and its alerts', async () => {
      const made = await repo.createDecision(input(), { ownerAccountId: 'o' });
      await repo.createAlert({ issueKey: 'PLAT-1', decisionId: made.id, score: 0.5, verdict: 'likely' });

      const result = await ledger.deleteDecision({ decisionId: made.id });

      expect(result.deletedId).toBe(made.id);
      expect(await repo.getDecision(made.id)).toBeNull();
      expect(await repo.listAlerts()).toEqual([]);
    });

    it('the ledger still loads and removes the demo data, and still reads', async () => {
      const loaded = await ledger.loadDemoData({ accountId: USER.accountId });
      expect(loaded.created).toBe(10);
      expect((await ledger.getLedger()).decisions).toHaveLength(10);

      const removed = await ledger.removeDemoData();
      expect(removed.removedIds).toHaveLength(10);
      expect((await ledger.getLedger()).decisions).toHaveLength(0);
    });

    it('the ledger still supersedes', async () => {
      const old = await repo.createDecision(input(), { ownerAccountId: 'o' });
      const result = await ledger.supersede({ decisionId: old.id, title: 'New', decision: 'New decision', reason: 'Because' }, USER);
      expect(result.oldRow.status).toBe('superseded');
    });
  });
});

// ---------------------------------------------------------------------------
// The connection handler
// ---------------------------------------------------------------------------

describe('the connection handler', () => {
  const request = (action, extra = {}) => ({ action, name: 'Precedent', connectionId: 'ds:conn-9', ...extra });

  /** A handler over a graph client, with a service that lists these decisions. */
  function handlerWith(options = {}, list = [stored('a'), stored('b')]) {
    const graph = graphWith({ connected: false, ...options });
    const logs = [];
    const handler = createConnectionHandler({
      graphSync: graph.graphSync,
      decisions: { listForGraph: async () => list },
      logger: { error: (m) => logs.push(String(m)), log: (m) => logs.push(String(m)) },
    });
    return { ...graph, handler, logs };
  }

  it('CREATED stores the connection id and backfills the decisions that may be sent', async () => {
    const { handler, graphSync, sdk } = handlerWith();

    const result = await handler(request('CREATED'));

    expect(result.success).toBe(true);
    expect(await graphSync.getConnection()).toMatchObject({ connectionId: 'ds:conn-9', name: 'Precedent' });
    expect(sdk.calls).toHaveLength(1);
    expect(sdk.calls[0].request.connectionId).toBe('ds:conn-9'); // the id from the request, not a re-read
    expect(sdk.calls[0].request.objects.map((o) => o.id)).toEqual(['a', 'b']);
  });

  it('UPDATED stores the new id and backfills again', async () => {
    const { handler, graphSync, sdk } = handlerWith();
    await handler(request('CREATED'));
    await handler(request('UPDATED', { connectionId: 'ds:conn-10' }));
    expect((await graphSync.getConnection()).connectionId).toBe('ds:conn-10');
    expect(sdk.calls).toHaveLength(2);
  });

  it('DELETED clears the connection and sends nothing (Atlassian deletes the data itself)', async () => {
    const { handler, graphSync, sdk } = handlerWith();
    await handler(request('CREATED'));
    sdk.calls.length = 0;

    const result = await handler(request('DELETED'));

    expect(result.success).toBe(true);
    expect(await graphSync.getConnection()).toBeNull();
    expect(sdk.calls).toEqual([]);
  });

  it('DELETED of a different connection leaves the current one alone', async () => {
    const { handler, graphSync } = handlerWith();
    await handler(request('CREATED'));
    await handler(request('DELETED', { connectionId: 'ds:other' }));
    expect((await graphSync.getConnection()).connectionId).toBe('ds:conn-9');
  });

  it.each(MODES)('still acknowledges a new connection when the backfill fails because the SDK %ss', async (mode) => {
    const { handler, graphSync } = handlerWith({ mode });
    const result = await handler(request('CREATED'));
    expect(result.success).toBe(true);
    expect((await graphSync.getConnection()).connectionId).toBe('ds:conn-9');
  });

  it('still acknowledges when listing the decisions throws', async () => {
    const graph = graphWith({ connected: false });
    const handler = createConnectionHandler({
      graphSync: graph.graphSync,
      decisions: { listForGraph: async () => { throw new Error('storage down'); } },
      logger: { error: () => {}, log: () => {} },
    });
    expect((await handler(request('CREATED'))).success).toBe(true);
  });

  it('answers success: false only when the connection cannot be saved', async () => {
    const { handler, connectionStore } = handlerWith();
    connectionStore.set = async () => {
      throw new Error('storage down');
    };
    const result = await handler(request('CREATED'));
    expect(result.success).toBe(false);
  });

  it('rejects a request with no connection id, and ignores an unknown action', async () => {
    const { handler, sdk } = handlerWith();
    expect((await handler(request('CREATED', { connectionId: '' }))).success).toBe(false);
    expect((await handler(request('RENAMED'))).success).toBe(true);
    expect((await handler(undefined)).success).toBe(true); // nothing to act on: ignored, not an error
    expect(sdk.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The category: UPPER CASE, taken from the SDK's own type
// ---------------------------------------------------------------------------

describe('the document category', () => {
  const sdkTypes = readFileSync(fileURLToPath(new URL('../node_modules/@forge/teamwork-graph/out/types/objects/document.d.ts', import.meta.url)), 'utf8');

  it('lists exactly the values of the SDK type DocumentCategory (read from the installed package)', () => {
    const declared = sdkTypes.match(/export type DocumentCategory = ([^;]+);/)[1].match(/'([A-Z_]+)'/g).map((value) => value.slice(1, -1));
    expect([...DOCUMENT_CATEGORIES]).toEqual(declared);
    expect(declared).toContain('DOCUMENT');
    expect(declared.some((value) => value !== value.toUpperCase())).toBe(false); // all upper case
  });

  it('sends a decision as DOCUMENT, never the lower case the docs show', () => {
    expect(DOCUMENT_CATEGORY).toBe('DOCUMENT');
    expect(toDocument(stored('a'), LEDGER_URL)[OBJECT_TYPE].type.category).toBe('DOCUMENT');
    expect(DOCUMENT_CATEGORIES).toContain(toDocument(stored('a'), LEDGER_URL)[OBJECT_TYPE].type.category);
  });

  it('is accepted by a service that validates the category, where "document" is not', async () => {
    const { graphSync } = graphWith();
    expect((await graphSync.upsert([stored('a')])).status).toBe('ok');

    // The same service refuses lower case, exactly as the live one did.
    const lower = graphWith();
    const request = { objects: [{ ...toDocument(stored('a'), LEDGER_URL), [OBJECT_TYPE]: { type: { category: 'document' }, content: { mimeType: 'text/plain' } } }], connectionId: 'x' };
    const response = await lower.sdk.setObjects(request);
    expect(response.success).toBe(false);
    expect(response.error).toContain('not one of the values accepted for Enum class: [FOLDER, DOCUMENT,');
  });

  it('puts an unsupported value in the report in full, including the list of allowed values at the end', async () => {
    const { graphSync, sdk } = graphWith();
    const ok = sdk.setObjects;
    sdk.setObjects = (request) => ok({ ...request, objects: request.objects.map((o) => ({ ...o, [OBJECT_TYPE]: { ...o[OBJECT_TYPE], type: { category: 'document' } } })) });

    const result = await graphSync.upsert([stored('a')]);

    expect(result.status).toBe('failed');
    expect(result.firstError.length).toBeGreaterThan(200); // not cut after "not one of the values"
    expect(result.firstError).toContain('not one of the values accepted for Enum class: [FOLDER, DOCUMENT, PRESENTATION');
    expect(result.firstError).toContain('(Trace ID: 0a1b2c3d)');
  });

  it('keeps the LOG line short, while the report keeps the whole message', async () => {
    const { graphSync, sdk, errors } = graphWith();
    const ok = sdk.setObjects;
    sdk.setObjects = (request) => ok({ ...request, objects: request.objects.map((o) => ({ ...o, [OBJECT_TYPE]: { ...o[OBJECT_TYPE], type: { category: 'document' } } })) });
    await graphSync.upsert([stored('a')]);
    const line = errors.find((message) => message.includes('setObjects rejected'));
    expect(line.length).toBeLessThan(280);
    expect(line).not.toContain('Trace ID');
  });
});

// ---------------------------------------------------------------------------
// What a request looks like on the wire, without any text
// ---------------------------------------------------------------------------

describe('describing a request without its text', () => {
  const document = toDocument(stored('d_1', { title: 'Zeppelin airship procurement policy' }), LEDGER_URL);
  const shape = shapeOf(document);

  it('shows keys, types, lengths and the fixed words, and no text', () => {
    expect(shape).toMatchObject({
      schemaVersion: '1.0',
      id: 'string(3)',
      updateSequenceNumber: 'number',
      displayName: `string(${'Zeppelin airship procurement policy'.length})`,
      permissions: { array: 1, of: { accessControls: { array: 1, of: { principals: { array: 1, of: { type: 'ATLASSIAN_WORKSPACE' } } } } } },
      [OBJECT_TYPE]: { type: { category: 'DOCUMENT' }, content: { mimeType: 'text/plain', text: expect.stringMatching(/^string\(\d+\)$/) } },
    });
    const text = JSON.stringify(shape);
    for (const secret of ['Zeppelin', SECRET.rationale, SECRET.decision, 'Status: Active', 'one-atlas']) expect(text).not.toContain(secret);
  });

  it('describes the two association shapes so that they differ', () => {
    const now = '2026-12-18T10:00:00.000Z';
    const array = { lastUpdatedAt: now, set: [{ associationType: 'issueIdOrKeys', values: ['ITO-9642'] }] };
    const object = { set: { associationType: 'issueIdOrKeys', values: ['ITO-9642'] } };
    expect(shapeOf(array)).toEqual({ lastUpdatedAt: 'string(24)', set: { array: 1, of: { associationType: 'issueIdOrKeys', values: { array: 1, of: 'string(8)' } } } });
    expect(shapeOf(object)).toEqual({ set: { associationType: 'issueIdOrKeys', values: { array: 1, of: 'string(8)' } } });
    expect(shapeOf(array)).not.toEqual(shapeOf(object));
    expect(JSON.stringify([shapeOf(array), shapeOf(object)])).not.toContain('ITO-9642'); // not even an issue key
  });

  it('shows text only for a few fixed-word fields, and only when it is a plain word', () => {
    expect(shapeOf({ category: 'DOCUMENT', displayName: 'DOCUMENT' }, '')).toEqual({ category: 'DOCUMENT', displayName: 'string(8)' });
    expect(shapeOf({ category: 'a title with spaces' })).toEqual({ category: 'string(19)' });
  });
});

// ---------------------------------------------------------------------------
// The "Sync to Teamwork Graph" button and the diagnostics

// ---------------------------------------------------------------------------
// The "Sync to Teamwork Graph" button: real decisions only, and counts
// ---------------------------------------------------------------------------

describe('the Sync to Teamwork Graph button', () => {
  const spikeWith = (options = {}, list = [stored('a'), stored('b', { sources: [jiraSource] }), stored('c', { sources: [demoSource] })], extra = {}) => {
    const graph = graphWith(options);
    const findIssueKey = vi.fn(async () => 'ITO-9642');
    const spike = createGraphSpike({ decisions: { listForGraph: async () => list }, graphSync: graph.graphSync, findIssueKey, ...extra });
    return { ...graph, spike, findIssueKey };
  };

  it('tells an admin exactly where to create the connection when there is none, and sends nothing', async () => {
    const { spike, sdk } = spikeWith({ connected: false });
    const report = await spike.run();
    expect(report.appearance).toBe('warning');
    expect(report.lines).toEqual([HOW_TO_CONNECT]);
    expect(HOW_TO_CONNECT).toContain('Connected apps > Precedent > View app details > Connections > Teamwork Graph connectors > Connect');
    expect(sdk.calls).toEqual([]);
  });

  it('sends only the real eligible decisions, in one request, and reports counts', async () => {
    const { spike, sdk } = spikeWith({}, [stored('a'), stored('real', { sources: [jiraSource] }), stored('c', { sources: [demoSource] })].filter(isEligible));
    const report = await spike.run();

    expect(sdk.calls.map((c) => c.name)).toEqual(['setObjects']);
    expect(sdk.calls[0].request.objects.map((o) => o.id)).toEqual(['a', 'c']);
    expect(report.appearance).toBe('success');
    expect(report.lines).toEqual(['Sync: ok. Sent 2, accepted 2, rejected 0.']);
  });

  it('says how many decisions were not sent on purpose', async () => {
    const graph = graphWith();
    // listForGraph already drops ineligible decisions; sync() is also given the raw list in one place (the backfill).
    const report = await graph.graphSync.sync([stored('a'), stored('b', { sources: [jiraSource] }), stored('c', { sources: [pageSource] })]);
    expect(report).toMatchObject({ status: 'ok', eligible: 1, skipped: 2, sent: 1, accepted: 1 });
    expect(graph.sdk.calls[0].request.objects.map((o) => o.id)).toEqual(['a']);
  });

  it('sends NO test documents, makes no Jira search, and never uses the diagnostics', async () => {
    const { spike, sdk, findIssueKey } = spikeWith();
    await spike.run();
    expect(findIssueKey).not.toHaveBeenCalled();
    const ids = sdk.calls.flatMap((c) => c.request.objects?.map((o) => o.id) ?? c.request.externalIds ?? []);
    expect(ids.filter((id) => id.startsWith('precedent-probe-'))).toEqual([]);
    expect(sdk.calls.some((c) => c.name === 'getObjectIndexStatusByExternalId' || c.name === 'getObjectByExternalId')).toBe(false);
  });

  it('reports a failure plainly, with the whole error text', async () => {
    const { spike, sdk } = spikeWith();
    sdk.setObjects = async () => ({ success: false, error: `Failed to set objects: Bad Request - ${'x'.repeat(600)} the end` });
    const report = await spike.run();
    expect(report.appearance).toBe('warning');
    expect(report.lines[0]).toMatch(/^Sync: failed\. Sent 2, accepted 0, rejected 2\. 1 decision\(s\) with a real source were not sent, on purpose\. First problem: Failed to set objects/);
    expect(report.lines[0]).toContain('the end');
  });

  it.each(MODES)('never throws and still returns a readable report when the SDK %ss', async (mode) => {
    const { spike } = spikeWith({ mode });
    const report = await spike.run();
    expect(report.lines.length).toBeGreaterThan(0);
    expect(['success', 'warning', 'error']).toContain(report.appearance);
  });

  it('still returns a report when everything around it breaks', async () => {
    const spike = createGraphSpike({
      decisions: { listForGraph: async () => { throw new Error('storage down'); } },
      graphSync: graphWith().graphSync,
    });
    const report = await spike.run();
    expect(report.appearance).toBe('error');
    expect(report.lines[0]).toMatch(/Nothing else was affected/);
  });
});

// ---------------------------------------------------------------------------
// Diagnostics: development only, and never on a production install
// ---------------------------------------------------------------------------

describe('the development-only diagnostics switch', () => {
  const VARIABLE = 'PRECEDENT_GRAPH_DIAGNOSTICS';
  let saved;
  beforeEach(() => {
    saved = process.env[VARIABLE];
    delete process.env[VARIABLE];
    app.environment = 'DEVELOPMENT';
    app.broken = false;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[VARIABLE];
    else process.env[VARIABLE] = saved;
    app.environment = 'DEVELOPMENT';
    app.broken = false;
  });

  it('is OFF by default, even in development', () => {
    expect(defaultDiagnosticsAllowed()).toBe(false);
  });

  it('is ON only in DEVELOPMENT with the variable set to "true"', () => {
    process.env[VARIABLE] = 'true';
    expect(defaultDiagnosticsAllowed()).toBe(true);
  });

  it.each(['PRODUCTION', 'STAGING', 'production', 'SOMETHING-ELSE', undefined])('can NEVER be ON in %s, whatever the variable says', (environment) => {
    process.env[VARIABLE] = 'true';
    app.environment = environment;
    expect(defaultDiagnosticsAllowed()).toBe(false);
  });

  it.each(['TRUE', '1', 'yes', 'false', ''])('is not turned on by the value "%s"', (value) => {
    process.env[VARIABLE] = value;
    expect(defaultDiagnosticsAllowed()).toBe(false);
  });

  it('is OFF when the app context cannot be read', () => {
    process.env[VARIABLE] = 'true';
    app.broken = true;
    expect(defaultDiagnosticsAllowed()).toBe(false);
  });

  it('makes diagnose() do nothing at all when it is off: no call to the SDK, even with a connection', async () => {
    const { graphSync, sdk } = graphWith(); // uses the default switch
    const result = await createGraphSync({ sdk, connectionStore: { get: async () => ({ connectionId: 'ds:c' }), set: async () => {}, clear: async () => {} }, logger: { error() {}, log() {}, warn() {} } }).diagnose({ issueKey: 'ITO-1', decisions: [stored('a')] });
    expect(result.status).toBe('disabled');
    expect(sdk.calls).toEqual([]);
    expect((await graphSync.diagnose({ issueKey: 'ITO-1', decisions: [stored('a')] })).status).toBe('disabled');
  });

  it('keeps diagnose() disabled on a PRODUCTION install even when the variable is set', async () => {
    process.env[VARIABLE] = 'true';
    app.environment = 'PRODUCTION';
    const { graphSync, sdk } = graphWith();
    const result = await graphSync.diagnose({ issueKey: 'ITO-1', decisions: [stored('a')] });
    expect(result.status).toBe('disabled');
    expect(sdk.calls).toEqual([]);
  });

  describe('when it is on (development with the variable)', () => {
    const on = () => ({ extra: { diagnosticsAllowed: () => true } });
    const spikeOn = (list = [stored('a')]) => {
      const graph = graphWith(on());
      const findIssueKey = vi.fn(async () => 'ITO-9642');
      return { ...graph, findIssueKey, spike: createGraphSpike({ decisions: { listForGraph: async () => list }, graphSync: graph.graphSync, findIssueKey }) };
    };

    it('sends the two association shapes, each in its own request, and DELETES them again', async () => {
      const { spike, sdk } = spikeOn();
      const report = await spike.run();
      const probeSends = sdk.calls.filter((c) => c.name === 'setObjects' && c.request.objects.some((o) => o.id.startsWith('precedent-probe-')));

      expect(probeSends.map((c) => c.request.objects.map((o) => o.id))).toEqual([['precedent-probe-assoc-array'], ['precedent-probe-assoc-object']]);
      expect(probeSends[0].request.objects[0].associations).toMatchObject({ set: [{ associationType: 'issueIdOrKeys', values: ['ITO-9642'] }] });
      expect(typeof probeSends[0].request.objects[0].associations.lastUpdatedAt).toBe('string');
      expect(probeSends[1].request.objects[0].associations).toEqual({ set: { associationType: 'issueIdOrKeys', values: ['ITO-9642'] } });
      // Every probe sent is deleted again, in the same run.
      const deleted = sdk.calls.filter((c) => c.name === 'deleteObjectsByExternalId').flatMap((c) => c.request.externalIds);
      expect(deleted.sort()).toEqual(['precedent-probe-assoc-array', 'precedent-probe-assoc-object']);
      const lines = report.lines.join('\n');
      expect(lines).toContain('Diagnostics (development only):');
      expect(lines).toMatch(/Probe assoc-array: ACCEPTED \[sends associations: \{"lastUpdatedAt":"string\(24\)"/);
      expect(lines).toMatch(/Probe assoc-object: ACCEPTED \[sends associations: \{"set":\{"associationType":"issueIdOrKeys"/);
      expect(lines).toContain('Removed 2 of 2 probe document(s) again.');
      expect(lines).toContain('Index status of a decision: INDEXED');
    });

    it('queues a probe whose delete failed, so the next sync removes it', async () => {
      const { spike, sdk, connectionStore, graphSync } = spikeOn();
      const real = sdk.deleteObjectsByExternalId;
      sdk.deleteObjectsByExternalId = () => Promise.reject(new Error('delete failed'));
      await spike.run();
      expect((await connectionStore.get()).pendingDeletes.sort()).toEqual(['precedent-probe-assoc-array', 'precedent-probe-assoc-object']);

      sdk.deleteObjectsByExternalId = real;
      sdk.calls.length = 0;
      await graphSync.sync([stored('a')]);
      expect(sdk.calls.find((c) => c.name === 'deleteObjectsByExternalId').request.externalIds.sort()).toEqual(['precedent-probe-assoc-array', 'precedent-probe-assoc-object']);
      expect((await connectionStore.get()).pendingDeletes).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Housekeeping: old test documents, and deletes that failed
// ---------------------------------------------------------------------------

describe('housekeeping before a send', () => {
  const withRecord = (record, options = {}) => {
    const graph = graphWith(options);
    graph.connectionStore.get = async () => graph.record;
    graph.record = { connectionId: 'ds:conn-1', name: 'Precedent', ...record };
    graph.connectionStore.set = async (next) => { graph.record = next; };
    return graph;
  };

  it('removes the test documents an earlier version left in the graph, once, and forgets them', async () => {
    const graph = withRecord({ probes: { version: 3, sentAt: '2026-12-18T01:00:00.000Z', results: [{ id: 'precedent-probe-plain', accepted: true }, { id: 'precedent-probe-category-lower', accepted: false }, { id: 'precedent-probe-assoc-array', accepted: true }, { id: 'precedent-probe-assoc-object', accepted: true }] } });

    const first = await graph.graphSync.sync([stored('a')]);

    const deleteCall = graph.sdk.calls.find((c) => c.name === 'deleteObjectsByExternalId');
    expect(deleteCall.request.externalIds.sort()).toEqual(['precedent-probe-assoc-array', 'precedent-probe-assoc-object', 'precedent-probe-plain']); // the rejected one never existed
    expect(first.probesRemoved).toBe(3);
    expect(graph.record.probes).toBeUndefined();
    expect(graph.record.connectionId).toBe('ds:conn-1'); // the connection itself is untouched

    graph.sdk.calls.length = 0;
    await graph.graphSync.sync([stored('a')]);
    expect(graph.sdk.calls.some((c) => c.name === 'deleteObjectsByExternalId')).toBe(false); // not again
  });

  it('also cleans up on an ordinary send (a recorded decision), not only on Sync', async () => {
    const graph = withRecord({ probes: { results: [{ id: 'precedent-probe-plain', accepted: true }] } });
    await graph.graphSync.upsert([stored('a')]);
    expect(graph.sdk.calls.map((c) => c.name)).toEqual(['deleteObjectsByExternalId', 'setObjects']);
    expect(graph.record.probes).toBeUndefined();
  });

  it('only deletes ids it knows are test documents, never a decision', async () => {
    const graph = withRecord({ probes: { results: [{ id: 'd_real_decision', accepted: true }, { id: 'precedent-probe-plain', accepted: true }] } });
    await graph.graphSync.sync([stored('a')]);
    expect(graph.sdk.calls.find((c) => c.name === 'deleteObjectsByExternalId').request.externalIds).toEqual(['precedent-probe-plain']);
  });

  it('does nothing extra when there is nothing to clean (a production install never had probes)', async () => {
    const graph = withRecord({});
    await graph.graphSync.sync([stored('a')]);
    expect(graph.sdk.calls.map((c) => c.name)).toEqual(['setObjects']);
  });

  it('gives up after three failed attempts, so a refusing service cannot slow every request', async () => {
    const graph = withRecord({ probes: { results: [{ id: 'precedent-probe-plain', accepted: true }] } }, { mode: 'ok' });
    const real = graph.sdk.deleteObjectsByExternalId;
    graph.sdk.deleteObjectsByExternalId = (request) => { graph.sdk.calls.push({ name: 'deleteObjectsByExternalId', request }); return Promise.reject(new Error('refused')); };
    for (let attempt = 1; attempt <= 3; attempt += 1) await graph.graphSync.sync([stored('a')]);
    expect(graph.record.probes).toBeUndefined();
    graph.sdk.calls.length = 0;
    await graph.graphSync.sync([stored('a')]);
    expect(graph.sdk.calls.map((c) => c.name)).toEqual(['setObjects']);
    graph.sdk.deleteObjectsByExternalId = real;
  });

  it('retries a delete that failed, on the next sync, and reports how many', async () => {
    const graph = withRecord({});
    const real = graph.sdk.deleteObjectsByExternalId;
    graph.sdk.deleteObjectsByExternalId = () => Promise.reject(new Error('down'));

    const removed = await graph.graphSync.remove([stored('gone-1'), stored('gone-2')]);
    expect(removed).toMatchObject({ status: 'failed', queued: 2 });
    expect(graph.record.pendingDeletes).toEqual(['gone-1', 'gone-2']);

    graph.sdk.deleteObjectsByExternalId = real;
    graph.sdk.calls.length = 0;
    const synced = await graph.graphSync.sync([stored('a')]);

    expect(graph.sdk.calls.find((c) => c.name === 'deleteObjectsByExternalId').request.externalIds).toEqual(['gone-1', 'gone-2']);
    expect(synced.deletesRetried).toBe(2);
    expect(graph.record.pendingDeletes).toBeUndefined();
  });

  it('queues a delete that hangs too, and never queues a decision that was never sent', async () => {
    const graph = withRecord({}, { mode: 'hang' });
    const removed = await graph.graphSync.remove([stored('gone'), stored('real', { sources: [pageSource] })]);
    expect(removed.status).toBe('timeout');
    expect(graph.record.pendingDeletes).toEqual(['gone']);
  });

  it('puts the retry in the Sync report', async () => {
    const graph = withRecord({ pendingDeletes: ['gone-1'] });
    const spike = createGraphSpike({ decisions: { listForGraph: async () => [stored('a')] }, graphSync: graph.graphSync });
    const lines = (await spike.run()).lines.join('\n');
    expect(lines).toContain('Deleted 1 document(s) from the graph whose delete had failed earlier.');
  });

  it('does nothing and never throws when the connection cannot be read', async () => {
    const graph = withRecord({});
    graph.connectionStore.get = async () => { throw new Error('storage down'); };
    expect((await graph.graphSync.sync([stored('a')])).status).toBe('not-connected');
    expect((await graph.graphSync.remove([stored('a')])).status).toBe('not-connected');
  });
});
