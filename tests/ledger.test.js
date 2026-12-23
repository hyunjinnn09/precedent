/**
 * Tests for the Decision Ledger operations (src/core/ledger.js): reading the
 * ledger, loading and removing demo data, deleting a decision, and superseding.
 * Storage is the in-memory fake. Run with: npm test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

// site.js and jiraIssues.js import @forge/api; nothing here calls it.
vi.mock('@forge/api', () => ({ route: (s) => s.join(''), asApp: () => ({}), asUser: () => ({}) }));

const { createRepo, NotFoundError, ValidationError } = await import('../src/core/repo.js');
const { createDecisionService } = await import('../src/core/decisions.js');
const { allowAll } = await import('./helpers/visibility.js');
const { noGraph } = await import('./helpers/graph.js');
const { createLedger } = await import('../src/core/ledger.js');
const { DEMO_DECISIONS, DEMO_IDS } = await import('../src/core/seed.js');

const SITE = 'https://one-atlas-wbpu.atlassian.net';
const USER = { accountId: '557058:alex' };

let store;
let repo;
let ledger;

/** Builds a ledger over `repoForLedger` (the real repo unless a test wraps it). */
function ledgerFor(repoForLedger = repo) {
  const decisions = createDecisionService({ repo: repoForLedger, getSiteUrl: async () => SITE, visibility: allowAll, graphSync: noGraph });
  return createLedger({ decisions, repo: repoForLedger, graphSync: noGraph });
}

