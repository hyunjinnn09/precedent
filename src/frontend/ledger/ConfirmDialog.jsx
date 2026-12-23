/**
 * A confirmation step for something that cannot be undone (Delete a decision,
 * Remove demo data). Shown inside a ModalTransition by the page.
 *
 * Nothing happens until the person presses the confirm button; Cancel, the
 * close button, Escape and a click outside all just close it.
 */

import React from 'react';
import {
  Button,
  LoadingButton,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  SectionMessage,
  Stack,
} from '@forge/react';

/**
 * @param {object} props
 * @param {string} props.title - Says what will be deleted.
 * @param {React.ReactNode} props.children - Explains what will happen.
 * @param {string} props.confirmLabel - For example "Delete decision".
 * @param {string} [props.error] - Message from a failed attempt.
 * @param {boolean} [props.isLoading] - True while the action runs.
 * @param {() => void} props.onConfirm
 * @param {() => void} props.onCancel
 */
export function ConfirmDialog({ title, children, confirmLabel, error, isLoading, onConfirm, onCancel }) {
  return (
    <Modal onClose={onCancel}>
      <ModalHeader>
        <ModalTitle appearance="danger">{title}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.200">
          {error ? <SectionMessage appearance="error">{error}</SectionMessage> : null}
          {children}
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onCancel}>
          Cancel
        </Button>
        <LoadingButton appearance="danger" isLoading={isLoading} onClick={onConfirm}>
          {confirmLabel}
        </LoadingButton>
      </ModalFooter>
    </Modal>
  );
}
