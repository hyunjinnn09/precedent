/**
 * Unit tests for src/core/repo.js against an in-memory fake of @forge/kvs.
 * Run with: npm test
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  ALERT_ENTITY,
  DECISION_ENTITY,
  NotFoundError,
  ValidationError,
  alertKey,
  createRepo,
} from '../src/core/repo.js';
import { createFakeKvs, loadEntitySchemas } from './helpers/fakeKvs.js';

const OWNER = '557058:owner-account';

/** Minimal valid decision input. */
function decisionInput(overrides = {}) {
  return {
    title: 'Do not adopt Provider X for auth',
    decision: 'Keep the current identity provider.',
    rationale: 'Provider X lacks SCIM and failed the security review.',
    ...overrides,
  };
}

/** Returns a clock whose time moves forward one second per call. */
function steppingClock(start = '2026-12-01T09:00:00.000Z') {
  let ms = Date.parse(start);
  return () => {
    const current = new Date(ms);
    ms += 1000;
    return current;
  };
}

let store;
let repo;

beforeEach(() => {
  store = createFakeKvs();
  let counter = 0;
  repo = createRepo({
    store,
    now: steppingClock(),
    newDecisionId: () => `d_test${String(++counter).padStart(4, '0')}`,
  });
});

describe('manifest schema', () => {
  it('declares the decision and alert entities with the design indexes', () => {
    const schemas = loadEntitySchemas();
    expect(Object.keys(schemas.decision.indexes).sort()).toEqual(['by-project-status', 'by-status']);
    expect(Object.keys(schemas.alert.indexes).sort()).toEqual(['by-issue', 'by-state']);
    expect(schemas.decision.indexes['by-project-status']).toEqual({
      partition: ['projectKey', 'status'],
      range: ['decidedAt'],
    });
  });
});

describe('createDecision', () => {
  it('stores an active decision with id, owner and timestamps (R1.1)', async () => {
    const created = await repo.createDecision(decisionInput(), { ownerAccountId: OWNER });

    expect(created).toMatchObject({
      id: 'd_test0001',
      status: 'active',
      ownerAccountId: OWNER,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
      decidedAt: '2026-12-01T09:00:00.000Z',
      isDemo: false,
      alternatives: [],
      tags: [],
      sources: [],
      projectKey: '',
    });
    expect(await repo.getDecision('d_test0001')).toEqual(created);
  });

  it('stores alternatives, tags, project key, sources and decidedAt (R1.2)', async () => {
    const created = await repo.createDecision(
      decisionInput({
        alternatives: [
          { option: ' Provider X ', reason: 'No SCIM' },
          { option: '', reason: 'ignored because it names no option' },
          { option: 'Build our own' },
        ],
        tags: ['Auth', ' identity ', 'auth', ''],
        projectKey: ' plat ',
        // The url is ignored: only type, id and title are stored.
        sources: [
          { type: 'confluence-page', id: '12345', title: 'Auth RFC', url: 'https://your-domain.atlassian.net/x' },
          { type: 'jira-issue', id: 'plat-1' },
        ],
        decidedAt: '2026-05-04',
      }),
      { ownerAccountId: OWNER },
    );

    expect(created.alternatives).toEqual([{ option: 'Provider X', reason: 'No SCIM' }, { option: 'Build our own' }]);
    expect(created.tags).toEqual(['auth', 'identity']);
    expect(created.projectKey).toBe('PLAT');
    expect(created.sources).toEqual([
      { type: 'confluence-page', id: '12345', title: 'Auth RFC' },
      { type: 'jira-issue', id: 'PLAT-1' },
    ]);
    expect(JSON.stringify(store.dump(DECISION_ENTITY, created.id))).not.toContain('your-domain');
    expect(created.decidedAt).toBe('2026-05-04T00:00:00.000Z');
    expect(created.isDemo).toBe(false);
  });

  it('never creates a demo decision, even when asked to (only the demo seed can)', async () => {
    const created = await repo.createDecision(decisionInput({ isDemo: true }), { ownerAccountId: OWNER });
    expect(created.isDemo).toBe(false);
    expect(store.dump(DECISION_ENTITY, created.id).isDemo).toBe(false);

    const seeded = await repo.createDecisionWithId('d_demo_x', decisionInput({ isDemo: true }), { ownerAccountId: OWNER });
    expect(seeded.decision.isDemo).toBe(true);
  });

  it('does not copy the demo flag onto a replacement, however it is made', async () => {
    const demo = await repo.createDecisionWithId('d_demo_y', decisionInput({ isDemo: true }), { ownerAccountId: OWNER });
    const { newDecision } = await repo.supersedeDecision(
      demo.decision.id,
      { title: 'New', decision: 'D', rationale: 'R', isDemo: true },
      { ownerAccountId: OWNER, reason: 'Because' },
    );
    expect(newDecision.isDemo).toBe(false);
    expect(store.dump(DECISION_ENTITY, newDecision.id).isDemo).toBe(false);
    // The old demo decision keeps its flag.
    expect(store.dump(DECISION_ENTITY, 'd_demo_y').isDemo).toBe(true);
  });

  it('never writes empty optional values, which the store would reject', async () => {
    await repo.createDecision(decisionInput({ projectKey: '  ', tags: [], supersedeReason: '' }), {
      ownerAccountId: OWNER,
    });
    const raw = store.dump(DECISION_ENTITY, 'd_test0001');
    expect(raw).not.toHaveProperty('projectKey');
    expect(raw).not.toHaveProperty('tags');
    expect(raw).not.toHaveProperty('supersedeReason');
  });

  it.each(['title', 'decision', 'rationale'])('rejects a missing %s and names the field (R1.3)', async (field) => {
    const promise = repo.createDecision(decisionInput({ [field]: '   ' }), { ownerAccountId: OWNER });
    await expect(promise).rejects.toBeInstanceOf(ValidationError);
    await expect(promise).rejects.toMatchObject({ field, message: expect.stringContaining(`"${field}"`) });
    expect(store.counts.set).toBe(0);
  });

  it('requires the caller account id', async () => {
    await expect(repo.createDecision(decisionInput(), {})).rejects.toMatchObject({ field: 'ownerAccountId' });
  });

  it('rejects an invalid status, date or source', async () => {
    const ctx = { ownerAccountId: OWNER };
    await expect(repo.createDecision(decisionInput({ status: 'maybe' }), ctx)).rejects.toMatchObject({
      field: 'status',
    });
    await expect(repo.createDecision(decisionInput({ decidedAt: 'not a date' }), ctx)).rejects.toMatchObject({
      field: 'decidedAt',
    });
    await expect(
      repo.createDecision(decisionInput({ sources: [{ type: 'slack', url: 'https://x.test' }] }), ctx),
    ).rejects.toMatchObject({ field: 'sources[0].type' });
    await expect(
      repo.createDecision(decisionInput({ sources: [{ type: 'jira-issue', title: 'No link' }] }), ctx),
    ).rejects.toMatchObject({ field: 'sources[0]' });
    await expect(
      repo.createDecision(decisionInput({ sources: [{ type: 'jira-issue', id: 'https://x.atlassian.net/browse/A-1' }] }), ctx),
    ).rejects.toMatchObject({ field: 'sources[0].id' });
    await expect(
      repo.createDecision(decisionInput({ sources: [{ type: 'confluence-page', id: 'abc' }] }), ctx),
    ).rejects.toMatchObject({ field: 'sources[0].id' });
  });
});

