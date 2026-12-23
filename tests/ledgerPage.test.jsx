/**
 * Tests for the Decision Ledger page (src/frontend/ledger). The page runs for
 * real and talks to the REAL resolver functions, which run on the in-memory
 * store, so what the page shows is checked against what the server actually
 * sends. Only the edges are replaced: UI Kit components are plain stand-ins,
 * storage is the fake, and @forge/api answers Jira's server info.
 * Run with: npm test
 *
 * Limits: this checks structure, wording, states, behaviour and that only
 * design tokens are used for colour. It cannot show how Jira lays the page out
 * or how it looks in light and dark mode; that needs a look in the browser.
 */

import React from 'react';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

// ---------------------------------------------------------------------------
// The edges: storage, Jira, the resolver framework, the bridge, UI Kit
// ---------------------------------------------------------------------------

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
    // The permission checks of src/core/visibility.js run as the user. An issue key that starts
    // with SEC- is one this test user cannot open (Jira answers 404); everything else is fine.
    asUser: () => ({
      requestJira: async (path) =>
        path.includes('/issue/SEC-') ? { ok: false, status: 404, json: async () => ({}) } : requestJira(path),
    }),
  };
});

vi.mock('@forge/resolver', () => ({
  default: class Resolver {
    define() {
      return this;
    }
    getDefinitions() {
      return async () => ({});
    }
  },
}));

const forge = vi.hoisted(() => ({ resolvers: null, context: { accountId: '557058:alex' }, formValues: {}, invoke: null, calls: [] }));
vi.mock('@forge/bridge', () => ({ invoke: (...args) => forge.invoke(...args) }));

vi.mock('@forge/react', async () => {
  const react = await import('react');
  const plain = [
    'Box', 'Button', 'ButtonGroup', 'ErrorMessage', 'Form', 'Heading', 'HelperMessage', 'Inline', 'Label', 'Link',
    'LoadingButton', 'Lozenge', 'Modal', 'ModalBody', 'ModalFooter', 'ModalHeader', 'ModalTitle', 'ModalTransition',
    'RequiredAsterisk', 'Select', 'Spinner', 'Stack', 'Strong', 'Tab', 'TabList', 'TabPanel', 'Tabs', 'Tag', 'TagGroup',
    'Text', 'TextArea', 'Textfield', 'User',
  ];
  const stubs = {};
  for (const name of plain) stubs[name] = ({ children, ...props }) => react.createElement(name, props, children);

  // Components that take elements as props: render those elements as children too.
  stubs.SectionMessage = ({ children, actions, ...props }) =>
    react.createElement('SectionMessage', props, children, ...(Array.isArray(actions) ? actions : []));
  stubs.SectionMessageAction = ({ children, ...props }) => react.createElement('SectionMessageAction', props, children);
  stubs.EmptyState = ({ children, primaryAction, ...props }) => react.createElement('EmptyState', props, children, primaryAction);
  stubs.DynamicTable = ({ head, rows = [], emptyView, ...props }) =>
    react.createElement(
      'DynamicTable',
      props,
      react.createElement(
        'Head',
        null,
        head.cells.map((cell) => react.createElement('HeadCell', { key: cell.key, columnKey: cell.key, width: cell.width }, cell.content)),
      ),
      rows.length > 0
        ? rows.map((row) =>
            react.createElement(
              'Row',
              { key: row.key, rowKey: row.key },
              row.cells.map((cell, index) => react.createElement('Cell', { key: `${row.key}-${index}` }, cell.content)),
            ),
          )
        : emptyView,
    );

  return {
    ...stubs,
    xcss: (styles) => styles,
    useForm: () => ({
      handleSubmit: (fn) => () => fn(forge.formValues),
      register: (name) => ({ name }),
      getFieldId: (name) => name,
      formState: { errors: {}, isSubmitting: false },
    }),
    default: { render: vi.fn() },
  };
});

fake.store = createFakeKvs();
const ledgerResolvers = await import('../src/resolvers/ledger.js');
forge.resolvers = ledgerResolvers;
const { repo } = await import('../src/core/repo.js');
const { resetSiteUrlCache } = await import('../src/core/site.js');
const { LedgerApp } = await import('../src/frontend/ledger/LedgerApp.jsx');
const { DEMO_IDS } = await import('../src/core/seed.js');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** All element nodes of a rendered tree, depth first. */
function walk(json, out = []) {
  if (json === null || json === undefined) return out;
  if (Array.isArray(json)) {
    json.forEach((child) => walk(child, out));
    return out;
  }
  if (typeof json === 'string') return out;
  out.push(json);
  (json.children ?? []).forEach((child) => walk(child, out));
  return out;
}

/** The text inside a node (or tree), joined without separators. */
function textOf(json) {
  if (json === null || json === undefined) return '';
  if (typeof json === 'string') return json;
  if (Array.isArray(json)) return json.map(textOf).join('');
  return (json.children ?? []).map(textOf).join('');
}

const nodes = (renderer, type) => walk(renderer.toJSON()).filter((node) => node.type === type);
const everything = (renderer) => textOf(renderer.toJSON());
const byText = (renderer, type, text) => nodes(renderer, type).find((node) => textOf(node) === text);

