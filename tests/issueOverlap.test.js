/**
 * Tests for the issue-created trigger logic (src/core/issueOverlap.js) and the
 * Jira calls it makes (src/core/jiraIssues.js). Storage is the in-memory fake;
 * Jira is a spy. Run with: npm test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

// jiraIssues.js and site.js import @forge/api. This stub records Jira calls
// so the REST layer can be tested without the Forge runtime.
const api = vi.hoisted(() => ({ calls: [], respond: null }));
vi.mock('@forge/api', () => ({
  route: (strings, ...values) => strings.reduce((out, s, i) => out + s + (values[i] ?? ''), ''),
  asApp: () => ({
    requestJira: async (path, options = {}) => {
      api.calls.push({ path, options, as: 'app' });
      return api.respond(path, options);
    },
  }),
  asUser: () => ({
    requestJira: async (path, options = {}) => {
      api.calls.push({ path, options, as: 'user' });
      return api.respond(path, options);
    },
  }),
}));

const { createRepo } = await import('../src/core/repo.js');
const { createDecisionService } = await import('../src/core/decisions.js');
const { allowAll } = await import('./helpers/visibility.js');
const { noGraph } = await import('./helpers/graph.js');
const { createIssueInsights } = await import('../src/core/issueInsights.js');
const { verdictInfo } = await import('../src/frontend/view.js');
const { createIssueOverlap, buildOverlapComment } = await import('../src/core/issueOverlap.js');
const { readIssue, postComment } = await import('../src/core/jiraIssues.js');

const SITE = 'https://one-atlas-wbpu.atlassian.net';
const SECRET_RATIONALE = 'SECRET-RATIONALE re-linking every customer account costs more than it saves';

let store;
let repo;
let jira;
let logger;
let trigger;
let siteUrl;
/** Test clock (ms since epoch). Tests move it forward to skip the retry wait. */
let clock;
const advance = (ms) => {
  clock += ms;
};

