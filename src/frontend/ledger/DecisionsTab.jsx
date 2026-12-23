/**
 * The Decisions tab: a search box, a status filter and a table of decisions.
 *
 * The search box and the filter are uncontrolled (they keep their own text),
 * which is the reliable way to use inputs in UI Kit. "Clear filters" resets
 * them by changing `resetKey`, which makes React create fresh inputs.
 *
 * Empty states: no decisions at all (with a way to load the demo data), and
 * no decisions that match the current filters (with a way to clear them).
 */

import React from 'react';
import {
  Box,
  Button,
  DynamicTable,
  EmptyState,
  Inline,
  Link,
  Lozenge,
  Select,
  Stack,
  Text,
  Textfield,
  User,
  xcss,
} from '@forge/react';
import { STATUS_FILTERS } from '../../core/ledgerModel.js';
import { isoDate, sourceSummary, statusInfo } from '../view.js';

const searchBox = xcss({ width: '280px', maxWidth: '100%' });
const statusBox = xcss({ width: '200px', maxWidth: '100%' });

/**
 * Column headers. `key` is also what a column sorts by. Widths are percentages
 * and add up to 100: the title and source columns get the most room, the short
 * columns (status, project, date) the least.
 */
export const DECISIONS_COLUMN_WIDTHS = Object.freeze({ title: 36, status: 10, project: 8, owner: 14, date: 10, source: 22 });
const HEAD = {
  cells: [
    { key: 'title', content: 'Title', isSortable: true, width: DECISIONS_COLUMN_WIDTHS.title },
    { key: 'status', content: 'Status', isSortable: true, width: DECISIONS_COLUMN_WIDTHS.status },
    { key: 'project', content: 'Project', isSortable: true, width: DECISIONS_COLUMN_WIDTHS.project },
    { key: 'owner', content: 'Owner', width: DECISIONS_COLUMN_WIDTHS.owner },
    { key: 'date', content: 'Decided', isSortable: true, width: DECISIONS_COLUMN_WIDTHS.date },
    { key: 'source', content: 'Source', width: DECISIONS_COLUMN_WIDTHS.source },
  ],
};

/** The Source cell: a link or plain label, and "+2 more" when there are others. */
function SourceCell({ row }) {
  const source = sourceSummary(row);
  if (!source) return <Text color="color.text.subtle">None</Text>;
  return (
    <Text>
      {source.url ? (
        <Link href={source.url} openNewTab>
          {source.title}
        </Link>
      ) : (
        source.title
      )}
      {source.more > 0 ? ` +${source.more} more` : ''}
    </Text>
  );
}

/** One table row. The title opens the detail view. */
function toRow(row, onOpen) {
  const status = statusInfo(row.status);
  return {
    key: `row-${row.decisionId}`,
    cells: [
      {
        key: row.title.toLowerCase(),
        content: (
          <Button appearance="link" onClick={() => onOpen(row.decisionId)}>
            {row.title}
          </Button>
        ),
      },
      { key: row.status, content: <Lozenge appearance={status.appearance}>{status.label}</Lozenge> },
      { key: row.projectKey || '~', content: row.projectKey || '–' },
      { key: `owner-${row.decisionId}`, content: row.ownerAccountId ? <User accountId={row.ownerAccountId} /> : '–' },
      { key: row.decidedAt, content: isoDate(row.decidedAt) },
      { key: `source-${row.decisionId}`, content: <SourceCell row={row} /> },
    ],
  };
}

/**
 * @param {object} props
 * @param {object[]} props.rows - Decisions after filtering.
 * @param {number} props.totalCount - Decisions before filtering.
 * @param {number} props.resetKey - Changes when the filters are cleared.
 * @param {boolean} props.isBusy - True while an action runs.
 * @param {(query: string) => void} props.onQuery
 * @param {(status: string) => void} props.onStatus
 * @param {() => void} props.onClearFilters
 * @param {(decisionId: string) => void} props.onOpen
 * @param {() => void} props.onLoadDemo
 */
export function DecisionsTab({ rows, totalCount, resetKey, isBusy, onQuery, onStatus, onClearFilters, onOpen, onLoadDemo }) {
  if (totalCount === 0) {
    return (
      <EmptyState
        header="No decisions recorded yet"
        description="Load demo data to see how Precedent works. If Rovo is enabled on your site, you can also record decisions with the Precedent agent."
        headingLevel={3}
        primaryAction={
          <Button appearance="primary" isDisabled={isBusy} onClick={onLoadDemo}>
            Load demo data
          </Button>
        }
      />
    );
  }

  return (
    <Stack space="space.200">
      <Inline space="space.200" alignBlock="end" shouldWrap>
        <Box xcss={searchBox}>
          <Textfield
            key={`search-${resetKey}`}
            name="search"
            placeholder="Search decisions"
            aria-label="Search decisions"
            onChange={(event) => onQuery(event.target.value)}
          />
        </Box>
        <Box xcss={statusBox}>
          <Select
            key={`status-${resetKey}`}
            name="status"
            aria-label="Filter by status"
            options={STATUS_FILTERS}
            defaultValue={STATUS_FILTERS[0]}
            onChange={(option) => onStatus(option?.value ?? 'all')}
          />
        </Box>
        <Text color="color.text.subtle">
          {rows.length === totalCount ? `${totalCount} decisions` : `${rows.length} of ${totalCount} decisions`}
        </Text>
      </Inline>

      {rows.length === 0 ? (
        <EmptyState
          header="No decisions match your filters"
          description="Try a different word, or show all statuses."
          headingLevel={3}
          width="narrow"
          primaryAction={<Button onClick={onClearFilters}>Clear filters</Button>}
        />
      ) : (
        <DynamicTable
          label="Decisions"
          head={HEAD}
          rows={rows.map((row) => toRow(row, onOpen))}
          rowsPerPage={10}
          defaultSortKey="date"
          defaultSortOrder="DESC"
        />
      )}
    </Stack>
  );
}