/** The rows of the table with this label, as { text, node }. */
const tableRows = (renderer, label) => {
  const table = nodes(renderer, 'DynamicTable').find((node) => node.props.label === label);
  return table ? walk(table).filter((node) => node.type === 'Row').map((node) => ({ node, text: textOf(node) })) : [];
};
const rowTitles = (renderer) =>
  tableRows(renderer, 'Decisions').map(({ node }) => textOf(walk(node).find((n) => n.type === 'Button')));

/** Calls a node's handler inside act, like a click would. */
const click = (node) => act(async () => node.props.onClick());
/** Types into a field. */
const type = (node, value) => act(async () => node.props.onChange({ target: { value } }));
/** Picks an option in a Select. */
const pick = (node, option) => act(async () => node.props.onChange(option));
/** Submits the open form with these values. */
const submit = async (renderer, values) => {
  forge.formValues = values;
  await act(async () => {
    await nodes(renderer, 'Form')[0].props.onSubmit();
  });
};

/** Mounts the page and lets its first load finish. */
async function mount() {
  let renderer;
  await act(async () => {
    renderer = create(<LedgerApp />);
  });
  return renderer;
}

/** Statistic values in the summary strip, by label. */
const stats = (renderer) => {
  const out = {};
  for (const box of nodes(renderer, 'Box')) {
    const heading = walk(box).find((n) => n.type === 'Heading' && n.props.size === 'xlarge');
    if (heading) out[textOf(walk(box).filter((n) => n.type === 'Text').pop())] = Number(textOf(heading));
  }
  return out;
};

/** A real (not demo) decision, written straight to storage. */
const realDecision = (fields = {}) =>
  repo.createDecision(
    {
      title: 'Always review database migrations',
      decision: 'Every migration is reviewed by a second engineer.',
      rationale: 'A bad migration once took production down.',
      projectKey: 'OPS',
      sources: [{ type: 'jira-issue', id: 'OPS-7', title: 'OPS-7' }],
      ...fields,
    },
    { ownerAccountId: '557058:sam' },
  );

beforeEach(() => {
  fake.store.reset();
  resetSiteUrlCache();
  forge.formValues = {};
  forge.calls = [];
  // The page calls the real resolver functions, as Forge would.
  forge.invoke = vi.fn(async (name, payload) => {
    forge.calls.push(name);
    return forge.resolvers[name](payload ?? {}, forge.context);
  });
});

// ---------------------------------------------------------------------------
// States: loading, error, empty
// ---------------------------------------------------------------------------

describe('loading, error and empty states', () => {
  it('shows a spinner while the first load runs, and the demo buttons are off', async () => {
    forge.invoke = vi.fn(() => new Promise(() => {}));
    const r = await mount();

    expect(nodes(r, 'Spinner')[0].props.label).toBe('Loading the decision ledger');
    expect(nodes(r, 'Tabs')).toHaveLength(0);
    for (const label of ['Refresh', 'Load demo data', 'Remove demo data']) {
      expect(byText(r, 'Button', label).props.isDisabled).toBe(true);
    }
  });

  it('shows the error with Try again, and Try again loads again', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = fake.store.entity;
    fake.store.entity = () => {
      throw new Error('storage exploded');
    };
    const r = await mount();
    fake.store.entity = original;
    spy.mockRestore();

    const message = nodes(r, 'SectionMessage')[0];
    expect(message.props.appearance).toBe('error');
    expect(message.props.title).toBe('The decision ledger could not be loaded');
    expect(textOf(message)).toContain('internal error');
    expect(textOf(message)).not.toContain('storage exploded');

    await click(nodes(r, 'SectionMessageAction')[0]);
    expect(nodes(r, 'SectionMessage')).toHaveLength(0);
    expect(nodes(r, 'Tabs')).toHaveLength(1);
  });

  it('says so when the backend cannot be reached', async () => {
    forge.invoke = vi.fn().mockRejectedValue(new Error('network'));
    const r = await mount();
    expect(everything(r)).toContain('Precedent could not reach its backend. Check your connection and try again.');
  });

  it('shows "No decisions recorded yet" with a way to load the demo data', async () => {
    const r = await mount();

    const empty = nodes(r, 'EmptyState')[0];
    expect(empty.props.header).toBe('No decisions recorded yet');
    // Neutral about Rovo (it may not be enabled), and the demo data comes first.
    expect(empty.props.description).toBe(
      'Load demo data to see how Precedent works. If Rovo is enabled on your site, you can also record decisions with the Precedent agent.',
    );
    expect(empty.props.description.indexOf('Load demo data')).toBe(0);
    expect(empty.props.description).not.toMatch(/Rovo chat/);
    expect(textOf(empty)).toBe('Load demo data');
    expect(stats(r)).toEqual({ 'Active decisions': 0, 'Superseded decisions': 0, 'Open alerts': 0 });
    expect(byText(r, 'Button', 'Remove demo data').props.isDisabled).toBe(true);
  });

  it('shows the Alerts tab empty state, naming the demo issue', async () => {
    const r = await mount();
    const empty = nodes(r, 'EmptyState').find((n) => n.props.header === 'No alerts yet');
    expect(empty.props.description).toContain('"Migrate auth to a new provider"');
  });
});

// ---------------------------------------------------------------------------
// Demo data
// ---------------------------------------------------------------------------