/** Seeds an active decision directly through the repo. */
async function seed(fields) {
  return repo.createDecision(
    {
      title: 'Keep our current SSO auth provider',
      decision: 'We will not migrate authentication to a new identity provider in 2026.',
      rationale: SECRET_RATIONALE,
      tags: ['auth', 'sso'],
      projectKey: 'PLAT',
      sources: [{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1' }],
      ...fields,
    },
    { ownerAccountId: 'owner-1' },
  );
}

/** A created-issue event as Jira would send it. */
const event = (key = 'PLAT-50') => ({ eventType: 'avi:jira:created:issue', selfGenerated: false, issue: { id: '10050', key } });

/** Makes readIssue return this issue content. */
const issueContent = (summary, description = '', projectKey = 'PLAT') =>
  jira.readIssue.mockResolvedValue({ summary, description, projectKey });

beforeEach(() => {
  store = createFakeKvs();
  clock = Date.parse('2026-12-14T05:00:00.000Z');
  let counter = 0;
  repo = createRepo({ store, now: () => new Date(clock), newDecisionId: () => `d_test${++counter}` });
  siteUrl = SITE;
  const decisions = createDecisionService({ repo, getSiteUrl: async () => siteUrl, visibility: allowAll, graphSync: noGraph });
  jira = { readIssue: vi.fn(), postComment: vi.fn().mockResolvedValue('20001') };
  logger = { log: vi.fn(), error: vi.fn() };
  trigger = createIssueOverlap({ decisions, repo, jira, logger });
  api.calls = [];
});

describe('overlap found on a new issue', () => {
  it('stores an alert, posts one comment, and saves the comment id on the alert (R5.1, R5.2)', async () => {
    const decision = await seed();
    issueContent('Migrate auth to a new provider', 'We want to move SSO to Auth0.');

    const result = await trigger.handleIssueCreated(event());

    expect(result).toEqual({ status: 'commented', issueKey: 'PLAT-50', alerts: 1, retried: 0, commentId: '20001' });
    expect(jira.postComment).toHaveBeenCalledTimes(1);
    expect(jira.postComment.mock.calls[0][0]).toBe('PLAT-50');

    const alert = await repo.getAlert('PLAT-50', decision.id);
    expect(alert).toMatchObject({
      key: `alert#PLAT-50#${decision.id}`,
      state: 'open',
      verdict: 'likely',
      commentId: '20001',
    });
    expect(alert.score).toBeGreaterThan(0);
  });

  it('compares both the summary and the description', async () => {
    await seed();
    issueContent('Quick change', 'Please migrate authentication to a new identity provider.');
    expect((await trigger.handleIssueCreated(event())).status).toBe('commented');
  });

  it('handles an issue with an empty description (summary only)', async () => {
    await seed();
    issueContent('Migrate auth to a new provider', '');
    expect((await trigger.handleIssueCreated(event())).status).toBe('commented');
  });

  it('does nothing when the issue has no summary and no description', async () => {
    await seed();
    issueContent('', '');
    expect(await trigger.handleIssueCreated(event())).toEqual({ status: 'no-text', issueKey: 'PLAT-50' });
    expect(jira.postComment).not.toHaveBeenCalled();
  });

  it('does nothing for an unrelated issue, and stores no alert', async () => {
    await seed();
    issueContent('Update the README with onboarding steps for new hires');
    expect(await trigger.handleIssueCreated(event())).toEqual({ status: 'no-overlap', issueKey: 'PLAT-50' });
    expect(jira.postComment).not.toHaveBeenCalled();
    expect(await repo.listAlerts()).toEqual([]);
  });

  it('never alerts on superseded decisions', async () => {
    const old = await seed();
    await repo.supersedeDecision(
      old.id,
      { title: 'Lunch on Fridays', decision: 'Lunch is catered.', rationale: 'Team asked.' },
      { ownerAccountId: 'owner-1', reason: 'Unrelated.' },
    );
    issueContent('Migrate auth to a new provider');
    expect((await trigger.handleIssueCreated(event())).status).toBe('no-overlap');
  });

  it('names every new match in ONE comment', async () => {
    await seed();
    await seed({
      title: 'Move partner portal login to SSO auth provider',
      decision: 'Partner portal uses the same SSO auth provider.',
      tags: ['auth', 'partner portal'],
      sources: [{ type: 'confluence-page', id: '1001', title: 'Portal login RFC' }],
    });
    issueContent('Migrate auth to a new provider for SSO and the partner portal login');

    const result = await trigger.handleIssueCreated(event());

    expect(result.alerts).toBe(2);
    expect(jira.postComment).toHaveBeenCalledTimes(1);
    const body = JSON.stringify(jira.postComment.mock.calls[0][1]);
    expect(body).toContain('Strong match with 2 earlier decisions');
    expect(body).toContain('Keep our current SSO auth provider');
    expect(body).toContain('Move partner portal login to SSO auth provider');
    expect(await repo.listAlerts({ issueKey: 'PLAT-50' })).toHaveLength(2);
  });

  it('alerts again for a different issue (the key is per issue and decision)', async () => {
    await seed();
    issueContent('Migrate auth to a new provider');
    await trigger.handleIssueCreated(event('PLAT-50'));
    const second = await trigger.handleIssueCreated(event('PLAT-51'));
    expect(second.status).toBe('commented');
    expect(jira.postComment).toHaveBeenCalledTimes(2);
  });
});

describe('the comment content (R5.2, R5.4, R11.2)', () => {
  it('has only title, match label and source link, never the rationale or a score', async () => {
    const decision = await seed();
    issueContent('Migrate auth to a new provider');
    await trigger.handleIssueCreated(event());

    const adf = jira.postComment.mock.calls[0][1];
    const json = JSON.stringify(adf);

    // Required content.
    expect(json).toContain('Keep our current SSO auth provider');
    expect(json).toMatch(/\((Strong|Possible) match\)/);
    expect(json).toContain(`"href":"${SITE}/browse/PLAT-1"`);
    expect(json).toMatch(/(Strong|Possible) match with 1 earlier decision/);

    // Never included.
    expect(json).not.toContain('SECRET-RATIONALE');
    expect(json).not.toContain('We will not migrate'); // the decision text
    expect(json).not.toMatch(/\d\.\d/); // no raw scores such as 0.598
    expect(json).not.toContain(decision.id);
    expect(json).not.toMatch(/contradict/i);
    expect(json).not.toMatch(/violat|conflict/i);
  });

  it('is a valid-looking ADF document with a panel', () => {
    const adf = buildOverlapComment([
      { title: 'A', score: 0.6, sources: [{ title: 'PLAT-1', url: `${SITE}/browse/PLAT-1` }], inheritedSources: [] },
    ]);
    expect(adf).toMatchObject({ type: 'doc', version: 1 });
    expect(adf.content[0]).toMatchObject({ type: 'panel', attrs: { panelType: 'info' } });
    // No empty text nodes (ADF rejects them).
    const empties = JSON.stringify(adf).match(/"text":""/g);
    expect(empties).toBeNull();
  });

  it('shows inherited sources when a decision has none of its own, and a note when it has no source', () => {
    const base = { title: 'D', score: 0.25 };
    const inherited = JSON.stringify(
      buildOverlapComment([{ ...base, sources: [], inheritedSources: [{ title: 'PLAT-9', url: `${SITE}/browse/PLAT-9` }] }]),
    );
    expect(inherited).toContain(`${SITE}/browse/PLAT-9`);

    const none = JSON.stringify(buildOverlapComment([{ ...base, sources: [], inheritedSources: [] }]));
    expect(none).toContain('no linked source');
  });

  it('uses the real site URL for links, and plain source titles when the site URL is unknown', async () => {
    await seed();
    siteUrl = '';
    issueContent('Migrate auth to a new provider');
    await trigger.handleIssueCreated(event());
    const json = JSON.stringify(jira.postComment.mock.calls[0][1]);
    expect(json).toContain('PLAT-1');
    expect(json).not.toContain('href');
    expect(json).not.toContain('your-domain');
  });

  it('keeps markup in a decision title literal', () => {
    const adf = buildOverlapComment([
      { title: '**bold** [x](http://evil.test) <b>', score: 0.25, sources: [], inheritedSources: [] },
    ]);
    const item = adf.content[0].content[1].content[0].content[0].content;
    expect(item[0]).toEqual({ type: 'text', text: '**bold** [x](http://evil.test) <b>', marks: [{ type: 'strong' }] });
  });
});

describe('idempotency: the same event delivered twice (R5.3)', () => {
  it('posts nothing the second time', async () => {
    await seed();
    issueContent('Migrate auth to a new provider');

    expect((await trigger.handleIssueCreated(event())).status).toBe('commented');
    expect((await trigger.handleIssueCreated(event())).status).toBe('duplicate');
    expect((await trigger.handleIssueCreated(event())).status).toBe('duplicate');

    expect(jira.postComment).toHaveBeenCalledTimes(1);
    expect(await repo.listAlerts({ issueKey: 'PLAT-50' })).toHaveLength(1);
  });

  it('posts exactly one comment when two deliveries run at the same moment', async () => {
    await seed();
    issueContent('Migrate auth to a new provider');

    const results = await Promise.all([trigger.handleIssueCreated(event()), trigger.handleIssueCreated(event())]);

    expect(results.map((r) => r.status).sort()).toEqual(['commented', 'duplicate']);
    expect(jira.postComment).toHaveBeenCalledTimes(1);
    expect(await repo.listAlerts({ issueKey: 'PLAT-50' })).toHaveLength(1);
  });

  it('creates the alert BEFORE posting the comment', async () => {
    const decision = await seed();
    issueContent('Migrate auth to a new provider');
    let alertExistedAtPostTime = false;
    jira.postComment.mockImplementation(async () => {
      alertExistedAtPostTime = (await repo.getAlert('PLAT-50', decision.id)) !== null;
      return '20001';
    });
    await trigger.handleIssueCreated(event());
    expect(alertExistedAtPostTime).toBe(true);
  });
});

describe('failures never throw (R5.5)', () => {
  it('logs a failed comment and keeps the alert so a retry is possible', async () => {
    const decision = await seed();
    issueContent('Migrate auth to a new provider');
    jira.postComment.mockRejectedValue(new Error('commenting on PLAT-50 returned HTTP 403'));

    const result = await trigger.handleIssueCreated(event());

    expect(result).toEqual({ status: 'comment-failed', issueKey: 'PLAT-50', alerts: 1 });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('comment failed, alerts kept for a retry'));
    // The alert is kept, with no comment id: that marks it as "comment pending".
    expect(await repo.getAlert('PLAT-50', decision.id)).toMatchObject({ state: 'open', commentId: '' });

    // A repeat delivery straight away does not post: the first attempt may
    // still be running. See "retrying a failed comment" for the later retry.
    expect((await trigger.handleIssueCreated(event())).status).toBe('duplicate');
    expect(jira.postComment).toHaveBeenCalledTimes(1);
  });

  it('still succeeds when saving the comment id on the alert fails', async () => {
    await seed();
    issueContent('Migrate auth to a new provider');
    const failingRepo = { ...repo, updateAlert: vi.fn().mockRejectedValue(new Error('storage down')) };
    const decisions = createDecisionService({ repo, getSiteUrl: async () => SITE, visibility: allowAll, graphSync: noGraph });
    const t = createIssueOverlap({ decisions, repo: failingRepo, jira, logger });

    expect((await t.handleIssueCreated(event())).status).toBe('commented');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('posted but not saved on alert'));
  });

  it('posts nothing if the alert cannot be stored', async () => {
    await seed();
    issueContent('Migrate auth to a new provider');
    const failingRepo = { ...repo, createAlert: vi.fn().mockRejectedValue(new Error('storage down')) };
    const decisions = createDecisionService({ repo, getSiteUrl: async () => SITE, visibility: allowAll, graphSync: noGraph });
    const t = createIssueOverlap({ decisions, repo: failingRepo, jira, logger });

    expect(await t.handleIssueCreated(event())).toEqual({ status: 'alert-failed', issueKey: 'PLAT-50', alerts: 0 });
    expect(jira.postComment).not.toHaveBeenCalled();
  });

  it('returns an error status instead of throwing when storage fails while checking', async () => {
    const decisions = createDecisionService({
      repo: { ...repo, listDecisions: vi.fn().mockRejectedValue(new Error('storage down')) },
      getSiteUrl: async () => SITE,
      graphSync: noGraph,
    });
    const t = createIssueOverlap({ decisions, repo, jira, logger });
    issueContent('Migrate auth to a new provider');

    await expect(t.handleIssueCreated(event())).resolves.toEqual({ status: 'error', issueKey: 'PLAT-50' });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('unexpected error: storage down'));
  });

  it.each([undefined, null, {}, { issue: {} }, { issue: { key: 'not a key' } }, { issue: { key: 42 } }, 'text'])(
    'ignores a malformed event: %j',
    async (bad) => {
      await expect(trigger.handleIssueCreated(bad)).resolves.toEqual({ status: 'invalid-event' });
      expect(jira.readIssue).not.toHaveBeenCalled();
    },
  );

  it('falls back to the event payload when the issue cannot be read', async () => {
    await seed();
    jira.readIssue.mockRejectedValue(new Error('HTTP 503'));
    const withFields = {
      ...event(),
      issue: {
        key: 'PLAT-50',
        fields: {
          summary: 'Migrate auth to a new provider',
          description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'SSO login change' }] }] },
          project: { key: 'PLAT' },
        },
      },
    };
    expect((await trigger.handleIssueCreated(withFields)).status).toBe('commented');

    // No text anywhere: nothing to compare, no throw.
    expect((await trigger.handleIssueCreated(event('PLAT-51'))).status).toBe('no-text');
  });
});

