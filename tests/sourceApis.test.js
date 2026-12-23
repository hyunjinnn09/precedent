/**
 * Tests for src/core/sourceApis.js: the Atlassian calls behind
 * get-source-content. The important rule is that they run as the CALLING USER.
 * Run with: npm test
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ calls: [], respond: null }));
vi.mock('@forge/api', () => {
  class NeedsAuthenticationError extends Error {}
  class RequestProductNotAllowedError extends Error {}
  const requester = (as) => {
    const request = async (path, options = {}) => {
      api.calls.push({ as, path, options });
      return api.respond(path, options);
    };
    return { requestConfluence: request, requestJira: request };
  };
  return {
    NeedsAuthenticationError,
    RequestProductNotAllowedError,
    route: (strings, ...values) => strings.reduce((out, s, i) => out + s + (values[i] ?? ''), ''),
    asUser: () => requester('user'),
    // Reading as the app would let anyone read what the app can see. It must never happen here.
    asApp: () => {
      throw new Error('get-source-content must not read as the app');
    },
  };
});

const { NeedsAuthenticationError, RequestProductNotAllowedError } = await import('@forge/api');
const {
  SourceRequestError,
  checkConfluencePageAccess,
  checkJiraIssueAccess,
  platformProblem,
  readConfluencePage,
  readJiraIssueWithComments,
} = await import('../src/core/sourceApis.js');

const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

beforeEach(() => {
  api.calls = [];
});

describe('readConfluencePage', () => {
  it('asks for the page in ADF, as the user, and returns title, status and the parsed document', async () => {
    api.respond = async () =>
      ok({ id: '1048577', title: '  Auth decision log ', status: 'current', body: { atlas_doc_format: { value: JSON.stringify(adf('We keep SSO.')) } } });

    const page = await readConfluencePage('1048577');

    expect(page).toEqual({ title: 'Auth decision log', status: 'current', adf: adf('We keep SSO.') });
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]).toMatchObject({ as: 'user', path: '/wiki/api/v2/pages/1048577?body-format=atlas_doc_format' });
    expect(api.calls[0].options.headers.Accept).toBe('application/json');
  });

  it('gives no document for a page with no body, an empty body or a body that is not JSON', async () => {
    for (const body of [undefined, {}, { atlas_doc_format: {} }, { atlas_doc_format: { value: '' } }, { atlas_doc_format: { value: 'not json' } }]) {
      api.respond = async () => ok({ title: 'Page', body });
      expect((await readConfluencePage('1')).adf).toBeNull();
    }
  });

  it('accepts a body that is already an object', async () => {
    api.respond = async () => ok({ title: 'Page', body: { atlas_doc_format: { value: adf('Hi') } } });
    expect((await readConfluencePage('1')).adf).toEqual(adf('Hi'));
  });

  it.each([401, 403, 404, 429, 500])('throws a SourceRequestError carrying HTTP %i', async (status) => {
    api.respond = async () => ({ ok: false, status });
    const error = await readConfluencePage('1048577').catch((e) => e);
    expect(error).toBeInstanceOf(SourceRequestError);
    expect(error.status).toBe(status);
    expect(error.message).toBe(`reading Confluence page 1048577 returned HTTP ${status}`);
  });

  it('rejects an id that is not digits before making any request', async () => {
    for (const id of ['abc', '12/../34', '', '1 2', undefined]) {
      await expect(readConfluencePage(id)).rejects.toThrow('is not a Confluence page id');
    }
    expect(api.calls).toEqual([]);
  });
});

describe('readJiraIssueWithComments', () => {
  it('asks for summary, description and comments as the user, and maps them', async () => {
    api.respond = async () =>
      ok({
        fields: {
          summary: ' Migrate auth ',
          description: adf('We want Auth0.'),
          comment: {
            total: 2,
            comments: [
              { author: { displayName: 'Alex Smith' }, created: '2026-05-04T10:00:00.000+0000', body: adf('Not now.') },
              { created: 'x', body: null },
            ],
          },
        },
      });

    const issue = await readJiraIssueWithComments('PLAT-12');

    expect(api.calls[0]).toMatchObject({ as: 'user', path: '/rest/api/3/issue/PLAT-12?fields=summary,description,comment' });
    expect(issue).toEqual({
      summary: 'Migrate auth',
      descriptionAdf: adf('We want Auth0.'),
      comments: [
        { author: 'Alex Smith', created: '2026-05-04T10:00:00.000+0000', bodyAdf: adf('Not now.') },
        { author: 'Someone', created: 'x', bodyAdf: null },
      ],
      totalComments: 2,
    });
  });

  it('copes with an issue that has no description and no comments', async () => {
    api.respond = async () => ok({ fields: { summary: 'S', description: null } });
    expect(await readJiraIssueWithComments('PLAT-1')).toEqual({ summary: 'S', descriptionAdf: null, comments: [], totalComments: 0 });
    api.respond = async () => ok({});
    expect((await readJiraIssueWithComments('PLAT-1')).summary).toBe('');
  });

  it('throws a SourceRequestError for a refusal, and rejects a bad key before any request', async () => {
    api.respond = async () => ({ ok: false, status: 403 });
    await expect(readJiraIssueWithComments('PLAT-1')).rejects.toMatchObject({ name: 'SourceRequestError', status: 403 });

    api.calls = [];
    await expect(readJiraIssueWithComments('../etc')).rejects.toThrow('is not a Jira issue key');
    expect(api.calls).toEqual([]);
  });
});

describe('platformProblem', () => {
  it('recognises a missing consent and a missing Confluence connection', () => {
    expect(platformProblem(new NeedsAuthenticationError('consent'))).toBe('needs-consent');
    expect(platformProblem(new RequestProductNotAllowedError('confluence', 'jira'))).toBe('not-connected');
  });

  it('says nothing about other errors', () => {
    expect(platformProblem(new Error('boom'))).toBeNull();
    expect(platformProblem(new SourceRequestError(500, 'x'))).toBeNull();
    expect(platformProblem(undefined)).toBeNull();
  });
});

// The visibility filter (src/core/visibility.js) asks these two whether the
// CALLING USER may open a source, without reading its text.
describe('checkConfluencePageAccess and checkJiraIssueAccess (visibility, R11.1)', () => {
  it('asks Confluence for the page metadata only, as the user, with no body', async () => {
    api.respond = async () => ok({ id: '1048577', title: 'Secret page text must not be needed' });

    await expect(checkConfluencePageAccess('1048577')).resolves.toBeUndefined();

    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]).toMatchObject({ as: 'user', path: '/wiki/api/v2/pages/1048577' });
    expect(api.calls[0].path).not.toContain('body-format');
  });

  it('asks Jira for the summary field only, as the user', async () => {
    api.respond = async () => ok({ fields: { summary: 'x' } });

    await expect(checkJiraIssueAccess('PLAT-12')).resolves.toBeUndefined();

    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]).toMatchObject({ as: 'user', path: '/rest/api/3/issue/PLAT-12?fields=summary' });
  });

  it.each([401, 403, 404, 429, 500, 503])('throws a SourceRequestError carrying HTTP %i for both', async (status) => {
    api.respond = async () => ({ ok: false, status });
    for (const call of [() => checkConfluencePageAccess('1048577'), () => checkJiraIssueAccess('PLAT-12')]) {
      const error = await call().catch((e) => e);
      expect(error).toBeInstanceOf(SourceRequestError);
      expect(error.status).toBe(status);
    }
  });

  it('does not put the source id in the error message, so it cannot end up in a log', async () => {
    api.respond = async () => ({ ok: false, status: 404 });
    const error = await checkJiraIssueAccess('SEC-9').catch((e) => e);
    expect(error.message).not.toContain('SEC-9');
  });

  it('lets a missing connection or consent through as the platform raises it', async () => {
    api.respond = async () => {
      throw new RequestProductNotAllowedError('Confluence is not connected');
    };
    await expect(checkConfluencePageAccess('1')).rejects.toBeInstanceOf(RequestProductNotAllowedError);
    api.respond = async () => {
      throw new NeedsAuthenticationError('consent');
    };
    await expect(checkJiraIssueAccess('PLAT-1')).rejects.toBeInstanceOf(NeedsAuthenticationError);
  });

  it('refuses an id that is not a page id or an issue key, without calling Atlassian', async () => {
    for (const call of [() => checkConfluencePageAccess('../../x'), () => checkJiraIssueAccess('not a key'), () => checkJiraIssueAccess('PLAT-1?fields=*all')]) {
      const error = await call().catch((e) => e);
      expect(error).toBeInstanceOf(SourceRequestError);
      expect(error.status).toBe(400);
    }
    expect(api.calls).toEqual([]);
  });
});