describe('Load demo data (R8)', () => {
  it('shows the new decisions right away, even when the list read is stale', async () => {
    const r = await mount();
    fake.store.counts.staleLists = true; // a list read would now return nothing

    await click(byText(r, 'Button', 'Load demo data')); // the header button

    expect(forge.calls).toEqual(['getLedger', 'loadDemoData']); // no second list read
    expect(rowTitles(r)).toHaveLength(10);
    expect(everything(r)).toContain('Loaded 10 demo decisions.');
    expect(nodes(r, 'SectionMessage')[0].props.appearance).toBe('success');
    expect(stats(r)).toEqual({ 'Active decisions': 8, 'Superseded decisions': 2, 'Open alerts': 0 });
    expect(byText(r, 'Button', 'Remove demo data').props.isDisabled).toBe(false);
  });

  it('works from the empty state button as well', async () => {
    const r = await mount();
    await click(nodes(r, 'EmptyState')[0].children.find((c) => c.type === 'Button'));
    expect(rowTitles(r)).toHaveLength(10);
  });

  it('does not duplicate when clicked twice, and says it was already loaded', async () => {
    const r = await mount();
    fake.store.counts.staleLists = true;
    await click(byText(r, 'Button', 'Load demo data'));
    await click(byText(r, 'Button', 'Load demo data'));

    expect(rowTitles(r)).toHaveLength(10);
    expect(everything(r)).toContain('Demo data was already loaded (10 decisions). Nothing was added.');
    fake.store.counts.staleLists = false;
    expect(await repo.listDecisions()).toHaveLength(10);
  });

  it('shows realistic rows: title, status, project, owner, date and a plain-text source', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));

    const rows = tableRows(r, 'Decisions');
    const auth = rows.find(({ text }) => text.includes('Keep our current SSO auth provider'));
    expect(auth.text).toContain('Active');
    expect(auth.text).toContain('PLAT');
    expect(auth.text).toContain('2026-03-12');
    expect(auth.text).toContain('Auth provider RFC (demo)');
    expect(walk(auth.node).find((n) => n.type === 'User').props.accountId).toBe('557058:alex');
    expect(walk(auth.node).some((n) => n.type === 'Link')).toBe(false); // a demo source has no link

    const pilot = rows.find(({ text }) => text.includes('Pilot Auth0 for the partner portal login'));
    const pilotStatus = walk(pilot.node).find((n) => n.type === 'Lozenge');
    expect([textOf(pilotStatus), pilotStatus.props.appearance]).toEqual(['Superseded', 'neutral']);
  });

  it('colours statuses green, grey and red, and uses red for nothing else in the table', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    const lozenges = walk(nodes(r, 'DynamicTable')[0]).filter((n) => n.type === 'Lozenge');
    const seen = new Set(lozenges.map((n) => `${textOf(n)}:${n.props.appearance}`));
    expect(seen).toEqual(new Set(['Active:success', 'Superseded:neutral']));
  });
});

describe('Remove demo data (R8.2)', () => {
  it('asks first, and cancelling deletes nothing', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    forge.calls = [];

    await click(byText(r, 'Button', 'Remove demo data'));
    expect(nodes(r, 'Modal')).toHaveLength(1);
    expect(textOf(nodes(r, 'ModalTitle')[0])).toBe('Remove demo data?');
    expect(everything(r)).toContain('This deletes 10 demo decisions and any alerts raised against them.');

    await click(byText(r, 'Button', 'Cancel'));
    expect(nodes(r, 'Modal')).toHaveLength(0);
    expect(forge.calls).toEqual([]);
    expect(rowTitles(r)).toHaveLength(10);
  });

  it('deletes only the demo decisions, and their alerts, and updates the page without a list read', async () => {
    const real = await realDecision();
    await repo.createAlert({ issueKey: 'OPS-9', decisionId: real.id, score: 0.4, verdict: 'likely' });
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    await repo.createAlert({ issueKey: 'PLAT-9', decisionId: 'd_demo_auth_keep', score: 0.6, verdict: 'likely' });

    // Decision lists lag (the demo decisions were created a moment ago); the alert was not.
    fake.store.counts.staleLists = ['decision'];
    forge.calls = [];
    await click(byText(r, 'Button', 'Remove demo data'));
    await click(byText(r, 'LoadingButton', 'Remove demo data'));

    expect(nodes(r, 'Modal')).toHaveLength(0);
    expect(forge.calls).toEqual(['removeDemoData']); // no list read afterwards
    expect(rowTitles(r)).toEqual(['Always review database migrations']);
    expect(everything(r)).toContain('Removed 10 demo decisions and 1 alert.');
    expect(byText(r, 'Button', 'Remove demo data').props.isDisabled).toBe(true);
    fake.store.counts.staleLists = false;
    expect((await repo.listDecisions()).map((d) => d.id)).toEqual([real.id]);
    expect((await repo.listAlerts()).map((a) => a.issueKey)).toEqual(['OPS-9']);
  });

  it('shows the server message and keeps the dialog open when it fails', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    await click(byText(r, 'Button', 'Remove demo data'));
    forge.invoke = vi.fn().mockResolvedValue({ error: 'Something went wrong.' });

    await click(byText(r, 'LoadingButton', 'Remove demo data'));

    expect(nodes(r, 'Modal')).toHaveLength(1);
    expect(everything(r)).toContain('Something went wrong.');
    expect(rowTitles(r)).toHaveLength(10);
  });
});

// ---------------------------------------------------------------------------
// Summary, search and filter
// ---------------------------------------------------------------------------

