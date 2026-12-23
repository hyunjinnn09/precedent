/**
 * "Sync to Teamwork Graph": the button on the Decision Ledger.
 *
 * What it does for everyone:
 *   1. With no connection, says where an organization admin creates one.
 *   2. Otherwise sends every decision that may be sent (see graphSync.js: demo
 *      decisions and decisions with no real source) and reports COUNTS: how many
 *      were sent, accepted and rejected, and how many were not sent on purpose.
 *   3. Retries deletes that failed earlier and removes old test documents left by
 *      an earlier version, and says how many.
 *
 * It sends NOTHING else. No test documents, no Jira search.
 *
 * DEVELOPMENT ONLY: when graphSync.diagnosticsAllowed() is true (the DEVELOPMENT
 * environment with PRECEDENT_GRAPH_DIAGNOSTICS=true), a diagnostics section is
 * added: index status of up to three decisions and the association probes (which
 * are deleted again). On a production install that function is always false, so
 * this section can never run there.
 */

import { decisions as defaultDecisions } from './decisions.js';
import { graphSync as defaultGraphSync } from './graphSync.js';
import { findAnyIssueKey } from './jiraIssues.js';

/** Where an organization admin creates the connection (shown when none exists). */
export const HOW_TO_CONNECT =
  'Not connected yet. An organization admin creates the connection: Atlassian Administration > Apps > Sites > your site > Connected apps > Precedent > View app details > Connections > Teamwork Graph connectors > Connect.';

/**
 * @param {object} [deps]
 * @param {typeof defaultDecisions} [deps.decisions] - Needs listForGraph().
 * @param {typeof defaultGraphSync} [deps.graphSync]
 * @param {() => Promise<string>} [deps.findIssueKey] - Any issue the person can open (diagnostics only).
 */
export function createGraphSpike({ decisions = defaultDecisions, graphSync = defaultGraphSync, findIssueKey = findAnyIssueKey } = {}) {
  /** The lines of the development-only diagnostics. */
  async function diagnosticsLines(list) {
    let issueKey = '';
    try {
      issueKey = await findIssueKey();
    } catch {
      issueKey = '';
    }
    const diagnosis = await graphSync.diagnose({ issueKey, decisions: list });
    const lines = ['Diagnostics (development only):'];
    if (diagnosis.status === 'disabled') return [];
    if (!issueKey) lines.push('No Jira issue was found for the association probes, so they were skipped.');
    for (const probe of diagnosis.probes) {
      lines.push(`Probe ${probe.id.replace('precedent-probe-', '')}: ${probe.accepted ? 'ACCEPTED' : `REJECTED. ${probe.error}`} [sends associations: ${probe.sends.associations}]`);
    }
    for (const entry of diagnosis.index) {
      const when = [entry.checkedAt ? `checked at ${entry.checkedAt}` : '', entry.lastIndexedModifiedDate ? `indexed copy modified ${entry.lastIndexedModifiedDate}` : ''].filter(Boolean).join('; ');
      lines.push(`Index status of a decision: ${entry.status}${when ? ` (${when})` : ''}${entry.message ? ` ${entry.message}` : ''}`);
    }
    if (diagnosis.read) {
      lines.push(`Stored associations of ${diagnosis.read.id}: ${diagnosis.read.success ? diagnosis.read.storedAssociations : `read failed (${diagnosis.read.error})`}`);
    }
    if (diagnosis.probes.length > 0) lines.push(`Removed ${diagnosis.probesRemoved} of ${diagnosis.probes.filter((probe) => probe.accepted).length} probe document(s) again.`);
    if (diagnosis.status !== 'ok') lines.push(`Diagnostics: ${diagnosis.status}.`);
    return lines;
  }

  /**
   * @returns {Promise<{ appearance: 'success'|'warning'|'error'|'information', lines: string[] }>}
   */
  async function run() {
    try {
      const connection = await graphSync.getConnection();
      if (!connection) return { appearance: 'warning', lines: [HOW_TO_CONNECT] };

      const list = await decisions.listForGraph();
      const sync = await graphSync.sync(list);

      const lines = [];
      const skipped = sync.skipped > 0 ? ` ${sync.skipped} decision(s) with a real source were not sent, on purpose.` : '';
      lines.push(`Sync: ${sync.status}. Sent ${sync.sent}, accepted ${sync.accepted}, rejected ${sync.rejected}.${skipped}${sync.firstError ? ` First problem: ${sync.firstError}` : ''}`);
      if (sync.probesRemoved > 0) lines.push(`Removed ${sync.probesRemoved} old test document(s) from the graph.`);
      if (sync.deletesRetried > 0) lines.push(`Deleted ${sync.deletesRetried} document(s) from the graph whose delete had failed earlier.`);
      if (sync.deletesPending > 0) lines.push(`${sync.deletesPending} document(s) still could not be deleted from the graph. They will be tried again at the next sync.`);

      // Development only. graphSync.diagnosticsAllowed() is false on production, always.
      if (graphSync.diagnosticsAllowed?.()) lines.push(...(await diagnosticsLines(list)));

      const good = sync.status === 'ok' || sync.status === 'nothing';
      return { appearance: good ? 'success' : 'warning', lines };
    } catch {
      // Best effort all the way: even this button never throws.
      return { appearance: 'error', lines: ['The Teamwork Graph check could not run. Nothing else was affected.'] };
    }
  }

  return { run };
}

/** The button's logic bound to real services. */
export const graphSpike = createGraphSpike();
