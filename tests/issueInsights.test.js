/**
 * Tests for the Jira issue panel logic (src/core/issueInsights.js): what the
 * panel loads, and what Reaffirm and Supersede do. Storage is the in-memory
 * fake; the Jira read is a spy. Run with: npm test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

// jiraIssues.js and site.js import @forge/api; the panel logic never calls it
// directly here (Jira is injected), so an empty stub is enough to import.
vi.mock('@forge/api', () => ({ route: (s) => s.join(''), asApp: () => ({}), asUser: () => ({}) }));

const { createRepo, ValidationError } = await import('../src/core/repo.js');
const { createDecisionService } = await import('../src/core/decisions.js');
const { allowAll } = await import('./helpers/visibility.js');
const { noGraph } = await import('./helpers/graph.js');
const { createIssueInsights } = await import('../src/core/issueInsights.js');

const SITE = 'https://one-atlas-wbpu.atlassian.net';
const ISSUE = 'PLAT-50';
const USER = { accountId: '557058:viewer' };

let store;
let repo;
let jira;
let insights;

/** Seeds an active decision through the repo. */
const seed = (fields = {}) =>
  repo.createDecision(
    {
      title: 'Keep our current SSO auth provider',
      decision: 'We will not migrate authentication to a new identity provider in 2026.',
      rationale: 'Re-linking every customer account costs more than a new provider saves.',
      tags: ['auth', 'sso'],
      projectKey: 'PLAT',
      sources: [{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1' }],
      ...fields,
    },
    { ownerAccountId: 'owner-1' },
  );

/** Makes the viewer's read of the issue return this content. */
const issueText = (summary, description = '', projectKey = 'PLAT') =>
  jira.readIssue.mockResolvedValue({ summary, description, projectKey });

/** An open alert for the issue, as the trigger would have stored it. */
const openAlert = (decisionId, extra = {}) =>
  repo.createAlert({ issueKey: ISSUE, decisionId, score: 0.5, verdict: 'likely', ...extra });

beforeEach(() => {
  store = createFakeKvs();
  let counter = 0;
  repo = createRepo({ store, newDecisionId: () => `d_test${++counter}` });
  const decisions = createDecisionService({ repo, getSiteUrl: async () => SITE, visibility: allowAll, graphSync: noGraph });
  jira = { readIssue: vi.fn() };
  insights = createIssueInsights({ decisions, repo, jira });
});

describe('getIssueInsights', () => {
  it('returns the related decision, shaped for display, with no score', async () => {
    const decision = await seed();
    await openAlert(decision.id);
    issueText('Migrate auth to a new provider', 'We want to move SSO to Auth0.');

    const result = await insights.getIssueInsights({ issueKey: ISSUE });

    expect(result).toMatchObject({ issueKey: ISSUE, verdict: 'likely', openAlerts: 1 });
    expect(result.decisions).toHaveLength(1);
    expect(result.decisions[0]).toEqual({
      decisionId: decision.id,
      title: 'Keep our current SSO auth provider',
      status: 'active',
      rationale: 'Re-linking every customer account costs more than a new provider saves.',
      matchedTerms: expect.arrayContaining(['auth', 'provider']),
      sources: [{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1', url: `${SITE}/browse/PLAT-1` }],
      inheritedSources: [],
      inheritedFrom: null,
      replacedBy: null,
      alertState: 'open',
      canAct: true,
    });
    // No number of any kind leaks into the panel data.
    expect(JSON.stringify(result)).not.toMatch(/score|confidence|\d\.\d/i);
  });

  it('reads the issue with the VIEWING USER, not the app', async () => {
    issueText('Anything');
    await insights.getIssueInsights({ issueKey: ISSUE });
    expect(jira.readIssue).toHaveBeenCalledWith(ISSUE, { asViewingUser: true });
  });

  it('shows a decision without an alert as related, with no buttons', async () => {
    await seed();
    issueText('Migrate auth to a new provider');

    const { decisions, openAlerts } = await insights.getIssueInsights({ issueKey: ISSUE });

    expect(decisions[0]).toMatchObject({ alertState: null, canAct: false });
    expect(openAlerts).toBe(0);
  });

  it('puts cards that need a response first', async () => {
    const plain = await seed({ title: 'Move partner portal login to SSO auth provider', tags: ['auth', 'partner portal'] });
    const flagged = await seed();
    await openAlert(flagged.id);
    issueText('Migrate auth to a new provider for SSO and the partner portal login');

    const { decisions } = await insights.getIssueInsights({ issueKey: ISSUE });

    expect(decisions.map((d) => d.decisionId)[0]).toBe(flagged.id);
    expect(decisions.map((d) => d.decisionId)).toContain(plain.id);
  });

  it('still shows a decision the issue was alerted about when its wording no longer matches', async () => {
    const decision = await seed();
    await openAlert(decision.id);
    issueText('Update the README with onboarding steps for new hires');

    const result = await insights.getIssueInsights({ issueKey: ISSUE });

    expect(result.verdict).toBe('none');
    expect(result.decisions.map((d) => d.decisionId)).toEqual([decision.id]);
    expect(result.decisions[0]).toMatchObject({ matchedTerms: [], alertState: 'open', canAct: true });
  });

  it('shows a superseded decision as superseded, with what replaced it and no buttons', async () => {
    const old = await seed();
    await openAlert(old.id);
    const { newDecision } = await repo.supersedeDecision(
      old.id,
      { title: 'Move to the new auth provider', decision: 'Migrate in Q1.', rationale: 'Blocker removed.' },
      { ownerAccountId: 'owner-1', reason: 'Blocker removed.' },
    );
    issueText('Update the README');

    const { decisions } = await insights.getIssueInsights({ issueKey: ISSUE });
    const card = decisions.find((d) => d.decisionId === old.id);

    expect(card).toMatchObject({
      status: 'superseded',
      replacedBy: { decisionId: newDecision.id, title: 'Move to the new auth provider' },
      alertState: 'open',
      canAct: false, // the decision is no longer active
    });
  });

  it('shows inherited sources apart from own sources', async () => {
    const old = await seed();
    const { newDecision } = await repo.supersedeDecision(
      old.id,
      { title: 'Move to the new SSO auth provider', decision: 'Migrate SSO auth in Q1.', rationale: 'Blocker removed.' },
      { ownerAccountId: 'owner-1', reason: 'Blocker removed.' },
    );
    issueText('Migrate SSO auth');

    const { decisions } = await insights.getIssueInsights({ issueKey: ISSUE });
    const card = decisions.find((d) => d.decisionId === newDecision.id);

    expect(card.sources).toEqual([]);
    expect(card.inheritedSources.map((s) => s.id)).toEqual(['PLAT-1']);
    expect(card.inheritedFrom).toEqual({ decisionId: old.id, title: 'Keep our current SSO auth provider' });
  });

  it('ignores alerts for other issues', async () => {
    const decision = await seed();
    await repo.createAlert({ issueKey: 'PLAT-99', decisionId: decision.id, score: 0.5, verdict: 'likely' });
    issueText('Update the README');

    const result = await insights.getIssueInsights({ issueKey: ISSUE });
    expect(result.decisions).toEqual([]);
  });

  it('returns an empty result for an issue with no text and no alerts', async () => {
    await seed();
    issueText('', '');
    expect(await insights.getIssueInsights({ issueKey: ISSUE })).toEqual({
      issueKey: ISSUE,
      verdict: 'none',
      decisions: [],
      openAlerts: 0,
    });
  });

  it('returns an empty result when there are no decisions at all', async () => {
    issueText('Migrate auth to a new provider');
    expect((await insights.getIssueInsights({ issueKey: ISSUE })).decisions).toEqual([]);
  });

  it.each([401, 403, 404])('says the person cannot see the issue when Jira answers %i', async (status) => {
    jira.readIssue.mockRejectedValue(Object.assign(new Error(`HTTP ${status}`), { status }));
    const promise = insights.getIssueInsights({ issueKey: ISSUE });
    await expect(promise).rejects.toBeInstanceOf(ValidationError);
    await expect(promise).rejects.toThrow("You don't have access to this issue, or it no longer exists.");
  });

  it('does not hide a real Jira failure as "no access"', async () => {
    jira.readIssue.mockRejectedValue(Object.assign(new Error('HTTP 500'), { status: 500 }));
    const promise = insights.getIssueInsights({ issueKey: ISSUE });
    await expect(promise).rejects.toThrow('HTTP 500');
    await expect(promise).rejects.not.toBeInstanceOf(ValidationError);
  });

  it('rejects something that is not an issue key before calling Jira', async () => {
    await expect(insights.getIssueInsights({ issueKey: '../etc' })).rejects.toBeInstanceOf(ValidationError);
    expect(jira.readIssue).not.toHaveBeenCalled();
  });

  it('shows at most 10 cards', async () => {
    for (let i = 0; i < 12; i += 1) await seed({ title: `SSO auth provider rule ${i}` });
    issueText('SSO auth provider rule');
    expect((await insights.getIssueInsights({ issueKey: ISSUE })).decisions.length).toBeLessThanOrEqual(10);
  });
});

describe('reaffirmAlert', () => {
  it('sets the alert to reaffirmed and leaves the decision active', async () => {
    const decision = await seed();
    await openAlert(decision.id);
    issueText('Migrate auth to a new provider');

    const result = await insights.reaffirmAlert({ issueKey: ISSUE, decisionId: decision.id });

    expect(result).toEqual({ ok: true, message: 'Reaffirmed "Keep our current SSO auth provider". It stays active.' });
    expect(await repo.getAlert(ISSUE, decision.id)).toMatchObject({ state: 'reaffirmed' });
    expect((await repo.getDecision(decision.id)).status).toBe('active');
  });

  it('then shows the card without buttons', async () => {
    const decision = await seed();
    await openAlert(decision.id);
    issueText('Migrate auth to a new provider');
    await insights.reaffirmAlert({ issueKey: ISSUE, decisionId: decision.id });

    const { decisions, openAlerts } = await insights.getIssueInsights({ issueKey: ISSUE });
    expect(decisions[0]).toMatchObject({ alertState: 'reaffirmed', canAct: false });
    expect(openAlerts).toBe(0);
  });

  it('refuses when there is no alert, or it is already resolved, or the decision is not active', async () => {
    const decision = await seed();
    issueText('Migrate auth to a new provider');

    await expect(insights.reaffirmAlert({ issueKey: ISSUE, decisionId: decision.id })).rejects.toThrow(
      'There is no alert for this decision on this issue.',
    );

    await openAlert(decision.id);
    await insights.reaffirmAlert({ issueKey: ISSUE, decisionId: decision.id });
    await expect(insights.reaffirmAlert({ issueKey: ISSUE, decisionId: decision.id })).rejects.toThrow(
      'This alert is already reaffirmed. Reload the panel to see the current state.',
    );

    const other = await seed({ title: 'Other SSO auth rule' });
    await repo.createAlert({ issueKey: 'PLAT-77', decisionId: other.id, score: 0.4, verdict: 'possible' });
    await repo.updateDecision(other.id, { status: 'reversed' });
    await expect(insights.reaffirmAlert({ issueKey: 'PLAT-77', decisionId: other.id })).rejects.toThrow(/is reversed/);
  });

  it('writes nothing when the person cannot see the issue', async () => {
    const decision = await seed();
    await openAlert(decision.id);
    jira.readIssue.mockRejectedValue(Object.assign(new Error('HTTP 403'), { status: 403 }));

    await expect(insights.reaffirmAlert({ issueKey: ISSUE, decisionId: decision.id })).rejects.toBeInstanceOf(ValidationError);
    expect(await repo.getAlert(ISSUE, decision.id)).toMatchObject({ state: 'open' });
  });
});

describe('supersedeFromIssue', () => {
  const form = (decisionId, extra = {}) => ({
    issueKey: ISSUE,
    decisionId,
    title: 'Move to the new auth provider in 2027',
    decision: 'Migrate authentication to the new provider in Q1 2027.',
    reason: 'The provider now supports account linking.',
    ...extra,
  });

  it('replaces the decision using the shared supersede logic and resolves the alert', async () => {
    const old = await seed();
    await openAlert(old.id);
    issueText('Migrate auth to a new provider');

    const result = await insights.supersedeFromIssue(form(old.id), USER);

    expect(result).toMatchObject({
      ok: true,
      message: 'Replaced "Keep our current SSO auth provider" with "Move to the new auth provider in 2027".',
    });
    // Old decision: kept, superseded, linked, with the reason.
    expect(await repo.getDecision(old.id)).toMatchObject({
      status: 'superseded',
      supersededBy: result.newDecisionId,
      supersedeReason: 'The provider now supports account linking.',
    });
    // New decision: active, owned by the viewer, this issue as source, reason as rationale.
    expect(await repo.getDecision(result.newDecisionId)).toMatchObject({
      status: 'active',
      ownerAccountId: USER.accountId,
      rationale: 'The provider now supports account linking.',
      sources: [{ type: 'jira-issue', id: ISSUE, title: ISSUE }],
      inheritedSources: [],
      projectKey: 'PLAT',
    });
    expect(await repo.getAlert(ISSUE, old.id)).toMatchObject({ state: 'superseded' });
  });

  it('does not flag the replacement of a demo decision as demo data', async () => {
    const demo = await repo.createDecisionWithId(
      'd_demo_panel',
      {
        title: 'Keep our current SSO auth provider',
        decision: 'We will not migrate authentication in 2026.',
        rationale: 'Re-linking accounts costs too much.',
        tags: ['auth', 'sso'],
        isDemo: true,
      },
      { ownerAccountId: 'owner-1' },
    );
    await openAlert(demo.decision.id);
    issueText('Migrate auth to a new provider');

    const result = await insights.supersedeFromIssue(form(demo.decision.id), USER);

    expect((await repo.getDecision(result.newDecisionId)).isDemo).toBe(false);
    expect((await repo.getDecision('d_demo_panel')).isDemo).toBe(true);
  });

  it('saves a given rationale on the new decision, and the reason on the old one', async () => {
    const old = await seed();
    await openAlert(old.id);
    issueText('Migrate auth to a new provider');

    const result = await insights.supersedeFromIssue(
      form(old.id, { rationale: 'The new provider supports SCIM and account linking.' }),
      USER,
    );

    expect(await repo.getDecision(result.newDecisionId)).toMatchObject({
      rationale: 'The new provider supports SCIM and account linking.',
    });
    expect(await repo.getDecision(old.id)).toMatchObject({ supersedeReason: 'The provider now supports account linking.' });
  });

  it.each([undefined, '', '   '])('uses the reason as the rationale when the rationale is %j', async (rationale) => {
    const old = await seed();
    await openAlert(old.id);
    issueText('Migrate auth to a new provider');

    const result = await insights.supersedeFromIssue(form(old.id, { rationale }), USER);

    expect(await repo.getDecision(result.newDecisionId)).toMatchObject({
      rationale: 'The provider now supports account linking.',
    });
  });

  it('requires an open alert and an active decision, and writes nothing otherwise', async () => {
    const old = await seed();
    issueText('Migrate auth to a new provider');
    const writes = store.counts.set;

    await expect(insights.supersedeFromIssue(form(old.id), USER)).rejects.toThrow('There is no alert for this decision on this issue.');

    await openAlert(old.id);
    await repo.updateAlert(ISSUE, old.id, { state: 'dismissed' });
    await expect(insights.supersedeFromIssue(form(old.id), USER)).rejects.toThrow(/already dismissed/);

    expect(store.counts.set).toBe(writes + 2); // only the alert create and the dismiss above
    expect((await repo.getDecision(old.id)).status).toBe('active');
  });

  it('writes nothing when the person cannot see the issue', async () => {
    const old = await seed();
    await openAlert(old.id);
    jira.readIssue.mockRejectedValue(Object.assign(new Error('HTTP 404'), { status: 404 }));
    const writes = store.counts.set;

    await expect(insights.supersedeFromIssue(form(old.id), USER)).rejects.toBeInstanceOf(ValidationError);
    expect(store.counts.set).toBe(writes);
  });

  it('still succeeds when only the alert update fails afterwards, and logs it', async () => {
    const old = await seed();
    await openAlert(old.id);
    issueText('Migrate auth to a new provider');
    const failing = { ...repo, updateAlert: vi.fn().mockRejectedValue(new Error('storage down')) };
    const decisions = createDecisionService({ repo, getSiteUrl: async () => SITE, visibility: allowAll, graphSync: noGraph });
    const panel = createIssueInsights({ decisions, repo: failing, jira });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await panel.supersedeFromIssue(form(old.id), USER);

    expect(result.ok).toBe(true);
    expect((await repo.getDecision(old.id)).status).toBe('superseded');
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('could not update its alert'));
    spy.mockRestore();
  });

  it('leaves everything as it was when the replacement is invalid', async () => {
    const old = await seed();
    await openAlert(old.id);
    issueText('Migrate auth to a new provider');

    await expect(insights.supersedeFromIssue(form(old.id, { title: '   ' }), USER)).rejects.toBeInstanceOf(ValidationError);
    expect((await repo.getDecision(old.id)).status).toBe('active');
    expect(await repo.getAlert(ISSUE, old.id)).toMatchObject({ state: 'open' });
  });
});
