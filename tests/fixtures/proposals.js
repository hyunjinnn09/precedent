/**
 * Fixture proposals for the overlap engine tests.
 *
 * Each entry states what a person would expect:
 * - `expect`: the verdict the engine must return.
 * - `top`: the decision that must rank first (when the verdict is not none).
 * - `projectKey` (optional): the caller's project, which boosts its decisions.
 *
 * Near-miss cases share a few words with a decision but are not about the
 * same thing. They guard against thresholds set so low that every new Jira
 * issue gets an automatic comment. The final scores for every case are listed
 * in the tuning notes in src/core/config.js.
 */

export const PROPOSALS = [
  {
    name: 'scripted demo: auth provider migration',
    text: 'Migrate auth to a new provider',
    expect: 'likely',
    top: 'd_auth',
  },
  {
    name: 'auth migration as a Jira issue with description',
    text:
      'Move SSO login to Auth0. Customers complain about the login page. We want to migrate authentication to a new identity provider with better MFA support before Q3.',
    expect: 'likely',
    top: 'd_auth',
  },
  {
    name: 'database switch',
    text: 'Use MongoDB instead of PostgreSQL for the new orders service database',
    expect: 'likely',
    top: 'd_db',
  },
  {
    name: 'messaging switch',
    text: 'Replace Kafka with RabbitMQ for service events',
    expect: 'likely',
    top: 'd_queue',
  },
  {
    name: 'GraphQL for public API',
    text: 'Add a GraphQL endpoint to the public API for partners',
    expect: 'likely',
    top: 'd_api',
  },
  {
    name: 'superseded topic: only the active replacement counts',
    text: 'Move user sessions back to Memcached',
    expect: 'likely',
    top: 'd_cache_redis',
  },
  {
    name: 'weak overlap lifted by the project boost',
    text: 'Rewrite the checkout frontend in Vue',
    projectKey: 'WEB',
    expect: 'possible',
    top: 'd_frontend',
  },
  {
    name: 'known miss: weak overlap without project context',
    text: 'Rewrite the checkout frontend in Vue',
    expect: 'none',
  },
  {
    name: 'near miss: different kind of provider',
    text: 'Onboard a new payment provider for invoices',
    expect: 'none',
  },
  {
    name: 'near miss: database operations, not database choice',
    text: 'Database backup job failed last night',
    expect: 'none',
  },
  {
    name: 'near miss: release notes, not release schedule',
    text: 'Release notes for the mobile app are missing',
    expect: 'none',
  },
  {
    name: 'near miss: onboarding docs',
    text: 'Update the README with onboarding steps for new hires',
    expect: 'none',
  },
  {
    name: 'near miss: shared generic words',
    text: 'Fix the typo in the customer support page footer',
    expect: 'none',
  },
  {
    name: 'near miss: no shared words',
    text: 'Add an index to the invoices table to speed up the monthly report',
    expect: 'none',
  },
  {
    name: 'empty proposal',
    text: '   ',
    expect: 'none',
  },
];
