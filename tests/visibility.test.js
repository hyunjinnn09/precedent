/**
 * Tests for the visibility filter itself (src/core/visibility.js, requirement
 * R11.1): who may see a decision, fail-closed behaviour, the per-request cache
 * and the cap on checks. Atlassian is replaced by stubs that answer per source.
 * Run with: npm test
 */

import { describe, expect, it, vi } from 'vitest';

// visibility.js imports sourceApis.js, which imports @forge/api. Nothing here calls it.
vi.mock('@forge/api', () => ({
  route: (s) => s.join(''),
  asApp: () => ({}),
  asUser: () => ({}),
  NeedsAuthenticationError: class extends Error {},
  RequestProductNotAllowedError: class extends Error {},
}));

const {
  NO_ACCESS,
  NOT_VERIFIED,
  REDACTED_MESSAGES,
  REDACTED_STATUS,
  REDACTED_TITLE,
  createVisibility,
  isRedacted,
  presentRedacted,
} = await import('../src/core/visibility.js');
const { httpError, visibilityFor } = await import('./helpers/visibility.js');

const jira = (id) => ({ type: 'jira-issue', id, title: id });
const page = (id) => ({ type: 'confluence-page', id, title: `Confluence page ${id}` });
const demo = (id = 'demo-rfc') => ({ type: 'demo', id, title: 'Demo source' });

/** A stored decision with text a leak test can look for. */
const decision = (id, sources = [], extra = {}) => ({
  id,
  title: `Secret title ${id}`,
  decision: `Secret decision text ${id}`,
  rationale: `Secret rationale ${id}`,
  alternatives: [{ option: `Secret option ${id}`, reason: 'because' }],
  status: 'active',
  supersededBy: '',
  supersedeReason: '',
  projectKey: 'PLAT',
  ownerAccountId: 'owner-1',
  decidedAt: '2026-05-04T00:00:00.000Z',
  tags: [`secret-tag-${id}`],
  sources,
  inheritedSources: [],
  isDemo: false,
  ...extra,
});