describe('summary strip, search and status filter (R7.1, R7.2)', () => {
  /** Mounts with demo data loaded. */
  async function withDemo() {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    return r;
  }

  it('shows the three counts and the tab labels with the decision total', async () => {
    const r = await withDemo();
    expect(stats(r)).toEqual({ 'Active decisions': 8, 'Superseded decisions': 2, 'Open alerts': 0 });
    expect(nodes(r, 'Tab').map(textOf)).toEqual(['Decisions (10)', 'Alerts']);
  });

  it('searches by words in the title, tags, rationale, project or source', async () => {
    const r = await withDemo();
    const box = () => nodes(r, 'Textfield')[0];

    await type(box(), 'sso');
    // The superseded pilot's rationale mentions SSO too, so it matches as well.
    expect(rowTitles(r).sort()).toEqual(['Keep our current SSO auth provider', 'Pilot Auth0 for the partner portal login']);
    expect(everything(r)).toContain('2 of 10 decisions');

    await type(box(), 'sso provider identity');
    expect(rowTitles(r)).toEqual(['Keep our current SSO auth provider']);

    await type(box(), 'kafka events');
    expect(rowTitles(r)).toEqual(['Use Kafka for events between services']);

    await type(box(), 'launchdarkly');
    expect(rowTitles(r)).toEqual(['Use LaunchDarkly for feature flags']);

    await type(box(), 'web'); // a project key
    expect(rowTitles(r)).toHaveLength(4);
  });

  it('filters by status', async () => {
    const r = await withDemo();
    const select = () => nodes(r, 'Select')[0];

    await pick(select(), { label: 'Superseded', value: 'superseded' });
    expect(rowTitles(r).sort()).toEqual(['Pilot Auth0 for the partner portal login', 'Use Memcached for caching']);

    await pick(select(), { label: 'Active', value: 'active' });
    expect(rowTitles(r)).toHaveLength(8);

    await pick(select(), { label: 'Reversed', value: 'reversed' });
    expect(nodes(r, 'EmptyState').some((n) => n.props.header === 'No decisions match your filters')).toBe(true);

    await pick(select(), null); // cleared: back to all
    expect(rowTitles(r)).toHaveLength(10);
  });

  it('shows a "no match" state with Clear filters, which restores the list', async () => {
    const r = await withDemo();
    await type(nodes(r, 'Textfield')[0], 'zzzz nothing');

    const empty = nodes(r, 'EmptyState').find((n) => n.props.header === 'No decisions match your filters');
    expect(empty.props.description).toBe('Try a different word, or show all statuses.');
    expect(nodes(r, 'DynamicTable').some((t) => t.props.label === 'Decisions')).toBe(false);

    await click(byText(r, 'Button', 'Clear filters'));
    expect(rowTitles(r)).toHaveLength(10);
  });
});

// ---------------------------------------------------------------------------
// Detail view
// ---------------------------------------------------------------------------

describe('detail view (R7)', () => {
  /** Opens a decision by its title, from the loaded demo data. */
  async function openDemo(title) {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    await click(byText(nodes(r, 'DynamicTable')[0] ? { toJSON: () => nodes(r, 'DynamicTable')[0] } : r, 'Button', title));
    return r;
  }

  it('shows the decision, rationale, rejected alternatives, owner, project, date and sources', async () => {
    const r = await openDemo('Keep our current SSO auth provider');
    const text = everything(r);

    expect(nodes(r, 'Heading').map(textOf)).toContain('Keep our current SSO auth provider');
    expect(text).toContain('We will not migrate authentication to a new identity provider in 2026.');
    expect(text).toContain('A migration forces every customer to re-link their accounts');
    expect(text).toContain('Migrate auth to Auth0: High cost and a large customer re-link effort');
    expect(text).toContain('Build authentication in-house: Security risk and ongoing maintenance');
    expect(text).toContain('PLAT');
    expect(text).toContain('2026-03-12');
    expect(text).toContain('Auth provider RFC (demo)');
    expect(nodes(r, 'User')[0].props.accountId).toBe('557058:alex');
    expect(nodes(r, 'Tag').map((t) => t.props.text)).toEqual(['auth', 'sso', 'identity provider']);
    expect(nodes(r, 'Lozenge').map((l) => [textOf(l), l.props.appearance])).toEqual([
      ['Active', 'success'],
      ['Demo data', 'discovery'],
    ]);
    // The list and the summary are replaced by the detail.
    expect(nodes(r, 'Tabs')).toHaveLength(0);
  });

  it('goes back to the list', async () => {
    const r = await openDemo('Keep our current SSO auth provider');
    await click(byText(r, 'Button', 'Back to all decisions'));
    expect(nodes(r, 'Tabs')).toHaveLength(1);
    expect(rowTitles(r)).toHaveLength(10);
  });

  it('shows what replaced a superseded decision and why, and offers only Delete', async () => {
    const r = await openDemo('Pilot Auth0 for the partner portal login');

    const message = nodes(r, 'SectionMessage')[0];
    expect(message.props.title).toBe('This decision was replaced');
    expect(textOf(message)).toContain('Replaced by Keep our current SSO auth provider.');
    expect(textOf(message)).toContain('Reason: The pilot showed the account re-link effort was too high to roll out.');
    expect(byText(r, 'Button', 'Supersede decision')).toBeUndefined();
    expect(byText(r, 'Button', 'Delete decision').props.appearance).toBe('danger');
  });

  it('says "No alerts for this decision" when there are none', async () => {
    const r = await openDemo('Keep our current SSO auth provider');
    expect(everything(r)).toContain('No alerts for this decision');
  });
});

