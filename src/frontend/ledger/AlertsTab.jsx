/**
 * The Alerts tab: every alert Precedent raised when a new Jira issue matched a
 * decision, with the issue, the decision, how strong the match was and the
 * alert's state.
 *
 * Matches are shown with the words from src/core/vocabulary.js ("Strong
 * match", "Possible match"), never as a score. An alert that is still stored
 * as open but whose decision has since been replaced or deleted is shown as
 * "Resolved: decision changed" (see ledgerModel.effectiveAlertState).
 */

import React from 'react';
import { Button, DynamicTable, EmptyState, Link, Lozenge, Text } from '@forge/react';
import { DEMO_ISSUE_TITLE } from '../../core/seed.js';
import { effectiveAlertState } from '../../core/ledgerModel.js';
import { alertInfo, isoDate } from '../view.js';

/** Column widths are percentages and add up to 100; the decision title gets the most room. */
export const ALERTS_COLUMN_WIDTHS = Object.freeze({ issue: 12, decision: 44, match: 14, state: 18, date: 12 });
const HEAD = {
  cells: [
    { key: 'issue', content: 'Issue', isSortable: true, width: ALERTS_COLUMN_WIDTHS.issue },
    { key: 'decision', content: 'Decision', isSortable: true, width: ALERTS_COLUMN_WIDTHS.decision },
    { key: 'match', content: 'Match', width: ALERTS_COLUMN_WIDTHS.match },
    { key: 'state', content: 'State', isSortable: true, width: ALERTS_COLUMN_WIDTHS.state },
    { key: 'date', content: 'Raised', isSortable: true, width: ALERTS_COLUMN_WIDTHS.date },
  ],
};

/**
 * @param {object} props
 * @param {object[]} props.alerts - Alert rows.
 * @param {Map<string, object>} props.decisionsById - The decision list, by id.
 * @param {(decisionId: string) => void} props.onOpen - Opens a decision's detail view.
 */
export function AlertsTab({ alerts, decisionsById, onOpen }) {
  if (alerts.length === 0) {
    return (
      <EmptyState
        header="No alerts yet"
        description={`An alert is raised when a new Jira issue matches a recorded decision. After loading the demo data, create an issue titled "${DEMO_ISSUE_TITLE}" to see one.`}
        headingLevel={3}
      />
    );
  }

  const rows = alerts.map((alert) => {
    const decision = decisionsById.get(alert.decisionId);
    const state = alertInfo(effectiveAlertState(alert, decision ? decision.status : 'deleted'));
    return {
      key: `alert-${alert.issueKey}-${alert.decisionId}`,
      cells: [
        {
          key: alert.issueKey,
          content: alert.issueUrl ? (
            <Link href={alert.issueUrl} openNewTab>
              {alert.issueKey}
            </Link>
          ) : (
            alert.issueKey
          ),
        },
        {
          key: decision ? decision.title.toLowerCase() : '~',
          content: decision ? (
            <Button appearance="link" onClick={() => onOpen(alert.decisionId)}>
              {decision.title}
            </Button>
          ) : (
            <Text color="color.text.subtle">Deleted decision</Text>
          ),
        },
        { key: `match-${alert.issueKey}-${alert.decisionId}`, content: alert.match },
        { key: state.label, content: <Lozenge appearance={state.appearance}>{state.label}</Lozenge> },
        { key: alert.createdAt, content: isoDate(alert.createdAt) },
      ],
    };
  });

  return <DynamicTable label="Alerts" head={HEAD} rows={rows} rowsPerPage={10} defaultSortKey="date" defaultSortOrder="DESC" />;
}