describe('retrying a failed comment (6b)', () => {
  /** First delivery with a failing comment: the alert exists, commentId empty. */
  async function failFirstDelivery() {
    const decision = await seed();
    issueContent('Migrate auth to a new provider');
    jira.postComment.mockRejectedValueOnce(new Error('HTTP 503'));
    expect((await trigger.handleIssueCreated(event())).status).toBe('comment-failed');
    expect(await repo.getAlert('PLAT-50', decision.id)).toMatchObject({ commentId: '' });
    return decision;
  }

  it('retries on a repeat delivery once the alert has had no comment for a minute', async () => {
    const decision = await failFirstDelivery();
    advance(61 * 1000);

    const result = await trigger.handleIssueCreated(event());

    expect(result).toEqual({ status: 'commented', issueKey: 'PLAT-50', alerts: 1, retried: 1, commentId: '20001' });
    expect(jira.postComment).toHaveBeenCalledTimes(2);
    expect(await repo.getAlert('PLAT-50', decision.id)).toMatchObject({ commentId: '20001', state: 'open' });
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('retrying the comment for 1 alert(s)'));
  });

  it('does not retry again after the retry worked', async () => {
    await failFirstDelivery();
    advance(61 * 1000);
    await trigger.handleIssueCreated(event());

    expect((await trigger.handleIssueCreated(event())).status).toBe('duplicate');
    expect(jira.postComment).toHaveBeenCalledTimes(2);
  });

  it('does not retry while the first attempt could still be running', async () => {
    await failFirstDelivery();
    advance(30 * 1000);

    expect((await trigger.handleIssueCreated(event())).status).toBe('duplicate');
    expect(jira.postComment).toHaveBeenCalledTimes(1);
  });

  it('posts once when two repeat deliveries retry at the same moment', async () => {
    await failFirstDelivery();
    advance(61 * 1000);

    const results = await Promise.all([trigger.handleIssueCreated(event()), trigger.handleIssueCreated(event())]);

    expect(results.map((r) => r.status).sort()).toEqual(['commented', 'duplicate']);
    expect(jira.postComment).toHaveBeenCalledTimes(2); // the failed first try + one retry
  });

  it('waits another minute if the retry fails too, then tries again', async () => {
    const decision = await failFirstDelivery();
    advance(61 * 1000);
    jira.postComment.mockRejectedValueOnce(new Error('HTTP 503'));

    expect((await trigger.handleIssueCreated(event())).status).toBe('comment-failed');
    expect(await repo.getAlert('PLAT-50', decision.id)).toMatchObject({ commentId: '' });

    // The failed retry refreshed the alert, so an immediate repeat waits.
    expect((await trigger.handleIssueCreated(event())).status).toBe('duplicate');

    advance(61 * 1000);
    expect((await trigger.handleIssueCreated(event())).status).toBe('commented');
    expect(jira.postComment).toHaveBeenCalledTimes(3);
  });

  it('retries only the alerts that have no comment, and names only those', async () => {
    const done = await seed();
    const pending = await seed({
      title: 'Move partner portal login to SSO auth provider',
      decision: 'Partner portal uses the same SSO auth provider.',
      tags: ['auth', 'partner portal'],
    });
    // `done` already has its comment; `pending` does not.
    await repo.createAlert({ issueKey: 'PLAT-50', decisionId: done.id, score: 0.5, verdict: 'likely', commentId: '19999' });
    await repo.createAlert({ issueKey: 'PLAT-50', decisionId: pending.id, score: 0.4, verdict: 'likely' });
    advance(61 * 1000);
    issueContent('Migrate auth to a new provider for SSO and the partner portal login');

    const result = await trigger.handleIssueCreated(event());

    expect(result).toMatchObject({ status: 'commented', alerts: 1, retried: 1 });
    const json = JSON.stringify(jira.postComment.mock.calls[0][1]);
    expect(json).toContain('Move partner portal login to SSO auth provider');
    expect(json).not.toContain('Keep our current SSO auth provider');
    expect(json).toMatch(/(Strong|Possible) match with 1 earlier decision/);
    // The comment that was already posted is left alone.
    expect(await repo.getAlert('PLAT-50', done.id)).toMatchObject({ commentId: '19999' });
  });

  it('does not retry an alert that is no longer open', async () => {
    const decision = await failFirstDelivery();
    await repo.updateAlert('PLAT-50', decision.id, { state: 'reaffirmed' });
    advance(61 * 1000);

    expect((await trigger.handleIssueCreated(event())).status).toBe('duplicate');
    expect(jira.postComment).toHaveBeenCalledTimes(1);
  });
});