// ---------------------------------------------------------------------------
// Supersede
// ---------------------------------------------------------------------------

describe('Supersede from the ledger (R7.3)', () => {
  const values = { title: 'Move to MySQL', decision: 'New services use MySQL.', rationale: '', reason: 'Licensing changed.' };

  async function openDatabaseDecision() {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    await click(
      walk(nodes(r, 'DynamicTable')[0]).find((n) => n.type === 'Button' && textOf(n) === 'PostgreSQL is the default database for new services'),
    );
    return r;
  }

  it('opens a form with the required fields and the optional rationale', async () => {
    const r = await openDatabaseDecision();
    await click(byText(r, 'Button', 'Supersede decision'));

    expect(nodes(r, 'Modal')).toHaveLength(1);
    expect(everything(r)).toContain('You are replacing PostgreSQL is the default database for new services.');
    expect(nodes(r, 'RequiredAsterisk')).toHaveLength(3);
    expect(nodes(r, 'TextArea').map((n) => n.props.name)).toEqual(['decision', 'rationale', 'reason']);
  });

  it('replaces the decision and updates the page without a list read', async () => {
    const r = await openDatabaseDecision();
    await click(byText(r, 'Button', 'Supersede decision'));
    fake.store.counts.staleLists = true;

    await submit(r, values);

    expect(nodes(r, 'Modal')).toHaveLength(0);
    expect(everything(r)).toContain('Replaced "PostgreSQL is the default database for new services" with "Move to MySQL".');
    // Still on the old decision, which is now superseded and points at the new one.
    expect(textOf(nodes(r, 'SectionMessage').find((n) => n.props.title === 'This decision was replaced'))).toContain('Replaced by Move to MySQL.');
    expect(byText(r, 'Button', 'Supersede decision')).toBeUndefined();

    fake.store.counts.staleLists = false;
    const stored = await repo.listDecisions();
    const created = stored.find((d) => d.title === 'Move to MySQL');
    expect(created).toMatchObject({ status: 'active', rationale: 'Licensing changed.', ownerAccountId: '557058:alex' });

    await click(byText(r, 'Button', 'Back to all decisions'));
    expect(rowTitles(r)).toContain('Move to MySQL');
    expect(stats(r)).toEqual({ 'Active decisions': 8, 'Superseded decisions': 3, 'Open alerts': 0 });
  });

  it('uses a typed rationale when one is given', async () => {
    const r = await openDatabaseDecision();
    await click(byText(r, 'Button', 'Supersede decision'));
    await submit(r, { ...values, rationale: 'It is what we run in production.' });

    const created = (await repo.listDecisions()).find((d) => d.title === 'Move to MySQL');
    expect(created.rationale).toBe('It is what we run in production.');
  });

  it('keeps the form open and shows the message when the reason is missing', async () => {
    const r = await openDatabaseDecision();
    await click(byText(r, 'Button', 'Supersede decision'));
    await submit(r, { ...values, reason: '   ' });

    expect(nodes(r, 'Modal')).toHaveLength(1);
    expect(everything(r)).toContain('The "reason" input is required and cannot be empty.');
    expect((await repo.getDecision('d_demo_database')).status).toBe('active');
  });

  it('shows an open alert as resolved after its decision is replaced', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    await repo.createAlert({ issueKey: 'PLAT-9', decisionId: 'd_demo_database', score: 0.5, verdict: 'likely' });
    await click(byText(r, 'Button', 'Refresh'));
    expect(stats(r)['Open alerts']).toBe(1);
    expect(nodes(r, 'Tab').map(textOf)).toContain('Alerts (1 open)');

    await click(
      walk(nodes(r, 'DynamicTable')[0]).find((n) => n.type === 'Button' && textOf(n) === 'PostgreSQL is the default database for new services'),
    );
    await click(byText(r, 'Button', 'Supersede decision'));
    await submit(r, values);
    await click(byText(r, 'Button', 'Back to all decisions'));

    expect(stats(r)['Open alerts']).toBe(0);
    const alertRow = tableRows(r, 'Alerts')[0];
    expect(alertRow.text).toContain('Resolved: decision changed');
  });
});

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

