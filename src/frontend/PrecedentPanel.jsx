/**
 * The Precedent issue panel, as a pure view: it shows whatever state it is
 * given and reports clicks through callbacks. All loading and server calls
 * live in App.jsx, which keeps this file easy to test.
 *
 * Layout (a narrow sidebar, so everything is one column):
 *   - an optional notice (result of the last action)
 *   - loading, error, or empty state, OR:
 *   - a verdict lozenge + one sentence, then one card per related decision,
 *     then a one-line reminder that matching is by shared words only.
 *
 * Spacing: space.200 between sections, space.100 between items in a card.
 * Colours come from view.js so they stay consistent across the app.
 */

import React from 'react';
import {
  Box,
  Button,
  EmptyState,
  Heading,
  Inline,
  Link,
  Lozenge,
  Modal,
  ModalTransition,
  SectionMessage,
  SectionMessageAction,
  Spinner,
  Stack,
  Strong,
  Tag,
  TagGroup,
  Text,
  LoadingButton,
  xcss,
} from '@forge/react';
import { SupersedeForm } from './SupersedeForm.jsx';
import { alertInfo, plural, statusInfo, truncate, verdictInfo, verdictSummary } from './view.js';

/** One bordered card per decision. Tokens only, so light and dark mode both work. */
const cardStyles = xcss({
  backgroundColor: 'elevation.surface',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius',
  padding: 'space.150',
});

