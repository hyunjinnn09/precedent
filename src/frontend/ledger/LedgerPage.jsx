/**
 * The Decision Ledger page as a pure view: it shows whatever state it is given
 * and reports clicks through callbacks. Loading data and calling the server
 * happen in LedgerApp.jsx, which keeps this file easy to test.
 *
 * Layout, top to bottom:
 *   - a short intro and the demo data buttons
 *   - a notice with the result of the last action
 *   - loading, error or "nothing yet" states, OR
 *   - a summary strip and two tabs (Decisions, Alerts), OR
 *   - the detail view of one decision
 *   - confirmation and form dialogs
 *
 * Only design tokens are used for colour (no fixed colours), so the page looks
 * right in both light and dark mode. No scores appear anywhere.
 */

import React from 'react';
import {
  Box,
  Button,
  ButtonGroup,
  Heading,
  Inline,
  Modal,
  ModalTransition,
  SectionMessage,
  SectionMessageAction,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  xcss,
} from '@forge/react';
import { alertsForDecision, filterDecisions, summarize } from '../../core/ledgerModel.js';
import { SupersedeForm } from '../SupersedeForm.jsx';
import { plural } from '../view.js';
import { AlertsTab } from './AlertsTab.jsx';
import { ConfirmDialog } from './ConfirmDialog.jsx';
import { DecisionDetail } from './DecisionDetail.jsx';
import { DecisionsTab } from './DecisionsTab.jsx';

/** One number in the summary strip. */
const statStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius',
  padding: 'space.200',
  minWidth: '160px',
});

/** One figure with its label. */
function Stat({ value, label }) {
  return (
    <Box xcss={statStyles}>
      <Stack space="space.050">
        <Heading size="xlarge" as="h2">
          {String(value)}
        </Heading>
        <Text color="color.text.subtle">{label}</Text>
      </Stack>
    </Box>
  );
}

/**
 * @param {object} props
 * @param {'loading'|'error'|'ready'} props.status
 * @param {{ decisions: object[], alerts: object[] }|null} props.data
 * @param {string} props.error
 * @param {{ appearance: string, text: string, lines?: string[] }|null} props.notice
 * @param {'load-demo'|null} props.busy - An action that runs without a dialog.
 * @param {{ query: string, status: string }} props.filters
 * @param {number} props.resetKey - Changes when the filters are cleared.
 * @param {number} props.tab - 0 = Decisions, 1 = Alerts.
 * @param {string|null} props.selectedId - Decision open in the detail view.
 * @param {{ type: 'removeDemo'|'delete'|'supersede', id?: string }|null} props.dialog
 * @param {boolean} props.dialogBusy
 * @param {string} props.dialogError
 */
