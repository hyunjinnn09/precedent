/**
 * Tests for the Decision Ledger resolver (src/resolvers/ledger.js), end to end
 * through the real ledger, decision service and repository. Storage is the
 * in-memory fake and @forge/api answers Jira's server info. Run with: npm test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

const fake = vi.hoisted(() => ({ store: null }));
vi.mock('@forge/kvs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, kvs: new Proxy({}, { get: (_t, prop) => fake.store[prop] }) };
});

vi.mock('@forge/api', () => {
  const requestJira = async () => ({ ok: true, status: 200, json: async () => ({ baseUrl: 'https://one-atlas-wbpu.atlassian.net' }) });
  return {
    route: (strings, ...values) => strings.reduce((out, s, i) => out + s + (values[i] ?? ''), ''),
    asApp: () => ({ requestJira }),
    asUser: () => ({ requestJira }),
  };
});

const defined = vi.hoisted(() => ({ functions: {} }));
vi.mock('@forge/resolver', () => ({
  default: class Resolver {
    define(key, fn) {
      defined.functions[key] = fn;
      return this;
    }
    getDefinitions() {
      return async (call) => defined.functions[call.call.functionKey]({ payload: call.call.payload, context: call.context });
    }
  },
}));

fake.store = createFakeKvs();
const { getLedger, loadDemoData, removeDemoData, deleteDecision, supersedeFromLedger, handler } = await import(
  '../src/resolvers/ledger.js'
);
const { repo } = await import('../src/core/repo.js');
const { resetSiteUrlCache } = await import('../src/core/site.js');

const USER = { accountId: '557058:alex' };

beforeEach(() => {
  fake.store.reset();
  resetSiteUrlCache();
});

describe('resolver definitions', () => {
  it('defines the six functions the page calls, and exports a handler', () => {
    expect(Object.keys(defined.functions).sort()).toEqual([
      'deleteDecision',
      'getLedger',
      'loadDemoData',
      'removeDemoData',
      'supersedeFromLedger',
      'syncGraph', // Task 10a spike
    ]);
    expect(typeof handler).toBe('function');
  });

  it('passes the payload and trusted context through the Forge entry point', async () => {
    const result = await handler({ call: { functionKey: 'loadDemoData', payload: {} }, context: USER });
    expect(result.created).toBe(10);
  });
});

describe('getLedger', () => {
  it('returns the decisions and alerts', async () => {
    await loadDemoData({}, USER);
    const result = await getLedger({}, USER);
    expect(result.error).toBeUndefined();
    expect(result.decisions).toHaveLength(10);
    expect(result.alerts).toEqual([]);
  });

  it('never throws and hides internal errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = fake.store.entity;
    fake.store.entity = () => {
      throw new Error('storage exploded at /internal/path');
    };
    try {
      const result = await getLedger(undefined, undefined);
      expect(result.error).toMatch(/internal error/);
      expect(result.error).not.toMatch(/internal\/path/);
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('getLedger'));
    } finally {
      fake.store.entity = original;
      spy.mockRestore();
    }
  });
});

describe('loadDemoData and removeDemoData', () => {
  it('load needs a signed-in user and writes nothing without one', async () => {
    expect(await loadDemoData({}, {})).toMatchObject({ field: 'accountId' });
    expect(await repo.listDecisions()).toEqual([]);
  });

  it('is safe to call twice', async () => {
    await loadDemoData({}, USER);
    const again = await loadDemoData({}, USER);
    expect(again).toMatchObject({ created: 0, existing: 10 });
    expect(await repo.listDecisions()).toHaveLength(10);
  });

  it('remove needs a signed-in user, then removes the demo data', async () => {
    await loadDemoData({}, USER);
    expect(await removeDemoData({}, {})).toMatchObject({ field: 'accountId' });
    expect(await repo.listDecisions()).toHaveLength(10);

    const result = await removeDemoData({}, USER);
    expect(result.removedIds).toHaveLength(10);
    expect(await repo.listDecisions()).toEqual([]);
  });
});

describe('deleteDecision', () => {
  it('deletes a decision and its alerts', async () => {
    await loadDemoData({}, USER);
    await repo.createAlert({ issueKey: 'PLAT-9', decisionId: 'd_demo_auth_keep', score: 0.5, verdict: 'likely' });

    const result = await deleteDecision({ decisionId: 'd_demo_auth_keep' }, USER);

    expect(result).toMatchObject({ deletedId: 'd_demo_auth_keep', removedAlerts: 1 });
    expect(await repo.getDecision('d_demo_auth_keep')).toBeNull();
    expect(await repo.listAlerts()).toEqual([]);
  });

  it('needs a signed-in user and a decision id, and says so for an unknown decision', async () => {
    expect(await deleteDecision({ decisionId: 'd_x' }, {})).toMatchObject({ field: 'accountId' });
    expect(await deleteDecision({}, USER)).toMatchObject({ field: 'decisionId' });
    expect(await deleteDecision({ decisionId: 'd_missing' }, USER)).toEqual({ error: 'No decision found with id "d_missing".' });
  });
});

describe('supersedeFromLedger', () => {
  const payload = (extra = {}) => ({
    decisionId: 'd_demo_database',
    title: 'MySQL is the default database',
    decision: 'New services use MySQL.',
    reason: 'Licensing changed.',
    ...extra,
  });

  it('replaces the decision and returns both rows', async () => {
    await loadDemoData({}, USER);
    const result = await supersedeFromLedger(payload({ rationale: 'It is what we run in production.' }), USER);

    expect(result.error).toBeUndefined();
    expect(result.oldRow).toMatchObject({ decisionId: 'd_demo_database', status: 'superseded' });
    expect(result.newRow).toMatchObject({ title: 'MySQL is the default database', rationale: 'It is what we run in production.' });
  });

  it.each(['title', 'decision', 'reason'])('requires %s and names it', async (field) => {
    await loadDemoData({}, USER);
    expect(await supersedeFromLedger(payload({ [field]: '  ' }), USER)).toEqual({
      error: expect.stringContaining(`"${field}"`),
      field,
    });
    expect((await repo.getDecision('d_demo_database')).status).toBe('active');
  });

  it('needs a signed-in user, and rejects a too-long rationale', async () => {
    await loadDemoData({}, USER);
    expect(await supersedeFromLedger(payload(), {})).toMatchObject({ field: 'accountId' });
    expect(await supersedeFromLedger(payload({ rationale: 'x'.repeat(5001) }), USER)).toMatchObject({ field: 'rationale' });
    expect((await repo.getDecision('d_demo_database')).status).toBe('active');
  });

  it('says so when the decision was already replaced', async () => {
    await loadDemoData({}, USER);
    await supersedeFromLedger(payload(), USER);
    expect(await supersedeFromLedger(payload(), USER)).toMatchObject({ error: expect.stringMatching(/already superseded/), field: 'decisionId' });
  });
});
