/**
 * Tests for the panel's resolver (src/resolvers/index.js), end to end through
 * the real panel logic, decision service and repository. Only the edges are
 * replaced: storage is the in-memory fake, and @forge/api answers Jira's
 * issue read and server info. Run with: npm test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

const fake = vi.hoisted(() => ({ store: null }));
vi.mock('@forge/kvs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, kvs: new Proxy({}, { get: (_t, prop) => fake.store[prop] }) };
});

// Jira, as seen through @forge/api. `reads` records who read the issue.
const jira = vi.hoisted(() => ({
  reads: [],
  issue: { summary: 'Migrate auth to a new provider', description: null, project: { key: 'PLAT' } },
  status: 200,
}));
vi.mock('@forge/api', () => {
  const respond = (as) => async (path) => {
    if (path === '/rest/api/3/serverInfo') {
      return { ok: true, status: 200, json: async () => ({ baseUrl: 'https://one-atlas-wbpu.atlassian.net' }) };
    }
    jira.reads.push({ as, path });
    return { ok: jira.status === 200, status: jira.status, json: async () => ({ fields: jira.issue }) };
  };
  return {
    route: (strings, ...values) => strings.reduce((out, s, i) => out + s + (values[i] ?? ''), ''),
    asApp: () => ({ requestJira: respond('app') }),
    asUser: () => ({ requestJira: respond('user') }),
  };
});

// A stand-in for the Forge Resolver class that remembers what was defined.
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
const { getIssueInsights, reaffirmAlert, supersedeFromIssue, handler } = await import('../src/resolvers/index.js');
const { repo } = await import('../src/core/repo.js');
const { resetSiteUrlCache } = await import('../src/core/site.js');

const USER_CONTEXT = { accountId: '557058:viewer' };

/** Seeds a decision and an open alert for PLAT-50. Returns the decision. */
async function seedWithAlert() {
  const decision = await repo.createDecision(
    {
      title: 'Keep our current SSO auth provider',
      decision: 'We will not migrate authentication to a new identity provider in 2026.',
      rationale: 'Re-linking every customer account costs more than a new provider saves.',
      tags: ['auth', 'sso'],
      projectKey: 'PLAT',
      sources: [{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1' }],
    },
    { ownerAccountId: 'owner-1' },
  );
  await repo.createAlert({ issueKey: 'PLAT-50', decisionId: decision.id, score: 0.5, verdict: 'likely' });
  return decision;
}

beforeEach(() => {
  fake.store.reset();
  resetSiteUrlCache();
  jira.reads = [];
  jira.status = 200;
  jira.issue = { summary: 'Migrate auth to a new provider', description: null, project: { key: 'PLAT' } };
});

describe('resolver definitions', () => {
  it('defines the three functions the panel calls, and exports a handler', () => {
    expect(Object.keys(defined.functions).sort()).toEqual(['getIssueInsights', 'reaffirmAlert', 'supersedeFromIssue']);
    expect(typeof handler).toBe('function');
  });

  it('passes the payload and the trusted context through the Forge entry point', async () => {
    await seedWithAlert();
    const result = await handler({
      call: { functionKey: 'getIssueInsights', payload: { issueKey: 'plat-50' } },
      context: USER_CONTEXT,
    });
    expect(result.issueKey).toBe('PLAT-50');
  });
});

describe('getIssueInsights', () => {
  it('returns related decisions with real links, reading the issue as the viewing user', async () => {
    await seedWithAlert();

    const result = await getIssueInsights({ issueKey: 'PLAT-50' }, USER_CONTEXT);

    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ verdict: 'likely', openAlerts: 1 });
    expect(result.decisions[0].sources[0].url).toBe('https://one-atlas-wbpu.atlassian.net/browse/PLAT-1');
    // First the issue itself, then one permission check for the decision's source (visibility.js).
    // Both run as the viewing user; neither runs as the app.
    expect(jira.reads).toEqual([
      { as: 'user', path: '/rest/api/3/issue/PLAT-50?fields=summary,description,project' },
      { as: 'user', path: '/rest/api/3/issue/PLAT-1?fields=summary' },
    ]);
  });

  it('turns a bad or missing key into a readable error', async () => {
    expect(await getIssueInsights({}, USER_CONTEXT)).toEqual({ error: 'The panel did not send a valid issue key.', field: 'issueKey' });
    expect(await getIssueInsights({ issueKey: 'not a key' }, USER_CONTEXT)).toMatchObject({ field: 'issueKey' });
    expect(jira.reads).toEqual([]);
  });

  it("says so when the person can't see the issue", async () => {
    jira.status = 403;
    expect(await getIssueInsights({ issueKey: 'PLAT-50' }, USER_CONTEXT)).toEqual({
      error: "You don't have access to this issue, or it no longer exists.",
      field: 'issueKey',
    });
  });

  it('hides a Jira outage behind a generic message and logs the detail', async () => {
    jira.status = 503;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await getIssueInsights({ issueKey: 'PLAT-50' }, USER_CONTEXT);
    expect(result.error).toMatch(/internal error/);
    expect(result.error).not.toMatch(/503/);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('getIssueInsights'));
    spy.mockRestore();
  });

  it('never throws, even without a payload or context', async () => {
    await expect(getIssueInsights(undefined, undefined)).resolves.toMatchObject({ field: 'issueKey' });
  });
});

