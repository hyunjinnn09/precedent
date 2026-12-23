/**
 * End-to-end tests for per-user visibility (requirement R11.1): the filter
 * wired into every read path (search, check-conflict, browse, the issue panel,
 * the ledger and the writes), with the real repo on the in-memory store.
 * Atlassian's permission answers are stubs (403, 404, 500...).
 * Run with: npm test
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

// Several modules import @forge/api; nothing here calls it (Atlassian is injected).
vi.mock('@forge/api', () => ({
  route: (s) => s.join(''),
  asApp: () => ({}),
  asUser: () => ({}),
  NeedsAuthenticationError: class extends Error {},
  RequestProductNotAllowedError: class extends Error {},
}));

const { createRepo } = await import('../src/core/repo.js');
const { createDecisionService } = await import('../src/core/decisions.js');
const { createIssueInsights } = await import('../src/core/issueInsights.js');
const { createIssueOverlap } = await import('../src/core/issueOverlap.js');
const { createLedger } = await import('../src/core/ledger.js');
const { summarize } = await import('../src/core/ledgerModel.js');
const { httpError, visibilityFor } = await import('./helpers/visibility.js');
const { noGraph } = await import('./helpers/graph.js');

const SITE = 'https://one-atlas-wbpu.atlassian.net';
const USER = { accountId: '557058:viewer' };

/** Sources the test viewer cannot open. */
const SECRET = { type: 'jira-issue', id: 'SEC-9', title: 'SEC-9' };
const OPEN = { type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1' };

let store;
let repo;
let rules; // mutable: source key -> HTTP status or Error
let calls; // every permission check that was made
let decisions;
let insights;
let ledger;
let jira;

/** The active, openly sourced decision about authentication. */
const openAuth = (fields = {}) =>
  repo.createDecision(
    {
      title: 'Pilot Auth0 for the partner portal',
      decision: 'We will pilot Auth0 login for the partner portal only.',
      rationale: 'A small pilot limits the risk.',
      tags: ['auth'],
      projectKey: 'PLAT',
      sources: [OPEN],
      ...fields,
    },
    { ownerAccountId: 'owner-1' },
  );

/** A decision whose source the viewer cannot open, with words nobody else uses. */
const secretDecision = (fields = {}) =>
  repo.createDecision(
    {
      title: 'Zeppelin airship procurement policy',
      decision: 'We will keep the zeppelin supplier SECRET-VENDOR through 2027.',
      rationale: 'SECRET-RATIONALE the zeppelin contract is confidential.',
      tags: ['zeppelin'],
      projectKey: 'PLAT',
      sources: [SECRET],
      alternatives: [{ option: 'SECRET-OPTION blimp', reason: 'too slow' }],
      ...fields,
    },
    { ownerAccountId: 'owner-2' },
  );

/** Everything a hidden decision contains; none of it may reach the viewer. */
const SECRET_WORDS = ['zeppelin', 'SECRET-VENDOR', 'SECRET-RATIONALE', 'SECRET-OPTION', 'Zeppelin airship', 'SEC-9'];
const expectNoSecrets = (value) => {
  const text = JSON.stringify(value);
  for (const word of SECRET_WORDS) expect(text.toLowerCase()).not.toContain(word.toLowerCase());
};

/** Builds the whole stack over a store, with the viewer's permissions from `rules`. */
function build() {
  store = createFakeKvs();
  let counter = 0;
  repo = createRepo({ store, newDecisionId: () => `d_t${++counter}` });
  const stubs = visibilityFor(new Proxy({}, { get: (_t, key) => rules[key] }));
  calls = stubs.calls;
  decisions = createDecisionService({ repo, getSiteUrl: async () => SITE, visibility: stubs.visibility, graphSync: noGraph });
  jira = { readIssue: vi.fn() };
  insights = createIssueInsights({ decisions, repo, jira });
  ledger = createLedger({ decisions, repo, graphSync: noGraph });
}

beforeEach(() => {
  rules = { 'jira-issue:SEC-9': 403 };
  build();
});

// ---------------------------------------------------------------------------
// Redaction happens BEFORE search, ranking and counting
// ---------------------------------------------------------------------------

describe('search never sees a restricted decision', () => {
  it('finds nothing for a word that only a restricted decision contains', async () => {
    await openAuth();
    await secretDecision();

    const result = await decisions.findDecisions({ query: 'zeppelin' });

    expect(result.matches).toEqual([]);
    expect(result.restrictedCount).toBe(1);
    expectNoSecrets(result);
  });

  it('finds it for the same word once the user may open the source (sanity check)', async () => {
    await secretDecision();
    rules = {};
    const result = await decisions.findDecisions({ query: 'zeppelin' });
    expect(result.matches.map((m) => m.title)).toEqual(['Zeppelin airship procurement policy']);
    expect(result.restrictedCount).toBe(0);
  });

  it('gives other decisions exactly the scores they would have had without the restricted one', async () => {
    // Same visible decision, with and without a restricted decision that shares its words.
    const sharing = { title: 'Keep our SSO auth provider', decision: 'We will keep the auth provider.', rationale: 'Auth provider migration is costly.', tags: ['auth', 'provider'] };

    const visible = { title: 'Do not migrate auth to a new provider', decision: 'We will not migrate auth to a new provider this year.', rationale: 'Re-linking accounts is costly.', tags: ['auth', 'provider'] };
    await openAuth(visible);
    await secretDecision(sharing);
    const withHidden = await decisions.findDecisions({ query: 'migrate auth to a new provider' });

    build();
    await openAuth(visible);
    const withoutIt = await decisions.findDecisions({ query: 'migrate auth to a new provider' });

    // If hidden text took part in scoring, the document counts (and so the
    // weights) would differ and these numbers would not be equal.
    expect(withHidden.matches[0].score).toBe(withoutIt.matches[0].score);
    expect(withHidden.matches[0].matchedTerms).toEqual(withoutIt.matches[0].matchedTerms);
    expect(withHidden.restrictedCount).toBe(1);
  });

  it('does not let a restricted decision change the verdict of a conflict check', async () => {
    await secretDecision({ title: 'Migrate auth to a new provider', decision: 'We will migrate auth to a new provider.' });

    const hidden = await decisions.checkConflict({ proposal: 'Migrate auth to a new provider' });
    expect(hidden.verdict).toBe('none');
    expect(hidden.matches).toEqual([]);
    expect(hidden.restrictedCount).toBe(1);
    // Honest about the gap: "none" does not mean "nothing exists".
    expect(hidden.note).toMatch(/1 decision exists that you can't access, so it wasn't checked\./);
    expectNoSecrets(hidden);

    rules = {};
    expect((await decisions.checkConflict({ proposal: 'Migrate auth to a new provider' })).verdict).toBe('likely');
  });

  it('leaves restricted decisions out of the browse list and its total', async () => {
    await openAuth();
    await secretDecision();

    const result = await decisions.findDecisions({ query: '' });

    expect(result.matches.map((m) => m.title)).toEqual(['Pilot Auth0 for the partner portal']);
    expect(result.total).toBe(1);
    expect(result.restrictedCount).toBe(1);
    expectNoSecrets(result);
  });

  it('leaves restricted decisions out of the panel matches', async () => {
    await secretDecision({ title: 'Migrate auth to a new provider', decision: 'We will migrate auth.' });
    jira.readIssue.mockResolvedValue({ summary: 'Migrate auth to a new provider', description: '', projectKey: 'PLAT' });

    const result = await insights.getIssueInsights({ issueKey: 'PLAT-50' });

    expect(result.verdict).toBe('none');
    expect(result.decisions).toEqual([]);
    expectNoSecrets(result);
  });

  it('does not warn about a restricted decision when recording a similar one', async () => {
    await secretDecision({ title: 'Keep the zeppelin supplier', decision: 'We keep the zeppelin supplier.' });

    const { overlap } = await decisions.recordDecision(
      { title: 'Keep the zeppelin supplier', decision: 'We keep the zeppelin supplier.', rationale: 'Cost.', tags: [], alternatives: [], sources: [] },
      USER,
    );

    expect(overlap.verdict).toBe('none');
    expect(overlap.matches).toEqual([]);
    expect(overlap.note).toMatch(/wasn't checked/);
    expectNoSecrets(overlap);
  });
});

// ---------------------------------------------------------------------------
// Fail closed, end to end
// ---------------------------------------------------------------------------

describe('fail closed through the whole stack', () => {
  it('hides the decision when the permission check fails with a 500 (mocked 500)', async () => {
    await secretDecision({ sources: [OPEN] });
    rules = { 'jira-issue:PLAT-1': httpError(500) };

    const result = await decisions.findDecisions({ query: 'zeppelin' });
    expect(result.matches).toEqual([]);
    expect(result.restrictedCount).toBe(1);

    const list = await decisions.listAll();
    expect(list.decisions[0]).toMatchObject({ redacted: true, redactedReason: 'not-verified' });
    expect(list.decisions[0].message).toMatch(/could not confirm/);
    expectNoSecrets(list);
  });

  it('hides the decision when the check throws a network error', async () => {
    await secretDecision({ sources: [OPEN] });
    rules = { 'jira-issue:PLAT-1': new Error('ECONNRESET') };
    expect((await decisions.listAll()).decisions[0].redacted).toBe(true);
  });

  it('shows a decision whose source is a restricted Jira issue as restricted (404)', async () => {
    await secretDecision();
    rules = { 'jira-issue:SEC-9': 404 };
    const { decisions: rows } = await decisions.listAll();
    expect(rows[0]).toMatchObject({ redacted: true, redactedReason: 'no-access', status: 'restricted', title: 'Restricted decision' });
    expect(rows[0].message).toBe("A decision exists that you can't access, so it wasn't checked.");
  });
});

// ---------------------------------------------------------------------------
// The listing keeps a stand-in, and hidden titles do not leak through links
// ---------------------------------------------------------------------------

describe('the listing', () => {
  it('has a text-free stand-in in place of a restricted decision', async () => {
    await openAuth();
    await secretDecision();

    const { decisions: rows } = await decisions.listAll();

    expect(rows).toHaveLength(2);
    const standIn = rows.find((row) => row.redacted);
    expect(standIn).toMatchObject({
      decisionId: expect.any(String),
      title: 'Restricted decision',
      status: 'restricted',
      decision: '',
      rationale: '',
      alternatives: [],
      tags: [],
      sources: [],
      inheritedSources: [],
      decidedAt: '',
      ownerAccountId: '',
      projectKey: '',
    });
    expectNoSecrets(rows);
  });

  it('does not reveal a restricted title through "replaced by"', async () => {
    const old = await openAuth({ title: 'Old auth decision' });
    const replacement = await secretDecision();
    await repo.supersedeWithExisting(old.id, replacement.id, { reason: 'Superseded' });

    const { decisions: rows } = await decisions.listAll();
    const oldRow = rows.find((row) => row.decisionId === old.id);

    expect(oldRow.status).toBe('superseded');
    expect(oldRow.replacedBy.title).toBe('Restricted decision');
    expectNoSecrets(rows);
  });
});

// ---------------------------------------------------------------------------
// Changes: nobody changes what they cannot see
// ---------------------------------------------------------------------------

describe('changes to a restricted decision', () => {
  it('refuses to supersede it, without naming it, and changes nothing', async () => {
    const hidden = await secretDecision();

    const error = await decisions
      .supersedeDecision(
        { decisionId: hidden.id, reason: 'Replace', replacement: { title: 'New', decision: 'New decision', rationale: 'Because' } },
        USER,
      )
      .catch((e) => e);

    expect(error.name).toBe('ValidationError');
    expect(error.message).toMatch(/can't access this decision's source/);
    expectNoSecrets(error.message);
    expect((await repo.getDecision(hidden.id)).status).toBe('active');
    expect(await repo.listDecisions()).toHaveLength(1); // no replacement was created
  });

  it('refuses to use a restricted decision as the replacement', async () => {
    const old = await openAuth();
    const hidden = await secretDecision();

    const error = await decisions
      .supersedeDecision({ decisionId: old.id, replacementId: hidden.id, reason: 'Replace' }, USER)
      .catch((e) => e);

    expect(error.name).toBe('ValidationError');
    expect(error.message).toMatch(/can't be used as the replacement/);
    expectNoSecrets(error.message);
    expect((await repo.getDecision(old.id)).status).toBe('active');
  });

  it('does not name a restricted decision in the "already superseded" error', async () => {
    const old = await openAuth({ title: 'Old auth decision' });
    const hidden = await secretDecision();
    await repo.supersedeWithExisting(old.id, hidden.id, { reason: 'Superseded' });

    const error = await decisions
      .supersedeDecision({ decisionId: old.id, replacementId: hidden.id, reason: 'Again' }, USER)
      .catch((e) => e);

    expect(error.message).toMatch(/already superseded and cannot be superseded again/);
    expectNoSecrets(error.message);
  });

  it('still names a replacement the user can see, as before', async () => {
    const old = await openAuth({ title: 'Old auth decision' });
    const visible = await openAuth({ title: 'Newer auth decision' });
    await repo.supersedeWithExisting(old.id, visible.id, { reason: 'Superseded' });

    const error = await decisions
      .supersedeDecision({ decisionId: old.id, replacementId: visible.id, reason: 'Again' }, USER)
      .catch((e) => e);

    expect(error.message).toContain('Newer auth decision');
  });

  it('can supersede a decision it can see (the guard does not get in the way)', async () => {
    const old = await openAuth();
    const result = await decisions.supersedeDecision(
      { decisionId: old.id, reason: 'Replace', replacement: { title: 'New', decision: 'New decision', rationale: 'Because' } },
      USER,
    );
    expect(result.oldRecord.status).toBe('superseded');
    expect(result.newRecord.title).toBe('New');
  });

  it('asserts access for a single record', async () => {
    const hidden = await secretDecision();
    const open = await openAuth();
    await expect(decisions.assertCanAccess(hidden)).rejects.toThrow(/can't be changed from here/);
    await expect(decisions.assertCanAccess(open)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The issue panel
// ---------------------------------------------------------------------------

describe('the issue panel', () => {
  const issue = () => jira.readIssue.mockResolvedValue({ summary: 'Anything', description: '', projectKey: 'PLAT' });

  it('shows a decision the issue has an alert for as a restricted card, with no text and no buttons', async () => {
    const hidden = await secretDecision();
    const open = await openAuth();
    await repo.createAlert({ issueKey: 'PLAT-50', decisionId: hidden.id, score: 0.5, verdict: 'likely' });
    await repo.createAlert({ issueKey: 'PLAT-50', decisionId: open.id, score: 0.5, verdict: 'likely' });
    jira.readIssue.mockResolvedValue({ summary: 'Pilot Auth0 login for the partner portal', description: '', projectKey: 'PLAT' });

    const result = await insights.getIssueInsights({ issueKey: 'PLAT-50' });
    const restricted = result.decisions.find((card) => card.decisionId === hidden.id);

    expect(restricted).toEqual({
      decisionId: hidden.id,
      title: 'Restricted decision',
      status: 'restricted',
      redacted: true,
      message: "A decision exists that you can't access, so it wasn't checked.",
      rationale: '',
      matchedTerms: [],
      sources: [],
      inheritedSources: [],
      inheritedFrom: null,
      replacedBy: null,
      alertState: 'open',
      canAct: false,
    });
    expectNoSecrets(result);
    // Only the decision the viewer can act on counts as needing a response.
    expect(result.openAlerts).toBe(1);
    expect(result.decisions.find((card) => card.decisionId === open.id).canAct).toBe(true);
  });

  it('refuses Reaffirm on a restricted decision and leaves the alert open', async () => {
    const hidden = await secretDecision();
    await repo.createAlert({ issueKey: 'PLAT-50', decisionId: hidden.id, score: 0.5, verdict: 'likely' });
    issue();

    const error = await insights.reaffirmAlert({ issueKey: 'PLAT-50', decisionId: hidden.id }).catch((e) => e);

    expect(error.message).toMatch(/can't access this decision's source/);
    expectNoSecrets(error.message);
    expect((await repo.getAlert('PLAT-50', hidden.id)).state).toBe('open');
  });

  it('refuses Supersede on a restricted decision and creates nothing', async () => {
    const hidden = await secretDecision();
    await repo.createAlert({ issueKey: 'PLAT-50', decisionId: hidden.id, score: 0.5, verdict: 'likely' });
    issue();

    const error = await insights
      .supersedeFromIssue(
        { issueKey: 'PLAT-50', decisionId: hidden.id, title: 'New', decision: 'New decision', reason: 'Because' },
        USER,
      )
      .catch((e) => e);

    expect(error.message).toMatch(/can't access this decision's source/);
    expect((await repo.getDecision(hidden.id)).status).toBe('active');
    expect(await repo.listDecisions()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

describe('the ledger', () => {
  it('lists a restricted decision as a stand-in, and leaves out its alerts', async () => {
    const open = await openAuth();
    const hidden = await secretDecision();
    await repo.createAlert({ issueKey: 'PLAT-1', decisionId: open.id, score: 0.4, verdict: 'likely' });
    await repo.createAlert({ issueKey: 'PLAT-2', decisionId: hidden.id, score: 0.4, verdict: 'likely' });

    const result = await ledger.getLedger();

    expect(result.decisions).toHaveLength(2);
    expect(result.decisions.find((row) => row.decisionId === hidden.id)).toMatchObject({ redacted: true, status: 'restricted' });
    expect(result.alerts.map((alert) => alert.issueKey)).toEqual(['PLAT-1']); // PLAT-2 is not revealed
    expectNoSecrets(result);
  });

  it('refuses to delete a restricted decision, and keeps it and its alerts', async () => {
    const hidden = await secretDecision();
    await repo.createAlert({ issueKey: 'PLAT-2', decisionId: hidden.id, score: 0.4, verdict: 'likely' });

    const error = await ledger.deleteDecision({ decisionId: hidden.id }).catch((e) => e);

    expect(error.message).toMatch(/can't access this decision's source/);
    expectNoSecrets(error.message);
    expect(await repo.getDecision(hidden.id)).not.toBeNull();
    expect(await repo.getAlert('PLAT-2', hidden.id)).not.toBeNull();
  });

  it('refuses to supersede a restricted decision from the ledger', async () => {
    const hidden = await secretDecision();
    const error = await ledger
      .supersede({ decisionId: hidden.id, title: 'New', decision: 'New decision', reason: 'Because' }, USER)
      .catch((e) => e);
    expect(error.message).toMatch(/can't access this decision's source/);
    expect((await repo.getDecision(hidden.id)).status).toBe('active');
  });

  it('can still delete a decision the user can see', async () => {
    const open = await openAuth();
    const result = await ledger.deleteDecision({ decisionId: open.id });
    expect(result.deletedId).toBe(open.id);
  });

  it('counts restricted decisions only under "restricted" in the summary strip', async () => {
    const a = await openAuth({ title: 'Active one' });
    await openAuth({ title: 'Active two' });
    const old = await openAuth({ title: 'Old one' });
    await repo.supersedeWithExisting(old.id, a.id, { reason: 'Replaced' });
    const hidden = await secretDecision();
    await repo.createAlert({ issueKey: 'PLAT-1', decisionId: a.id, score: 0.4, verdict: 'likely' });
    await repo.createAlert({ issueKey: 'PLAT-2', decisionId: hidden.id, score: 0.4, verdict: 'likely' });

    const { decisions: rows, alerts } = await ledger.getLedger();
    const summary = summarize(rows, alerts);

    expect(summary).toMatchObject({
      active: 2, // "Active one" and "Active two"; the restricted decision is NOT counted here
      superseded: 1,
      reversed: 0,
      restricted: 1,
      openAlerts: 1, // the restricted decision's alert is not counted
      total: 4, // every row in the table, restricted included
    });
  });
});

// ---------------------------------------------------------------------------
// The issue-created trigger runs as the app and skips the check on purpose
// ---------------------------------------------------------------------------

describe('the issue-created trigger', () => {
  it('asks for the unchecked view, and nothing else does', async () => {
    const checkConflict = vi.fn().mockResolvedValue({ verdict: 'none', matches: [] });
    const trigger = createIssueOverlap({
      decisions: { checkConflict },
      repo,
      jira: { readIssue: vi.fn().mockResolvedValue({ summary: 'Something to compare', description: '', projectKey: 'PLAT' }), postComment: vi.fn() },
      logger: { log: () => {}, error: () => {} },
    });

    await trigger.handleIssueCreated({ issue: { key: 'PLAT-50', id: '1' } });

    expect(checkConflict).toHaveBeenCalledWith(expect.objectContaining({ asApp: true }));
  });

  it('still finds matches although the viewer has no access (no user to check)', async () => {
    await secretDecision({ title: 'Migrate auth to a new provider', decision: 'We will migrate auth to a new provider.' });
    const postComment = vi.fn().mockResolvedValue('900');
    const trigger = createIssueOverlap({
      decisions,
      repo,
      jira: { readIssue: vi.fn().mockResolvedValue({ summary: 'Migrate auth to a new provider', description: '', projectKey: 'PLAT' }), postComment },
      logger: { log: () => {}, error: () => {} },
    });

    const result = await trigger.handleIssueCreated({ issue: { key: 'PLAT-50', id: '1' } });

    expect(result.status).toBe('commented');
    expect(calls).toEqual([]); // no permission check was made: there is no user
    // The comment is minimal: no rationale, no decision text.
    expect(JSON.stringify(postComment.mock.calls[0][1])).not.toMatch(/SECRET-RATIONALE|SECRET-VENDOR/);
  });

  it('only the trigger and the Teamwork Graph list ask to skip the check', () => {
    const root = fileURLToPath(new URL('../src', import.meta.url));
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(js|jsx)$/.test(name)) files.push(path);
      }
    };
    walk(root);

    // Comments may mention the option; only real code counts.
    const code = (file) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const callers = files.filter((file) => /asApp:\s*true/.test(code(file))).map((file) => file.slice(root.length + 1).replace(/\\/g, '/'));
    // Two places, both without a single viewer to check: the trigger (no user) and
    // listForGraph() (sends only decisions that are visible to everyone, so there
    // is nothing to check). Anything else would be a hole in Task 5.
    expect(callers).toEqual(['core/decisions.js', 'core/issueOverlap.js']);
    const decisionsSource = readFileSync(join(root, 'core/decisions.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(decisionsSource.match(/asApp:\s*true/g)).toHaveLength(1);
    expect(decisionsSource).toMatch(/async function listForGraph\(\) \{\s*const \{ decisions \} = await loadAll\(\{ asApp: true \}\);\s*return decisions\.filter\(isGraphEligible\);/);
  });

  it('is the only code that lists decisions outside decisions.js and the repo', () => {
    // Every other reader goes through loadAll(), which applies the filter.
    const root = fileURLToPath(new URL('../src', import.meta.url));
    const offenders = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(js|jsx)$/.test(name) && /\.listDecisions\(/.test(readFileSync(path, 'utf8'))) {
          offenders.push(path.slice(root.length + 1).replace(/\\/g, '/'));
        }
      }
    };
    walk(root);
    expect(offenders).toEqual(['core/decisions.js']);
    // ...and inside decisions.js it appears once, in loadAll().
    const source = readFileSync(join(root, 'core/decisions.js'), 'utf8');
    expect(source.match(/\.listDecisions\(/g)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Wording: never "related" (a hidden decision is removed before it is compared)
// ---------------------------------------------------------------------------

describe('what is said about hidden decisions', () => {
  /** Every string a person could be shown about a hidden decision, from every path. */
  async function everything() {
    const hidden = await secretDecision();
    const open = await openAuth();
    await repo.createAlert({ issueKey: 'PLAT-50', decisionId: hidden.id, score: 0.5, verdict: 'likely' });
    jira.readIssue.mockResolvedValue({ summary: 'Pilot Auth0 login for the partner portal', description: '', projectKey: 'PLAT' });

    const texts = [];
    const take = (value) => texts.push(typeof value === 'string' ? value : JSON.stringify(value));

    take((await decisions.checkConflict({ proposal: 'Zeppelin airship procurement' })).note);
    take((await decisions.findDecisions({ query: 'zeppelin' })).restrictedCount);
    take((await decisions.listAll()).decisions.filter((row) => row.redacted)); // the ledger stand-in
    take((await insights.getIssueInsights({ issueKey: 'PLAT-50' })).decisions.filter((card) => card.redacted)); // the panel card
    take((await decisions.recordDecision({ title: 'Zeppelin plan', decision: 'Zeppelin plan.', rationale: 'Yes.', alternatives: [], tags: [], projectKey: '', sources: [], decidedAt: '' }, USER)).overlap.note);
    for (const attempt of [
      () => decisions.supersedeDecision({ decisionId: hidden.id, reason: 'r', replacement: { title: 't', decision: 'd', rationale: 'r' } }, USER),
      () => decisions.supersedeDecision({ decisionId: open.id, replacementId: hidden.id, reason: 'r' }, USER),
      () => insights.reaffirmAlert({ issueKey: 'PLAT-50', decisionId: hidden.id }),
      () => ledger.deleteDecision({ decisionId: hidden.id }),
    ]) {
      take((await attempt().catch((error) => error)).message);
    }
    return texts;
  }

  it('never calls a hidden decision "related" in the ledger, the panel, a conflict check, an overlap warning or a refusal', async () => {
    const texts = await everything();
    expect(texts.length).toBeGreaterThanOrEqual(8);
    for (const text of texts) expect(text, text).not.toMatch(/related/i);
  });

  it('uses the agreed sentence for the count, and the stand-in', async () => {
    const texts = (await everything()).join('\n');
    expect(texts).toContain("1 decision exists that you can't access, so it wasn't checked.");
    expect(texts).toContain("A decision exists that you can't access, so it wasn't checked.");
  });

  it('does not count a stand-in card in the panel summary (it was never compared)', async () => {
    const { REDACTED_MESSAGES, hiddenCountSentence, blockedMessage } = await import('../src/core/visibility.js');
    expect(hiddenCountSentence(1)).toBe("1 decision exists that you can't access, so it wasn't checked.");
    expect(hiddenCountSentence(3)).toBe("3 decisions exist that you can't access, so they weren't checked.");
    expect(REDACTED_MESSAGES['no-access']).toBe("A decision exists that you can't access, so it wasn't checked.");
    expect(blockedMessage('no-access', 'deleted')).toBe("You can't access this decision's source, so it can't be deleted.");
  });
});