/** A real (not demo) decision. */
const realDecision = (fields = {}) =>
  repo.createDecision(
    {
      title: 'Keep our current SSO auth provider',
      decision: 'We will not migrate authentication in 2026.',
      rationale: 'Re-linking customer accounts costs too much.',
      tags: ['auth'],
      projectKey: 'PLAT',
      sources: [{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1' }],
      ...fields,
    },
    { ownerAccountId: 'owner-1' },
  );

const alertFor = (issueKey, decisionId, extra = {}) =>
  repo.createAlert({ issueKey, decisionId, score: 0.4, verdict: 'likely', ...extra });

beforeEach(() => {
  store = createFakeKvs();
  let counter = 0;
  repo = createRepo({ store, newDecisionId: () => `d_real${++counter}` });
  ledger = ledgerFor();
});

describe('getLedger', () => {
  it('is empty on a fresh site', async () => {
    expect(await ledger.getLedger()).toEqual({ decisions: [], alerts: [] });
  });

  it('returns decisions newest first, with owner, project, date, sources and detail', async () => {
    await realDecision({ title: 'Older', decidedAt: '2026-01-05' });
    const newer = await realDecision({
      title: 'Newer',
      decidedAt: '2026-06-05',
      alternatives: [{ option: 'Auth0', reason: 'Too costly' }],
    });

    const { decisions } = await ledger.getLedger();

    expect(decisions.map((d) => d.title)).toEqual(['Newer', 'Older']);
    expect(decisions[0]).toMatchObject({
      decisionId: newer.id,
      status: 'active',
      ownerAccountId: 'owner-1',
      projectKey: 'PLAT',
      decidedAt: '2026-06-05T00:00:00.000Z',
      rationale: 'Re-linking customer accounts costs too much.',
      alternatives: [{ option: 'Auth0', reason: 'Too costly' }],
      sources: [{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1', url: `${SITE}/browse/PLAT-1` }],
    });
  });

  it('returns alerts with a real issue link and a match label, never a score', async () => {
    const decision = await realDecision();
    await alertFor('PLAT-9', decision.id);
    await alertFor('PLAT-10', decision.id, { verdict: 'possible', score: 0.25 });

    const { alerts } = await ledger.getLedger();

    expect(alerts.map((a) => [a.issueKey, a.match, a.state]).sort()).toEqual([
      ['PLAT-10', 'Possible match', 'open'],
      ['PLAT-9', 'Strong match', 'open'],
    ]);
    expect(alerts.find((a) => a.issueKey === 'PLAT-9').issueUrl).toBe(`${SITE}/browse/PLAT-9`);
    // Exactly these fields: no score, no confidence.
    for (const alert of alerts) {
      expect(Object.keys(alert).sort()).toEqual(['createdAt', 'decisionId', 'issueKey', 'issueUrl', 'match', 'state']);
    }
  });

  it('includes decisions of every status', async () => {
    const old = await realDecision({ title: 'Old rule' });
    await repo.supersedeDecision(old.id, { title: 'New rule', decision: 'D', rationale: 'R' }, { ownerAccountId: 'o', reason: 'Because' });
    const { decisions } = await ledger.getLedger();
    expect(decisions.map((d) => d.status).sort()).toEqual(['active', 'superseded']);
  });
});

describe('loadDemoData (R8.1)', () => {
  it('creates every demo decision, owned by the person who loaded them', async () => {
    const result = await ledger.loadDemoData(USER);

    expect(result).toMatchObject({ created: DEMO_DECISIONS.length, existing: 0, message: 'Loaded 10 demo decisions.' });
    expect(result.decisions).toHaveLength(DEMO_DECISIONS.length);
    for (const row of result.decisions) {
      expect(row).toMatchObject({ isDemo: true, ownerAccountId: USER.accountId });
      expect(row.sources.every((s) => s.type === 'demo')).toBe(true);
      expect(row.sources.every((s) => s.url === '')).toBe(true); // a label, never a link
    }
    expect(result.decisions.filter((d) => d.status === 'superseded').length).toBeGreaterThanOrEqual(2);
    expect(await repo.listDecisions()).toHaveLength(DEMO_DECISIONS.length);
  });

  it('links superseded demo decisions to their replacements', async () => {
    const { decisions } = await ledger.loadDemoData(USER);
    const pilot = decisions.find((d) => d.decisionId === 'd_demo_auth_pilot');
    expect(pilot).toMatchObject({
      status: 'superseded',
      replacedBy: { decisionId: 'd_demo_auth_keep', title: 'Keep our current SSO auth provider' },
    });
    expect(pilot.supersedeReason).toMatch(/re-link/);
  });

  it('is idempotent: a second click adds nothing, and still returns the data', async () => {
    await ledger.loadDemoData(USER);
    const writes = store.counts.set;

    const again = await ledger.loadDemoData({ accountId: 'someone-else' });

    expect(again).toMatchObject({
      created: 0,
      existing: DEMO_DECISIONS.length,
      message: 'Demo data was already loaded (10 decisions). Nothing was added.',
    });
    expect(again.decisions).toHaveLength(DEMO_DECISIONS.length);
    // The records that were there first keep their owner.
    expect(again.decisions.every((d) => d.ownerAccountId === USER.accountId)).toBe(true);
    expect(store.counts.set).toBe(writes);
    expect(await repo.listDecisions()).toHaveLength(DEMO_DECISIONS.length);
  });

  it('creates exactly one copy when two clicks happen at the same moment', async () => {
    const results = await Promise.all([ledger.loadDemoData(USER), ledger.loadDemoData({ accountId: 'second' })]);

    expect(await repo.listDecisions()).toHaveLength(DEMO_DECISIONS.length);
    // Between them, each decision was created once.
    expect(results.reduce((sum, r) => sum + r.created, 0)).toBe(DEMO_DECISIONS.length);
    for (const r of results) expect(r.decisions).toHaveLength(DEMO_DECISIONS.length);
  });

  it('adds only what is missing, for example after one demo decision was deleted', async () => {
    await ledger.loadDemoData(USER);
    await repo.deleteDecision('d_demo_events');

    const result = await ledger.loadDemoData(USER);

    expect(result).toMatchObject({ created: 1, existing: 9, message: 'Added 1 demo decision. 9 were already there.' });
    expect(result.decisions.map((d) => d.decisionId)).toContain('d_demo_events');
  });

  it('shows the data it created without relying on a list read', async () => {
    // A repo whose list reads are stale: they return nothing, as a lagging
    // list can right after a write.
    const lagging = { ...repo, listDecisions: vi.fn().mockResolvedValue([]), listAlerts: vi.fn().mockResolvedValue([]) };
    const result = await ledgerFor(lagging).loadDemoData(USER);

    expect(lagging.listDecisions).not.toHaveBeenCalled();
    expect(result.decisions).toHaveLength(DEMO_DECISIONS.length);
    expect(result.decisions.map((d) => d.decisionId).sort()).toEqual([...DEMO_IDS].sort());
  });

  it('can be repeated to finish after a partial failure', async () => {
    const flaky = { ...repo };
    let calls = 0;
    flaky.createDecisionWithId = vi.fn(async (...args) => {
      calls += 1;
      if (calls === 4) throw new Error('storage hiccup');
      return repo.createDecisionWithId(...args);
    });
    await expect(ledgerFor(flaky).loadDemoData(USER)).rejects.toThrow('storage hiccup');

    const result = await ledger.loadDemoData(USER);
    expect(await repo.listDecisions()).toHaveLength(DEMO_DECISIONS.length);
    expect(result.created + result.existing).toBe(DEMO_DECISIONS.length);
  });
});

describe('removeDemoData (R8.2)', () => {
  it('deletes only demo decisions, and leaves real decisions and their alerts alone', async () => {
    await ledger.loadDemoData(USER);
    const real = await realDecision();
    await alertFor('PLAT-9', real.id);

    const result = await ledger.removeDemoData();

    expect(result.removedIds.sort()).toEqual([...DEMO_IDS].sort());
    expect(result.message).toBe('Removed 10 demo decisions and 0 alerts.');
    const left = await repo.listDecisions();
    expect(left.map((d) => d.id)).toEqual([real.id]);
    expect(await repo.getAlert('PLAT-9', real.id)).toMatchObject({ state: 'open' });
  });

  it('also deletes the alerts of demo decisions', async () => {
    await ledger.loadDemoData(USER);
    const real = await realDecision();
    await alertFor('PLAT-9', 'd_demo_auth_keep');
    await alertFor('PLAT-10', 'd_demo_auth_keep');
    await alertFor('PLAT-11', 'd_demo_database');
    await alertFor('PLAT-12', real.id);

    const result = await ledger.removeDemoData();

    expect(result.removedAlerts).toBe(3);
    expect(result.message).toBe('Removed 10 demo decisions and 3 alerts.');
    expect((await repo.listAlerts()).map((a) => a.issueKey)).toEqual(['PLAT-12']);
  });

  it("NEVER deletes a decision made by replacing a demo decision (it is the user's own work)", async () => {
    await ledger.loadDemoData(USER);
    const { newRow } = await ledger.supersede(
      { decisionId: 'd_demo_database', title: 'MySQL is the default', decision: 'Use MySQL.', reason: 'Licensing.' },
      USER,
    );
    // The replacement is not demo data, in what the server returns...
    expect(newRow.isDemo).toBe(false);
    // ...and not in storage.
    expect((await repo.getDecision(newRow.decisionId)).isDemo).toBe(false);
    const before = structuredClone(await repo.getDecision(newRow.decisionId));

    const result = await ledger.removeDemoData();

    // Exactly the 10 seeded decisions go, not 11.
    expect(result.removedIds.sort()).toEqual([...DEMO_IDS].sort());
    expect(result.message).toBe('Removed 10 demo decisions and 0 alerts.');
    // The replacement is left completely alone (not even touched).
    expect(await repo.getDecision(newRow.decisionId)).toEqual(before);
    expect((await repo.listDecisions()).map((d) => d.id)).toEqual([newRow.decisionId]);
  });

  it('leaves the alerts of a replacement alone too', async () => {
    await ledger.loadDemoData(USER);
    const { newRow } = await ledger.supersede(
      { decisionId: 'd_demo_database', title: 'MySQL is the default', decision: 'Use MySQL.', reason: 'Licensing.' },
      USER,
    );
    await alertFor('PLAT-9', newRow.decisionId);
    await alertFor('PLAT-10', 'd_demo_database'); // an alert on the demo decision itself

    const result = await ledger.removeDemoData();

    expect(result.removedAlerts).toBe(1);
    expect((await repo.listAlerts()).map((a) => a.issueKey)).toEqual(['PLAT-9']);
  });

  it('keeps a decision that an older version flagged as demo but that was not seeded, and shows it as a normal decision', async () => {
    // Written straight to storage, the way the old code stored a replacement.
    await store.entity('decision').set('d_legacy_replacement', {
      title: 'Legacy replacement',
      decision: 'D',
      rationale: 'R',
      status: 'active',
      ownerAccountId: 'owner-1',
      decidedAt: '2026-05-01T00:00:00.000Z',
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
      isDemo: true,
    });
    await ledger.loadDemoData(USER);

    const { decisions } = await ledger.getLedger();
    expect(decisions.find((d) => d.decisionId === 'd_legacy_replacement').isDemo).toBe(false);
    expect(decisions.filter((d) => d.isDemo)).toHaveLength(10);

    const result = await ledger.removeDemoData();
    expect(result.removedIds).toHaveLength(10);
    expect(await repo.getDecision('d_legacy_replacement')).not.toBeNull();
  });

  it('finds demo decisions by id even when the list read is stale', async () => {
    await ledger.loadDemoData(USER);
    const lagging = { ...repo, listDecisions: vi.fn().mockResolvedValue([]) };

    const result = await ledgerFor(lagging).removeDemoData();

    expect(result.removedIds.sort()).toEqual([...DEMO_IDS].sort());
    expect(await repo.listDecisions()).toEqual([]);
  });

  it('does not delete a real decision that happens to share a demo id but is not flagged', async () => {
    // Cannot happen through the app; this proves the isDemo flag is checked.
    await repo.createDecisionWithId('d_demo_database', { title: 'Mine', decision: 'D', rationale: 'R' }, { ownerAccountId: 'o' });

    const result = await ledger.removeDemoData();

    expect(result.removedIds).toEqual([]);
    expect(await repo.getDecision('d_demo_database')).toMatchObject({ title: 'Mine' });
  });

  it('says so when there is nothing to remove, and can be repeated', async () => {
    expect(await ledger.removeDemoData()).toEqual({ removedIds: [], removedAlerts: 0, message: 'There is no demo data to remove.' });
    await ledger.loadDemoData(USER);
    await ledger.removeDemoData();
    expect((await ledger.removeDemoData()).removedIds).toEqual([]);
  });

  it('can be loaded again after removing', async () => {
    await ledger.loadDemoData(USER);
    await ledger.removeDemoData();
    expect(await ledger.loadDemoData(USER)).toMatchObject({ created: DEMO_DECISIONS.length, existing: 0 });
  });
});

describe('deleteDecision', () => {
  it('deletes the decision and every alert that points at it', async () => {
    const target = await realDecision({ title: 'Delete me' });
    const keep = await realDecision({ title: 'Keep me' });
    await alertFor('PLAT-1', target.id);
    await alertFor('PLAT-2', target.id);
    await alertFor('PLAT-3', keep.id);

    const result = await ledger.deleteDecision({ decisionId: target.id });

    expect(result).toEqual({ deletedId: target.id, removedAlerts: 2, message: 'Deleted "Delete me" and 2 alerts.' });
    expect(await repo.getDecision(target.id)).toBeNull();
    expect((await repo.listAlerts()).map((a) => a.decisionId)).toEqual([keep.id]);
    expect(await repo.getDecision(keep.id)).not.toBeNull();
  });

  it('works for a decision with no alerts, in any status', async () => {
    const old = await realDecision({ title: 'Old rule' });
    await repo.supersedeDecision(old.id, { title: 'New', decision: 'D', rationale: 'R' }, { ownerAccountId: 'o', reason: 'Because' });

    const result = await ledger.deleteDecision({ decisionId: old.id });

    expect(result.message).toBe('Deleted "Old rule" and 0 alerts.');
  });

  it('says so for a decision that does not exist', async () => {
    await expect(ledger.deleteDecision({ decisionId: 'd_missing' })).rejects.toBeInstanceOf(NotFoundError);
  });

  it('removes the alerts first, so a failure leaves the decision there to try again', async () => {
    const target = await realDecision();
    await alertFor('PLAT-1', target.id);
    const failing = { ...repo, deleteAlert: vi.fn().mockRejectedValue(new Error('storage down')) };

    await expect(ledgerFor(failing).deleteDecision({ decisionId: target.id })).rejects.toThrow('storage down');

    expect(await repo.getDecision(target.id)).not.toBeNull();
    // ...and trying again with a working repo finishes the job.
    expect((await ledger.deleteDecision({ decisionId: target.id })).removedAlerts).toBe(1);
  });

  it('leaves a decision that was replaced by the deleted one showing as replaced by a deleted decision', async () => {
    const old = await realDecision({ title: 'Old rule' });
    const { newDecision } = await repo.supersedeDecision(old.id, { title: 'New', decision: 'D', rationale: 'R' }, { ownerAccountId: 'o', reason: 'Because' });

    await ledger.deleteDecision({ decisionId: newDecision.id });

    const { decisions } = await ledger.getLedger();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ title: 'Old rule', status: 'superseded', replacedBy: { decisionId: newDecision.id, title: '' } });
  });
});

describe('supersede from the ledger', () => {
  const form = (decisionId, extra = {}) => ({
    decisionId,
    title: 'Move to the new auth provider',
    decision: 'Migrate authentication in Q1 2027.',
    reason: 'The provider now supports account linking.',
    ...extra,
  });

  it('uses the shared supersede logic and returns both rows', async () => {
    const old = await realDecision();

    const result = await ledger.supersede(form(old.id), USER);

    expect(result.message).toBe('Replaced "Keep our current SSO auth provider" with "Move to the new auth provider".');
    expect(result.oldRow).toMatchObject({
      decisionId: old.id,
      status: 'superseded',
      supersedeReason: 'The provider now supports account linking.',
      replacedBy: { decisionId: result.newRow.decisionId, title: 'Move to the new auth provider' },
    });
    expect(result.newRow).toMatchObject({
      status: 'active',
      ownerAccountId: USER.accountId,
      projectKey: 'PLAT',
      sources: [],
      inheritedFrom: { decisionId: old.id },
    });
    expect(result.newRow.inheritedSources.map((s) => s.id)).toEqual(['PLAT-1']);
  });

  it('uses a given rationale, else the reason', async () => {
    const a = await realDecision();
    const withRationale = await ledger.supersede(form(a.id, { rationale: 'It supports SCIM.' }), USER);
    expect(withRationale.newRow.rationale).toBe('It supports SCIM.');

    const b = await realDecision({ title: 'Another rule' });
    for (const rationale of [undefined, '', '  ']) {
      const c = await realDecision({ title: `Rule ${String(rationale)}` });
      const result = await ledger.supersede(form(c.id, { rationale }), USER);
      expect(result.newRow.rationale).toBe('The provider now supports account linking.');
    }
    expect(b.id).toBeTruthy();
  });

  it('refuses a second supersede and a missing reason, changing nothing', async () => {
    const old = await realDecision();
    await ledger.supersede(form(old.id), USER);
    await expect(ledger.supersede(form(old.id), USER)).rejects.toBeInstanceOf(ValidationError);

    const other = await realDecision({ title: 'Other' });
    const writes = store.counts.set;
    await expect(ledger.supersede(form(other.id, { reason: ' ' }), USER)).rejects.toBeInstanceOf(ValidationError);
    expect(store.counts.set).toBe(writes);
    expect((await repo.getDecision(other.id)).status).toBe('active');
  });
});