/** Sources of a decision: a small label, then each source as a link. */
function SourceList({ label, sources }) {
  return (
    <Stack space="space.050">
      <Text size="small" color="color.text.subtle">
        {label}
      </Text>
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

/** One related decision. */
function DecisionCard({ card, busyId, onReaffirm, onSupersede }) {
  const status = statusInfo(card.status);
  const alert = card.alertState ? alertInfo(card.alertState) : null;
  const isBusy = busyId === card.decisionId;
  const hasOwnSources = card.sources.length > 0;
  const hasInherited = card.inheritedSources.length > 0;

  // A decision this person may not see: the sentence that says one exists,
  // and nothing else (no rationale, no sources, no buttons).
  if (card.redacted) {
    return (
      <Box xcss={cardStyles}>
        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Lozenge appearance={status.appearance}>{status.label}</Lozenge>
            {alert ? <Lozenge appearance={alert.appearance}>{alert.label}</Lozenge> : null}
          </Inline>
          <Heading size="small" as="h4">
            {card.title}
          </Heading>
          <Text>{card.message}</Text>
        </Stack>
      </Box>
    );
  }

  return (
    <Box xcss={cardStyles}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={status.appearance}>{status.label}</Lozenge>
          {alert ? <Lozenge appearance={alert.appearance}>{alert.label}</Lozenge> : null}
        </Inline>

        <Heading size="small" as="h4">
          {card.title}
        </Heading>

        {card.replacedBy ? (
          <Text size="small" color="color.text.subtle">
            Replaced by <Strong>{card.replacedBy.title || 'a newer decision'}</Strong>
          </Text>
        ) : null}

        <Stack space="space.050">
          <Text size="small" color="color.text.subtle">
            Rationale
          </Text>
          <Text>{truncate(card.rationale)}</Text>
        </Stack>

        {card.matchedTerms.length > 0 ? (
          <Stack space="space.050">
            <Text size="small" color="color.text.subtle">
              Matched words
            </Text>
            <TagGroup>
              {card.matchedTerms.map((term) => (
                <Tag key={term} text={term} />
              ))}
            </TagGroup>
          </Stack>
        ) : null}

        {hasOwnSources ? <SourceList label="Sources" sources={card.sources} /> : null}
        {hasInherited ? (
          <SourceList
            label={card.inheritedFrom ? `Inherited from "${card.inheritedFrom.title}"` : 'Inherited sources'}
            sources={card.inheritedSources}
          />
        ) : null}
        {!hasOwnSources && !hasInherited ? (
          <Text size="small" color="color.text.subtle">
            No linked source
          </Text>
        ) : null}

        {card.canAct ? (
          <Inline space="space.100" shouldWrap>
            <LoadingButton appearance="primary" isLoading={isBusy} isDisabled={busyId !== null && !isBusy} onClick={() => onReaffirm(card)}>
              Reaffirm decision
            </LoadingButton>
            <Button isDisabled={busyId !== null} onClick={() => onSupersede(card)}>
              Supersede decision
            </Button>
          </Inline>
        ) : null}
      </Stack>
    </Box>
  );
}

/**
 * @param {object} props
 * @param {'loading'|'error'|'ready'} props.status
 * @param {object|null} props.data - Result of getIssueInsights (when ready).
 * @param {string} props.error - Message when status is 'error'.
 * @param {{ appearance: string, text: string }|null} props.notice - Result of the last action.
 * @param {string|null} props.busyId - Decision id an action is running for.
 * @param {object|null} props.superseding - The card whose Supersede form is open.
 * @param {string} props.formError - Error from the last Supersede attempt.
 * @param {() => void} props.onRetry
 * @param {(card: object) => void} props.onReaffirm
 * @param {(card: object) => void} props.onSupersede
 * @param {() => void} props.onCloseSupersede
 * @param {(values: object) => Promise<void>} props.onSubmitSupersede
 */
export function PrecedentPanel({
  status,
  data,
  error,
  notice,
  busyId,
  superseding,
  formError,
  onRetry,
  onReaffirm,
  onSupersede,
  onCloseSupersede,
  onSubmitSupersede,
}) {
  const cards = data?.decisions ?? [];
  // Stand-in cards (decisions this person cannot access) were never compared,
  // so they must not be counted in "shares words with N decisions".
  const checkedCount = cards.filter((card) => !card.redacted).length;
  const verdict = verdictInfo(data?.verdict);

  return (
    <Stack space="space.200">
      {notice ? <SectionMessage appearance={notice.appearance}>{notice.text}</SectionMessage> : null}

      {status === 'loading' ? (
        <Box padding="space.300">
          <Inline alignInline="center">
            <Spinner size="medium" label="Loading related decisions" />
          </Inline>
        </Box>
      ) : null}

      {status === 'error' ? (
        <SectionMessage
          appearance="error"
          title="Related decisions could not be loaded"
          actions={[
            <SectionMessageAction key="retry" onClick={onRetry}>
              Try again
            </SectionMessageAction>,
          ]}
        >
          <Text>{error}</Text>
        </SectionMessage>
      ) : null}

      {status === 'ready' && cards.length === 0 ? (
        <EmptyState
          header="No related decisions found"
          description="Nothing recorded in Precedent matches this issue. Load demo data from the Decision Ledger (Apps menu) to see how Precedent works. If Rovo is enabled on your site, you can also record decisions with the Precedent agent."
          headingLevel={4}
          width="narrow"
        />
      ) : null}

      {status === 'ready' && cards.length > 0 ? (
        <>
          <Stack space="space.100">
            <Inline space="space.100" alignBlock="center">
              <Lozenge appearance={verdict.appearance}>{verdict.label}</Lozenge>
              <Text size="small" color="color.text.subtle">
                {plural(checkedCount, 'decision')}
              </Text>
            </Inline>
            <Text>{verdictSummary(data.verdict, checkedCount, data.openAlerts)}</Text>
          </Stack>

          {cards.map((card) => (
            <DecisionCard key={card.decisionId} card={card} busyId={busyId} onReaffirm={onReaffirm} onSupersede={onSupersede} />
          ))}

          <Text size="small" color="color.text.subtle">
            Matched on shared words only. Check whether a decision really applies to this issue.
          </Text>
        </>
      ) : null}

      <ModalTransition>
        {superseding ? (
          <Modal onClose={onCloseSupersede}>
            <SupersedeForm decision={superseding} error={formError} onClose={onCloseSupersede} onSubmit={onSubmitSupersede} />
          </Modal>
        ) : null}
      </ModalTransition>
    </Stack>
  );
}