describe('Delete a decision', () => {
  async function openReal() {
    const real = await realDecision();
    const r = await mount();
    await click(byText(walk(nodes(r, 'DynamicTable')[0])[0] && { toJSON: () => nodes(r, 'DynamicTable')[0] }, 'Button', real.title));
    return { r, real };
  }

  it('asks for confirmation first, and Cancel deletes nothing', async () => {
    const { r, real } = await openReal();
    forge.calls = [];

    await click(byText(r, 'Button', 'Delete decision'));
    expect(nodes(r, 'Modal')).toHaveLength(1);
    expect(textOf(nodes(r, 'ModalTitle')[0])).toBe('Delete this decision?');
    expect(nodes(r, 'ModalTitle')[0].props.appearance).toBe('danger');
    expect(everything(r)).toContain('"Always review database migrations" and 0 alerts raised against it will be deleted permanently. This cannot be undone.');

    await click(byText(r, 'Button', 'Cancel'));
    expect(nodes(r, 'Modal')).toHaveLength(0);
    expect(forge.calls).toEqual([]);
    expect(await repo.getDecision(real.id)).not.toBeNull();
  });

  it('deletes the decision and its alerts, returns to the list and tells the person', async () => {
    const real = await realDecision();
    await repo.createAlert({ issueKey: 'OPS-9', decisionId: real.id, score: 0.4, verdict: 'likely' });
    await repo.createAlert({ issueKey: 'OPS-10', decisionId: real.id, score: 0.3, verdict: 'possible' });
    const keep = await realDecision({ title: 'Keep this one' });
    await repo.createAlert({ issueKey: 'OPS-11', decisionId: keep.id, score: 0.4, verdict: 'likely' });
    const r = await mount();
    await click(walk(nodes(r, 'DynamicTable')[0]).find((n) => n.type === 'Button' && textOf(n) === 'Always review database migrations'));
    await click(byText(r, 'Button', 'Delete decision'));
    expect(everything(r)).toContain('and 2 alerts raised against it');

    fake.store.counts.staleLists = ['decision'];
    forge.calls = [];
    await click(byText(r, 'LoadingButton', 'Delete decision'));

    expect(forge.calls).toEqual(['deleteDecision']); // no list read afterwards
    expect(nodes(r, 'Modal')).toHaveLength(0);
    expect(nodes(r, 'Tabs')).toHaveLength(1); // back on the list
    expect(rowTitles(r)).toEqual(['Keep this one']);
    expect(everything(r)).toContain('Deleted "Always review database migrations" and 2 alerts.');
    expect(tableRows(r, 'Alerts').map(({ text }) => text)).toHaveLength(1);
    fake.store.counts.staleLists = false;
    expect(await repo.getDecision(real.id)).toBeNull();
    expect((await repo.listAlerts()).map((a) => a.issueKey)).toEqual(['OPS-11']);
  });

  it('shows the server message and keeps the dialog open when it fails', async () => {
    const { r } = await openReal();
    await click(byText(r, 'Button', 'Delete decision'));
    forge.invoke = vi.fn().mockResolvedValue({ error: 'No decision found with id "x".' });

    await click(byText(r, 'LoadingButton', 'Delete decision'));

    expect(nodes(r, 'Modal')).toHaveLength(1);
    expect(everything(r)).toContain('No decision found with id "x".');
  });
});

// ---------------------------------------------------------------------------
// Alerts tab
// ---------------------------------------------------------------------------

describe('Alerts tab (R7.4)', () => {
  it('lists each alert with a real issue link, the decision, a match label and its state', async () => {
    const strong = await realDecision();
    const weak = await realDecision({ title: 'Second rule' });
    await repo.createAlert({ issueKey: 'OPS-9', decisionId: strong.id, score: 0.6, verdict: 'likely' });
    await repo.createAlert({ issueKey: 'OPS-10', decisionId: weak.id, score: 0.25, verdict: 'possible' });
    await repo.updateAlert('OPS-10', weak.id, { state: 'reaffirmed' });
    const r = await mount();

    const rows = tableRows(r, 'Alerts');
    expect(rows).toHaveLength(2);

    const first = rows.find(({ text }) => text.includes('OPS-9'));
    expect(first.text).toContain('Always review database migrations');
    expect(first.text).toContain('Strong match');
    expect(first.text).toContain('Alert open');
    expect(walk(first.node).find((n) => n.type === 'Link').props.href).toBe('https://one-atlas-wbpu.atlassian.net/browse/OPS-9');

    const second = rows.find(({ text }) => text.includes('OPS-10'));
    expect(second.text).toContain('Possible match');
    expect(second.text).toContain('Alert reaffirmed');

    expect(stats(r)['Open alerts']).toBe(1);
    expect(nodes(r, 'Tab').map(textOf)).toEqual(['Decisions (2)', 'Alerts (1 open)']);
  });

  it('opens the decision from an alert', async () => {
    const decision = await realDecision();
    await repo.createAlert({ issueKey: 'OPS-9', decisionId: decision.id, score: 0.6, verdict: 'likely' });
    const r = await mount();

    const alertRow = tableRows(r, 'Alerts')[0];
    await click(walk(alertRow.node).find((n) => n.type === 'Button'));

    expect(nodes(r, 'Heading').map(textOf)).toContain('Always review database migrations');
    // The detail lists the alert too.
    expect(everything(r)).toContain('OPS-9');
    expect(everything(r)).toContain('Strong match');
  });

  it('shows an alert whose decision was deleted without breaking', async () => {
    await repo.createAlert({ issueKey: 'OPS-9', decisionId: 'd_gone', score: 0.6, verdict: 'likely' });
    const r = await mount();
    const row = tableRows(r, 'Alerts')[0];
    expect(row.text).toContain('Deleted decision');
    expect(row.text).toContain('Resolved: decision changed');
  });
});

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

describe('Refresh', () => {
  it('reads the ledger again', async () => {
    const r = await mount();
    expect(rowTitles(r)).toEqual([]);

    await realDecision();
    await click(byText(r, 'Button', 'Refresh'));

    expect(forge.calls).toEqual(['getLedger', 'getLedger']);
    expect(rowTitles(r)).toEqual(['Always review database migrations']);
  });
});

// ---------------------------------------------------------------------------
// 8b polish: column widths, the Back button, notices
// ---------------------------------------------------------------------------