describe('one vocabulary for the comment and the panel (7b)', () => {
  /** The bold heading of the posted comment, e.g. "Strong match with 1 earlier decision". */
  const headingOf = (adf) => adf.content[0].content[0].content[0].text;

  it.each([
    // Scores 0.371 and 0.282 against the seeded decision. The first is the
    // ITO-9642 case: engine verdict "likely", old comment "Possible overlap".
    ['Auth provider outage runbook', 'Strong match', 'likely'],
    ['Check SSO provider login errors reported by customers', 'Possible match', 'possible'],
  ])('says the same thing about "%s" in the comment and in the panel', async (summary, label, verdict) => {
    const decision = await seed();
    issueContent(summary);

    // The panel: reads the same issue text and runs the shared overlap logic.
    const decisions = createDecisionService({ repo, getSiteUrl: async () => siteUrl, visibility: allowAll, graphSync: noGraph });
    const panel = createIssueInsights({ decisions, repo, jira });
    const insights = await panel.getIssueInsights({ issueKey: 'PLAT-50' });

    // The comment: posted by the trigger for the same issue text.
    expect((await trigger.handleIssueCreated(event())).status).toBe('commented');
    const adf = jira.postComment.mock.calls[0][1];
    const json = JSON.stringify(adf);

    // Same verdict for the same input...
    expect(insights.verdict).toBe(verdict);
    // ...and the same words for it.
    expect(verdictInfo(insights.verdict).label).toBe(label);
    expect(headingOf(adf)).toBe(`${label} with 1 earlier decision`);
    expect(json).toContain(`(${label})`);
    expect(json).not.toMatch(/Possible overlap|Likely overlap|confidence/);
    expect((await repo.getAlert('PLAT-50', decision.id)).verdict).toBe(verdict);
  });

  it('names the strongest match in the heading and each match on its own line', async () => {
    const strong = await seed();
    const weaker = await seed({
      title: 'Partner portal login standard',
      decision: 'Partner portal login follows the company standard.',
      tags: ['portal'],
      sources: [],
    });
    const result = {
      verdict: 'likely',
      matches: [
        { decisionId: strong.id, score: 0.45, title: 'Strong one', sources: [], inheritedSources: [] },
        { decisionId: weaker.id, score: 0.25, title: 'Weak one', sources: [], inheritedSources: [] },
      ],
    };
    const t = createIssueOverlap({ decisions: { checkConflict: async () => result }, repo, jira, logger });
    issueContent('anything');

    await t.handleIssueCreated(event());

    const adf = jira.postComment.mock.calls[0][1];
    expect(headingOf(adf)).toBe('Strong match with 2 earlier decisions');
    const lines = adf.content[0].content[1].content.map((item) => item.content[0].content.map((n) => n.text).join(''));
    expect(lines[0]).toContain('Strong one (Strong match)');
    expect(lines[1]).toContain('Weak one (Possible match)');
  });
});

