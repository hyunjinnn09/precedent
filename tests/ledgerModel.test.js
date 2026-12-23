/**
 * Tests for src/core/ledgerModel.js (filtering, summary numbers, and the
 * in-memory updates the Decision Ledger page applies after an action).
 * Run with: npm test
 */

import { describe, expect, it } from 'vitest';
import {
  STATUS_FILTERS,
  alertsForDecision,
  effectiveAlertState,
  filterDecisions,
  mergeDecisions,
  removeAlertsForDecisions,
  removeDecisions,
  summarize,
} from '../src/core/ledgerModel.js';

/** A decision row as the server sends it. */
const row = (id, extra = {}) => ({
  decisionId: id,
  title: `Decision ${id}`,
  decision: 'We decided something.',
  rationale: 'For a reason.',
  status: 'active',
  projectKey: 'PLAT',
  tags: [],
  alternatives: [],
  sources: [],
  decidedAt: '2026-05-01T00:00:00.000Z',
  isDemo: false,
  ...extra,
});

/** An alert row as the server sends it (its decision is found by id). */
const alert = (decisionId, extra = {}) => ({
  issueKey: 'PLAT-1',
  decisionId,
  state: 'open',
  createdAt: '2026-06-01T00:00:00.000Z',
  ...extra,
});

describe('STATUS_FILTERS', () => {
  it('offers all statuses, then active, superseded and reversed', () => {
    expect(STATUS_FILTERS.map((option) => option.value)).toEqual(['all', 'active', 'superseded', 'reversed']);
  });
});

describe('filterDecisions', () => {
  const rows = [
    row('a', { title: 'Keep our current SSO auth provider', tags: ['auth', 'sso'], projectKey: 'PLAT' }),
    row('b', { title: 'PostgreSQL is the default database', status: 'superseded', projectKey: 'WEB', rationale: 'One engine to back up.' }),
    row('c', {
      title: 'Use Kafka for events',
      status: 'reversed',
      alternatives: [{ option: 'RabbitMQ', reason: 'No replay' }],
      sources: [{ type: 'demo', id: 'x', title: 'Eventing ADR (demo)' }],
    }),
  ];

  it('returns everything for no filters, without changing the input', () => {
    const copy = structuredClone(rows);
    expect(filterDecisions(rows)).toHaveLength(3);
    expect(filterDecisions(rows, { status: 'all', query: '  ' })).toHaveLength(3);
    expect(rows).toEqual(copy);
  });

  it('filters by status', () => {
    expect(filterDecisions(rows, { status: 'active' }).map((r) => r.decisionId)).toEqual(['a']);
    expect(filterDecisions(rows, { status: 'superseded' }).map((r) => r.decisionId)).toEqual(['b']);
    expect(filterDecisions(rows, { status: 'reversed' }).map((r) => r.decisionId)).toEqual(['c']);
  });

  it.each([
    ['sso', ['a']], // a tag
    ['SSO AUTH', ['a']], // case does not matter, every word must match
    ['database', ['b']], // title
    ['back up', ['b']], // rationale
    ['web', ['b']], // project key
    ['rabbitmq', ['c']], // a rejected option
    ['eventing adr', ['c']], // a source name
    ['sso database', []], // all words must be found in ONE decision
    ['nothing like this', []],
  ])('searches for "%s"', (query, expected) => {
    expect(filterDecisions(rows, { query }).map((r) => r.decisionId)).toEqual(expected);
  });

  it('combines the status filter and the search', () => {
    expect(filterDecisions(rows, { status: 'superseded', query: 'database' }).map((r) => r.decisionId)).toEqual(['b']);
    expect(filterDecisions(rows, { status: 'active', query: 'database' })).toEqual([]);
  });

  it('copes with rows that have missing optional fields', () => {
    expect(filterDecisions([{ decisionId: 'z', title: 'Bare', status: 'active' }], { query: 'bare' })).toHaveLength(1);
  });
});

