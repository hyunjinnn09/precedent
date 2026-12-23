/**
 * Tests for the Jira issue panel UI (src/frontend). UI Kit components are
 * replaced by plain stand-ins that render as elements named after the
 * component, so the real panel code runs in a test renderer and we can check
 * what it shows and what its buttons do. Run with: npm test
 *
 * Limits: this checks structure, wording, colours (lozenge appearance), states
 * and behaviour. It cannot show how Jira lays the panel out; that needs a look
 * in the browser.
 */

import React from 'react';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { alertInfo, plural, statusInfo, truncate, verdictInfo, verdictSummary } from '../src/frontend/view.js';

// ---------------------------------------------------------------------------
// Stand-ins for @forge/react and @forge/bridge
// ---------------------------------------------------------------------------

const forge = vi.hoisted(() => ({ context: undefined, formValues: {}, invoke: null }));

vi.mock('@forge/react', async () => {
  const react = await import('react');
  const names = [
    'Box', 'Button', 'EmptyState', 'ErrorMessage', 'Form', 'Heading', 'HelperMessage', 'Inline', 'Label', 'Link',
    'LoadingButton', 'Lozenge', 'Modal', 'ModalBody', 'ModalFooter', 'ModalHeader', 'ModalTitle', 'ModalTransition',
    'RequiredAsterisk', 'SectionMessage', 'SectionMessageAction', 'Spinner', 'Stack', 'Strong', 'Tag', 'TagGroup',
    'Text', 'TextArea', 'Textfield',
  ];
  const stubs = {};
  for (const name of names) {
    stubs[name] = ({ children, actions, ...props }) =>
      react.createElement(name, props, children, ...(Array.isArray(actions) ? actions : []));
  }
  return {
    ...stubs,
    xcss: (styles) => styles,
    useProductContext: () => forge.context,
    // handleSubmit(fn) returns the form's submit handler, which hands fn the
    // values this test has "typed in".
    useForm: () => ({
      handleSubmit: (fn) => () => fn(forge.formValues),
      register: (name) => ({ name }),
      getFieldId: (name) => name,
      formState: { errors: {}, isSubmitting: false },
    }),
    default: { render: vi.fn() },
  };
});

vi.mock('@forge/bridge', () => ({ invoke: (...args) => forge.invoke(...args) }));

const { PrecedentPanel } = await import('../src/frontend/PrecedentPanel.jsx');
const { SupersedeForm } = await import('../src/frontend/SupersedeForm.jsx');
const { App } = await import('../src/frontend/App.jsx');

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

const nodesOfType = (renderer, type) => walk(renderer.toJSON()).filter((node) => node.type === type);
const everything = (renderer) => textOf(renderer.toJSON());

/** Finds a node by type and exact text, e.g. a button by its label. */
const byText = (renderer, type, text) => nodesOfType(renderer, type).find((node) => textOf(node) === text);

/** Renders and returns the renderer. */
function render(element) {
  let renderer;
  act(() => {
    renderer = create(element);
  });
  return renderer;
}

