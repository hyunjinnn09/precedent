/**
 * Tests for the write-time source check (Task 5b): record-decision and
 * supersede-decision refuse to save a source the calling user cannot open,
 * so a decision never looks restricted to its own author.
 * Atlassian's answers are stubs (403, 404, 500, 429, network, not connected).
 * Run with: npm test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

vi.mock('@forge/api', () => ({
  route: (s) => s.join(''),
  asApp: () => ({}),
  asUser: () => ({}),
  NeedsAuthenticationError: class extends Error {},
  RequestProductNotAllowedError: class extends Error {},
}));

const { createRepo } = await import('../src/core/repo.js');
const { createDecisionService, unverifiedSourcesMessage } = await import('../src/core/decisions.js');
const { createIssueInsights } = await import('../src/core/issueInsights.js');
const { httpError, visibilityFor } = await import('./helpers/visibility.js');
const { noGraph } = await import('./helpers/graph.js');

const SITE = 'https://one-atlas-wbpu.atlassian.net';
const USER = { accountId: '557058:author' };
const GOOD = { type: 'jira-issue', id: 'ITO-9642', title: 'ITO-9642' };
const BAD = { type: 'jira-issue', id: 'ITO-123', title: 'ITO-123' };
const PAGE = { type: 'confluence-page', id: '2883586', title: 'Confluence page 2883586' };

let repo;
let rules;
let calls;
let decisions;

/** A decision as record-decision hands it to the service. */
const input = (sources, extra = {}) => ({
  title: 'Keep our current SSO provider',
  decision: 'We will keep our current SSO provider through 2026.',
  rationale: 'Moving would force every customer to re-link accounts.',
  alternatives: [],
  tags: ['auth'],
  projectKey: '',
  sources,
  decidedAt: '',
  ...extra,
});

/** Builds the service over a fresh store; `rules` decides what Atlassian answers. */
function build(options = {}) {
  let counter = 0;
  repo = createRepo({ store: createFakeKvs(), newDecisionId: () => `d_t${++counter}` });
  const stubs = visibilityFor(new Proxy({}, { get: (_t, key) => rules[key] }), options);
  calls = stubs.calls;
  decisions = createDecisionService({ repo, getSiteUrl: async () => SITE, visibility: stubs.visibility, graphSync: noGraph });
}

beforeEach(() => {
  rules = {};
  build();
});

/** Runs record and returns the thrown error (or undefined when it saved). */
const recordError = (sources, verifiedSources) => decisions.recordDecision(input(sources), { ...USER, verifiedSources }).then(() => undefined, (e) => e);

describe('record-decision: a source that can be opened', () => {
  it('saves a decision whose Jira issue exists and is viewable', async () => {
    const { record } = await decisions.recordDecision(input([GOOD]), USER);

    expect(record.title).toBe('Keep our current SSO provider');
    expect(record.sources).toHaveLength(1);
    expect(calls).toEqual(['jira-issue:ITO-9642']); // one check, as the user
    expect(await repo.listDecisions()).toHaveLength(1);
  });

  it('saves a decision whose Confluence page is viewable', async () => {
    await decisions.recordDecision(input([PAGE]), USER);
    expect(calls).toEqual(['confluence-page:2883586']);
    expect(await repo.listDecisions()).toHaveLength(1);
  });

  it('saves a decision with no source, without calling Atlassian', async () => {
    await decisions.recordDecision(input([]), USER);
    expect(calls).toEqual([]);
    expect(await repo.listDecisions()).toHaveLength(1);
  });

  it('does not check a demo source', async () => {
    await decisions.recordDecision(input([{ type: 'demo', id: 'demo-rfc', title: 'Demo RFC' }]), USER);
    expect(calls).toEqual([]);
    expect(await repo.listDecisions()).toHaveLength(1);
  });

  it('checks a source used twice only once', async () => {
    await decisions.recordDecision(input([GOOD, { ...GOOD }]), USER);
    expect(calls).toEqual(['jira-issue:ITO-9642']);
  });

  it('reuses the answer when an existing decision already cites the same source', async () => {
    await repo.createDecision(input([GOOD], { title: 'Older decision about caching', decision: 'Cache with Redis.', rationale: 'Speed.', tags: ['cache'] }), { ownerAccountId: 'o' });

    await decisions.recordDecision(input([GOOD]), USER);

    // The check for the new decision and the overlap check against the older one share one answer.
    expect(calls).toEqual(['jira-issue:ITO-9642']);
  });

  it('does not ask again for a source this request has already confirmed', async () => {
    await decisions.recordDecision(input([GOOD]), { ...USER, verifiedSources: [{ type: 'jira-issue', id: 'ITO-9642' }] });
    expect(calls).toEqual([]);
    expect(await repo.listDecisions()).toHaveLength(1);
  });
});

