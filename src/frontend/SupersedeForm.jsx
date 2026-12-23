/**
 * The "Supersede decision" form, shown in a modal by PrecedentPanel.
 *
 * Fields: new title, new decision, an optional rationale, and a required
 * reason. The reason is saved with the old decision. The rationale is saved
 * with the new decision; when it is left empty the reason is used instead,
 * because every decision needs a rationale.
 *
 * UI Kit note: `useForm` keeps its state internally, so the form lives in its
 * own component. When the modal closes this component unmounts and the fields
 * reset (this is the pattern in the Forge Modal docs).
 */

import React from 'react';
import {
  Box,
  Button,
  ErrorMessage,
  Form,
  HelperMessage,
  Label,
  LoadingButton,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  RequiredAsterisk,
  SectionMessage,
  Stack,
  Strong,
  Text,
  TextArea,
  Textfield,
  useForm,
} from '@forge/react';

/**
 * @param {object} props
 * @param {{ decisionId: string, title: string }} props.decision - The decision being replaced.
 * @param {string} [props.error] - Message from the last failed attempt.
 * @param {() => void} props.onClose
 * @param {(values: { title: string, decision: string, rationale?: string, reason: string }) => Promise<void>} props.onSubmit
 */
export function SupersedeForm({ decision, error, onClose, onSubmit }) {
  const { handleSubmit, register, getFieldId, formState } = useForm();
  const { errors, isSubmitting } = formState;

  return (
    <Form onSubmit={handleSubmit((values) => onSubmit(values))}>
      <ModalHeader>
        <ModalTitle>Supersede decision</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          <Text>
            You are replacing <Strong>{decision.title}</Strong>. The old decision is kept, marked as superseded and linked to the
            new one.
          </Text>

          {error ? <SectionMessage appearance="error">{error}</SectionMessage> : null}

          <Box>
            <Label labelFor={getFieldId('title')}>
              New decision title
              <RequiredAsterisk />
            </Label>
            <Textfield {...register('title', { required: true })} />
            {errors.title ? <ErrorMessage>Enter a title for the new decision.</ErrorMessage> : null}
          </Box>

          <Box>
            <Label labelFor={getFieldId('decision')}>
              New decision
              <RequiredAsterisk />
            </Label>
            <TextArea {...register('decision', { required: true })} />
            {errors.decision ? <ErrorMessage>Describe what is now decided.</ErrorMessage> : null}
          </Box>

          <Box>
            <Label labelFor={getFieldId('rationale')}>New rationale</Label>
            <TextArea {...register('rationale')} />
            <HelperMessage>Why the new decision is right. Leave empty to use the reason below.</HelperMessage>
          </Box>

          <Box>
            <Label labelFor={getFieldId('reason')}>
              Reason for replacing it
              <RequiredAsterisk />
            </Label>
            <TextArea {...register('reason', { required: true })} />
            {errors.reason ? (
              <ErrorMessage>A reason is required.</ErrorMessage>
            ) : (
              <HelperMessage>Saved with the old decision.</HelperMessage>
            )}
          </Box>
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>
          Cancel
        </Button>
        <LoadingButton appearance="primary" type="submit" isLoading={isSubmitting}>
          Supersede
        </LoadingButton>
      </ModalFooter>
    </Form>
  );
}