/** A decision card as the resolver sends it. */
const card = (extra = {}) => ({
  decisionId: 'd_1',
  title: 'Keep our current SSO auth provider',
  status: 'active',
  rationale: 'Re-linking every customer account costs more than a new provider saves.',
  matchedTerms: ['auth', 'provider'],
  sources: [{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1', url: 'https://one-atlas-wbpu.atlassian.net/browse/PLAT-1' }],
  inheritedSources: [],
  inheritedFrom: null,
  replacedBy: null,
  alertState: 'open',
  canAct: true,
  ...extra,
});

/** Default props for the presentational panel. */
const panelProps = (extra = {}) => ({
  status: 'ready',
  data: { issueKey: 'PLAT-50', verdict: 'likely', decisions: [card()], openAlerts: 1 },
  error: '',
  notice: null,
  busyId: null,
  superseding: null,
  formError: '',
  onRetry: vi.fn(),
  onReaffirm: vi.fn(),
  onSupersede: vi.fn(),
  onCloseSupersede: vi.fn(),
  onSubmitSupersede: vi.fn(),
  ...extra,
});

const ready = (decisions, verdict = 'likely', openAlerts = 0) => ({ issueKey: 'PLAT-50', verdict, decisions, openAlerts });

// ---------------------------------------------------------------------------
// view.js: labels, colours, wording
// ---------------------------------------------------------------------------

describe('view helpers', () => {
  it('uses green for active, grey for superseded and red for reversed', () => {
    expect(statusInfo('active')).toEqual({ label: 'Active', appearance: 'success' });
    expect(statusInfo('superseded')).toEqual({ label: 'Superseded', appearance: 'neutral' });
    expect(statusInfo('reversed')).toEqual({ label: 'Reversed', appearance: 'danger' });
    expect(statusInfo('mystery')).toEqual({ label: 'mystery', appearance: 'neutral' });
  });

  it('uses red for nothing except reversed', () => {
    const all = [
      ...['none', 'possible', 'likely'].map((v) => verdictInfo(v).appearance),
      ...['open', 'reaffirmed', 'superseded', 'dismissed'].map((s) => alertInfo(s).appearance),
      statusInfo('active').appearance,
      statusInfo('superseded').appearance,
    ];
    expect(all).not.toContain('danger');
  });

  it('labels verdicts in words, never numbers', () => {
    expect(verdictInfo('none').label).toBe('No current match');
    expect(verdictInfo('possible').label).toBe('Possible match');
    expect(verdictInfo('likely').label).toBe('Strong match');
    expect(verdictInfo(undefined).label).toBe('No current match');
  });

  it('describes a word match and never claims a contradiction', () => {
    for (const verdict of ['none', 'possible', 'likely']) {
      for (const [count, open] of [[0, 0], [1, 0], [2, 2], [1, 1]]) {
        const sentence = verdictSummary(verdict, count, open);
        expect(sentence).not.toMatch(/contradict|conflict|violat/i);
      }
    }
    expect(verdictSummary('likely', 2, 1)).toBe('This issue shares many words with 2 recorded decisions. Reaffirm or supersede it below.');
    expect(verdictSummary('possible', 1, 0)).toBe('This issue shares some words with 1 recorded decision.');
    expect(verdictSummary('none', 0, 0)).toBe('No recorded decision matches the wording of this issue.');
  });

  it('pluralises and truncates on a word boundary', () => {
    expect(plural(1, 'decision')).toBe('1 decision');
    expect(plural(3, 'decision')).toBe('3 decisions');
    expect(truncate('short text')).toBe('short text');
    expect(truncate(undefined)).toBe('');
    const cut = truncate('word '.repeat(100), 50);
    expect(cut.length).toBeLessThanOrEqual(51);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut).not.toMatch(/wor…$/);
  });
});

// ---------------------------------------------------------------------------
// PrecedentPanel: states
// ---------------------------------------------------------------------------

describe('PrecedentPanel states', () => {
  it('shows a spinner while loading, and nothing else', () => {
    const r = render(<PrecedentPanel {...panelProps({ status: 'loading', data: null })} />);
    expect(nodesOfType(r, 'Spinner')[0].props.label).toBe('Loading related decisions');
    expect(nodesOfType(r, 'EmptyState')).toHaveLength(0);
    expect(nodesOfType(r, 'Heading')).toHaveLength(0);
  });

  it('shows the error with a Try again action', () => {
    const props = panelProps({ status: 'error', data: null, error: "You don't have access to this issue, or it no longer exists." });
    const r = render(<PrecedentPanel {...props} />);

    const message = nodesOfType(r, 'SectionMessage')[0];
    expect(message.props.appearance).toBe('error');
    expect(message.props.title).toBe('Related decisions could not be loaded');
    expect(textOf(message)).toContain("You don't have access to this issue");

    const retry = nodesOfType(r, 'SectionMessageAction')[0];
    expect(textOf(retry)).toBe('Try again');
    retry.props.onClick();
    expect(props.onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows "No related decisions found" when there is nothing to show', () => {
    const r = render(<PrecedentPanel {...panelProps({ data: ready([], 'none') })} />);
    const empty = nodesOfType(r, 'EmptyState')[0];
    expect(empty.props.header).toBe('No related decisions found');
    // Neutral about Rovo (it may not be enabled), and the demo data comes first.
    expect(empty.props.description).toBe(
      'Nothing recorded in Precedent matches this issue. Load demo data from the Decision Ledger (Apps menu) to see how Precedent works. If Rovo is enabled on your site, you can also record decisions with the Precedent agent.',
    );
    expect(empty.props.description.indexOf('Load demo data')).toBeLessThan(empty.props.description.indexOf('Rovo'));
    expect(empty.props.description).not.toMatch(/Rovo chat/);
    expect(nodesOfType(r, 'Heading')).toHaveLength(0);
  });

  it('shows the success or error notice from the last action', () => {
    const ok = render(<PrecedentPanel {...panelProps({ notice: { appearance: 'success', text: 'Reaffirmed "X". It stays active.' } })} />);
    expect(nodesOfType(ok, 'SectionMessage')[0].props.appearance).toBe('success');
    expect(everything(ok)).toContain('Reaffirmed "X". It stays active.');

    const bad = render(<PrecedentPanel {...panelProps({ notice: { appearance: 'error', text: 'This alert is already reaffirmed.' } })} />);
    expect(nodesOfType(bad, 'SectionMessage')[0].props.appearance).toBe('error');
  });
});

// ---------------------------------------------------------------------------
// PrecedentPanel: the verdict and the cards
// ---------------------------------------------------------------------------

describe('PrecedentPanel content', () => {
  it('leads with a verdict lozenge and its sentence, then the cards, then the reminder', () => {
    const r = render(<PrecedentPanel {...panelProps()} />);
    const text = everything(r);

    const verdict = nodesOfType(r, 'Lozenge')[0];
    expect(textOf(verdict)).toBe('Strong match');
    expect(verdict.props.appearance).toBe('warning');
    expect(text).toContain('This issue shares many words with 1 recorded decision.');
    expect(text.indexOf('Strong match')).toBeLessThan(text.indexOf('Keep our current SSO auth provider'));
    expect(text).toMatch(/Matched on shared words only\. Check whether a decision really applies to this issue\.$/);
  });

  it.each([
    ['possible', 'Possible match', 'information'],
    ['none', 'No current match', 'neutral'],
  ])('shows the %s verdict as "%s"', (verdict, label, appearance) => {
    const r = render(<PrecedentPanel {...panelProps({ data: ready([card({ canAct: false })], verdict) })} />);
    const lozenge = nodesOfType(r, 'Lozenge')[0];
    expect([textOf(lozenge), lozenge.props.appearance]).toEqual([label, appearance]);
  });

  it('shows one card per decision: title, status, rationale, matched words, sources', () => {
    const r = render(<PrecedentPanel {...panelProps()} />);

    expect(textOf(nodesOfType(r, 'Heading')[0])).toBe('Keep our current SSO auth provider');
    expect(nodesOfType(r, 'Heading')[0].props.size).toBe('small');

    const lozenges = nodesOfType(r, 'Lozenge').map((n) => [textOf(n), n.props.appearance]);
    expect(lozenges).toContainEqual(['Active', 'success']);
    expect(lozenges).toContainEqual(['Alert open', 'warning']);

    expect(everything(r)).toContain('Re-linking every customer account costs more than a new provider saves.');
    expect(nodesOfType(r, 'Tag').map((t) => t.props.text)).toEqual(['auth', 'provider']);
  });

  it('shows each source as a link whose text is the title, never the URL', () => {
    const r = render(<PrecedentPanel {...panelProps()} />);
    const link = nodesOfType(r, 'Link')[0];

    expect(link.props.href).toBe('https://one-atlas-wbpu.atlassian.net/browse/PLAT-1');
    expect(link.props.openNewTab).toBe(true);
    expect(textOf(link)).toBe('PLAT-1');
    // The URL appears only as the link target, never as visible text.
    expect(everything(r)).not.toContain('https://');
  });

  it('shows a source without a link as plain text, and says when there is none', () => {
    const noUrl = render(
      <PrecedentPanel {...panelProps({ data: ready([card({ sources: [{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1', url: '' }] })]) })} />,
    );
    expect(nodesOfType(noUrl, 'Link')).toHaveLength(0);
    expect(everything(noUrl)).toContain('PLAT-1');

    const none = render(<PrecedentPanel {...panelProps({ data: ready([card({ sources: [] })]) })} />);
    expect(everything(none)).toContain('No linked source');
  });

  it('shows inherited sources separately, labelled with where they came from', () => {
    const inherited = [{ type: 'jira-issue', id: 'PLAT-9', title: 'PLAT-9', url: 'https://one-atlas-wbpu.atlassian.net/browse/PLAT-9' }];
    const r = render(
      <PrecedentPanel
        {...panelProps({
          data: ready([card({ sources: [], inheritedSources: inherited, inheritedFrom: { decisionId: 'd_0', title: 'Older SSO rule' } })]),
        })}
      />,
    );
    const text = everything(r);
    expect(text).toContain('Inherited from "Older SSO rule"');
    expect(text).not.toContain('No linked source');
    expect(nodesOfType(r, 'Link')[0].props.href).toMatch(/PLAT-9$/);
  });

  it.each([
    ['active', 'Active', 'success'],
    ['superseded', 'Superseded', 'neutral'],
    ['reversed', 'Reversed', 'danger'],
  ])('colours a %s decision %s', (status, label, appearance) => {
    const r = render(<PrecedentPanel {...panelProps({ data: ready([card({ status, canAct: false, alertState: null })]) })} />);
    const lozenges = nodesOfType(r, 'Lozenge').map((n) => [textOf(n), n.props.appearance]);
    expect(lozenges).toContainEqual([label, appearance]);
  });

  it('shows what replaced a superseded decision', () => {
    const r = render(
      <PrecedentPanel
        {...panelProps({
          data: ready([card({ status: 'superseded', canAct: false, replacedBy: { decisionId: 'd_2', title: 'Move to the new provider' } })]),
        })}
      />,
    );
    expect(everything(r)).toContain('Replaced by Move to the new provider');
  });

  it('shortens a long rationale', () => {
    const long = `${'Because the customer accounts need to be re-linked. '.repeat(20)}END`;
    const r = render(<PrecedentPanel {...panelProps({ data: ready([card({ rationale: long })]) })} />);
    const text = everything(r);
    expect(text).toContain('…');
    expect(text).not.toContain('END');
  });

  it('shows no numbers other than counts: no scores, no percentages', () => {
    const r = render(<PrecedentPanel {...panelProps()} />);
    expect(everything(r)).not.toMatch(/\d\.\d|%|score/i);
  });

  it('keeps the same order as the data and stays readable with several cards', () => {
    const cards = [card({ decisionId: 'a', title: 'First' }), card({ decisionId: 'b', title: 'Second', canAct: false, alertState: null })];
    const r = render(<PrecedentPanel {...panelProps({ data: ready(cards, 'likely', 1) })} />);
    expect(nodesOfType(r, 'Heading').map(textOf)).toEqual(['First', 'Second']);
    expect(everything(r)).toContain('2 decisions');
  });
});

// ---------------------------------------------------------------------------
// PrecedentPanel: buttons
// ---------------------------------------------------------------------------

describe('PrecedentPanel buttons', () => {
  it('offers Reaffirm and Supersede for an open alert, and calls back with the card', () => {
    const props = panelProps();
    const r = render(<PrecedentPanel {...props} />);

    const reaffirm = byText(r, 'LoadingButton', 'Reaffirm decision');
    const supersede = byText(r, 'Button', 'Supersede decision');
    expect(reaffirm).toBeDefined();
    expect(supersede).toBeDefined();

    reaffirm.props.onClick();
    supersede.props.onClick();
    expect(props.onReaffirm).toHaveBeenCalledWith(props.data.decisions[0]);
    expect(props.onSupersede).toHaveBeenCalledWith(props.data.decisions[0]);
  });

  it.each([
    ['no alert', { alertState: null, canAct: false }],
    ['a reaffirmed alert', { alertState: 'reaffirmed', canAct: false }],
    ['a superseded decision', { status: 'superseded', canAct: false }],
  ])('offers no buttons for %s', (_label, extra) => {
    const r = render(<PrecedentPanel {...panelProps({ data: ready([card(extra)]) })} />);
    expect(nodesOfType(r, 'LoadingButton')).toHaveLength(0);
    expect(nodesOfType(r, 'Button')).toHaveLength(0);
  });

  it('shows a spinner on the busy card and disables the other buttons', () => {
    const cards = [card({ decisionId: 'a', title: 'A' }), card({ decisionId: 'b', title: 'B' })];
    const r = render(<PrecedentPanel {...panelProps({ data: ready(cards, 'likely', 2), busyId: 'a' })} />);

    const reaffirms = nodesOfType(r, 'LoadingButton');
    expect(reaffirms.map((b) => [b.props.isLoading, b.props.isDisabled])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(nodesOfType(r, 'Button').every((b) => b.props.isDisabled === true)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The Supersede form
// ---------------------------------------------------------------------------

describe('Supersede form', () => {
  it('opens in a modal for the chosen decision, with the required fields', () => {
    const props = panelProps({ superseding: card() });
    const r = render(<PrecedentPanel {...props} />);

    expect(nodesOfType(r, 'Modal')).toHaveLength(1);
    expect(textOf(nodesOfType(r, 'ModalTitle')[0])).toBe('Supersede decision');
    const text = everything(r);
    expect(text).toContain('You are replacing Keep our current SSO auth provider.');
    expect(text).toContain('New decision title');
    expect(text).toContain('New decision');
    expect(text).toContain('New rationale');
    expect(text).toContain('Reason for replacing it');
    // All three fields are required.
    // Title, decision and reason are required; the rationale is optional.
    expect(nodesOfType(r, 'RequiredAsterisk')).toHaveLength(3);
    expect(nodesOfType(r, 'Textfield').map((n) => n.props.name)).toEqual(['title']);
    expect(nodesOfType(r, 'TextArea').map((n) => n.props.name)).toEqual(['decision', 'rationale', 'reason']);
  });

  it('is closed when nothing is being superseded', () => {
    const r = render(<PrecedentPanel {...panelProps()} />);
    expect(nodesOfType(r, 'Modal')).toHaveLength(0);
    expect(nodesOfType(r, 'Form')).toHaveLength(0);
  });

  it('submits the typed values, and Cancel closes it', () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    forge.formValues = { title: 'New title', decision: 'New text', reason: 'Because.' };
    const r = render(<SupersedeForm decision={card()} error="" onClose={onClose} onSubmit={onSubmit} />);

    nodesOfType(r, 'Form')[0].props.onSubmit();
    expect(onSubmit).toHaveBeenCalledWith({ title: 'New title', decision: 'New text', reason: 'Because.' });

    byText(r, 'Button', 'Cancel').props.onClick();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(byText(r, 'LoadingButton', 'Supersede').props.type).toBe('submit');
  });

  it('shows the server message inside the form and keeps the helper text for the reason', () => {
    const withError = render(<SupersedeForm decision={card()} error="This alert is already reaffirmed." onClose={vi.fn()} onSubmit={vi.fn()} />);
    expect(nodesOfType(withError, 'SectionMessage')[0].props.appearance).toBe('error');
    expect(everything(withError)).toContain('This alert is already reaffirmed.');

    const clean = render(<SupersedeForm decision={card()} error="" onClose={vi.fn()} onSubmit={vi.fn()} />);
    expect(nodesOfType(clean, 'SectionMessage')).toHaveLength(0);
    expect(everything(clean)).toContain('Saved with the old decision.');
    expect(everything(clean)).toContain('Leave empty to use the reason below.');
  });
});

// ---------------------------------------------------------------------------
// App: loading data and running the actions
// ---------------------------------------------------------------------------

describe('App', () => {
  const insights = (decisions = [card()], verdict = 'likely') => ({
    issueKey: 'PLAT-50',
    verdict,
    decisions,
    openAlerts: decisions.filter((d) => d.canAct).length,
  });

  /** Mounts the app and lets its first load finish. */
  async function mount() {
    let renderer;
    await act(async () => {
      renderer = create(<App />);
    });
    return renderer;
  }

  /** Calls a node's onClick inside act, like a click would. */
  const click = (node) => act(async () => node.props.onClick());

  beforeEach(() => {
    forge.context = { extension: { issue: { key: 'PLAT-50' } } };
    forge.formValues = {};
    forge.invoke = vi.fn(async (name) => (name === 'getIssueInsights' ? insights() : { ok: true, message: 'Done.' }));
  });

  it('loads the insights for the issue it is on and shows them', async () => {
    const r = await mount();

    expect(forge.invoke).toHaveBeenCalledWith('getIssueInsights', { issueKey: 'PLAT-50' });
    expect(textOf(nodesOfType(r, 'Heading')[0])).toBe('Keep our current SSO auth provider');
    expect(nodesOfType(r, 'Spinner')).toHaveLength(0);
  });

  it('shows the spinner until the data arrives', async () => {
    forge.invoke = vi.fn(() => new Promise(() => {})); // never resolves
    const r = await mount();
    expect(nodesOfType(r, 'Spinner')).toHaveLength(1);
    expect(nodesOfType(r, 'Heading')).toHaveLength(0);
  });

  it('waits for the Forge context without calling the server', async () => {
    forge.context = undefined;
    const r = await mount();
    expect(forge.invoke).not.toHaveBeenCalled();
    expect(nodesOfType(r, 'Spinner')).toHaveLength(1);
  });

  it('says so when it is not on an issue', async () => {
    forge.context = { extension: {} };
    const r = await mount();
    expect(forge.invoke).not.toHaveBeenCalled();
    expect(everything(r)).toContain('This panel only works on a Jira issue.');
  });

  it('shows the server error message, and Try again loads again', async () => {
    forge.invoke = vi.fn().mockResolvedValueOnce({ error: "You don't have access to this issue, or it no longer exists." });
    const r = await mount();
    expect(everything(r)).toContain("You don't have access to this issue, or it no longer exists.");

    forge.invoke.mockResolvedValueOnce(insights());
    await click(nodesOfType(r, 'SectionMessageAction')[0]);
    expect(forge.invoke).toHaveBeenCalledTimes(2);
    expect(nodesOfType(r, 'Heading')).toHaveLength(1);
  });

  it('shows a clear message when the backend cannot be reached', async () => {
    forge.invoke = vi.fn().mockRejectedValue(new Error('network'));
    const r = await mount();
    expect(everything(r)).toContain('Precedent could not reach its backend. Check your connection and try again.');
  });

  it('shows the empty state for an issue with nothing related', async () => {
    forge.invoke = vi.fn().mockResolvedValue(insights([], 'none'));
    const r = await mount();
    expect(nodesOfType(r, 'EmptyState')[0].props.header).toBe('No related decisions found');
  });

  it('reaffirms, shows the result, and reloads', async () => {
    const r = await mount();
    forge.invoke.mockClear();
    forge.invoke.mockImplementation(async (name) =>
      name === 'reaffirmAlert' ? { ok: true, message: 'Reaffirmed "Keep our current SSO auth provider". It stays active.' } : insights([card({ alertState: 'reaffirmed', canAct: false })]),
    );

    await click(byText(r, 'LoadingButton', 'Reaffirm decision'));

    expect(forge.invoke.mock.calls.map((c) => c[0])).toEqual(['reaffirmAlert', 'getIssueInsights']);
    expect(forge.invoke.mock.calls[0][1]).toEqual({ issueKey: 'PLAT-50', decisionId: 'd_1' });
    const text = everything(r);
    expect(text).toContain('Reaffirmed "Keep our current SSO auth provider". It stays active.');
    expect(text).toContain('Alert reaffirmed');
    expect(byText(r, 'LoadingButton', 'Reaffirm decision')).toBeUndefined();
  });

  it('shows a server refusal on reaffirm and still reloads the current state', async () => {
    const r = await mount();
    forge.invoke.mockClear();
    forge.invoke.mockImplementation(async (name) =>
      name === 'reaffirmAlert' ? { error: 'This alert is already reaffirmed. Reload the panel to see the current state.' } : insights([card({ alertState: 'reaffirmed', canAct: false })]),
    );

    await click(byText(r, 'LoadingButton', 'Reaffirm decision'));

    expect(nodesOfType(r, 'SectionMessage')[0].props.appearance).toBe('error');
    expect(everything(r)).toContain('This alert is already reaffirmed.');
    expect(forge.invoke).toHaveBeenCalledWith('getIssueInsights', { issueKey: 'PLAT-50' });
  });

  it('opens the Supersede form, sends it, closes it and reloads on success', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Supersede decision'));
    expect(nodesOfType(r, 'Modal')).toHaveLength(1);

    forge.invoke.mockClear();
    forge.invoke.mockImplementation(async (name) =>
      name === 'supersedeFromIssue'
        ? { ok: true, message: 'Replaced "Keep our current SSO auth provider" with "Move to the new auth provider".' }
        : insights([card({ status: 'superseded', alertState: 'superseded', canAct: false })]),
    );
    forge.formValues = {
      title: 'Move to the new auth provider',
      decision: 'Migrate in Q1.',
      rationale: 'The provider supports account linking.',
      reason: 'Blocker removed.',
    };
    await act(async () => {
      await nodesOfType(r, 'Form')[0].props.onSubmit();
    });

    expect(forge.invoke).toHaveBeenNthCalledWith(1, 'supersedeFromIssue', {
      issueKey: 'PLAT-50',
      decisionId: 'd_1',
      title: 'Move to the new auth provider',
      decision: 'Migrate in Q1.',
      rationale: 'The provider supports account linking.',
      reason: 'Blocker removed.',
    });
    expect(forge.invoke).toHaveBeenNthCalledWith(2, 'getIssueInsights', { issueKey: 'PLAT-50' });
    expect(nodesOfType(r, 'Modal')).toHaveLength(0);
    expect(everything(r)).toContain('Replaced "Keep our current SSO auth provider" with "Move to the new auth provider".');
    expect(nodesOfType(r, 'Lozenge').map((l) => textOf(l))).toContain('Superseded');
  });

  it('keeps the form open and shows the message when the server refuses', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Supersede decision'));
    forge.invoke.mockClear();
    forge.invoke.mockResolvedValue({ error: 'A reason is required.', field: 'reason' });
    forge.formValues = { title: 'T', decision: 'D', reason: '' };

    await act(async () => {
      await nodesOfType(r, 'Form')[0].props.onSubmit();
    });

    expect(nodesOfType(r, 'Modal')).toHaveLength(1);
    expect(everything(r)).toContain('A reason is required.');
    expect(forge.invoke).toHaveBeenCalledTimes(1); // no reload while the form is still open
  });

  it('closes the form with Cancel and sends nothing', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Supersede decision'));
    forge.invoke.mockClear();

    await click(byText(r, 'Button', 'Cancel'));

    expect(nodesOfType(r, 'Modal')).toHaveLength(0);
    expect(forge.invoke).not.toHaveBeenCalled();
  });

  it('opens the form fresh each time (no stale error)', async () => {
    const r = await mount();
    await click(byText(r, 'Button', 'Supersede decision'));
    forge.invoke.mockResolvedValue({ error: 'A reason is required.' });
    await act(async () => {
      await nodesOfType(r, 'Form')[0].props.onSubmit();
    });
    await click(byText(r, 'Button', 'Cancel'));

    await click(byText(r, 'Button', 'Supersede decision'));
    expect(everything(r)).not.toContain('A reason is required.');
  });
});

// ---------------------------------------------------------------------------
// A decision the viewer may not see (R11.1)
// ---------------------------------------------------------------------------

describe('a restricted decision card', () => {
  const restricted = card({
    decisionId: 'd_hidden',
    title: 'Restricted decision',
    status: 'restricted',
    redacted: true,
    message: "A decision exists that you can't access, so it wasn't checked.",
    rationale: '',
    matchedTerms: [],
    sources: [],
    inheritedSources: [],
    alertState: 'open',
    canAct: false,
  });

  it('shows the sentence, a grey "Restricted" lozenge and the alert state, and nothing else', () => {
    const r = render(<PrecedentPanel {...panelProps({ data: { issueKey: 'PLAT-50', verdict: 'none', decisions: [restricted], openAlerts: 0 } })} />);
    const text = everything(r);

    expect(text).toContain("A decision exists that you can't access, so it wasn't checked.");
    expect(text).toContain('Restricted decision');
    const lozenges = nodesOfType(r, 'Lozenge').map((l) => [textOf(l), l.props.appearance]);
    expect(lozenges).toContainEqual(['Restricted', 'neutral']);
    expect(lozenges).toContainEqual(['Alert open', 'warning']);
    // No rationale block, no source block, no matched words, no buttons.
    for (const absent of ['Rationale', 'Sources', 'No linked source', 'Matched words']) expect(text).not.toContain(absent);
    expect(byText(r, 'Button', 'Supersede decision')).toBeUndefined();
    expect(byText(r, 'LoadingButton', 'Reaffirm decision')).toBeUndefined();
  });

  it('sits next to a normal card without changing it', () => {
    const r = render(<PrecedentPanel {...panelProps({ data: { issueKey: 'PLAT-50', verdict: 'likely', decisions: [card(), restricted], openAlerts: 1 } })} />);
    expect(everything(r)).toContain('Keep our current SSO auth provider');
    expect(everything(r)).toContain("you can't access, so it wasn't checked");
    expect(byText(r, 'LoadingButton', 'Reaffirm decision')).toBeDefined(); // only the normal card has it
  });
});

describe('restricted status wording', () => {
  it('is grey and is not one of the real decision statuses', () => {
    expect(statusInfo('restricted')).toEqual({ label: 'Restricted', appearance: 'neutral' });
    expect(statusInfo('active').appearance).toBe('success');
  });
});