describe('effectiveAlertState', () => {
  it('shows an open alert as resolved once its decision is no longer active', () => {
    expect(effectiveAlertState(alert('a'), 'active')).toBe('open');
    expect(effectiveAlertState(alert('a'), 'superseded')).toBe('resolved');
    expect(effectiveAlertState(alert('a'), 'reversed')).toBe('resolved');
    expect(effectiveAlertState(alert('a'), 'deleted')).toBe('resolved');
    expect(effectiveAlertState(alert('a'), undefined)).toBe('resolved');
  });

  it('leaves the other states as they are', () => {
    for (const state of ['reaffirmed', 'superseded', 'dismissed']) {
      expect(effectiveAlertState(alert('a', { state }), 'superseded')).toBe(state);
    }
  });
});
describe('summarize', () => {
  it('counts decisions by status, open alerts and demo decisions', () => {
    const rows = [row('a'), row('b'), row('c', { status: 'superseded', isDemo: true }), row('d', { status: 'reversed', isDemo: true })];
    const alerts = [
      alert('a'), // open and active: counts
      alert('b', { state: 'reaffirmed' }), // not open
      alert('c'), // open but its decision was replaced: does not count
    ];
    expect(summarize(rows, alerts)).toEqual({ active: 2, superseded: 1, reversed: 1, restricted: 0, openAlerts: 1, total: 4, demo: 2 });
  });

  it('is all zeros for an empty ledger', () => {
    expect(summarize([], [])).toEqual({ active: 0, superseded: 0, reversed: 0, restricted: 0, openAlerts: 0, total: 0, demo: 0 });
  });
});

describe('in-memory updates', () => {
  it('merges new and changed decisions, newest first, without changing the input', () => {
    const rows = [row('a', { decidedAt: '2026-05-01T00:00:00.000Z' }), row('b', { decidedAt: '2026-03-01T00:00:00.000Z' })];
    const copy = structuredClone(rows);

    const merged = mergeDecisions(rows, [
      row('b', { decidedAt: '2026-03-01T00:00:00.000Z', status: 'superseded' }), // replaced
      row('c', { decidedAt: '2026-08-01T00:00:00.000Z' }), // added
    ]);

    expect(merged.map((r) => r.decisionId)).toEqual(['c', 'a', 'b']);
    expect(merged.find((r) => r.decisionId === 'b').status).toBe('superseded');
    expect(rows).toEqual(copy);
  });

  it('keeps a stable order for decisions on the same date', () => {
    const merged = mergeDecisions([], [row('b'), row('a'), row('c')]);
    expect(merged.map((r) => r.decisionId)).toEqual(['a', 'b', 'c']);
  });

  it('removes decisions and their alerts', () => {
    const rows = [row('a'), row('b'), row('c')];
    expect(removeDecisions(rows, ['a', 'c']).map((r) => r.decisionId)).toEqual(['b']);
    expect(removeDecisions(rows, [])).toHaveLength(3);

    const alerts = [alert('a'), alert('b'), alert('a', { issueKey: 'PLAT-2' })];
    expect(removeAlertsForDecisions(alerts, ['a']).map((x) => x.decisionId)).toEqual(['b']);
  });

  it('lists the alerts of one decision, newest first', () => {
    const alerts = [
      alert('a', { issueKey: 'PLAT-1', createdAt: '2026-06-01T00:00:00.000Z' }),
      alert('b'),
      alert('a', { issueKey: 'PLAT-2', createdAt: '2026-07-01T00:00:00.000Z' }),
    ];
    expect(alertsForDecision(alerts, 'a').map((x) => x.issueKey)).toEqual(['PLAT-2', 'PLAT-1']);
    expect(alertsForDecision(alerts, 'zzz')).toEqual([]);
  });
});

describe('summarize with restricted decisions (R11.1)', () => {
  const row = (decisionId, status) => ({ decisionId, status, isDemo: false });
  const alert = (decisionId, state = 'open') => ({ issueKey: 'PLAT-1', decisionId, state });

  it('counts restricted decisions only as "restricted", never as active, superseded or reversed', () => {
    const rows = [row('a', 'active'), row('b', 'superseded'), row('c', 'restricted'), row('d', 'restricted')];
    expect(summarize(rows, [])).toEqual({ active: 1, superseded: 1, reversed: 0, restricted: 2, openAlerts: 0, total: 4, demo: 0 });
  });

  it('does not count an alert on a restricted decision as open', () => {
    const rows = [row('a', 'active'), row('c', 'restricted')];
    expect(summarize(rows, [alert('a'), alert('c')]).openAlerts).toBe(1);
  });

  it('keeps total equal to the number of rows, so "Decisions (N)" matches the table', () => {
    const rows = [row('a', 'active'), row('c', 'restricted')];
    expect(summarize(rows, []).total).toBe(rows.length);
  });

  it('filters restricted rows out under a status filter, and keeps them under "all"', () => {
    const rows = [{ ...row('a', 'active'), title: 'Auth' }, { ...row('c', 'restricted'), title: 'Restricted decision' }];
    expect(filterDecisions(rows, { status: 'active' }).map((r) => r.decisionId)).toEqual(['a']);
    expect(filterDecisions(rows, { status: 'all' }).map((r) => r.decisionId)).toEqual(['a', 'c']);
  });
});