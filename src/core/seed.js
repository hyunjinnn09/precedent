/**
 * Demo data for the Decision Ledger ("Load demo data", requirement R8).
 *
 * Ten realistic engineering decisions for a made-up product team, so a person
 * installing Precedent on an empty site can see it working within a minute.
 *
 * - Every decision is flagged `isDemo`, and every source has the type `demo`
 *   (a plain label with no link, because there is no real page behind it).
 * - Each has a FIXED id, so loading the demo data twice never duplicates it.
 *   Removing it deletes exactly the records flagged `isDemo` (see ledger.js).
 * - Two decisions are superseded, each linked to its replacement, so the
 *   ledger shows a decision history.
 * - `d_demo_auth_keep` is written so that a Jira issue titled
 *   "Migrate auth to a new provider" is a STRONG match (R8.3). A test checks it.
 *
 * Dates are fixed so the demo looks the same every time it is loaded.
 */

/** The scripted demo issue title from the judge instructions (R8.3). */
export const DEMO_ISSUE_TITLE = 'Migrate auth to a new provider';

/** A demo source: a label only, no link. */
const demoSource = (id, title) => ({ type: 'demo', id, title });

/**
 * @type {ReadonlyArray<{ id: string, input: object }>}
 * `input` takes the same fields as repo.createDecision, plus status,
 * supersededBy and supersedeReason for superseded decisions.
 */