describe('record-decision: a source that cannot be found or opened', () => {
  it.each([
    ['403 (mocked 403)', 403],
    ['404 (mocked 404)', 404],
  ])('does not save on a %s, names the source and tells the agent what to ask', async (_name, status) => {
    rules = { 'jira-issue:ITO-123': status };

    const error = await recordError([BAD]);

    expect(error.name).toBe('ValidationError');
    expect(error.field).toBe('sources');
    expect(error.message).toContain("I couldn't find or open ITO-123.");
    expect(error.message).toContain('Nothing was saved.');
    expect(error.message).toMatch(/Ask the user whether to correct the source \(a Jira issue key or a Confluence page link\) or save without a source/);
    expect(error.message).toContain('Do not guess a different key.');
    expect(await repo.listDecisions()).toEqual([]); // nothing was written
  });

  it('names a Confluence page by its id', async () => {
    rules = { 'confluence-page:999': 404 };
    const error = await recordError([{ type: 'confluence-page', id: '999', title: 'Confluence page 999' }]);
    expect(error.message).toContain("I couldn't find or open Confluence page 999.");
    expect(await repo.listDecisions()).toEqual([]);
  });

  it('refuses the whole decision when only one of several sources fails, naming just that one', async () => {
    rules = { 'jira-issue:ITO-123': 404 };

    const error = await recordError([GOOD, BAD, PAGE]);

    expect(error.message).toContain("I couldn't find or open ITO-123.");
    expect(error.message).not.toContain('ITO-9642');
    expect(error.message).not.toContain('2883586');
    expect(await repo.listDecisions()).toEqual([]);
  });

  it('names every failing source', async () => {
    rules = { 'jira-issue:ITO-123': 404, 'confluence-page:2883586': 403 };
    const error = await recordError([BAD, PAGE]);
    expect(error.message).toContain("I couldn't find or open ITO-123 and Confluence page 2883586.");
  });
});

describe('record-decision: a source that cannot be confirmed (fail closed)', () => {
  const cases = [
    ['a 500 (mocked 500)', httpError(500)],
    ['a 503', httpError(503)],
    ['a 429', httpError(429)],
    ['a 401', httpError(401)],
    ['a network error', new Error('ECONNRESET')],
    ['Confluence not connected (no HTTP status)', Object.assign(new Error('x'), { name: 'RequestProductNotAllowedError' })],
  ];

  it.each(cases)('does not save on %s, and says to retry or save without a source', async (_name, failure) => {
    rules = { 'jira-issue:ITO-9642': failure };

    const error = await recordError([GOOD]);

    expect(error.field).toBe('sources');
    expect(error.message).toContain("I couldn't confirm ITO-9642 right now");
    expect(error.message).toContain('Nothing was saved.');
    expect(error.message).toContain('Ask the user whether to try again or save without a source.');
    expect(error.message).not.toContain("couldn't find or open");
    expect(await repo.listDecisions()).toEqual([]);
  });

  it('says both things when one source is missing and another is unconfirmed', async () => {
    rules = { 'jira-issue:ITO-123': 404, 'confluence-page:2883586': httpError(500) };
    const error = await recordError([BAD, PAGE]);
    expect(error.message).toContain("I couldn't find or open ITO-123.");
    expect(error.message).toContain("I also couldn't confirm Confluence page 2883586 right now");
    expect(error.message).toMatch(/correct the source .*, try again or save without a source/);
  });

  it('refuses a source over the check limit instead of saving it unchecked', async () => {
    build({ maxChecks: 1 });
    const error = await recordError([GOOD, BAD]);
    expect(error.message).toContain("I couldn't confirm ITO-123 right now");
    expect(calls).toHaveLength(1);
    expect(await repo.listDecisions()).toEqual([]);
  });

  it('keeps the decision unsaved so saving without a source afterwards works', async () => {
    rules = { 'jira-issue:ITO-123': 404 };
    expect(await recordError([BAD])).toBeDefined();

    // The user answers "save without a source": the agent calls again with no sources.
    await decisions.recordDecision(input([]), USER);
    expect(await repo.listDecisions()).toHaveLength(1);
  });
});