describe('who may see a decision', () => {
  it('shows a decision with no sources, without calling Atlassian', async () => {
    const { visibility, calls } = visibilityFor();
    const { visible, restrictedCount } = await visibility.forViewer().partition([decision('a')]);
    expect(visible.map((d) => d.id)).toEqual(['a']);
    expect(restrictedCount).toBe(0);
    expect(calls).toEqual([]);
  });

  it('always shows demo sources, without calling Atlassian', async () => {
    const { visibility, calls } = visibilityFor();
    const { visible } = await visibility.forViewer().partition([decision('a', [demo()])]);
    expect(visible).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it('shows a decision whose Jira issue and Confluence page the user can open', async () => {
    const { visibility, calls } = visibilityFor();
    const { visible } = await visibility.forViewer().partition([decision('a', [jira('PLAT-1'), page('123')])]);
    expect(visible).toHaveLength(1);
    expect(calls.sort()).toEqual(['confluence-page:123', 'jira-issue:PLAT-1']);
  });

  it('hides a decision when the source answers 403 (mocked 403)', async () => {
    const { visibility } = visibilityFor({ 'confluence-page:123': 403 });
    const { visible, all, restrictedCount } = await visibility.forViewer().partition([decision('a', [page('123')])]);
    expect(visible).toEqual([]);
    expect(restrictedCount).toBe(1);
    expect(isRedacted(all[0])).toBe(true);
    expect(all[0].redactedReason).toBe(NO_ACCESS);
  });

  it('hides a decision when the source is a restricted Jira issue (404)', async () => {
    const { visibility } = visibilityFor({ 'jira-issue:SEC-9': 404 });
    const { visible, all } = await visibility.forViewer().partition([decision('a', [jira('SEC-9')])]);
    expect(visible).toEqual([]);
    expect(all[0].redactedReason).toBe(NO_ACCESS);
  });

  it('needs ALL sources to pass: one restricted source hides the decision', async () => {
    const { visibility } = visibilityFor({ 'jira-issue:SEC-9': 403 });
    const { visible } = await visibility.forViewer().partition([decision('a', [jira('PLAT-1'), page('123'), jira('SEC-9')])]);
    expect(visible).toEqual([]);
  });

  it('also checks inherited sources', async () => {
    const { visibility } = visibilityFor({ 'jira-issue:SEC-9': 403 });
    const inherited = decision('a', [], { inheritedSources: [jira('SEC-9')] });
    const { visible, all } = await visibility.forViewer().partition([inherited]);
    expect(visible).toEqual([]);
    expect(all[0].redactedReason).toBe(NO_ACCESS);
  });

  it('keeps the order of the list, with a stand-in where a decision is hidden', async () => {
    const { visibility } = visibilityFor({ 'jira-issue:SEC-9': 403 });
    const list = [decision('a'), decision('b', [jira('SEC-9')]), decision('c')];
    const { all, visible } = await visibility.forViewer().partition(list);
    expect(all.map((d) => d.id)).toEqual(['a', 'b', 'c']);
    expect(all.map(isRedacted)).toEqual([false, true, false]);
    expect(visible.map((d) => d.id)).toEqual(['a', 'c']);
  });
});

describe('fail closed: anything but a clear yes hides the decision', () => {
  const cases = [
    ['HTTP 500 (mocked 500)', httpError(500), 500],
    ['HTTP 503', httpError(503), 503],
    ['HTTP 429, rate limited', httpError(429), 429],
    ['HTTP 401', httpError(401), 401],
    ['a network failure', new Error('ECONNRESET'), undefined],
    ['a missing Confluence connection or consent (no HTTP status)', Object.assign(new Error('x'), { name: 'RequestProductNotAllowedError' }), undefined],
  ];

  it.each(cases)('hides the decision on %s, as "not verified"', async (_name, error) => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const { visibility } = visibilityFor({ 'jira-issue:PLAT-1': error }, { logger });
    const { visible, all } = await visibility.forViewer().partition([decision('a', [jira('PLAT-1')])]);

    expect(visible).toEqual([]);
    expect(all[0].redactedReason).toBe(NOT_VERIFIED);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('logs the kind of failure but never the decision text or the source id', async () => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const { visibility } = visibilityFor({ 'jira-issue:SEC-9': httpError(500) }, { logger });
    await visibility.forViewer().partition([decision('a', [jira('SEC-9')])]);
    const logged = logger.error.mock.calls.flat().join(' ');
    expect(logged).toContain('HTTP 500');
    expect(logged).not.toContain('SEC-9');
    expect(logged).not.toContain('Secret');
  });

  it('hides a decision with a source of an unknown type, without calling Atlassian', async () => {
    const { visibility, calls } = visibilityFor();
    const odd = decision('a', [{ type: 'slack-thread', id: 'T1', title: 'T1' }]);
    const { visible, all } = await visibility.forViewer().partition([odd]);
    expect(visible).toEqual([]);
    expect(all[0].redactedReason).toBe(NOT_VERIFIED);
    expect(calls).toEqual([]);
  });

  it('hides a decision whose source has no id', async () => {
    const { visibility, calls } = visibilityFor();
    const { visible } = await visibility.forViewer().partition([decision('a', [{ type: 'jira-issue', id: '', title: '' }])]);
    expect(visible).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('says "no access" when one source is a clear no and another could not be checked', async () => {
    const { visibility } = visibilityFor({ 'jira-issue:A-1': httpError(500), 'jira-issue:B-2': 403 });
    const { all } = await visibility.forViewer().partition([decision('a', [jira('A-1'), jira('B-2')])]);
    expect(all[0].redactedReason).toBe(NO_ACCESS);
  });

  it('still shows decisions whose sources pass when another decision fails', async () => {
    const { visibility } = visibilityFor({ 'jira-issue:A-1': httpError(500) });
    const { visible } = await visibility.forViewer().partition([decision('a', [jira('A-1')]), decision('b', [jira('B-2')])]);
    expect(visible.map((d) => d.id)).toEqual(['b']);
  });
});

describe('the stand-in carries no text', () => {
  it('has the shape of a decision but none of its content', async () => {
    const { visibility } = visibilityFor({ 'jira-issue:SEC-9': 403 });
    const original = decision('a', [jira('SEC-9')]);
    const { all } = await visibility.forViewer().partition([original]);
    const standIn = all[0];

    expect(standIn).toMatchObject({
      id: 'a',
      redacted: true,
      title: REDACTED_TITLE,
      status: REDACTED_STATUS,
      decision: '',
      rationale: '',
      alternatives: [],
      tags: [],
      sources: [],
      inheritedSources: [],
      projectKey: '',
      ownerAccountId: '',
      decidedAt: '',
    });
    expect(JSON.stringify(standIn)).not.toContain('Secret');
    expect(JSON.stringify(standIn)).not.toContain('SEC-9');
  });

  it('is presented with a plain-language sentence for each reason', () => {
    const noAccess = presentRedacted({ id: 'a', redacted: true, redactedReason: NO_ACCESS });
    const notVerified = presentRedacted({ id: 'a', redacted: true, redactedReason: NOT_VERIFIED });
    expect(noAccess.message).toBe("A decision exists that you can't access, so it wasn't checked.");
    expect(notVerified.message).toBe(REDACTED_MESSAGES[NOT_VERIFIED]);
    expect(notVerified.message).toMatch(/could not confirm/);
    expect(noAccess).toMatchObject({ decisionId: 'a', redacted: true, status: 'restricted', sources: [], alternatives: [], tags: [] });
  });
});

describe('the per-request cache', () => {
  it('checks a source used by many decisions only once', async () => {
    const { visibility, calls } = visibilityFor();
    const list = [decision('a', [jira('PLAT-1')]), decision('b', [jira('PLAT-1')]), decision('c', [jira('PLAT-1'), page('9')])];
    await visibility.forViewer().partition(list);
    expect(calls.filter((c) => c === 'jira-issue:PLAT-1')).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('remembers answers across calls within one request', async () => {
    const { visibility, calls } = visibilityFor();
    const viewer = visibility.forViewer();
    await viewer.partition([decision('a', [jira('PLAT-1')])]);
    expect(await viewer.restrictionOf(decision('b', [jira('PLAT-1')]))).toBeNull();
    expect(calls).toEqual(['jira-issue:PLAT-1']);
  });

  it('starts empty for every request, so a changed permission is noticed', async () => {
    const rules = {};
    const { visibility } = visibilityFor(rules);
    const list = [decision('a', [jira('PLAT-1')])];

    expect((await visibility.forViewer().partition(list)).visible).toHaveLength(1);
    rules['jira-issue:PLAT-1'] = 403; // access is taken away
    expect((await visibility.forViewer().partition(list)).visible).toHaveLength(0);
  });

  it('reports why one decision is hidden, or null when it may be shown', async () => {
    const { visibility } = visibilityFor({ 'jira-issue:SEC-9': 404, 'jira-issue:ERR-1': httpError(500) });
    const viewer = visibility.forViewer();
    expect(await viewer.restrictionOf(decision('a', [jira('SEC-9')]))).toBe(NO_ACCESS);
    expect(await viewer.restrictionOf(decision('b', [jira('ERR-1')]))).toBe(NOT_VERIFIED);
    expect(await viewer.restrictionOf(decision('c', [jira('OK-1')]))).toBeNull();
    expect(await viewer.restrictionOf(decision('d', [demo()]))).toBeNull();
  });
});

describe('the cap on checks per request', () => {
  it('checks at most maxChecks distinct sources and redacts the rest, never skipping them', async () => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const { visibility, calls } = visibilityFor({}, { maxChecks: 3, logger });
    const list = [1, 2, 3, 4, 5].map((n) => decision(`d${n}`, [jira(`PLAT-${n}`)]));

    const { visible, all, restrictedCount } = await visibility.forViewer().partition(list);

    expect(calls).toHaveLength(3); // only three were sent to Atlassian
    expect(all).toHaveLength(5); // nothing was dropped from the list
    expect(visible.map((d) => d.id)).toEqual(['d1', 'd2', 'd3']); // the first ones, in list order
    expect(restrictedCount).toBe(2);
    expect(all[3].redactedReason).toBe(NOT_VERIFIED); // "could not confirm", not "no access"
    expect(all[4].redactedReason).toBe(NOT_VERIFIED);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/2 source\(s\) were over the limit of 3/);
  });

  it('counts a shared source once, and never counts demo sources', async () => {
    const { visibility, calls } = visibilityFor({}, { maxChecks: 2 });
    const list = [
      decision('a', [jira('PLAT-1')]),
      decision('b', [jira('PLAT-1')]), // same source: free
      decision('c', [demo('x')]), // demo: free
      decision('d', [demo('y')]),
      decision('e', [jira('PLAT-2')]),
    ];
    const { visible } = await visibility.forViewer().partition(list);
    expect(calls).toHaveLength(2);
    expect(visible.map((d) => d.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('counts the limit across several calls in the same request', async () => {
    const { visibility, calls } = visibilityFor({}, { maxChecks: 2 });
    const viewer = visibility.forViewer();
    await viewer.partition([decision('a', [jira('PLAT-1')]), decision('b', [jira('PLAT-2')])]);
    const second = await viewer.partition([decision('c', [jira('PLAT-3')])]);
    expect(calls).toHaveLength(2);
    expect(second.visible).toEqual([]); // the third source was over the limit
  });

  it('uses a default limit of 25', async () => {
    const calls = [];
    const visibility = createVisibility({
      apis: { checkJiraIssueAccess: async (id) => calls.push(id), checkConfluencePageAccess: async () => {} },
      logger: { error: () => {}, warn: () => {} },
    });
    const list = Array.from({ length: 30 }, (_, n) => decision(`d${n}`, [jira(`PLAT-${n + 1}`)]));
    const { visible } = await visibility.forViewer().partition(list);
    expect(calls).toHaveLength(25);
    expect(visible).toHaveLength(25);
  });

  it('runs no more checks at the same time than the concurrency setting', async () => {
    let running = 0;
    let peak = 0;
    const visibility = createVisibility({
      apis: {
        checkJiraIssueAccess: async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 5));
          running -= 1;
        },
        checkConfluencePageAccess: async () => {},
      },
      concurrency: 2,
      logger: { error: () => {}, warn: () => {} },
    });
    const list = Array.from({ length: 7 }, (_, n) => decision(`d${n}`, [jira(`PLAT-${n + 1}`)]));
    const { visible } = await visibility.forViewer().partition(list);
    expect(visible).toHaveLength(7);
    expect(peak).toBe(2);
  });
});
