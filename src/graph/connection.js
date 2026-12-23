/**
 * The Teamwork Graph connection handler (Task 10).
 *
 * Atlassian calls this function whenever an organization admin creates, edits
 * or removes Precedent's connection under Atlassian Administration > Apps >
 * (site) > Connected apps > Precedent > Connections. It is named in
 * manifest.yml (`datasource.onConnectionChange`).
 *
 *   CREATED / UPDATED  remember the connection id, then send every decision that
 *                      may be sent (the backfill), best effort
 *   DELETED            forget the connection. Atlassian deletes the ingested
 *                      data by itself, so nothing is deleted here.
 *
 * Every SDK call needs a connection id, and this is the only place that gets
 * one. Until an admin creates a connection nothing is ever sent.
 *
 * The handler answers `{ success: true }` as long as the connection could be
 * remembered. A failed backfill is only logged: the connection is fine, and
 * "Sync to Teamwork Graph" on the Decision Ledger can repeat it.
 */

import { decisions as defaultDecisions } from '../core/decisions.js';
import { graphSync as defaultGraphSync } from '../core/graphSync.js';

/**
 * Creates the handler with its dependencies, so tests can replace them.
 *
 * @param {object} [deps]
 * @param {typeof defaultGraphSync} [deps.graphSync]
 * @param {typeof defaultDecisions} [deps.decisions] - Needs listForGraph().
 * @param {{ error: Function }} [deps.logger]
 */
export function createConnectionHandler({ graphSync = defaultGraphSync, decisions = defaultDecisions, logger = console } = {}) {
  /**
   * @param {{ action: 'CREATED'|'UPDATED'|'DELETED', name?: string, connectionId: string }} request
   * @returns {Promise<{ success: boolean, message: string }>}
   */
  return async function onConnectionChange(request) {
    try {
      const { action, name, connectionId } = request ?? {};

      if (action === 'DELETED') {
        const current = await graphSync.getConnection();
        // Only forget the connection that was removed (not a different one).
        if (!current || current.connectionId === connectionId) await graphSync.clearConnection();
        return { success: true, message: 'Connection removed.' };
      }

      if (action !== 'CREATED' && action !== 'UPDATED') {
        return { success: true, message: `Ignored an unknown connection change (${String(action)}).` };
      }
      if (typeof connectionId !== 'string' || !connectionId) {
        return { success: false, message: 'The connection has no id.' };
      }

      const saved = await graphSync.saveConnection({ connectionId, name });
      if (!saved) return { success: false, message: 'Precedent could not save the connection.' };

      // The backfill: best effort, never changes the answer.
      try {
        const list = await decisions.listForGraph();
        const report = await graphSync.sync(list, { connectionId });
        logger.log?.(`[graph] backfill after ${action}: ${report.status}, sent ${report.sent}, accepted ${report.accepted}, rejected ${report.rejected}`);
      } catch (error) {
        logger.error(`[graph] backfill failed: ${error?.name ?? 'Error'}`);
      }
      return { success: true, message: `Connection ${action === 'CREATED' ? 'created' : 'updated'}.` };
    } catch (error) {
      logger.error(`[graph] connection change failed: ${error?.name ?? 'Error'}`);
      return { success: false, message: 'Connection change failed.' };
    }
  };
}

/** The handler named in manifest.yml (function `graphConnectionChange`). */
export const onConnectionChange = createConnectionHandler();
