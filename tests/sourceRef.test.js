/**
 * Tests for src/core/sourceRef.js: what counts as "this page" or "this issue".
 * Run with: npm test
 */

import { describe, expect, it } from 'vitest';
import { ValidationError } from '../src/core/repo.js';
import { parseSourceReference } from '../src/core/sourceRef.js';

const SITE = 'https://one-atlas-wbpu.atlassian.net';
const parse = (reference, options = {}) => parseSourceReference(reference, { siteUrl: SITE, ...options });

describe('Jira issues', () => {
  it.each([
    ['PLAT-12', 'PLAT-12'],
    ['plat-12', 'PLAT-12'],
    ['  ITO-9642  ', 'ITO-9642'],
    [`${SITE}/browse/PLAT-12`, 'PLAT-12'],
    [`${SITE}/browse/plat-12?focusedCommentId=1#comment-1`, 'PLAT-12'],
    [`${SITE}/jira/software/projects/PLAT/boards/1?selectedIssue=PLAT-12`, 'PLAT-12'],
    [`${SITE}/jira/software/projects/PLAT/issues/PLAT-12`, 'PLAT-12'],
  ])('reads %s as %s', (reference, key) => {
    expect(parse(reference)).toEqual({ type: 'jira-issue', id: key, title: key });
  });
});

describe('Confluence pages', () => {
  it.each([
    [`${SITE}/wiki/spaces/ENG/pages/1048577/Auth+decision+log`, '1048577'],
    [`${SITE}/wiki/spaces/ENG/pages/1048577`, '1048577'],
    [`${SITE}/wiki/spaces/ENG/pages/1048577/Title?atlOrigin=abc#heading`, '1048577'],
    [`${SITE}/wiki/pages/viewpage.action?pageId=1048577`, '1048577'],
    [`${SITE}/wiki/spaces/ENG/pages/edit-v2/1048577`, '1048577'],
  ])('reads %s as page %s', (reference, id) => {
    expect(parse(reference)).toEqual({ type: 'confluence-page', id, title: `Confluence page ${id}` });
  });

  it('reads a bare page id only when asked to', () => {
    expect(parse('1048577', { allowPageId: true })).toEqual({ type: 'confluence-page', id: '1048577', title: 'Confluence page 1048577' });
    expect(() => parse('1048577')).toThrow(/Could not recognise/);
  });

  it('explains that a short link cannot be used', () => {
    expect(() => parse(`${SITE}/wiki/x/AbCdEf`)).toThrow(/short link.*copy its full address, or give the page id/);
  });
});

describe('refusals', () => {
  it('refuses a link to another host and names both hosts', () => {
    const attempt = () => parse('https://your-domain.atlassian.net/browse/PLAT-1');
    expect(attempt).toThrow(ValidationError);
    expect(attempt).toThrow('points to your-domain.atlassian.net, not this site (one-atlas-wbpu.atlassian.net)');
    expect(() => parse('https://your-domain.atlassian.net/wiki/spaces/E/pages/1/T')).toThrow(/not this site/);
  });

  it.each([
    'http://one-atlas-wbpu.atlassian.net/browse/PLAT-1', // not https
    'https://evil.example.com/browse/PLAT-1',
    'javascript:alert(1)',
    'ftp://one-atlas-wbpu.atlassian.net/browse/PLAT-1',
    `${SITE}/browse/not-a-key`,
    `${SITE}/wiki/spaces/ENG/overview`, // a space, not a page
    `${SITE}/wiki/spaces/ENG/pages/abc`,
    `${SITE}/jira/dashboards/1`,
    'some words',
    '12-34',
  ])('does not recognise %s', (reference) => {
    expect(() => parse(reference, { allowPageId: true })).toThrow(ValidationError);
  });

  it('names the input in the error, and says when it is empty', () => {
    expect(() => parse('nonsense', { field: 'sourceUrls' })).toThrow(expect.objectContaining({ field: 'sourceUrls' }));
    expect(() => parse('   ')).toThrow('The "source" input is required and cannot be empty.');
    expect(() => parse(undefined)).toThrow(ValidationError);
    expect(() => parse(42)).toThrow(ValidationError);
  });

  it('accepts any Atlassian Cloud host when the site URL is unknown', () => {
    expect(parseSourceReference('https://other.atlassian.net/browse/PLAT-1', { siteUrl: '' })).toMatchObject({ id: 'PLAT-1' });
  });
});