describe('column widths', () => {
  it('gives the title and source columns more room than before, and the widths add up to 100%', async () => {
    // Both tables only exist when there is something to show in them.
    const decision = await realDecision();
    await repo.createAlert({ issueKey: 'OPS-9', decisionId: decision.id, score: 0.5, verdict: 'likely' });
    const r = await mount();
    const widths = (label) => {
      const table = walk(r.toJSON()).find((n) => n.type === 'DynamicTable' && n.props.label === label);
      return Object.fromEntries(walk(table).filter((n) => n.type === 'HeadCell').map((n) => [n.props.columnKey, n.props.width]));
    };

    const decisions = widths('Decisions');
    expect(Object.values(decisions).reduce((a, b) => a + b, 0)).toBe(100);
    expect(decisions.title).toBeGreaterThan(30); // was 30
    expect(decisions.source).toBeGreaterThan(20); // was 20
    expect(decisions.title).toBe(Math.max(...Object.values(decisions))); // the widest column

    const alerts = widths('Alerts');
    expect(Object.values(alerts).reduce((a, b) => a + b, 0)).toBe(100);
    expect(alerts.decision).toBe(Math.max(...Object.values(alerts)));
  });
});

describe('the Back button', () => {
  it('has an arrow icon and the default (outlined) look, not the subtle one', async () => {
    const real = await realDecision();
    const r = await mount();
    await click(byText({ toJSON: () => nodes(r, 'DynamicTable')[0] }, 'Button', real.title));

    const back = byText(r, 'Button', 'Back to all decisions');
    expect(back.props.iconBefore).toBe('arrow-left');
    expect(back.props.appearance).toBeUndefined(); // the default appearance has the outline
  });
});

describe('notices are shown once and cleared when you leave the view', () => {
  /** The green success notices currently on the page. */
  const successNotices = (r) => nodes(r, 'SectionMessage').filter((n) => n.props.appearance === 'success');

  it('shows a supersede notice once in the detail view, and not again on the list', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    expect(successNotices(r)).toHaveLength(1); // the demo data notice, on the list
    await click(walk(nodes(r, 'DynamicTable')[0]).find((n) => n.type === 'Button' && textOf(n) === 'PostgreSQL is the default database for new services'));
    expect(successNotices(r)).toHaveLength(0); // opening a decision leaves the list view

    await click(byText(r, 'Button', 'Supersede decision'));
    await submit(r, { title: 'Move to MySQL', decision: 'Use MySQL.', rationale: '', reason: 'Licensing.' });
    expect(successNotices(r)).toHaveLength(1); // once, in the detail view
    expect(successNotices(r).filter((n) => textOf(n).includes('Replaced "PostgreSQL')).length).toBe(1);

    await click(byText(r, 'Button', 'Back to all decisions'));
    expect(successNotices(r)).toHaveLength(0); // it does not follow you to the list
    expect(everything(r)).not.toContain('Replaced "PostgreSQL');
  });

  it('shows a delete notice once, on the list it returns to, and clears it when you open another decision', async () => {
    const first = await realDecision();
    const second = await realDecision({ title: 'Second rule' });
    const r = await mount();
    await click(walk(nodes(r, 'DynamicTable')[0]).find((n) => n.type === 'Button' && textOf(n) === first.title));
    await click(byText(r, 'Button', 'Delete decision'));
    await click(byText(r, 'LoadingButton', 'Delete decision'));

    expect(successNotices(r)).toHaveLength(1);
    await click(walk(nodes(r, 'DynamicTable')[0]).find((n) => n.type === 'Button' && textOf(n) === second.title));
    expect(successNotices(r)).toHaveLength(0);
    expect(nodes(r, 'Heading').map(textOf)).toContain('Second rule');
  });

  it('clears a list notice when you switch tab', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    expect(successNotices(r)).toHaveLength(1);

    await act(async () => nodes(r, 'Tabs')[0].props.onChange(1));
    expect(successNotices(r)).toHaveLength(0);
  });

  it('shows an error notice once too, and clears it on Refresh', async () => {
    const r = await mount();
    forge.invoke = vi.fn().mockResolvedValue({ error: 'Something went wrong.' });
    await click(byText(r, 'Button', 'Load demo data'));
    expect(nodes(r, 'SectionMessage').filter((n) => textOf(n).includes('Something went wrong.'))).toHaveLength(1);

    forge.invoke = vi.fn(async (name, payload) => forge.resolvers[name](payload ?? {}, forge.context));
    await click(byText(r, 'Button', 'Refresh'));
    expect(everything(r)).not.toContain('Something went wrong.');
  });
});

// ---------------------------------------------------------------------------
// What people never see, and light and dark mode
// ---------------------------------------------------------------------------

describe('no raw data, no scores', () => {
  it('shows no scores, raw JSON or ids anywhere on the list, detail or alerts', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Load demo data'));
    await repo.createAlert({ issueKey: 'PLAT-9', decisionId: 'd_demo_auth_keep', score: 0.5731, verdict: 'likely' });
    await click(byText(r, 'Button', 'Refresh'));
    const list = everything(r);

    await click(walk(nodes(r, 'DynamicTable')[0]).find((n) => n.type === 'Button' && textOf(n) === 'Keep our current SSO auth provider'));
    const detail = everything(r);

    for (const text of [list, detail]) {
      expect(text).not.toMatch(/score|confidence/i);
      expect(text).not.toContain('0.5731');
      expect(text).not.toMatch(/[{}]|undefined|null|\[object/);
      for (const id of DEMO_IDS) expect(text).not.toContain(id);
    }
    expect(list).toContain('Strong match');
  });
});

