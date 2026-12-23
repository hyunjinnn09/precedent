/**
 * Tuning values for the overlap engine (src/core/engine.js).
 *
 * The engine is a lexical matcher: it compares words, not meaning. These
 * numbers decide how many shared words it takes before Precedent says a
 * proposal "possibly" or "likely" overlaps an earlier decision.
 *
 * The thresholds were tuned against the fixtures in tests/fixtures/ (see
 * tests/engine.test.js and the tuning notes at the bottom of this file).
 * If you change any value here, run `npm test` and re-check those notes.
 */

/**
 * How much each part of a decision counts. A word in the title or tags is a
 * strong signal of what the decision is about; a word buried in the rationale
 * is a weak one. Alternatives use the option text only (not the reason).
 */
export const FIELD_WEIGHTS = Object.freeze({
  title: 3,
  tags: 3,
  decision: 2,
  rationale: 1,
  alternatives: 1,
});

/**
 * Extra weight for two-word phrases ("auth provider") relative to single
 * words, so a shared phrase counts for more than the same two words apart.
 */
export const BIGRAM_WEIGHT = 0.5;

/** Added to the score when the decision belongs to the caller's project. */
export const PROJECT_BOOST = 0.05;

/** Best active score at or above this gives the verdict `possible`. */
export const POSSIBLE = 0.22;

/** Best active score at or above this gives the verdict `likely`. */
export const LIKELY = 0.3;

/**
 * Lowest score a decision needs to be returned by find-decisions at all
 * (requirement R2.4). Below this the overlap is noise.
 */
export const MIN_SCORE = 0.12;

/**
 * Score bands for the per-match `confidence` label:
 *   score >= HIGH_CONFIDENCE  -> 'high'
 *   score >= LIKELY           -> 'medium'
 *   otherwise                 -> 'low'
 */
export const HIGH_CONFIDENCE = 0.5;

/** Default and maximum number of matches returned (requirement R2.1). */
export const MAX_RESULTS = 5;

/** Number of matched terms reported per match, strongest first. */
export const MAX_MATCHED_TERMS = 6;

/**
 * Visibility filter (requirement R11.1, design section 8).
 *
 * MAX_SOURCE_CHECKS is the most DISTINCT sources (a Confluence page or a Jira
 * issue) that one request may check against Atlassian. The same source used
 * by ten decisions counts once. Decisions whose sources are over the limit
 * are shown as restricted ("could not be confirmed"), never skipped and never
 * shown unchecked. Demo sources need no check and do not count.
 *
 * SOURCE_CHECK_CONCURRENCY is how many of those checks run at the same time.
 * It is kept low on purpose: Atlassian rate-limits product API calls, and a
 * burst of calls is the quickest way to trigger a 429 (which fails closed).
 */
export const MAX_SOURCE_CHECKS = 25;
export const SOURCE_CHECK_CONCURRENCY = 5;

/*
 * Tuning notes (Task 2, December 2026)
 * ------------------------------------
 * Design starting values: POSSIBLE 0.25, LIKELY 0.45, bigram weight not set.
 * Measured against the 13 fixture decisions in tests/fixtures/decisions.js:
 *
 * BIGRAM_WEIGHT: 1.5 made every score too low (bigrams that match only on
 * one side inflate the vector length), so the scripted demo scored 0.30.
 * 0.5 keeps phrases as a bonus without that penalty; the demo scores 0.548.
 *
 * Top active score per fixture proposal with the final values:
 *   0.548  Migrate auth to a new provider                (likely, d_auth)
 *   0.530  Replace Kafka with RabbitMQ ...               (likely, d_queue)
 *   0.488  Use MongoDB instead of PostgreSQL ...         (likely, d_db)
 *   0.394  Move user sessions back to Memcached          (likely, d_cache_redis)
 *   0.377  Add a GraphQL endpoint to the public API ...  (likely, d_api)
 *   0.352  Move SSO login to Auth0 ... (long issue text) (likely, d_auth)
 *   0.234  Rewrite the checkout frontend in Vue, WEB     (possible, d_frontend)
 *   0.208  Onboard a new payment provider for invoices   (none; near miss)
 *   0.200  Database backup job failed last night         (none; near miss)
 *   0.197  Release notes for the mobile app are missing  (none; near miss)
 *   0.184  Rewrite the checkout frontend in Vue          (none; known miss)
 *   < 0.05 README onboarding, support page typo, ...     (none)
 *
 * LIKELY 0.30 sits 0.05 below the weakest true overlap (0.352).
 * POSSIBLE 0.22 sits just above the strongest near miss (0.208). That margin
 * is thin on purpose: a lower value made the issue-created trigger comment on
 * unrelated tickets that share one word such as "provider" or "database".
 * Known miss: a proposal that shares only one or two words with a decision
 * (the Vue case) is not flagged unless the project boost lifts it. The Rovo
 * agent still sees it through find-decisions, which uses MIN_SCORE.
 */
