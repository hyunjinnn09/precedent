/**
 * Shared "never throw" wrapper for everything a person or an agent can call:
 * Rovo action handlers (src/actions/index.js) and the Jira panel's resolver
 * functions (src/resolvers/index.js).
 */

import { NotFoundError, ValidationError } from '../core/repo.js';

/**
 * Wraps a handler so expected errors become readable results and unexpected
 * ones are logged (for `forge logs`) and hidden from the caller.
 *
 * - ValidationError: `{ error, field }`, a message the caller can act on.
 * - NotFoundError: `{ error }`.
 * - Anything else: logged, then a generic `{ error }` with no internals.
 *
 * @param {string} name - Action or resolver key, used in log lines.
 * @param {(payload: object, context: object) => Promise<object>} handler
 * @returns {(payload?: object, context?: object) => Promise<object>}
 */
export function safeAction(name, handler) {
  return async (payload = {}, context = {}) => {
    try {
      return await handler(payload ?? {}, context ?? {});
    } catch (error) {
      if (error instanceof ValidationError) return { error: error.message, field: error.field };
      if (error instanceof NotFoundError) return { error: error.message };
      console.error(`[${name}] failed: ${error?.name ?? 'Error'}: ${error?.message ?? error}`);
      return { error: 'Precedent could not complete this request because of an internal error. Please try again.' };
    }
  };
}