describe('getDecision', () => {
  it('returns null for an unknown id', async () => {
    expect(await repo.getDecision('d_missing')).toBeNull();
  });

  it('rejects an empty id', async () => {
    await expect(repo.getDecision('')).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('listDecisions', () => {
  beforeEach(async () => {
    const ctx = { ownerAccountId: OWNER };
    await repo.createDecision(decisionInput({ title: 'A', projectKey: 'PLAT', decidedAt: '2026-01-01' }), ctx);
    await repo.createDecision(decisionInput({ title: 'B', projectKey: 'PLAT', decidedAt: '2026-03-01' }), ctx);
    await repo.createDecision(decisionInput({ title: 'C', projectKey: 'WEB', decidedAt: '2026-02-01' }), ctx);
    await repo.createDecision(
      decisionInput({ title: 'D', projectKey: 'PLAT', status: 'superseded', decidedAt: '2025-06-01' }),
      ctx,
    );
    await repo.createDecision(decisionInput({ title: 'E', decidedAt: '2026-04-01' }), ctx);
  });

  it('filters by status, newest first', async () => {
    const titles = (await repo.listDecisions({ status: 'active' })).map((d) => d.title);
    expect(titles).toEqual(['E', 'B', 'C', 'A']);
  });

  it('filters by project and status', async () => {
    const titles = (await repo.listDecisions({ status: 'active', projectKey: 'plat' })).map((d) => d.title);
    expect(titles).toEqual(['B', 'A']);
  });

  it('returns every status when no status is given', async () => {
    const titles = (await repo.listDecisions({ projectKey: 'PLAT' })).map((d) => d.title);
    expect(titles).toEqual(['B', 'A', 'D']);
    expect(await repo.listDecisions()).toHaveLength(5);
  });

  it('rejects an unknown status filter', async () => {
    await expect(repo.listDecisions({ status: 'open' })).rejects.toMatchObject({ field: 'status' });
  });
});

describe('listDecisions pagination', () => {
  it('follows cursors past the 100-record page limit', async () => {
    for (let i = 0; i < 230; i += 1) {
      await repo.createDecision(decisionInput({ title: `Decision ${i}` }), { ownerAccountId: OWNER });
    }
    const all = await repo.listDecisions({ status: 'active' });
    expect(all).toHaveLength(230);
    expect(new Set(all.map((d) => d.id)).size).toBe(230);
  });
});

describe('updateDecision', () => {
  let original;

  beforeEach(async () => {
    original = await repo.createDecision(decisionInput({ projectKey: 'PLAT', tags: ['auth'] }), {
      ownerAccountId: OWNER,
    });
  });

  it('merges the patch, keeps other fields and bumps updatedAt', async () => {
    const updated = await repo.updateDecision(original.id, {
      status: 'superseded',
      supersededBy: 'd_new',
      supersedeReason: 'Provider X added SCIM.',
    });

    expect(updated).toMatchObject({
      id: original.id,
      title: original.title,
      projectKey: 'PLAT',
      tags: ['auth'],
      status: 'superseded',
      supersededBy: 'd_new',
      supersedeReason: 'Provider X added SCIM.',
      createdAt: original.createdAt,
      ownerAccountId: OWNER,
    });
    expect(updated.updatedAt > original.updatedAt).toBe(true);
    expect(await repo.getDecision(original.id)).toEqual(updated);
  });

  it('clears an optional field when given null', async () => {
    const updated = await repo.updateDecision(original.id, { projectKey: null });
    expect(updated.projectKey).toBe('');
    expect(store.dump(DECISION_ENTITY, original.id)).not.toHaveProperty('projectKey');
  });

  it('refuses to clear a required field', async () => {
    await expect(repo.updateDecision(original.id, { rationale: '' })).rejects.toMatchObject({ field: 'rationale' });
  });

  it('refuses fields that must not change', async () => {
    await expect(repo.updateDecision(original.id, { ownerAccountId: 'someone-else' })).rejects.toMatchObject({
      field: 'ownerAccountId',
    });
    await expect(repo.updateDecision(original.id, { createdAt: '2020-01-01' })).rejects.toMatchObject({
      field: 'createdAt',
    });
  });

  it('throws NotFoundError for an unknown id', async () => {
    await expect(repo.updateDecision('d_missing', { status: 'reversed' })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('alerts', () => {
  const alertInput = (overrides = {}) => ({
    issueKey: 'PLAT-42',
    decisionId: 'd_test0001',
    score: 0.52,
    verdict: 'likely',
    ...overrides,
  });

  it('creates an open alert under the dedupe key', async () => {
    const { alert, created } = await repo.createAlert(alertInput());

    expect(created).toBe(true);
    expect(alert).toMatchObject({
      key: 'alert#PLAT-42#d_test0001',
      issueKey: 'PLAT-42',
      decisionId: 'd_test0001',
      score: 0.52,
      verdict: 'likely',
      state: 'open',
      commentId: '',
    });
    expect(store.dump(ALERT_ENTITY, alertKey('PLAT-42', 'd_test0001'))).toBeDefined();
  });

  it('does not create a second alert for the same issue and decision (R5.3)', async () => {
    await repo.createAlert(alertInput());
    const writesAfterFirst = store.counts.set;

    const second = await repo.createAlert(alertInput({ score: 0.9 }));

    expect(second.created).toBe(false);
    expect(second.alert.score).toBe(0.52);
    expect(store.counts.set).toBe(writesAfterFirst);
  });

  it('accepts a score of zero', async () => {
    const { alert } = await repo.createAlert(alertInput({ score: 0, verdict: 'possible' }));
    expect(alert.score).toBe(0);
  });

  it('validates verdict, state and score', async () => {
    await expect(repo.createAlert(alertInput({ verdict: 'none' }))).rejects.toMatchObject({ field: 'verdict' });
    await expect(repo.createAlert(alertInput({ state: 'closed' }))).rejects.toMatchObject({ field: 'state' });
    await expect(repo.createAlert(alertInput({ score: -1 }))).rejects.toMatchObject({ field: 'score' });
    await expect(repo.createAlert(alertInput({ issueKey: '' }))).rejects.toMatchObject({ field: 'issueKey' });
  });

  it('rejects issue keys the store cannot use as a key', async () => {
    await expect(repo.createAlert(alertInput({ issueKey: 'PLAT/42' }))).rejects.toBeInstanceOf(ValidationError);
  });

  it('creates exactly one alert when two calls race for the same pair', async () => {
    const results = await Promise.all([repo.createAlert(alertInput()), repo.createAlert(alertInput({ score: 0.9 }))]);

    expect(results.map((r) => r.created).sort()).toEqual([false, true]);
    // Both callers see the same stored record, from whichever call won.
    expect(results[0].alert).toEqual(results[1].alert);
    expect(await repo.listAlerts({ issueKey: 'PLAT-42' })).toHaveLength(1);
  });

  it('rethrows a storage error that is not "already exists"', async () => {
    const broken = createRepo({
      store: {
        entity: () => ({
          get: async () => undefined,
          set: async () => {
            throw new Error('storage down');
          },
        }),
      },
    });
    await expect(broken.createAlert(alertInput())).rejects.toThrow('storage down');
  });

  describe('claimAlertForRetry', () => {
    // The test clock moves one second per call, so ask for a minimum age of 0
    // where the age is not what is being tested.
    it('claims an open alert without a comment id and refreshes its updatedAt', async () => {
      const { alert } = await repo.createAlert(alertInput());
      const claimed = await repo.claimAlertForRetry('PLAT-42', 'd_test0001', { minAgeMs: 0 });

      expect(claimed).toMatchObject({ key: alert.key, state: 'open', commentId: '' });
      expect(claimed.updatedAt > alert.updatedAt).toBe(true);
      expect(claimed.createdAt).toBe(alert.createdAt);
      expect(await repo.getAlert('PLAT-42', 'd_test0001')).toEqual(claimed);
    });

    it('returns null for a missing alert, one with a comment, or one that is not open', async () => {
      expect(await repo.claimAlertForRetry('PLAT-42', 'd_none', { minAgeMs: 0 })).toBeNull();

      await repo.createAlert(alertInput({ commentId: '777' }));
      expect(await repo.claimAlertForRetry('PLAT-42', 'd_test0001', { minAgeMs: 0 })).toBeNull();

      await repo.createAlert(alertInput({ decisionId: 'd_test0002' }));
      await repo.updateAlert('PLAT-42', 'd_test0002', { state: 'dismissed' });
      expect(await repo.claimAlertForRetry('PLAT-42', 'd_test0002', { minAgeMs: 0 })).toBeNull();
    });

    it('returns null while the alert is younger than the minimum age', async () => {
      await repo.createAlert(alertInput());
      // Created 1 test-second ago; ask for 1 hour.
      expect(await repo.claimAlertForRetry('PLAT-42', 'd_test0001', { minAgeMs: 60 * 60 * 1000 })).toBeNull();
      // The default is one minute (RETRY_AFTER_MS).
      expect(await repo.claimAlertForRetry('PLAT-42', 'd_test0001')).toBeNull();
    });

    it('lets only one of two simultaneous claims win', async () => {
      await repo.createAlert(alertInput());
      const claims = await Promise.all([
        repo.claimAlertForRetry('PLAT-42', 'd_test0001', { minAgeMs: 0 }),
        repo.claimAlertForRetry('PLAT-42', 'd_test0001', { minAgeMs: 0 }),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
    });

    it('returns null instead of throwing when storage fails', async () => {
      await repo.createAlert(alertInput());
      store.counts.failNextTransaction = true;
      expect(await repo.claimAlertForRetry('PLAT-42', 'd_test0001', { minAgeMs: 0 })).toBeNull();
    });
  });

  it('lists alerts by issue and by state, and updates state', async () => {
    await repo.createAlert(alertInput());
    await repo.createAlert(alertInput({ decisionId: 'd_test0002', verdict: 'possible', score: 0.3 }));
    await repo.createAlert(alertInput({ issueKey: 'WEB-7' }));

    expect((await repo.listAlerts({ issueKey: 'PLAT-42' })).map((a) => a.decisionId)).toEqual([
      'd_test0002',
      'd_test0001',
    ]);

    const updated = await repo.updateAlert('PLAT-42', 'd_test0001', { state: 'reaffirmed', commentId: '10001' });
    expect(updated).toMatchObject({ state: 'reaffirmed', commentId: '10001' });

    expect((await repo.listAlerts({ state: 'open' })).map((a) => a.key)).toEqual([
      'alert#WEB-7#d_test0001',
      'alert#PLAT-42#d_test0002',
    ]);
    expect((await repo.listAlerts({ issueKey: 'PLAT-42', state: 'reaffirmed' })).map((a) => a.key)).toEqual([
      'alert#PLAT-42#d_test0001',
    ]);
    expect(await repo.listAlerts()).toHaveLength(3);
  });

  it('refuses to change the alert identity fields', async () => {
    await repo.createAlert(alertInput());
    await expect(repo.updateAlert('PLAT-42', 'd_test0001', { issueKey: 'OTHER-1' })).rejects.toMatchObject({
      field: 'issueKey',
    });
  });

  it('throws NotFoundError when updating a missing alert', async () => {
    await expect(repo.updateAlert('PLAT-1', 'd_missing', { state: 'dismissed' })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});