export const DEMO_DECISIONS = Object.freeze([
  {
    id: 'd_demo_auth_keep',
    input: {
      title: 'Keep our current SSO auth provider',
      decision:
        'We will not migrate authentication to a new identity provider in 2026. All products keep using the existing SSO provider.',
      rationale:
        'A migration forces every customer to re-link their accounts, and the security review found no gap that a new provider would close.',
      alternatives: [
        { option: 'Migrate auth to Auth0', reason: 'High cost and a large customer re-link effort' },
        { option: 'Build authentication in-house', reason: 'Security risk and ongoing maintenance' },
      ],
      tags: ['auth', 'sso', 'identity provider'],
      projectKey: 'PLAT',
      decidedAt: '2026-03-12T09:00:00.000Z',
      sources: [demoSource('demo-auth-rfc', 'Auth provider RFC (demo)')],
      isDemo: true,
    },
  },
  {
    id: 'd_demo_auth_pilot',
    input: {
      title: 'Pilot Auth0 for the partner portal login',
      decision: 'Run a three-month pilot that moves partner portal login to Auth0.',
      rationale: 'Auth0 offers hosted MFA and could replace our SSO provider if the pilot goes well.',
      alternatives: [{ option: 'Stay on the current SSO provider', reason: 'No hosted MFA' }],
      tags: ['auth', 'auth0', 'partner portal'],
      projectKey: 'PLAT',
      decidedAt: '2025-10-20T09:00:00.000Z',
      sources: [demoSource('demo-auth0-pilot', 'Auth0 pilot plan (demo)')],
      status: 'superseded',
      supersededBy: 'd_demo_auth_keep',
      supersedeReason: 'The pilot showed the account re-link effort was too high to roll out.',
      isDemo: true,
    },
  },
  {
    id: 'd_demo_database',
    input: {
      title: 'PostgreSQL is the default database for new services',
      decision:
        'New backend services store their data in PostgreSQL. Using another database needs sign-off from architecture review.',
      rationale: 'One database engine keeps backups, monitoring and on-call knowledge in one place.',
      alternatives: [
        { option: 'MongoDB', reason: 'Weaker transactions and a second backup tool to run' },
        { option: 'DynamoDB', reason: 'Vendor lock-in' },
      ],
      tags: ['database', 'postgres', 'postgresql'],
      projectKey: 'PLAT',
      decidedAt: '2026-02-12T09:00:00.000Z',
      sources: [demoSource('demo-data-standard', 'Data store standard (demo)')],
      isDemo: true,
    },
  },
  {
    id: 'd_demo_events',
    input: {
      title: 'Use Kafka for events between services',
      decision: 'Services publish domain events to Kafka topics. We do not add new point-to-point queues.',
      rationale: 'Kafka gives replay and ordering per key, which the billing and audit teams rely on.',
      alternatives: [
        { option: 'RabbitMQ', reason: 'No replay of past events' },
        { option: 'Amazon SQS', reason: 'No ordering across consumers' },
      ],
      tags: ['kafka', 'events', 'messaging'],
      projectKey: 'PLAT',
      decidedAt: '2026-03-03T09:00:00.000Z',
      sources: [demoSource('demo-eventing-adr', 'Eventing ADR (demo)')],
      isDemo: true,
    },
  },
  {
    id: 'd_demo_api_style',
    input: {
      title: 'Public APIs are REST with OpenAPI, not GraphQL',
      decision: 'Every public API is a versioned REST API described by an OpenAPI document.',
      rationale: 'Partners asked for REST, and the OpenAPI document drives our SDK generation and documentation.',
      alternatives: [{ option: 'GraphQL gateway', reason: 'Partners lack GraphQL tooling and rate limiting is harder' }],
      tags: ['api', 'rest', 'openapi', 'graphql'],
      projectKey: 'PLAT',
      decidedAt: '2026-06-18T09:00:00.000Z',
      sources: [demoSource('demo-api-style', 'Public API style guide (demo)')],
      isDemo: true,
    },
  },
  {
    id: 'd_demo_frontend',
    input: {
      title: 'Build web UI with React and TypeScript',
      decision: 'All new web UI is written in React and TypeScript, using the shared component library.',
      rationale: 'One framework lets engineers move between teams and keeps the design system in a single codebase.',
      alternatives: [
        { option: 'Vue', reason: 'Would split the component library' },
        { option: 'Angular', reason: 'Heavier, and few internal experts' },
      ],
      tags: ['frontend', 'react', 'typescript'],
      projectKey: 'WEB',
      decidedAt: '2026-01-20T09:00:00.000Z',
      sources: [demoSource('demo-frontend-stack', 'Frontend stack decision (demo)')],
      isDemo: true,
    },
  },
  {
    id: 'd_demo_release',
    input: {
      title: 'Production releases on Tuesdays and Thursdays',
      decision: 'Production deploys go out on a release train every Tuesday and Thursday. Hotfixes are the only exception.',
      rationale: 'Support staffing is highest on those days, and customers asked for predictable change windows.',
      alternatives: [{ option: 'Continuous deployment', reason: 'Support cannot cover unpredictable changes' }],
      tags: ['release', 'deployment'],
      projectKey: 'OPS',
      decidedAt: '2026-04-01T09:00:00.000Z',
      sources: [demoSource('demo-release-policy', 'Release policy (demo)')],
      isDemo: true,
    },
  },
  {
    id: 'd_demo_cache_memcached',
    input: {
      title: 'Use Memcached for caching',
      decision: 'Application caches run on Memcached.',
      rationale: 'It is simple and fast for the read-heavy catalogue pages.',
      alternatives: [{ option: 'Redis', reason: 'More to operate for a plain cache' }],
      tags: ['cache', 'memcached'],
      projectKey: 'WEB',
      decidedAt: '2025-09-01T09:00:00.000Z',
      sources: [demoSource('demo-caching-notes', 'Caching notes (demo)')],
      status: 'superseded',
      supersededBy: 'd_demo_cache_redis',
      supersedeReason: 'We needed persistence for user sessions, which Memcached cannot give us.',
      isDemo: true,
    },
  },
  {
    id: 'd_demo_cache_redis',
    input: {
      title: 'Use Redis for caching and user sessions',
      decision: 'Application caches and user sessions run on Redis.',
      rationale: 'Redis persistence lets sessions survive restarts, which Memcached could not.',
      alternatives: [{ option: 'Keep Memcached', reason: 'No persistence' }],
      tags: ['cache', 'redis', 'sessions'],
      projectKey: 'WEB',
      decidedAt: '2026-03-30T09:00:00.000Z',
      sources: [demoSource('demo-session-storage', 'Session storage (demo)')],
      isDemo: true,
    },
  },
  {
    id: 'd_demo_feature_flags',
    input: {
      title: 'Use LaunchDarkly for feature flags',
      decision: 'Feature flags are managed in LaunchDarkly. Teams do not build their own flag systems.',
      rationale: 'It gives audit history and percentage rollouts out of the box, and two home-grown systems were already abandoned.',
      alternatives: [{ option: 'Home-grown feature flag service', reason: 'High maintenance cost' }],
      tags: ['feature flags', 'launchdarkly'],
      projectKey: 'WEB',
      decidedAt: '2026-07-07T09:00:00.000Z',
      sources: [demoSource('demo-flag-tooling', 'Feature flag tooling (demo)')],
      isDemo: true,
    },
  },
]);

/** The ids of every demo decision, for removing them without a list read. */
export const DEMO_IDS = Object.freeze(DEMO_DECISIONS.map((seed) => seed.id));

/** The same ids as a Set, for quick "is this a seeded decision?" checks. */
export const DEMO_ID_SET = new Set(DEMO_IDS);
