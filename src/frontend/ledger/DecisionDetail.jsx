/**
 * The detail view of one decision: what was decided and why, the options that
 * were rejected, who owns it, where it came from, what replaced it, and the
 * alerts raised against it. Actions: Supersede (only while active) and Delete.
 *
 * Colours follow view.js: green active, grey superseded, red reversed. The red
 * Delete button is the only other red on the page, and it is for a destructive
 * action.
 */

import React from 'react';
import { Box, Button, Heading, Inline, Link, Lozenge, SectionMessage, Stack, Strong, Tag, TagGroup, Text, User, xcss } from '@forge/react';
import { effectiveAlertState } from '../../core/ledgerModel.js';
import { alertInfo, isoDate, statusInfo } from '../view.js';

const sectionStyles = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius',
  padding: 'space.200',
});

/** A small label above a value. */
function Field({ label, children }) {
  return (
    <Stack space="space.050">
      <Text size="small" color="color.text.subtle">
        {label}
      </Text>
      {children}
    </Stack>
  );
}

/** Sources as links (or plain labels when there is nothing to link to). */
function Sources({ sources }) {
  return (
    <Stack space="space.050">
      {sources.map((source) => (
        <Text key={`${source.type}:${source.id}`}>
          {source.url ? (
            <Link href={source.url} openNewTab>
              {source.title}
            </Link>
          ) : (
            source.title
          )}
        </Text>
      ))}
    </Stack>
  );
}

/**
 * @param {object} props
 * @param {object} props.row - The decision.
 * @param {object[]} props.alerts - Alerts raised against this decision.
 * @param {() => void} props.onBack
 * @param {(row: object) => void} props.onSupersede
 * @param {(row: object) => void} props.onDelete
 * @param {boolean} props.isBusy - True while another action runs.
 */
export function DecisionDetail({ row, alerts, onBack, onSupersede, onDelete, isBusy }) {
  const status = statusInfo(row.status);
  const hasOwn = row.sources.length > 0;
  const hasInherited = row.inheritedSources.length > 0;

  // A decision this person may not see (src/core/visibility.js): the sentence
  // that says one exists, and no text, alerts or buttons. Nobody can delete or
  // replace a decision they cannot see, and the server refuses it as well.
  if (row.redacted) {
    return (
      <Stack space="space.200">
        <Inline>
          <Button iconBefore="arrow-left" onClick={onBack}>
            Back to all decisions
          </Button>
        </Inline>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={status.appearance}>{status.label}</Lozenge>
        </Inline>
        <Heading size="large" as="h2">
          {row.title}
        </Heading>
        <SectionMessage appearance="information" title="You can't see this decision">
          <Text>{row.message}</Text>
        </SectionMessage>
      </Stack>
    );
  }

  return (
    <Stack space="space.200">
      <Inline>
        {/* The default appearance has an outline, like the other buttons on the page. */}
        <Button iconBefore="arrow-left" onClick={onBack}>
          Back to all decisions
        </Button>
      </Inline>

      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={status.appearance}>{status.label}</Lozenge>
          {row.isDemo ? <Lozenge appearance="discovery">Demo data</Lozenge> : null}
        </Inline>
        <Heading size="large" as="h2">
          {row.title}
        </Heading>
      </Stack>

      {row.status === 'superseded' ? (
        <SectionMessage appearance="information" title="This decision was replaced">
          <Text>
            Replaced by <Strong>{row.replacedBy?.title || 'a decision that was deleted'}</Strong>.
          </Text>
          {row.supersedeReason ? <Text>Reason: {row.supersedeReason}</Text> : null}
        </SectionMessage>
      ) : null}

      <Box xcss={sectionStyles}>
        <Stack space="space.200">
          <Field label="Decision">
            <Text>{row.decision}</Text>
          </Field>
          <Field label="Rationale">
            <Text>{row.rationale}</Text>
          </Field>
          <Field label="Rejected alternatives">
            {row.alternatives.length === 0 ? (
              <Text color="color.text.subtle">None recorded</Text>
            ) : (
              <Stack space="space.050">
                {row.alternatives.map((alternative) => (
                  <Text key={alternative.option}>
                    <Strong>{alternative.option}</Strong>
                    {alternative.reason ? `: ${alternative.reason}` : ''}
                  </Text>
                ))}
              </Stack>
            )}
          </Field>
        </Stack>
      </Box>

      <Box xcss={sectionStyles}>
        <Inline space="space.400" shouldWrap rowSpace="space.200">
          <Field label="Project">
            <Text>{row.projectKey || '–'}</Text>
          </Field>
          <Field label="Owner">{row.ownerAccountId ? <User accountId={row.ownerAccountId} /> : <Text>–</Text>}</Field>
          <Field label="Decided">
            <Text>{isoDate(row.decidedAt)}</Text>
          </Field>
        </Inline>
      </Box>

      {row.tags.length > 0 ? (
        <Field label="Tags">
          <TagGroup>
            {row.tags.map((tag) => (
              <Tag key={tag} text={tag} />
            ))}
          </TagGroup>
        </Field>
      ) : null}

      <Field label="Sources">
        {hasOwn ? <Sources sources={row.sources} /> : null}
        {hasInherited ? (
          <Stack space="space.050">
            <Text size="small" color="color.text.subtle">
              {row.inheritedFrom ? `Inherited from "${row.inheritedFrom.title}"` : 'Inherited sources'}
            </Text>
            <Sources sources={row.inheritedSources} />
          </Stack>
        ) : null}
        {!hasOwn && !hasInherited ? <Text color="color.text.subtle">No linked source</Text> : null}
      </Field>

      <Field label="Alerts">
        {alerts.length === 0 ? (
          <Text color="color.text.subtle">No alerts for this decision</Text>
        ) : (
          <Stack space="space.100">
            {alerts.map((alert) => {
              const state = alertInfo(effectiveAlertState(alert, row.status));
              return (
                <Inline key={`${alert.issueKey}`} space="space.100" alignBlock="center" shouldWrap>
                  {alert.issueUrl ? (
                    <Link href={alert.issueUrl} openNewTab>
                      {alert.issueKey}
                    </Link>
                  ) : (
                    <Text>{alert.issueKey}</Text>
                  )}
                  <Text color="color.text.subtle">{alert.match}</Text>
                  <Lozenge appearance={state.appearance}>{state.label}</Lozenge>
                </Inline>
              );
            })}
          </Stack>
        )}
      </Field>

      <Inline space="space.100" shouldWrap>
        {row.status === 'active' ? (
          <Button appearance="primary" isDisabled={isBusy} onClick={() => onSupersede(row)}>
            Supersede decision
          </Button>
        ) : null}
        <Button appearance="danger" isDisabled={isBusy} onClick={() => onDelete(row)}>
          Delete decision
        </Button>
      </Inline>
    </Stack>
  );
}