describe('alert contents', () => {
  it("stores 'possible' for a weaker match and 'likely' for a strong one", async () => {
    // Fixed scores, so the test does not depend on how the engine scores text.
    const match = (decisionId, score) => ({
      decisionId,
      score,
      title: `Decision ${decisionId}`,
      confidence: 'low',
      sources: [],
      inheritedSources: [],
    });
    const decisions = {
      checkConflict: async () => ({ verdict: 'likely', matches: [match('d_strong', 0.4), match('d_weak', 0.25)] }),
    };
    const t = createIssueOverlap({ decisions, repo, jira, logger });
    issueContent('anything');

    await t.handleIssueCreated(event());

    const verdicts = Object.fromEntries((await repo.listAlerts({ issueKey: 'PLAT-50' })).map((a) => [a.decisionId, a.verdict]));
    expect(verdicts).toEqual({ d_strong: 'likely', d_weak: 'possible' });
  });
});

describe('Jira calls (src/core/jiraIssues.js)', () => {
  it('reads the summary, project and the ADF description as text', async () => {
    api.respond = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        fields: {
          summary: '  Migrate auth  ',
          project: { key: 'PLAT' },
          description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Details here' }] }] },
        },
      }),
    });
    expect(await readIssue('PLAT-50')).toEqual({ summary: 'Migrate auth', description: 'Details here', projectKey: 'PLAT' });
    expect(api.calls[0].path).toBe('/rest/api/3/issue/PLAT-50?fields=summary,description,project');
  });

  it('returns an empty description when the issue has none (null)', async () => {
    api.respond = async () => ({ ok: true, status: 200, json: async () => ({ fields: { summary: 'S', description: null } }) });
    expect(await readIssue('PLAT-50')).toEqual({ summary: 'S', description: '', projectKey: '' });
  });

  it('throws a clear error on an HTTP failure or a bad key (the trigger catches it)', async () => {
    api.respond = async () => ({ ok: false, status: 404, json: async () => ({}) });
    await expect(readIssue('PLAT-50')).rejects.toThrow('reading PLAT-50 returned HTTP 404');
    await expect(readIssue('../../etc')).rejects.toThrow('is not a Jira issue key');
    await expect(postComment('bad key', {})).rejects.toThrow('is not a Jira issue key');
  });

  it('posts the comment as JSON ADF and returns the comment id as text', async () => {
    api.respond = async () => ({ ok: true, status: 201, json: async () => ({ id: 20001 }) });
    const body = { type: 'doc', version: 1, content: [] };
    expect(await postComment('PLAT-50', body)).toBe('20001');

    const call = api.calls[0];
    expect(call.path).toBe('/rest/api/3/issue/PLAT-50/comment');
    expect(call.options.method).toBe('POST');
    expect(call.options.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(call.options.body)).toEqual({ body });
  });

  it('includes Jira\'s error text when posting fails', async () => {
    api.respond = async () => ({ ok: false, status: 400, text: async () => '{"errors":{"comment":"bad ADF"}}' });
    await expect(postComment('PLAT-50', {})).rejects.toThrow('commenting on PLAT-50 returned HTTP 400 {"errors":{"comment":"bad ADF"}}');
  });
});

describe('trigger entry point (src/triggers/issueCreated.js)', () => {
  it('never throws and ignores self-generated events', async () => {
    const { handler } = await import('../src/triggers/issueCreated.js');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(handler(undefined, {})).resolves.toBeUndefined();
    await expect(handler({ selfGenerated: true, issue: { key: 'PLAT-1' } }, {})).resolves.toBeUndefined();
    spy.mockRestore();
  });
});
