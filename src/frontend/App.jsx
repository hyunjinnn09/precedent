/**
 * Container for the Precedent issue panel: loads data from the resolver,
 * runs the Reaffirm and Supersede actions, and hands everything to the
 * presentational PrecedentPanel.
 *
 * `invoke` (from @forge/bridge) calls the functions defined in
 * src/resolvers/index.js. Those never throw: a problem comes back as
 * `{ error: "message" }`, which is shown to the person as it is.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import { useProductContext } from '@forge/react';
import { PrecedentPanel } from './PrecedentPanel.jsx';

/** Shown when the call itself fails (network problem, Forge outage). */
const UNREACHABLE = 'Precedent could not reach its backend. Check your connection and try again.';

export function App() {
  const context = useProductContext();
  // `context` is undefined while Forge is still loading it.
  const contextLoaded = context !== undefined;
  const issueKey = context?.extension?.issue?.key;

  const [state, setState] = useState({ status: 'loading', data: null, error: '' });
  const [notice, setNotice] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [superseding, setSuperseding] = useState(null);
  const [formError, setFormError] = useState('');

  /** Loads the insights. Keeps showing the current cards while it refreshes. */
  const load = useCallback(async (key) => {
    try {
      const result = await invoke('getIssueInsights', { issueKey: key });
      if (result?.error) setState({ status: 'error', data: null, error: result.error });
      else setState({ status: 'ready', data: result, error: '' });
    } catch {
      setState({ status: 'error', data: null, error: UNREACHABLE });
    }
  }, []);

  useEffect(() => {
    if (issueKey) load(issueKey);
  }, [issueKey, load]);

  const retry = () => {
    setState({ status: 'loading', data: null, error: '' });
    load(issueKey);
  };

  const reaffirm = async (card) => {
    setBusyId(card.decisionId);
    setNotice(null);
    try {
      const result = await invoke('reaffirmAlert', { issueKey, decisionId: card.decisionId });
      setNotice(result?.error ? { appearance: 'error', text: result.error } : { appearance: 'success', text: result.message });
      await load(issueKey); // show the new state either way (the alert may have changed)
    } catch {
      setNotice({ appearance: 'error', text: UNREACHABLE });
    } finally {
      setBusyId(null);
    }
  };

  const openSupersede = (card) => {
    setFormError('');
    setNotice(null);
    setSuperseding(card);
  };

  const closeSupersede = () => setSuperseding(null);

  /** Keeps the modal open and shows the message when the server refuses. */
  const submitSupersede = async (values) => {
    setFormError('');
    try {
      const result = await invoke('supersedeFromIssue', {
        issueKey,
        decisionId: superseding.decisionId,
        title: values.title,
        decision: values.decision,
        rationale: values.rationale,
        reason: values.reason,
      });
      if (result?.error) {
        setFormError(result.error);
        return;
      }
      setSuperseding(null);
      setNotice({ appearance: 'success', text: result.message });
      await load(issueKey);
    } catch {
      setFormError(UNREACHABLE);
    }
  };

  // Not on an issue (should not happen for this module, but be clear if it does).
  const status =
    contextLoaded && !issueKey ? 'error' : state.status;
  const error = contextLoaded && !issueKey ? 'This panel only works on a Jira issue.' : state.error;

  return (
    <PrecedentPanel
      status={status}
      data={state.data}
      error={error}
      notice={notice}
      busyId={busyId}
      superseding={superseding}
      formError={formError}
      onRetry={retry}
      onReaffirm={reaffirm}
      onSupersede={openSupersede}
      onCloseSupersede={closeSupersede}
      onSubmitSupersede={submitSupersede}
    />
  );
}
