/**
 * Tests for the Rovo action handlers (src/actions/index.js), run end to end
 * through decisions.js, engine.js and repo.js against the fake kvs.
 * Run with: npm test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeKvs } from './helpers/fakeKvs.js';

// Swap the real Forge storage client for the in-memory fake. `vi.hoisted`
// runs before the imports below, so repo.js picks up the fake.
const fake = vi.hoisted(() => ({ store: null }));
vi.mock('@forge/kvs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, kvs: new Proxy({}, { get: (_t, prop) => fake.store[prop] }) };
});

// Fake Jira serverInfo: site.js reads the real site URL from it.
const site = vi.hoisted(() => ({ baseUrl: 'https://one-atlas-wbpu.atlassian.net', calls: 0, fail: false }));

// Fake permission checks (visibility.js asks Atlassian AS THE USER whether a
// source can be opened). `access.rules` maps a piece of the request path to the
// HTTP status to answer with (403, 404, 500...) or to 'throw' for a network
// failure. Anything not listed answers 200 ("you can open it").
const access = vi.hoisted(() => ({ rules: {}, paths: [] }));
function answerAccess(path) {
  access.paths.push(path);
  for (const [fragment, rule] of Object.entries(access.rules)) {
    if (!path.includes(fragment)) continue;
    if (rule === 'throw') throw new Error('network down');
    return { ok: false, status: rule, json: async () => ({}) };
  }
  return { ok: true, status: 200, json: async () => ({}) };
}

vi.mock('@forge/api', () => ({
  route: (strings, ...values) => strings.reduce((out, s, i) => out + s + (values[i] ?? ''), ''),
  asApp: () => ({
    requestJira: async (path) => {
      site.calls += 1;
      if (path !== '/rest/api/3/serverInfo') throw new Error(`unexpected path ${path}`);
      if (site.fail) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ baseUrl: site.baseUrl }) };
    },
  }),
  asUser: () => ({
    requestJira: async (path) => answerAccess(path),
    requestConfluence: async (path) => answerAccess(path),
  }),
}));

const { checkConflict, findDecisions, recordDecision, supersedeDecision } = await import('../src/actions/index.js');
const { parseAlternatives, parseSources, parseTags, projectKeyFrom } = await import('../src/actions/inputs.js');
const { resetSiteUrlCache } = await import('../src/core/site.js');
const SITE = 'https://one-atlas-wbpu.atlassian.net';

fake.store = createFakeKvs();
const context = { principal: { accountId: '557058:user-1' } };

const authDecision = {
  title: 'Keep our current SSO auth provider',
  decision: 'We will not migrate authentication to a new identity provider in 2026.',
  rationale: 'Re-linking every customer account costs more than a new provider saves.',
  alternatives: 'Auth0: too expensive; Build our own: security risk',
  tags: 'auth, SSO',
  projectKey: 'plat',
  sourceUrls: 'https://one-atlas-wbpu.atlassian.net/wiki/spaces/ENG/pages/1001/Auth+RFC, PLAT-12',
  decidedAt: '2026-05-04',
};

beforeEach(() => {
  fake.store.reset();
  resetSiteUrlCache();
  site.fail = false;
  site.calls = 0;
  access.rules = {};
  access.paths = [];
});

describe('input parsing', () => {
  it('parses alternatives, tags and sources from delimited text', () => {
    expect(parseAlternatives('Auth0: too expensive; Build our own\nKeycloak: ops: heavy')).toEqual([
      { option: 'Auth0', reason: 'too expensive' },
      { option: 'Build our own' },
      { option: 'Keycloak', reason: 'ops: heavy' },
    ]);
    expect(parseTags('auth, sso; identity')).toEqual(['auth', 'sso', 'identity']);
    // Only type, id and title are kept; no URL is stored.
    expect(
      parseSources(
        `${SITE}/wiki/spaces/ENG/pages/1001/Auth+RFC?focused=1#c, ${SITE}/browse/plat-12 PLAT-12`,
        SITE,
      ),
    ).toEqual([
      { type: 'confluence-page', id: '1001', title: 'Confluence page 1001' },
      { type: 'jira-issue', id: 'PLAT-12', title: 'PLAT-12' },
    ]);
  });

  it('rejects links to another host, such as the docs placeholder', () => {
    expect(() => parseSources('https://your-domain.atlassian.net/browse/PLAT-1', SITE)).toThrow(
      /points to your-domain\.atlassian\.net, not this site \(one-atlas-wbpu\.atlassian\.net\)/,
    );
    // A bare key is always accepted.
    expect(parseSources('PLAT-1', SITE)).toEqual([{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1' }]);
  });

  it('rejects links that are not Atlassian Cloud pages or issues', () => {
    expect(() => parseSources('https://evil.example.com/browse/PLAT-1')).toThrow(/Could not recognise/);
    expect(() => parseSources('http://x.atlassian.net/browse/PLAT-1')).toThrow(/Could not recognise/);
    expect(() => parseSources('javascript:alert(1)')).toThrow(/Could not recognise/);
  });

  it('takes the project key from input, then from the Jira chat context', () => {
    expect(projectKeyFrom({ projectKey: ' plat ' })).toBe('PLAT');
    expect(projectKeyFrom({ context: { jira: { projectKey: 'WEB' } } })).toBe('WEB');
    expect(projectKeyFrom({})).toBe('');
    expect(() => projectKeyFrom({ projectKey: 'not a key' })).toThrow(/not a valid Jira project key/);
  });
});

describe('record-decision', () => {
  it('stores the decision and returns the stored record (R1.1, R1.2)', async () => {
    const result = await recordDecision(authDecision, context);

    expect(result.error).toBeUndefined();
    expect(result.id).toMatch(/^d_/);
    expect(result.record).toMatchObject({
      decisionId: result.id,
      title: authDecision.title,
      status: 'active',
      ownerAccountId: '557058:user-1',
      projectKey: 'PLAT',
      tags: ['auth', 'sso'],
      decidedAt: '2026-05-04T00:00:00.000Z',
      alternatives: [
        { option: 'Auth0', reason: 'too expensive' },
        { option: 'Build our own', reason: 'security risk' },
      ],
    });
    // Links are built from the real site URL; the title is the link text.
    expect(result.record.sources).toEqual([
      {
        type: 'confluence-page',
        id: '1001',
        title: 'Confluence page 1001',
        url: `${SITE}/wiki/pages/viewpage.action?pageId=1001`,
        markdown: `[Confluence page 1001](${SITE}/wiki/pages/viewpage.action?pageId=1001)`,
      },
      {
        type: 'jira-issue',
        id: 'PLAT-12',
        title: 'PLAT-12',
        url: `${SITE}/browse/PLAT-12`,
        markdown: `[PLAT-12](${SITE}/browse/PLAT-12)`,
      },
    ]);
    // Storage holds no URL at all.
    const stored = fake.store.dump('decision', result.id);
    expect(stored.sources).toEqual([
      { type: 'confluence-page', id: '1001', title: 'Confluence page 1001' },
      { type: 'jira-issue', id: 'PLAT-12', title: 'PLAT-12' },
    ]);
  });

  it('rejects a placeholder-host link with a message the agent can act on', async () => {
    const result = await recordDecision(
      { ...authDecision, sourceUrls: 'https://your-domain.atlassian.net/browse/PLAT-1' },
      context,
    );
    expect(result).toMatchObject({ field: 'sourceUrls', error: expect.stringMatching(/Pass the Jira issue key/) });
    expect(fake.store.counts.set).toBe(0);
  });

  it('rebuilds links for records saved by older versions, ignoring their stored url', async () => {
    // Write an old-format record straight into storage.
    await fake.store.entity('decision').set('d_old', {
      title: 'Old record',
      decision: 'Something.',
      rationale: 'Because.',
      status: 'active',
      ownerAccountId: 'x',
      decidedAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      isDemo: false,
      sources: [{ type: 'jira-issue', id: 'PLAT-1', title: 'PLAT-1', url: 'https://your-domain.atlassian.net/browse/PLAT-1' }],
    });
    const { matches } = await findDecisions({}, context);
    expect(matches[0].sources[0].url).toBe(`${SITE}/browse/PLAT-1`);
    expect(JSON.stringify(matches)).not.toContain('your-domain');
  });

  it('shows sources without links when the site URL cannot be read', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    site.fail = true;
    const result = await recordDecision({ ...authDecision, sourceUrls: 'PLAT-12' }, context);
    spy.mockRestore();
    expect(result.record.sources).toEqual([
      { type: 'jira-issue', id: 'PLAT-12', title: 'PLAT-12', url: '', markdown: 'PLAT-12' },
    ]);
  });

  it('reads the site URL once and reuses it', async () => {
    await recordDecision(authDecision, context);
    await findDecisions({}, context);
    expect(site.calls).toBe(1);
  });

  it('saves and returns overlapping active decisions with a message for the agent', async () => {
    const existing = (await recordDecision(authDecision, context)).record;
    const result = await recordDecision(
      {
        title: 'Switch SSO auth to a new identity provider',
        decision: 'Migrate authentication to a new identity provider in Q2.',
        rationale: 'The new provider has better MFA.',
        tags: 'auth, sso',
      },
      context,
    );

    expect(result.error).toBeUndefined();
    expect(fake.store.dump('decision', result.id)).toBeDefined(); // still saved
    expect(['possible', 'likely']).toContain(result.overlapVerdict);
    expect(result.overlaps.map((m) => m.decisionId)).toEqual([existing.decisionId]);
    expect(result.overlaps[0]).toMatchObject({
      title: existing.title,
      status: 'active',
      matchedTerms: expect.any(Array),
      sources: existing.sources,
    });
    expect(result.message).toMatch(/may overlap 1 active decision/);
    expect(result.message).toContain(`(id ${existing.decisionId})`);
    expect(result.message).toContain(`replacementId "${result.id}"`);
    expect(result.message).toMatch(/If not, leave both active/);
  });

  it('returns no overlaps for an unrelated decision, and never matches itself', async () => {
    await recordDecision(authDecision, context);
    const unrelated = await recordDecision(
      {
        title: 'PostgreSQL is the default database',
        decision: 'New services store data in PostgreSQL.',
        rationale: 'One engine keeps backups and on-call knowledge in one place.',
      },
      context,
    );
    expect(unrelated.overlapVerdict).toBe('none');
    expect(unrelated.overlaps).toEqual([]);
    expect(unrelated.message).not.toMatch(/overlap/);

    // The very first decision on an empty site cannot overlap anything.
    fake.store.reset();
    expect((await recordDecision(authDecision, context)).overlaps).toEqual([]);
  });

  it('ignores superseded decisions in the overlap check', async () => {
    const old = (await recordDecision(authDecision, context)).record;
    await supersedeDecision(
      {
        decisionId: old.decisionId,
        newTitle: 'Office lunch on Fridays',
        newDecision: 'Lunch is catered every Friday.',
        newRationale: 'Team asked for it.',
        reason: 'Unrelated replacement for this test.',
      },
      context,
    );
    const result = await recordDecision(authDecision, context);
    expect(result.overlaps.map((m) => m.decisionId)).not.toContain(old.decisionId);
  });

  it('names the missing field instead of throwing (R1.3)', async () => {
    const result = await recordDecision({ ...authDecision, rationale: '  ' }, context);
    expect(result).toEqual({ error: expect.stringContaining('"rationale"'), field: 'rationale' });
    expect(fake.store.counts.set).toBe(0);
  });

  it('takes the owner from the Forge context, never from inputs', async () => {
    const result = await recordDecision({ ...authDecision, ownerAccountId: 'attacker' }, context);
    expect(result.record.ownerAccountId).toBe('557058:user-1');
    expect(await recordDecision(authDecision, {})).toMatchObject({ field: 'accountId' });
  });

  it('never records demo data, whatever an agent sends', async () => {
    const result = await recordDecision({ ...authDecision, isDemo: true }, context);
    expect(result.record.isDemo).toBe(false);
    expect(fake.store.dump('decision', result.id).isDemo).toBe(false);
  });

  it('hides internal errors from the caller', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = fake.store.entity;
    fake.store.entity = () => {
      throw new Error('storage exploded at /internal/path');
    };
    try {
      const result = await recordDecision(authDecision, context);
      expect(result.error).toMatch(/internal error/);
      expect(result.error).not.toMatch(/internal\/path/);
      expect(spy).toHaveBeenCalled();
    } finally {
      fake.store.entity = original;
      spy.mockRestore();
    }
  });
});

describe('find-decisions and check-conflict', () => {
  let recorded;

  beforeEach(async () => {
    recorded = (await recordDecision(authDecision, context)).record;
    await recordDecision(
      {
        title: 'PostgreSQL is the default database',
        decision: 'New services store data in PostgreSQL.',
        rationale: 'One engine keeps backups and on-call knowledge in one place.',
        tags: 'database, postgres',
      },
      context,
    );
  });

  it('flags the scripted demo proposal as likely, with evidence and the lexical note (R3)', async () => {
    const result = await checkConflict({ proposal: 'Migrate auth to a new provider' }, context);
    expect(result.verdict).toBe('likely');
    expect(result.note).toMatch(/Lexical match only/);
    expect(result.matches[0]).toMatchObject({
      decisionId: recorded.decisionId,
      title: recorded.title,
      rationale: recorded.rationale,
      status: 'active',
      confidence: expect.any(String),
      matchedTerms: expect.arrayContaining(['auth', 'provider']),
    });
    expect(result.matches[0].sources).toHaveLength(2);
  });

  it('requires a proposal', async () => {
    expect(await checkConflict({ proposal: '' }, context)).toMatchObject({ field: 'proposal' });
  });

  it('finds by query, and says so plainly when nothing matches (R2.1, R2.4)', async () => {
    const found = await findDecisions({ query: 'which database for new services' }, context);
    expect(found.matches[0].title).toBe('PostgreSQL is the default database');

    const none = await findDecisions({ query: 'office coffee machine' }, context);
    expect(none.matches).toEqual([]);
    expect(none.message).toMatch(/No matching decision was found/);
  });

  it('lists recent decisions when the query is empty, filtered by project', async () => {
    const all = await findDecisions({}, context);
    expect(all.matches).toHaveLength(2);
    const plat = await findDecisions({ projectKey: 'PLAT' }, context);
    expect(plat.matches.map((m) => m.decisionId)).toEqual([recorded.decisionId]);
  });
});

describe('supersede-decision', () => {
  const replacement = (decisionId) => ({
    decisionId,
    newTitle: 'Move to the new auth provider in 2027',
    newDecision: 'Migrate authentication to the new provider in Q1 2027.',
    newRationale: 'The provider now supports account linking.',
    reason: 'The main blocker was removed.',
  });

  it('keeps the old record, links it, and returns both stored records (R7.3)', async () => {
    const old = (await recordDecision(authDecision, context)).record;
    const result = await supersedeDecision(replacement(old.decisionId), context);

    expect(result.error).toBeUndefined();
    expect(result.oldRecord).toMatchObject({
      decisionId: old.decisionId,
      status: 'superseded',
      supersedeReason: 'The main blocker was removed.',
      replacedBy: { decisionId: result.newId, title: 'Move to the new auth provider in 2027' },
    });
    expect(result.newRecord).toMatchObject({
      decisionId: result.newId,
      status: 'active',
      projectKey: 'PLAT', // inherited
      tags: ['auth', 'sso'], // inherited
      sources: [], // no own sources given
      inheritedSources: old.sources, // kept separately instead
      inheritedFrom: { decisionId: old.decisionId, title: old.title },
      ownerAccountId: '557058:user-1',
    });

    // The superseded decision no longer drives a verdict, but shows in history.
    const history = await findDecisions({ query: 'SSO auth provider', includeSuperseded: true }, context);
    expect(history.matches.find((m) => m.decisionId === old.decisionId)).toMatchObject({
      status: 'superseded',
      replacedBy: { decisionId: result.newId },
    });
  });

  it('says in the message when sources were inherited', async () => {
    const old = (await recordDecision(authDecision, context)).record;
    const result = await supersedeDecision(replacement(old.decisionId), context);
    expect(result.message).toMatch(/inheritedSources/);
  });

  it('stores sourceUrls as the new decision own sources, with nothing inherited', async () => {
    const old = (await recordDecision(authDecision, context)).record;
    const result = await supersedeDecision(
      { ...replacement(old.decisionId), sourceUrls: `PLAT-40, ${SITE}/wiki/spaces/ENG/pages/2002/New+RFC` },
      context,
    );

    expect(result.error).toBeUndefined();
    expect(result.newRecord.sources).toEqual([
      { type: 'jira-issue', id: 'PLAT-40', title: 'PLAT-40', url: `${SITE}/browse/PLAT-40`, markdown: `[PLAT-40](${SITE}/browse/PLAT-40)` },
      {
        type: 'confluence-page',
        id: '2002',
        title: 'Confluence page 2002',
        url: `${SITE}/wiki/pages/viewpage.action?pageId=2002`,
        markdown: `[Confluence page 2002](${SITE}/wiki/pages/viewpage.action?pageId=2002)`,
      },
    ]);
    expect(result.newRecord.inheritedSources).toEqual([]);
    expect(result.newRecord).not.toHaveProperty('inheritedFrom');
    expect(result.message).not.toMatch(/inheritedSources/);
    // Stored like record-decision: ids only, no URLs.
    expect(fake.store.dump('decision', result.newId).sources).toEqual([
      { type: 'jira-issue', id: 'PLAT-40', title: 'PLAT-40' },
      { type: 'confluence-page', id: '2002', title: 'Confluence page 2002' },
    ]);
    expect(fake.store.dump('decision', result.newId)).not.toHaveProperty('inheritedSources');
  });

  it('rejects a supersede sourceUrls link from another host and writes nothing', async () => {
    const old = (await recordDecision(authDecision, context)).record;
    const writes = fake.store.counts.set;
    const result = await supersedeDecision(
      { ...replacement(old.decisionId), sourceUrls: 'https://your-domain.atlassian.net/browse/PLAT-1' },
      context,
    );
    expect(result).toMatchObject({ field: 'sourceUrls' });
    expect(fake.store.counts.set).toBe(writes);
  });

  it('carries inherited sources forward through a chain of supersedes', async () => {
    const first = (await recordDecision(authDecision, context)).record;
    const second = await supersedeDecision(replacement(first.decisionId), context);
    const third = await supersedeDecision(
      { ...replacement(second.newId), newTitle: 'Third version', reason: 'Changed again.' },
      context,
    );
    expect(third.newRecord.inheritedSources.map((s) => s.id)).toEqual(['1001', 'PLAT-12']);

    // find-decisions shows where they came from.
    const { matches } = await findDecisions({}, context);
    expect(matches.find((m) => m.decisionId === third.newId).inheritedFrom).toEqual({
      decisionId: second.newId,
      title: 'Move to the new auth provider in 2027',
    });
  });

  it('still requires newTitle, newDecision and newRationale when no replacementId is given', async () => {
    const old = (await recordDecision(authDecision, context)).record;
    expect(await supersedeDecision({ ...replacement(old.decisionId), newTitle: '' }, context)).toMatchObject({
      field: 'newTitle',
    });
  });

  it('refuses to supersede twice, or a decision that does not exist', async () => {
    const old = (await recordDecision(authDecision, context)).record;
    await supersedeDecision(replacement(old.decisionId), context);

    expect(await supersedeDecision(replacement(old.decisionId), context)).toMatchObject({
      error: expect.stringMatching(/already superseded/),
      field: 'decisionId',
    });
    expect(await supersedeDecision(replacement('d_missing'), context)).toEqual({
      error: 'No decision found with id "d_missing".',
    });
  });

  it('requires a reason', async () => {
    const old = (await recordDecision(authDecision, context)).record;
    expect(await supersedeDecision({ ...replacement(old.decisionId), reason: '' }, context)).toMatchObject({
      field: 'reason',
    });
  });

  it('writes nothing when the transaction fails', async () => {
    const old = (await recordDecision(authDecision, context)).record;
    const writes = fake.store.counts.set;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fake.store.counts.failNextTransaction = true;

    const result = await supersedeDecision(replacement(old.decisionId), context);
    spy.mockRestore();

    expect(result.error).toMatch(/internal error/);
    expect(fake.store.counts.set).toBe(writes);
    expect(fake.store.dump('decision', old.decisionId).status).toBe('active');
  });
});

describe('supersede-decision with replacementId (link to an existing decision)', () => {
  /** Counts decision records straight from storage. */
  const decisionCount = async () => (await fake.store.entity('decision').query().index('by-status', { partition: ['active'] }).limit(100).getMany()).results.length +
    (await fake.store.entity('decision').query().index('by-status', { partition: ['superseded'] }).limit(100).getMany()).results.length;

  let older;
  let newer;

  beforeEach(async () => {
    older = (await recordDecision(authDecision, context)).record;
    newer = (
      await recordDecision(
        {
          title: 'Switch SSO auth to a new identity provider',
          decision: 'Migrate authentication to a new identity provider in Q2.',
          rationale: 'The new provider has better MFA.',
          tags: 'auth, sso',
          sourceUrls: 'PLAT-40',
        },
        context,
      )
    ).record;
  });

  const link = (overrides = {}) => ({
    decisionId: older.decisionId,
    replacementId: newer.decisionId,
    reason: 'The new provider now supports account linking.',
    ...overrides,
  });

  it('links the old decision to the existing one without creating a record', async () => {
    const before = await decisionCount();
    const storedNewerBefore = structuredClone(fake.store.dump('decision', newer.decisionId));

    const result = await supersedeDecision(link(), context);

    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ linkedExisting: true, newId: newer.decisionId, oldId: older.decisionId });
    expect(result.message).toMatch(/superseded by the existing decision "Switch SSO auth to a new identity provider"/);
    expect(result.message).toMatch(/No new record was created/);
    expect(await decisionCount()).toBe(before);

    // Old decision: superseded, linked, with the reason.
    expect(fake.store.dump('decision', older.decisionId)).toMatchObject({
      status: 'superseded',
      supersededBy: newer.decisionId,
      supersedeReason: 'The new provider now supports account linking.',
    });
    expect(result.oldRecord.replacedBy).toEqual({ decisionId: newer.decisionId, title: newer.title });

    // Replacement: untouched, keeps its own sources, inherits nothing.
    expect(fake.store.dump('decision', newer.decisionId)).toEqual(storedNewerBefore);
    expect(result.newRecord.sources.map((s) => s.id)).toEqual(['PLAT-40']);
    expect(result.newRecord.inheritedSources).toEqual([]);

    // The superseded decision no longer raises overlaps.
    const check = await checkConflict({ proposal: 'Keep our current SSO auth provider' }, context);
    expect(check.matches.map((m) => m.decisionId)).not.toContain(older.decisionId);
  });

  it('ignores new* inputs and sourceUrls in link mode, and says so', async () => {
    const result = await supersedeDecision(
      link({ newTitle: 'Should be ignored', sourceUrls: 'PLAT-99' }),
      context,
    );
    expect(result.linkedExisting).toBe(true);
    expect(result.message).toMatch(/ignored because replacementId was given: newTitle, sourceUrls/);
    expect(result.newRecord.title).toBe(newer.title);
    expect(result.newRecord.sources.map((s) => s.id)).toEqual(['PLAT-40']);
  });

  it('rejects a replacement that does not exist', async () => {
    const writes = fake.store.counts.set;
    expect(await supersedeDecision(link({ replacementId: 'd_missing' }), context)).toEqual({
      error: 'No decision found with id "d_missing" to use as the replacement.',
      field: 'replacementId',
    });
    expect(fake.store.counts.set).toBe(writes);
  });

  it('rejects a replacement that is not active', async () => {
    const third = (await recordDecision({ ...authDecision, title: 'Third decision', sourceUrls: '' }, context)).record;
    await supersedeDecision(link({ decisionId: newer.decisionId, replacementId: third.decisionId }), context);
    const writes = fake.store.counts.set;

    expect(await supersedeDecision(link(), context)).toEqual({
      error: 'The replacement "Switch SSO auth to a new identity provider" is superseded, not active, so it cannot replace another decision.',
      field: 'replacementId',
    });
    expect(fake.store.counts.set).toBe(writes);
    expect(fake.store.dump('decision', older.decisionId).status).toBe('active');
  });

  it('rejects superseding a decision with itself', async () => {
    expect(await supersedeDecision(link({ replacementId: older.decisionId }), context)).toEqual({
      error: 'A decision cannot supersede itself. decisionId and replacementId must be different decisions.',
      field: 'replacementId',
    });
    expect(fake.store.dump('decision', older.decisionId).status).toBe('active');
  });

  it('says so when the old decision is already superseded, naming its replacement', async () => {
    await supersedeDecision(link(), context);
    const third = (await recordDecision({ ...authDecision, title: 'Third decision', sourceUrls: '' }, context)).record;

    expect(await supersedeDecision(link({ replacementId: third.decisionId }), context)).toEqual({
      error:
        `Decision "${older.title}" is already superseded and cannot be superseded again.` +
        ` It was already replaced by "${newer.title}" (id ${newer.decisionId}).`,
      field: 'decisionId',
    });
  });

  it('rejects an old decision that does not exist', async () => {
    expect(await supersedeDecision(link({ decisionId: 'd_missing' }), context)).toEqual({
      error: 'No decision found with id "d_missing".',
    });
  });

  it('requires a reason', async () => {
    expect(await supersedeDecision(link({ reason: ' ' }), context)).toMatchObject({ field: 'reason' });
  });

  it('writes nothing if the replacement stops being active before the transaction commits', async () => {
    // Simulate another user superseding the replacement between our read and
    // our write: the transaction's check on the replacement must fail it.
    const originalTransact = fake.store.transact;
    fake.store.transact = () => {
      const tx = originalTransact();
      const execute = tx.execute;
      tx.execute = async () => {
        const raw = fake.store.dump('decision', newer.decisionId);
        await fake.store.entity('decision').set(newer.decisionId, { ...raw, status: 'superseded', supersededBy: 'd_other' });
        return execute();
      };
      return tx;
    };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await supersedeDecision(link(), context);
      expect(result.error).toMatch(/internal error/);
      expect(fake.store.dump('decision', older.decisionId).status).toBe('active');
    } finally {
      fake.store.transact = originalTransact;
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Per-user visibility (R11.1), through the real action handlers. The fake
// asUser() answers the permission checks from `access.rules`.
// ---------------------------------------------------------------------------

describe('visibility: decisions whose source the user cannot open', () => {
  const secret = {
    title: 'Zeppelin airship procurement policy',
    decision: 'We will keep the zeppelin supplier SECRET-VENDOR through 2027.',
    rationale: 'SECRET-RATIONALE the zeppelin contract is confidential.',
    tags: 'zeppelin',
    sourceUrls: 'SEC-9',
  };
  const noSecrets = (value) => {
    const text = JSON.stringify(value);
    for (const word of ['zeppelin', 'SECRET-VENDOR', 'SECRET-RATIONALE', 'Zeppelin airship']) {
      expect(text.toLowerCase()).not.toContain(word.toLowerCase());
    }
  };

  it('find-decisions hides it on a 403, says one exists, and never searches its text', async () => {
    await recordDecision(secret, context);
    access.rules = { 'issue/SEC-9': 403 };

    const result = await findDecisions({ query: 'zeppelin supplier' }, context);

    expect(result.matches).toEqual([]);
    expect(result.restrictedCount).toBe(1);
    expect(result.message).toMatch(/1 decision exists that you can't access, so it wasn't checked\./);
    expect(result.message).toMatch(/never guess what they say/);
    noSecrets(result);
  });

  it('find-decisions fails closed on a 500 and on a network error', async () => {
    await recordDecision(secret, context);
    for (const rule of [500, 'throw']) {
      access.rules = { 'issue/SEC-9': rule };
      const result = await findDecisions({ query: 'zeppelin' }, context);
      expect(result.matches).toEqual([]);
      expect(result.restrictedCount).toBe(1);
    }
  });

  it('find-decisions with no query counts only what the user may see, and mentions the rest', async () => {
    await recordDecision(authDecision, context);
    await recordDecision(secret, context);
    access.rules = { 'issue/SEC-9': 404 };

    const result = await findDecisions({}, context);

    expect(result.matches.map((m) => m.title)).toEqual(['Keep our current SSO auth provider']);
    expect(result.message).toMatch(/Showing the 1 most recent decision of 1\./);
    expect(result.message).toMatch(/1 decision exists that you can't access, so it wasn't checked\./);
    noSecrets(result);
  });

  it('check-conflict does not let it count, and tells the caller it was not checked', async () => {
    await recordDecision(
      { ...secret, title: 'Migrate auth to a new provider', decision: 'We will migrate auth to a new provider.' },
      context,
    );
    access.rules = { 'issue/SEC-9': 403 };

    const result = await checkConflict({ proposal: 'Migrate auth to a new provider' }, context);

    expect(result.verdict).toBe('none');
    expect(result.matches).toEqual([]);
    expect(result.restrictedCount).toBe(1);
    expect(result.note).toMatch(/1 decision exists that you can't access, so it wasn't checked\./);
  });

  it('record-decision does not warn about it, and the new record is still saved', async () => {
    await recordDecision({ ...secret, title: 'Keep the zeppelin supplier', decision: 'We keep the zeppelin supplier.' }, context);
    access.rules = { 'issue/SEC-9': 403 };

    const result = await recordDecision(
      { title: 'Keep the zeppelin supplier', decision: 'We keep the zeppelin supplier.', rationale: 'Cost.' },
      context,
    );

    expect(result.overlapVerdict).toBe('none');
    expect(result.overlaps).toEqual([]);
    expect(result.message).not.toMatch(/overlap/);
    expect(fake.store.dump('decision', result.id)).toBeDefined();
  });

  it('supersede-decision refuses it without naming it, and changes nothing', async () => {
    const stored = (await recordDecision(secret, context)).record;
    access.rules = { 'issue/SEC-9': 403 };

    const result = await supersedeDecision(
      { decisionId: stored.decisionId, reason: 'Replace', newTitle: 'New', newDecision: 'New decision', newRationale: 'Because' },
      context,
    );

    expect(result.error).toMatch(/can't access this decision's source, so it can't be changed from here/);
    noSecrets(result);
    expect(fake.store.dump('decision', stored.decisionId).status).toBe('active');
  });

  it('shows the decision again as soon as access is back (nothing is cached between requests)', async () => {
    await recordDecision(secret, context);
    access.rules = { 'issue/SEC-9': 403 };
    expect((await findDecisions({ query: 'zeppelin' }, context)).matches).toEqual([]);

    access.rules = {};
    expect((await findDecisions({ query: 'zeppelin' }, context)).matches).toHaveLength(1);
  });

  it('checks as the user, with small requests, once per distinct source', async () => {
    await recordDecision(authDecision, context); // sources: Confluence page 1001 and PLAT-12
    await recordDecision({ ...authDecision, title: 'Another auth decision' }, context); // the same two sources
    access.paths = [];

    await findDecisions({ query: 'auth' }, context);

    expect(access.paths.sort()).toEqual(['/rest/api/3/issue/PLAT-12?fields=summary', '/wiki/api/v2/pages/1001']);
  });

  it('does not check anything for demo decisions', async () => {
    const { loadDemoData } = await import('../src/core/ledger.js').then((m) => ({ loadDemoData: m.ledger.loadDemoData }));
    await loadDemoData({ accountId: 'u1' });
    access.paths = [];

    const result = await findDecisions({ query: 'auth provider' }, context);

    expect(result.matches.length).toBeGreaterThan(0);
    expect(access.paths).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Write-time source check (Task 5b), through the real action handlers. The
// fake asApp() throws for anything but the site URL, so these tests also prove
// the check runs as the calling user (asUser), never as the app.
// ---------------------------------------------------------------------------

describe('record-decision and supersede-decision check the sources first', () => {
  const base = {
    title: 'Keep current SSO provider',
    decision: 'We will keep our current SSO provider through 2026.',
    rationale: 'Moving would force every customer to re-link accounts.',
  };
  const stored = async () => (await findDecisions({}, context)).matches;

  it('saves a decision whose Jira issue exists and is viewable, checking it once as the user', async () => {
    const result = await recordDecision({ ...base, sourceUrls: 'ITO-9642' }, context);

    expect(result.error).toBeUndefined();
    expect(result.record.sources).toEqual([
      { type: 'jira-issue', id: 'ITO-9642', title: 'ITO-9642', url: `${SITE}/browse/ITO-9642`, markdown: `[ITO-9642](${SITE}/browse/ITO-9642)` },
    ]);
    expect(access.paths.filter((p) => p.includes('ITO-9642'))).toEqual(['/rest/api/3/issue/ITO-9642?fields=summary']);
  });

  it.each([
    ['404 (mocked 404)', 404],
    ['403 (mocked 403)', 403],
  ])('refuses a source that answers %s, names it, and saves nothing', async (_name, status) => {
    access.rules = { 'issue/ITO-123': status };

    const result = await recordDecision({ ...base, sourceUrls: 'ITO-123' }, context);

    expect(result.field).toBe('sources');
    expect(result.error).toContain("I couldn't find or open ITO-123.");
    expect(result.error).toContain('Nothing was saved.');
    expect(result.error).toMatch(/Ask the user whether to correct the source .* or save without a source/);
    expect(result.id).toBeUndefined();
    expect(await stored()).toEqual([]);
  });

  it('refuses a Confluence page that cannot be opened, as a link, naming the page', async () => {
    access.rules = { 'pages/2883586': 404 };
    const link = `${SITE}/wiki/pages/viewpage.action?pageId=2883586`;

    const result = await recordDecision({ ...base, sourceUrls: link }, context);

    expect(result.error).toContain("I couldn't find or open Confluence page 2883586.");
    expect(await stored()).toEqual([]);
  });

  it.each([
    ['a 500 (mocked 500)', 500],
    ['a 429', 429],
    ['a network error', 'throw'],
  ])('fails closed on %s: nothing saved, asks to retry or save without a source', async (_name, rule) => {
    access.rules = { 'issue/ITO-9642': rule };

    const result = await recordDecision({ ...base, sourceUrls: 'ITO-9642' }, context);

    expect(result.field).toBe('sources');
    expect(result.error).toContain("I couldn't confirm ITO-9642 right now");
    expect(result.error).toContain('Ask the user whether to try again or save without a source.');
    expect(await stored()).toEqual([]);
  });

  it('saves without a source once the user says so, with the same title and text', async () => {
    access.rules = { 'issue/ITO-123': 404 };
    expect((await recordDecision({ ...base, sourceUrls: 'ITO-123' }, context)).error).toBeDefined();

    const result = await recordDecision(base, context); // the agent calls again with no sourceUrls

    expect(result.error).toBeUndefined();
    expect(result.record.sources).toEqual([]);
    expect(await stored()).toHaveLength(1);
  });

  it('checks a get-source-content result (sourceForRecording) like any other source', async () => {
    // get-source-content read this page as the user in an EARLIER request. Each
    // action is its own request and the cache is per request on purpose, so
    // record-decision asks again: one cheap call, and it must still pass.
    const sourceForRecording = `${SITE}/wiki/pages/viewpage.action?pageId=2883586`;

    const result = await recordDecision({ ...base, sourceUrls: sourceForRecording }, context);

    expect(result.error).toBeUndefined();
    expect(access.paths.filter((p) => p.includes('pages/2883586'))).toEqual(['/wiki/api/v2/pages/2883586']);
  });

  it('does not check a decision recorded with no source', async () => {
    await recordDecision(base, context);
    expect(access.paths).toEqual([]);
  });

  it('supersede-decision refuses a new source that cannot be opened, and keeps the old decision active', async () => {
    const older = (await recordDecision(base, context)).record;
    access.rules = { 'issue/ITO-123': 404 };

    const result = await supersedeDecision(
      { decisionId: older.decisionId, reason: 'Replaced', newTitle: 'New', newDecision: 'New decision', newRationale: 'Because', sourceUrls: 'ITO-123' },
      context,
    );

    expect(result.field).toBe('sources');
    expect(result.error).toContain("I couldn't find or open ITO-123.");
    expect(fake.store.dump('decision', older.decisionId).status).toBe('active');
    expect(await stored()).toHaveLength(1); // no replacement was created
  });

  it('supersede-decision saves when the new source can be opened', async () => {
    const older = (await recordDecision(base, context)).record;

    const result = await supersedeDecision(
      { decisionId: older.decisionId, reason: 'Replaced', newTitle: 'New', newDecision: 'New decision', newRationale: 'Because', sourceUrls: 'ITO-9642' },
      context,
    );

    expect(result.error).toBeUndefined();
    expect(result.newRecord.sources.map((s) => s.id)).toEqual(['ITO-9642']);
  });
});

// ---------------------------------------------------------------------------
// Wording: a hidden decision is never called "related" (it is removed before
// anything is compared, so nobody knows whether it matters to the question).
// ---------------------------------------------------------------------------

describe('what is said about hidden decisions', () => {
  const secret = {
    title: 'Internal test record',
    decision: 'Temporary test of something unrelated.',
    rationale: 'Only a test.',
    sourceUrls: 'SEC-9',
  };
  const ONE = "1 decision exists that you can't access, so it wasn't checked.";

  it('find-decisions says it in the agreed words, for a search and for a list, and never says "related"', async () => {
    await recordDecision(secret, context);
    await recordDecision(authDecision, context);
    for (const rule of [403, 500]) {
      access.rules = { 'issue/SEC-9': rule };
      const search = await findDecisions({ query: 'auth provider' }, context); // a question about auth, not about the hidden test record
      const list = await findDecisions({}, context);
      for (const result of [search, list]) {
        expect(result.restrictedCount).toBe(1);
        expect(result.message).toContain(ONE);
        expect(result.message).toMatch(/Do not say or imply that they are related to the question/); // the instruction to the agent
        // Everything else the person could be shown must not use the word.
        expect(result.message.replace('Do not say or imply that they are related to the question', '')).not.toMatch(/related/i);
      }
    }
  });

  it('find-decisions says "matching", not "related", about decisions it did compare', async () => {
    await recordDecision(authDecision, context);
    const found = await findDecisions({ query: 'auth provider' }, context);
    expect(found.message).toMatch(/Found 1 matching decision/);
    expect(found.message).not.toMatch(/related/i);
    expect((await findDecisions({ query: 'quantum blockchain' }, context)).message).toMatch(/No matching decision was found/);
  });

  it('check-conflict and the overlap warning say it in the agreed words', async () => {
    await recordDecision(secret, context);
    access.rules = { 'issue/SEC-9': 403 };

    const conflict = await checkConflict({ proposal: 'Migrate auth to a new provider' }, context);
    const recorded = await recordDecision({ title: 'Something else', decision: 'Another decision.', rationale: 'Because.' }, context);

    expect(conflict.note).toContain(ONE);
    expect(conflict.note).not.toMatch(/related/i);
    expect(recorded.message).not.toMatch(/related/i);
    expect(JSON.stringify(recorded)).not.toMatch(/related/i);
  });

  it('a refused change says why without calling the decision related', async () => {
    const made = (await recordDecision(secret, context)).record;
    access.rules = { 'issue/SEC-9': 403 };

    const refused = await supersedeDecision(
      { decisionId: made.decisionId, reason: 'Replace', newTitle: 'New', newDecision: 'New decision', newRationale: 'Because' },
      context,
    );

    expect(refused.error).toBe("You can't access this decision's source, so it can't be changed from here.");
    access.rules = { 'issue/SEC-9': 500 };
    const unconfirmed = await supersedeDecision(
      { decisionId: made.decisionId, reason: 'Replace', newTitle: 'New', newDecision: 'New decision', newRationale: 'Because' },
      context,
    );
    expect(unconfirmed.error).toBe("Precedent could not confirm that you can access this decision's source, so it can't be changed from here.");
    for (const text of [refused.error, unconfirmed.error]) expect(text).not.toMatch(/related/i);
  });

  it('pluralises the sentence', async () => {
    await recordDecision(secret, context);
    await recordDecision({ ...secret, title: 'Second test record' }, context);
    access.rules = { 'issue/SEC-9': 403 };
    const result = await findDecisions({ query: 'auth' }, context);
    expect(result.message).toContain("2 decisions exist that you can't access, so they weren't checked.");
  });
});