describe('supersede-decision with new sources', () => {
  const supersedeInput = (old, sources) => ({
    decisionId: old.id,
    reason: 'Replaced',
    replacement: { title: 'New SSO decision', decision: 'Move to a new SSO provider.', rationale: 'Cost.', sources },
  });
  let old;
  beforeEach(async () => {
    old = await repo.createDecision(input([]), { ownerAccountId: 'o' });
  });

  it('saves the replacement when its source can be opened', async () => {
    const result = await decisions.supersedeDecision(supersedeInput(old, [GOOD]), USER);
    expect(result.newRecord.sources).toHaveLength(1);
    expect(result.oldRecord.status).toBe('superseded');
    expect(calls).toEqual(['jira-issue:ITO-9642']);
  });

  it.each([403, 404, httpError(500)])('refuses on %s, changes nothing and creates nothing', async (failure) => {
    rules = { 'jira-issue:ITO-123': failure };

    const error = await decisions.supersedeDecision(supersedeInput(old, [BAD]), USER).catch((e) => e);

    expect(error.field).toBe('sources');
    expect(error.message).toMatch(/I couldn't (find or open|confirm) ITO-123/);
    expect((await repo.getDecision(old.id)).status).toBe('active');
    expect(await repo.listDecisions()).toHaveLength(1); // no replacement was created
  });

  it('checks nothing when no sources are given (the replacement inherits the old ones)', async () => {
    await decisions.supersedeDecision(supersedeInput(old, []), USER);
    expect(calls).toEqual([]);
  });

  it('checks nothing new when it links to an existing decision', async () => {
    const existing = await repo.createDecision(input([BAD], { title: 'Existing replacement' }), { ownerAccountId: 'o' });
    rules = { 'jira-issue:ITO-123': 404 }; // the existing decision's own source is gone
    // Linking is allowed to be refused for visibility reasons, but not by the write-time check.
    const error = await decisions.supersedeDecision({ decisionId: old.id, replacementId: existing.id, reason: 'Replaced' }, USER).catch((e) => e);
    expect(error.field).not.toBe('sources');
  });

  it('does not ask again for a source this request has already confirmed', async () => {
    await decisions.supersedeDecision({ ...supersedeInput(old, [GOOD]), verifiedSources: [{ type: 'jira-issue', id: 'ITO-9642' }] }, USER);
    expect(calls).toEqual([]);
  });
});

describe('the issue panel Supersede form', () => {
  it('does not ask Atlassian again about the issue it just read as the viewing user', async () => {
    const old = await repo.createDecision(input([]), { ownerAccountId: 'o' });
    await repo.createAlert({ issueKey: 'ITO-9642', decisionId: old.id, score: 0.5, verdict: 'likely' });
    const jira = { readIssue: vi.fn().mockResolvedValue({ summary: 'Anything', description: '', projectKey: 'ITO' }) };
    const insights = createIssueInsights({ decisions, repo, jira });

    const result = await insights.supersedeFromIssue(
      { issueKey: 'ITO-9642', decisionId: old.id, title: 'New', decision: 'New decision', reason: 'Because' },
      USER,
    );

    expect(result.ok).toBe(true);
    expect(jira.readIssue).toHaveBeenCalledWith('ITO-9642', { asViewingUser: true });
    expect(calls).toEqual([]); // the issue was confirmed by the read above, so no second call
    expect((await repo.getDecision(result.newDecisionId)).sources).toEqual([{ type: 'jira-issue', id: 'ITO-9642', title: 'ITO-9642' }]);
  });

  it('still refuses when the viewer cannot read the issue at all', async () => {
    const old = await repo.createDecision(input([]), { ownerAccountId: 'o' });
    await repo.createAlert({ issueKey: 'ITO-9642', decisionId: old.id, score: 0.5, verdict: 'likely' });
    const forbidden = Object.assign(new Error('no'), { status: 404 });
    const jira = { readIssue: vi.fn().mockRejectedValue(forbidden) };
    const insights = createIssueInsights({ decisions, repo, jira });

    const error = await insights
      .supersedeFromIssue({ issueKey: 'ITO-9642', decisionId: old.id, title: 'New', decision: 'New', reason: 'Because' }, USER)
      .catch((e) => e);

    expect(error.message).toMatch(/don't have access to this issue/);
    expect((await repo.getDecision(old.id)).status).toBe('active');
  });
});

describe('the message', () => {
  const source = (id) => ({ type: 'jira-issue', id, title: id });

  it('lists several sources in plain words', () => {
    const message = unverifiedSourcesMessage([
      { source: source('A-1'), outcome: 'no-access' },
      { source: source('B-2'), outcome: 'no-access' },
      { source: source('C-3'), outcome: 'no-access' },
    ]);
    expect(message).toContain("I couldn't find or open A-1, B-2 and C-3.");
  });

  it('never contains decision text, only source names', async () => {
    rules = { 'jira-issue:ITO-123': 404 };
    const error = await recordError([BAD]);
    expect(error.message).not.toContain('SSO provider');
  });
});
