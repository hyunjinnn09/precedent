/**
 * Tests for the demo data (src/core/seed.js): its shape, that it passes the
 * same validation as real decisions, and that the scripted demo issue matches
 * it strongly (requirement R8.3). Run with: npm test
 */

import { describe, expect, it } from 'vitest';
import { checkConflict } from '../src/core/engine.js';
import { createRepo } from '../src/core/repo.js';
import { DEMO_DECISIONS, DEMO_IDS, DEMO_ISSUE_TITLE } from '../src/core/seed.js';
import { strengthOfVerdict } from '../src/core/vocabulary.js';
import { createFakeKvs } from './helpers/fakeKvs.js';

describe('demo data shape (R8.1)', () => {
  it('has between 8 and 10 decisions with unique, valid ids', () => {
    expect(DEMO_DECISIONS.length).toBeGreaterThanOrEqual(8);
    expect(DEMO_DECISIONS.length).toBeLessThanOrEqual(10);
    expect(new Set(DEMO_IDS).size).toBe(DEMO_IDS.length);
    for (const id of DEMO_IDS) expect(id).toMatch(/^d_demo_[a-z_]+$/);
  });

  it('flags every decision as demo, with sources of type "demo" only', () => {
    for (const { input } of DEMO_DECISIONS) {
      expect(input.isDemo).toBe(true);
      expect(input.sources.length).toBeGreaterThan(0);
      for (const source of input.sources) expect(source.type).toBe('demo');
    }
  });

  it('has at least two superseded decisions, each linked to a replacement that is in the set', () => {
    const superseded = DEMO_DECISIONS.filter(({ input }) => input.status === 'superseded');
    expect(superseded.length).toBeGreaterThanOrEqual(2);
    for (const { id, input } of superseded) {
      expect(DEMO_IDS).toContain(input.supersededBy);
      expect(input.supersededBy).not.toBe(id);
      expect(input.supersedeReason).toBeTruthy();
      const replacement = DEMO_DECISIONS.find((seed) => seed.id === input.supersededBy);
      expect(replacement.input.status ?? 'active').toBe('active');
    }
  });

  it('includes at least one decision about authentication or SSO', () => {
    const text = DEMO_DECISIONS.map(({ input }) => `${input.title} ${input.tags.join(' ')}`.toLowerCase()).join('\n');
    expect(text).toMatch(/auth/);
    expect(text).toMatch(/sso/);
  });

  it('passes the same validation as a real decision, and keeps its history fields', async () => {
    const repo = createRepo({ store: createFakeKvs() });
    for (const { id, input } of DEMO_DECISIONS) {
      const { decision, created } = await repo.createDecisionWithId(id, input, { ownerAccountId: 'loader-1' });
      expect(created).toBe(true);
      expect(decision).toMatchObject({ id, title: input.title, isDemo: true, ownerAccountId: 'loader-1' });
      expect(decision.status).toBe(input.status ?? 'active');
      expect(decision.supersededBy).toBe(input.supersededBy ?? '');
      expect(decision.decidedAt).toBe(input.decidedAt);
    }
  });

  it('uses realistic content: a rationale and at least one rejected option on every decision', () => {
    for (const { input } of DEMO_DECISIONS) {
      expect(input.rationale.length).toBeGreaterThan(30);
      expect(input.alternatives.length).toBeGreaterThan(0);
    }
  });
});

describe('the scripted demo issue (R8.3)', () => {
  /** The demo decisions as the engine sees them: stored shape, with ids. */
  const decisions = DEMO_DECISIONS.map(({ id, input }) => ({
    id,
    status: 'active',
    supersededBy: '',
    alternatives: [],
    tags: [],
    sources: [],
    ...input,
  }));

  it('matches the SSO decision STRONGLY, and it is the top match', () => {
    const { verdict, matches } = checkConflict(DEMO_ISSUE_TITLE, decisions);
    expect(DEMO_ISSUE_TITLE).toBe('Migrate auth to a new provider');
    expect(verdict).toBe('likely');
    expect(strengthOfVerdict(verdict)).toBe('strong');
    expect(matches[0].decisionId).toBe('d_demo_auth_keep');
  });

  it('does not offer the superseded pilot as a match', () => {
    const { matches } = checkConflict(DEMO_ISSUE_TITLE, decisions);
    expect(matches.map((m) => m.decisionId)).not.toContain('d_demo_auth_pilot');
  });

  it('stays quiet for an unrelated issue', () => {
    expect(checkConflict('Update the README with onboarding steps for new hires', decisions).verdict).toBe('none');
  });
});
