/**
 * Container for the Decision Ledger page: loads the data, keeps the page state
 * (filters, tab, open decision, dialogs) and runs the actions through the
 * resolver (src/resolvers/ledger.js, via `invoke`).
 *
 * After an action the page is updated from what the server sent back (the
 * records it created, changed or removed) instead of loading the whole list
 * again. A list read right after a write can miss the new record, because
 * storage lists are eventually consistent. "Refresh" loads the list again on
 * purpose.
 *
 * Resolver functions never throw: a problem comes back as `{ error }`, which
 * is shown as it is. A failed network call shows a generic message.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import {
  mergeDecisions,
  removeAlertsForDecisions,
  removeDecisions,
} from '../../core/ledgerModel.js';
import { LedgerPage } from './LedgerPage.jsx';

/** Shown when the call itself fails (network problem, Forge outage). */
const UNREACHABLE = 'Precedent could not reach its backend. Check your connection and try again.';

export function LedgerApp() {
  const [state, setState] = useState({ status: 'loading', data: null, error: '' });
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(null);
  const [filters, setFilters] = useState({ query: '', status: 'all' });
  const [resetKey, setResetKey] = useState(0);
  const [tab, setTab] = useState(0);
  const [selectedId, setSelectedId] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');

  /** Loads the whole ledger. */
  const load = useCallback(async () => {
    try {
      const result = await invoke('getLedger');
      if (result?.error) setState({ status: 'error', data: null, error: result.error });
      else setState({ status: 'ready', data: { decisions: result.decisions, alerts: result.alerts }, error: '' });
    } catch {
      setState({ status: 'error', data: null, error: UNREACHABLE });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /** Changes the loaded data in memory (see the note at the top). */
  const updateData = (change) =>
    setState((current) => (current.data ? { ...current, data: change(current.data) } : current));

  const retry = () => {
    setState({ status: 'loading', data: null, error: '' });
    load();
  };

  const refresh = async () => {
    setNotice(null);
    setBusy('refresh');
    await load();
    setBusy(null);
  };

  // ---------------------------------------------------------------- demo data

  /** Sends what may be sent to Teamwork Graph and shows the counts. */
  const syncGraph = async () => {
    setBusy('sync-graph');
    setNotice(null);
    try {
      const result = await invoke('syncGraph');
      if (result?.error) setNotice({ appearance: 'error', text: result.error });
      else setNotice({ appearance: result.appearance, text: result.lines[0], lines: result.lines });
    } catch {
      setNotice({ appearance: 'error', text: UNREACHABLE });
    } finally {
      setBusy(null);
    }
  };
  const loadDemo = async () => {
    setBusy('load-demo');
    setNotice(null);
    try {
      const result = await invoke('loadDemoData');
      if (result?.error) {
        setNotice({ appearance: 'error', text: result.error });
      } else {
        updateData((data) => ({ ...data, decisions: mergeDecisions(data.decisions, result.decisions) }));
        setNotice({ appearance: 'success', text: result.message });
      }
    } catch {
      setNotice({ appearance: 'error', text: UNREACHABLE });
    } finally {
      setBusy(null);
    }
  };

  const confirmRemoveDemo = async () => {
    setDialogBusy(true);
    setDialogError('');
    try {
      const result = await invoke('removeDemoData');
      if (result?.error) {
        setDialogError(result.error);
        return;
      }
      updateData((data) => ({
        ...data,
        decisions: removeDecisions(data.decisions, result.removedIds),
        alerts: removeAlertsForDecisions(data.alerts, result.removedIds),
      }));
      if (selectedId && result.removedIds.includes(selectedId)) setSelectedId(null);
      setDialog(null);
      setNotice({ appearance: 'success', text: result.message });
    } catch {
      setDialogError(UNREACHABLE);
    } finally {
      setDialogBusy(false);
    }
  };

  // ------------------------------------------------------- one decision

  const confirmDelete = async () => {
    setDialogBusy(true);
    setDialogError('');
    try {
      const result = await invoke('deleteDecision', { decisionId: dialog.id });
      if (result?.error) {
        setDialogError(result.error);
        return;
      }
      updateData((data) => ({
        ...data,
        decisions: removeDecisions(data.decisions, [result.deletedId]),
        alerts: removeAlertsForDecisions(data.alerts, [result.deletedId]),
      }));
      setSelectedId(null);
      setDialog(null);
      setNotice({ appearance: 'success', text: result.message });
    } catch {
      setDialogError(UNREACHABLE);
    } finally {
      setDialogBusy(false);
    }
  };

  /** Keeps the form open and shows the message when the server refuses. */
  const submitSupersede = async (values) => {
    setDialogError('');
    try {
      const result = await invoke('supersedeFromLedger', {
        decisionId: dialog.id,
        title: values.title,
        decision: values.decision,
        rationale: values.rationale,
        reason: values.reason,
      });
      if (result?.error) {
        setDialogError(result.error);
        return;
      }
      updateData((data) => ({ ...data, decisions: mergeDecisions(data.decisions, [result.oldRow, result.newRow]) }));
      setDialog(null);
      setNotice({ appearance: 'success', text: result.message });
    } catch {
      setDialogError(UNREACHABLE);
    }
  };

  // ---------------------------------------------------------------- navigation

  // A notice describes the result of an action in the view it happened in. It
  // is shown once, there, and cleared as soon as the person leaves that view
  // (opening a decision, going back, switching tab) so it never follows them.
  const open = (decisionId) => {
    setNotice(null);
    setSelectedId(decisionId);
  };

  const back = () => {
    setNotice(null);
    setSelectedId(null);
  };

  const changeTab = (index) => {
    setNotice(null);
    setTab(index);
  };

  const askDialog = (type, id) => {
    setDialogError('');
    setNotice(null);
    setDialog({ type, id });
  };

  const clearFilters = () => {
    setFilters({ query: '', status: 'all' });
    setResetKey((key) => key + 1); // makes the inputs start empty again
  };

  return (
    <LedgerPage
      status={state.status}
      data={state.data}
      error={state.error}
      notice={notice}
      busy={busy}
      filters={filters}
      resetKey={resetKey}
      tab={tab}
      selectedId={selectedId}
      dialog={dialog}
      dialogBusy={dialogBusy}
      dialogError={dialogError}
      onRetry={retry}
      onRefresh={refresh}
      onLoadDemo={loadDemo}
      onSyncGraph={syncGraph}
      onAskRemoveDemo={() => askDialog('removeDemo')}
      onTab={changeTab}
      onQuery={(query) => setFilters((current) => ({ ...current, query }))}
      onStatus={(status) => setFilters((current) => ({ ...current, status }))}
      onClearFilters={clearFilters}
      onOpen={open}
      onBack={back}
      onAskDelete={(row) => askDialog('delete', row.decisionId)}
      onAskSupersede={(row) => askDialog('supersede', row.decisionId)}
      onCloseDialog={() => setDialog(null)}
      onConfirmRemoveDemo={confirmRemoveDemo}
      onConfirmDelete={confirmDelete}
      onSubmitSupersede={submitSupersede}
    />
  );
}
