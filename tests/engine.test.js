/**
 * Unit tests for src/core/engine.js (design.md section 3).
 * Run with: npm test
 */

import { describe, expect, it } from 'vitest';
import {
  HIGH_CONFIDENCE,
  LIKELY,
  MAX_RESULTS,
  MIN_SCORE,
  POSSIBLE,
  PROJECT_BOOST,
} from '../src/core/config.js';
import { checkConflict, confidenceFor, findMatches, scoreDecisions, stem, tokenize } from '../src/core/engine.js';
import { DECISIONS } from './fixtures/decisions.js';
import { PROPOSALS } from './fixtures/proposals.js';

const byId = (id) => DECISIONS.find((d) => d.id === id);
const scoreFor = (text, decisionId, options) =>
  scoreDecisions(text, DECISIONS, options).find((m) => m.decisionId === decisionId)?.score ?? 0;

describe('config', () => {
  it('keeps the thresholds in a sensible order', () => {
    expect(MIN_SCORE).toBeLessThan(POSSIBLE);
    expect(POSSIBLE).toBeLessThan(LIKELY);
    expect(LIKELY).toBeLessThan(HIGH_CONFIDENCE);
  });
});

describe('fixtures', () => {
  it('has at least 10 decisions, including superseded ones, and at least 8 proposals', () => {
    expect(DECISIONS.length).toBeGreaterThanOrEqual(10);
    expect(DECISIONS.filter((d) => d.status === 'superseded').length).toBeGreaterThanOrEqual(2);
    expect(PROPOSALS.length).toBeGreaterThanOrEqual(8);
  });
});

describe('stem', () => {
  it.each([
    ['migrate', 'migrat'],
    ['migrating', 'migrat'],
    ['migrated', 'migrat'],
    ['providers', 'provider'],
    ['policies', 'policy'],
    ['caches', 'cach'],
    ['caching', 'cach'],
    ['running', 'run'],
    ['classes', 'class'],
    ['status', 'status'],
    ['redis', 'redis'],
    ['oauth2', 'oauth2'],
    ['api', 'api'],
  ])('%s -> %s', (word, expected) => {
    expect(stem(word)).toBe(expected);
  });
});

describe('tokenize', () => {
  it('lowercases, drops stopwords, single letters and bare numbers', () => {
    expect(tokenize('Do NOT adopt Provider X for auth in 2026').map((w) => w.surface)).toEqual([
      'adopt',
      'provider',
      'auth',
    ]);
  });

  it('strips HTML, markdown, URLs and accents', () => {
    const words = tokenize('<p>**Décision**: see https://example.test/wiki/1 and `Kafka` topics</p>');
    expect(words.map((w) => w.surface)).toEqual(['decision', 'see', 'kafka', 'topics']);
    expect(words.map((w) => w.stem)).toEqual(['decision', 'see', 'kafka', 'topic']);
  });

  it('returns nothing for empty or non-string input', () => {
    expect(tokenize('')).toEqual([]);
    expect(tokenize('   ')).toEqual([]);
    expect(tokenize(undefined)).toEqual([]);
    expect(tokenize(42)).toEqual([]);
  });
});

describe('checkConflict against the fixtures', () => {
  it.each(PROPOSALS.map((p) => [p.name, p]))('%s', (_name, proposal) => {
    const result = checkConflict(proposal.text, DECISIONS, { projectKey: proposal.projectKey });

    expect(result.verdict).toBe(proposal.expect);
    if (proposal.expect === 'none') {
      expect(result.matches).toEqual([]);
    } else {
      expect(result.matches[0].decisionId).toBe(proposal.top);
    }
  });

  it('flags the scripted demo issue as likely with readable matched terms (R8.3)', () => {
    const { verdict, matches } = checkConflict('Migrate auth to a new provider', DECISIONS);
    expect(verdict).toBe('likely');
    expect(matches[0]).toMatchObject({ decisionId: 'd_auth', status: 'active', confidence: 'high' });
    expect(matches[0].matchedTerms).toEqual(expect.arrayContaining(['auth', 'provider', 'migrate']));
  });

  it('never lists superseded decisions or lets them drive the verdict', () => {
    const { matches } = checkConflict('Move user sessions back to Memcached', DECISIONS);
    expect(matches.every((m) => m.status === 'active')).toBe(true);

    // With the active replacement removed, the superseded Memcached decision
    // is the only one that matches, and it must not raise a verdict.
    const withoutRedis = DECISIONS.filter((d) => d.id !== 'd_cache_redis');
    expect(scoreDecisions('Use Memcached for caching', withoutRedis)[0]).toMatchObject({
      decisionId: 'd_cache_memcached',
      status: 'superseded',
    });
    expect(checkConflict('Use Memcached for caching', withoutRedis)).toEqual({ verdict: 'none', matches: [] });
  });

  it('downgrades likely to possible when the decision has no sources and no rationale (R3.3)', () => {
    const bare = { ...byId('d_auth'), id: 'd_bare', rationale: '', sources: [] };
    const result = checkConflict('Migrate auth to a new provider', [bare, ...DECISIONS.filter((d) => d.id !== 'd_auth')]);
    expect(result.matches[0].decisionId).toBe('d_bare');
    expect(result.matches[0].score).toBeGreaterThanOrEqual(LIKELY);
    expect(result.verdict).toBe('possible');
  });

  it('returns none for an empty decision list', () => {
    expect(checkConflict('Migrate auth to a new provider', [])).toEqual({ verdict: 'none', matches: [] });
  });
});