describe('reaffirmAlert', () => {
  it('reaffirms the open alert', async () => {
    const decision = await seedWithAlert();
    const result = await reaffirmAlert({ issueKey: 'PLAT-50', decisionId: decision.id }, USER_CONTEXT);
    expect(result).toEqual({ ok: true, message: 'Reaffirmed "Keep our current SSO auth provider". It stays active.' });
    expect(await repo.getAlert('PLAT-50', decision.id)).toMatchObject({ state: 'reaffirmed' });
  });

  it('needs a signed-in user and a decision id', async () => {
    const decision = await seedWithAlert();
    expect(await reaffirmAlert({ issueKey: 'PLAT-50', decisionId: decision.id }, {})).toMatchObject({ field: 'accountId' });
    expect(await reaffirmAlert({ issueKey: 'PLAT-50' }, USER_CONTEXT)).toMatchObject({ field: 'decisionId' });
    expect(await repo.getAlert('PLAT-50', decision.id)).toMatchObject({ state: 'open' });
  });
});

describe('supersedeFromIssue', () => {
  const payload = (decisionId, extra = {}) => ({
    issueKey: 'PLAT-50',
    decisionId,
    title: 'Move to the new auth provider in 2027',
    decision: 'Migrate authentication to the new provider in Q1 2027.',
    reason: 'The provider now supports account linking.',
    ...extra,
  });

  it('replaces the decision and returns the new id', async () => {
    const decision = await seedWithAlert();
    const result = await supersedeFromIssue(payload(decision.id), USER_CONTEXT);

    expect(result).toMatchObject({ ok: true, newDecisionId: expect.stringMatching(/^d_/) });
    expect((await repo.getDecision(decision.id)).status).toBe('superseded');
    expect(await repo.getAlert('PLAT-50', decision.id)).toMatchObject({ state: 'superseded' });
  });

  it('takes an optional rationale, and falls back to the reason without one', async () => {
    const withRationale = await seedWithAlert();
    const result = await supersedeFromIssue(
      payload(withRationale.id, { rationale: 'It supports account linking now.' }),
      USER_CONTEXT,
    );
    expect((await repo.getDecision(result.newDecisionId)).rationale).toBe('It supports account linking now.');

    const without = await seedWithAlert();
    const result2 = await supersedeFromIssue(payload(without.id), USER_CONTEXT);
    expect((await repo.getDecision(result2.newDecisionId)).rationale).toBe('The provider now supports account linking.');
  });

  it('rejects a rationale that is too long, and writes nothing', async () => {
    const decision = await seedWithAlert();
    const result = await supersedeFromIssue(payload(decision.id, { rationale: 'x'.repeat(5001) }), USER_CONTEXT);
    expect(result).toMatchObject({ field: 'rationale', error: expect.stringContaining('too long') });
    expect((await repo.getDecision(decision.id)).status).toBe('active');
  });

  it.each(['title', 'decision', 'reason'])('requires %s and names it in the error', async (field) => {
    const decision = await seedWithAlert();
    const result = await supersedeFromIssue(payload(decision.id, { [field]: '  ' }), USER_CONTEXT);

    expect(result).toEqual({ error: expect.stringContaining(`"${field}"`), field });
    expect((await repo.getDecision(decision.id)).status).toBe('active');
  });

  it('needs a signed-in user', async () => {
    const decision = await seedWithAlert();
    expect(await supersedeFromIssue(payload(decision.id), undefined)).toMatchObject({ field: 'accountId' });
    expect((await repo.getDecision(decision.id)).status).toBe('active');
  });

  it('refuses a second supersede with a message the form can show', async () => {
    const decision = await seedWithAlert();
    await supersedeFromIssue(payload(decision.id), USER_CONTEXT);
    expect(await supersedeFromIssue(payload(decision.id), USER_CONTEXT)).toMatchObject({
      error: expect.stringMatching(/already superseded/),
      field: 'decisionId',
    });
  });
});