export function LedgerPage({
  status,
  data,
  error,
  notice,
  busy,
  filters,
  resetKey,
  tab,
  selectedId,
  dialog,
  dialogBusy,
  dialogError,
  onRetry,
  onRefresh,
  onLoadDemo,
  onSyncGraph,
  onAskRemoveDemo,
  onTab,
  onQuery,
  onStatus,
  onClearFilters,
  onOpen,
  onBack,
  onAskDelete,
  onAskSupersede,
  onCloseDialog,
  onConfirmRemoveDemo,
  onConfirmDelete,
  onSubmitSupersede,
}) {
  const isReady = status === 'ready' && data;
  const decisions = isReady ? data.decisions : [];
  const alerts = isReady ? data.alerts : [];
  const decisionsById = new Map(decisions.map((row) => [row.decisionId, row]));
  const summary = summarize(decisions, alerts);
  const selected = selectedId ? decisionsById.get(selectedId) : undefined;
  const dialogRow = dialog?.id ? decisionsById.get(dialog.id) : undefined;
  const visible = filterDecisions(decisions, filters);

  // At most one dialog is open. It is built here so ModalTransition gets a
  // single child (or nothing).
  let dialogElement = null;
  if (dialog?.type === 'removeDemo') {
    dialogElement = (
      <ConfirmDialog
        title="Remove demo data?"
        confirmLabel="Remove demo data"
        error={dialogError}
        isLoading={dialogBusy}
        onConfirm={onConfirmRemoveDemo}
        onCancel={onCloseDialog}
      >
        <Text>
          This deletes {plural(summary.demo, 'demo decision')} and any alerts raised against them. Decisions you recorded yourself are not
          touched.
        </Text>
      </ConfirmDialog>
    );
  } else if (dialog?.type === 'delete' && dialogRow) {
    dialogElement = (
      <ConfirmDialog
        title="Delete this decision?"
        confirmLabel="Delete decision"
        error={dialogError}
        isLoading={dialogBusy}
        onConfirm={onConfirmDelete}
        onCancel={onCloseDialog}
      >
        <Text>
          "{dialogRow.title}" and {plural(alertsForDecision(alerts, dialogRow.decisionId).length, 'alert')} raised against it will be deleted
          permanently. This cannot be undone.
        </Text>
      </ConfirmDialog>
    );
  } else if (dialog?.type === 'supersede' && dialogRow) {
    dialogElement = (
      <Modal onClose={onCloseDialog}>
        <SupersedeForm decision={dialogRow} error={dialogError} onClose={onCloseDialog} onSubmit={onSubmitSupersede} />
      </Modal>
    );
  }

  return (
    <Stack space="space.200">
      <Inline spread="space-between" alignBlock="center" shouldWrap>
        <Text>Every decision your team has recorded, and the issues that may conflict with them.</Text>
        <ButtonGroup>
          <Button isDisabled={!isReady || busy !== null} onClick={onRefresh}>
            Refresh
          </Button>
          <Button isDisabled={!isReady || busy !== null} onClick={onLoadDemo}>
            {busy === 'load-demo' ? 'Loading demo data…' : 'Load demo data'}
          </Button>
          <Button isDisabled={!isReady || busy !== null || summary.demo === 0} onClick={onAskRemoveDemo}>
            Remove demo data
          </Button>
          {/* Sends what may be sent to Teamwork Graph and reports counts. */}
          <Button isDisabled={!isReady || busy !== null} onClick={onSyncGraph}>
            {busy === 'sync-graph' ? 'Syncing...' : 'Sync to Teamwork Graph'}
          </Button>
        </ButtonGroup>
      </Inline>

      {notice ? (
        <SectionMessage appearance={notice.appearance}>
          {/* A notice with `lines` (the Teamwork Graph report) shows one line each. */}
          {notice.lines ? notice.lines.map((line, index) => <Text key={index}>{line}</Text>) : notice.text}
        </SectionMessage>
      ) : null}

      {status === 'loading' ? (
        <Box padding="space.400">
          <Inline alignInline="center">
            <Spinner size="large" label="Loading the decision ledger" />
          </Inline>
        </Box>
      ) : null}

      {status === 'error' ? (
        <SectionMessage
          appearance="error"
          title="The decision ledger could not be loaded"
          actions={[
            <SectionMessageAction key="retry" onClick={onRetry}>
              Try again
            </SectionMessageAction>,
          ]}
        >
          <Text>{error}</Text>
        </SectionMessage>
      ) : null}

      {isReady && selected ? (
        <DecisionDetail
          row={selected}
          alerts={alertsForDecision(alerts, selected.decisionId)}
          isBusy={busy !== null}
          onBack={onBack}
          onSupersede={onAskSupersede}
          onDelete={onAskDelete}
        />
      ) : null}

      {isReady && !selected ? (
        <>
          <Inline space="space.200" shouldWrap>
            <Stat value={summary.active} label="Active decisions" />
            <Stat value={summary.superseded} label="Superseded decisions" />
            <Stat value={summary.openAlerts} label="Open alerts" />
            {/* Only shown when something is hidden from this person. */}
            {summary.restricted > 0 ? <Stat value={summary.restricted} label="Restricted decisions" /> : null}
          </Inline>

          <Tabs id="ledger-tabs" selected={tab} onChange={onTab}>
            <TabList>
              <Tab>{`Decisions (${summary.total})`}</Tab>
              <Tab>{summary.openAlerts > 0 ? `Alerts (${summary.openAlerts} open)` : 'Alerts'}</Tab>
            </TabList>
            <TabPanel>
              <Box paddingBlockStart="space.200">
                <DecisionsTab
                  rows={visible}
                  totalCount={decisions.length}
                  resetKey={resetKey}
                  isBusy={busy !== null}
                  onQuery={onQuery}
                  onStatus={onStatus}
                  onClearFilters={onClearFilters}
                  onOpen={onOpen}
                  onLoadDemo={onLoadDemo}
                />
              </Box>
            </TabPanel>
            <TabPanel>
              <Box paddingBlockStart="space.200">
                <AlertsTab alerts={alerts} decisionsById={decisionsById} onOpen={onOpen} />
              </Box>
            </TabPanel>
          </Tabs>
        </>
      ) : null}

      <ModalTransition>{dialogElement}</ModalTransition>
    </Stack>
  );
}