describe('scoreDecisions', () => {
  it('adds the project boost only for decisions in the caller project', () => {
    const text = 'Rewrite the checkout frontend in Vue';
    const base = scoreFor(text, 'd_frontend');
    expect(scoreFor(text, 'd_frontend', { projectKey: 'web' }) - base).toBeCloseTo(PROJECT_BOOST, 2);
    expect(scoreFor(text, 'd_frontend', { projectKey: 'PLAT' })).toBe(base);
  });

  it('ranks the decision whose title matches above one that only mentions the word', () => {
    const [first] = scoreDecisions('caching with Redis', DECISIONS);
    expect(first.decisionId).toBe('d_cache_redis');
  });

  it('still produces scores when only one decision exists', () => {
    const [match] = scoreDecisions('Migrate auth to a new provider', [byId('d_auth')]);
    expect(match.score).toBeGreaterThanOrEqual(LIKELY);
  });

  it('skips decisions that share no terms and keeps scores between 0 and 1', () => {
    const matches = scoreDecisions('Kafka or RabbitMQ', DECISIONS);
    expect(matches.map((m) => m.decisionId)).toEqual(['d_queue']);
    for (const m of scoreDecisions('Migrate auth to a new provider', DECISIONS, { projectKey: 'PLAT' })) {
      expect(m.score).toBeGreaterThan(0);
      expect(m.score).toBeLessThanOrEqual(1);
    }
  });

  it('is deterministic and does not modify its input', () => {
    const snapshot = structuredClone(DECISIONS);
    const first = scoreDecisions('Use MongoDB for the orders service', DECISIONS);
    const second = scoreDecisions('Use MongoDB for the orders service', DECISIONS);
    expect(second).toEqual(first);
    expect(DECISIONS).toEqual(snapshot);
  });
});

describe('findMatches', () => {
  it('hides superseded decisions unless includeSuperseded is set (R2.3)', () => {
    expect(findMatches('caching', DECISIONS).map((m) => m.decisionId)).toEqual(['d_cache_redis']);

    const withHistory = findMatches('caching', DECISIONS, { includeSuperseded: true });
    expect(withHistory.map((m) => [m.decisionId, m.status])).toEqual([
      ['d_cache_memcached', 'superseded'],
      ['d_cache_redis', 'active'],
    ]);
  });

  it('returns an empty list when nothing reaches MIN_SCORE (R2.4)', () => {
    expect(findMatches('Update the README with onboarding steps for new hires', DECISIONS)).toEqual([]);
    expect(findMatches('', DECISIONS)).toEqual([]);
  });

  it('returns at most MAX_RESULTS matches, best first (R2.1)', () => {
    // A query that touches many decisions.
    const query = 'auth database kafka react api logging feature flags mobile redis release monorepo';
    const matches = findMatches(query, DECISIONS, { limit: 50 });
    expect(matches).toHaveLength(MAX_RESULTS);
    const scores = matches.map((m) => m.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(findMatches(query, DECISIONS, { limit: 2 })).toHaveLength(2);
  });

  it('boosts decisions from the given project (R2.2)', () => {
    // "react" matches the WEB frontend decision and the MOB mobile decision.
    // The boost is small on purpose: it lifts the project's decision but does
    // not override a clearly stronger match elsewhere.
    const scoreOf = (matches, id) => matches.find((m) => m.decisionId === id).score;
    const withoutProject = findMatches('react', DECISIONS);
    const withMob = findMatches('react', DECISIONS, { projectKey: 'MOB' });

    expect(scoreOf(withMob, 'd_mobile') - scoreOf(withoutProject, 'd_mobile')).toBeCloseTo(PROJECT_BOOST, 2);
    expect(scoreOf(withMob, 'd_frontend')).toBe(scoreOf(withoutProject, 'd_frontend'));
  });
});

describe('confidenceFor', () => {
  it('maps scores to low, medium and high bands', () => {
    expect(confidenceFor(POSSIBLE)).toBe('low');
    expect(confidenceFor(LIKELY)).toBe('medium');
    expect(confidenceFor(HIGH_CONFIDENCE)).toBe('high');
  });
});