describe('light and dark mode', () => {
  const dir = fileURLToPath(new URL('../src/frontend/', import.meta.url));
  const files = [
    ...readdirSync(dir).filter((f) => f.endsWith('.jsx')).map((f) => `${dir}${f}`),
    ...readdirSync(`${dir}ledger/`).filter((f) => f.endsWith('.jsx')).map((f) => `${dir}ledger/${f}`),
  ];

  it('uses no fixed colours in any UI file, only design tokens', () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source, file).not.toMatch(/\b(rgb|rgba|hsl|hsla)\(/);
    }
  });

  it('gives every colour in an xcss style a token name', () => {
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/(backgroundColor|borderColor|color):\s*'([^']+)'/g)) {
        expect(match[2], `${match[1]} in ${file}`).toMatch(/^(color|elevation)\./);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Restricted decisions (R11.1): the viewer cannot open the source
// ---------------------------------------------------------------------------

describe('restricted decisions', () => {
  /** A decision whose source this test user cannot open (see the @forge/api mock). */
  const hiddenDecision = (fields = {}) =>
    realDecision({
      title: 'Zeppelin airship procurement policy',
      decision: 'We keep the zeppelin supplier SECRET-VENDOR.',
      rationale: 'SECRET-RATIONALE the contract is confidential.',
      sources: [{ type: 'jira-issue', id: 'SEC-9', title: 'SEC-9' }],
      ...fields,
    });
  const noSecrets = (r) => {
    const text = everything(r);
    for (const word of ['Zeppelin airship', 'zeppelin', 'SECRET-VENDOR', 'SECRET-RATIONALE', 'SEC-9', 'HIDDEN-77']) {
      expect(text).not.toContain(word);
    }
  };

  it('shows a restricted row with no text, and counts it only under "Restricted decisions"', async () => {
    const open = await realDecision();
    const hidden = await hiddenDecision();
    await repo.createAlert({ issueKey: 'OPS-9', decisionId: open.id, score: 0.4, verdict: 'likely' });
    await repo.createAlert({ issueKey: 'HIDDEN-77', decisionId: hidden.id, score: 0.4, verdict: 'likely' });

    const r = await mount();

    expect(rowTitles(r).sort()).toEqual(['Always review database migrations', 'Restricted decision']);
    // Active counts only what the user may see; the restricted decision is a separate figure.
    expect(stats(r)).toEqual({ 'Active decisions': 1, 'Superseded decisions': 0, 'Open alerts': 1, 'Restricted decisions': 1 });
    expect(textOf(nodes(r, 'Tab')[0])).toBe('Decisions (2)'); // every row in the table
    const row = tableRows(r, 'Decisions').find(({ text }) => text.includes('Restricted decision'));
    expect(row.text).toContain('Restricted'); // the grey status lozenge
    noSecrets(r); // not in the table, the alerts, the counts or anywhere else
  });

  it('does not show the "Restricted decisions" figure when nothing is hidden', async () => {
    await realDecision();
    const r = await mount();
    expect(stats(r)).toEqual({ 'Active decisions': 1, 'Superseded decisions': 0, 'Open alerts': 0 });
  });

  it('opens a restricted decision to a sentence and a Back button, with no actions', async () => {
    await hiddenDecision();
    const r = await mount();

    await click(byText(r, 'Button', 'Restricted decision'));

    expect(everything(r)).toContain("A decision exists that you can't access, so it wasn't checked.");
    expect(byText(r, 'Button', 'Back to all decisions')).toBeDefined();
    expect(byText(r, 'Button', 'Delete decision')).toBeUndefined();
    expect(byText(r, 'Button', 'Supersede decision')).toBeUndefined();
    expect(everything(r)).not.toContain('Rationale');
    noSecrets(r);
  });

  it('refuses a delete that is sent anyway, and keeps the decision', async () => {
    const hidden = await hiddenDecision();
    const result = await forge.invoke('deleteDecision', { decisionId: hidden.id });
    expect(result.error).toMatch(/can't access this decision's source, so it can't be changed from here/);
    expect(await repo.getDecision(hidden.id)).not.toBeNull();
  });


});

// ---------------------------------------------------------------------------
// Sync to Teamwork Graph (Task 10a spike)
// ---------------------------------------------------------------------------

describe('Sync to Teamwork Graph', () => {
  it('is a button next to the demo buttons, off while the page loads', async () => {
    forge.invoke = vi.fn(() => new Promise(() => {}));
    const r = await mount();
    expect(byText(r, 'Button', 'Sync to Teamwork Graph').props.isDisabled).toBe(true);
  });

  it('tells an admin where to create the connection when there is none, and changes nothing', async () => {
    await realDecision();
    const r = await mount();
    forge.calls = [];

    await click(byText(r, 'Button', 'Sync to Teamwork Graph'));

    expect(forge.calls).toEqual(['syncGraph']);
    expect(everything(r)).toContain('Not connected yet. An organization admin creates the connection');
    expect(everything(r)).toContain('Connected apps > Precedent > View app details > Connections > Teamwork Graph connectors > Connect');
    expect(nodes(r, 'SectionMessage')[0].props.appearance).toBe('warning');
    expect(rowTitles(r)).toEqual(['Always review database migrations']); // the page is unchanged
    expect(byText(r, 'Button', 'Sync to Teamwork Graph').props.isDisabled).toBe(false); // free again
  });
});