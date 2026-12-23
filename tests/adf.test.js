/**
 * Tests for src/core/adf.js (ADF to plain text).
 * Run with: npm test
 */

import { describe, expect, it } from 'vitest';
import { adfToText } from '../src/core/adf.js';

const doc = (...content) => ({ type: 'doc', version: 1, content });
const p = (...content) => ({ type: 'paragraph', content });
const t = (value) => ({ type: 'text', text: value });

describe('adfToText', () => {
  it('returns an empty string for empty descriptions', () => {
    expect(adfToText(null)).toBe('');
    expect(adfToText(undefined)).toBe('');
    expect(adfToText('')).toBe('');
    expect(adfToText('   ')).toBe('');
    expect(adfToText(doc())).toBe('');
    expect(adfToText(doc(p()))).toBe('');
    expect(adfToText(42)).toBe('');
    expect(adfToText({})).toBe('');
  });

  it('passes plain strings through, trimmed', () => {
    expect(adfToText('  Migrate auth to a new provider  ')).toBe('Migrate auth to a new provider');
  });

  it('joins inline text and puts each block on its own line', () => {
    const value = doc(
      { type: 'heading', attrs: { level: 2 }, content: [t('Goal')] },
      p(t('Move to '), { type: 'text', text: 'Auth0', marks: [{ type: 'strong' }] }, t(' soon.')),
      p(t('Second'), { type: 'hardBreak' }, t('line')),
    );
    expect(adfToText(value)).toBe('Goal\nMove to Auth0 soon.\nSecond\nline');
  });

  it('reads lists, tables, panels and code blocks', () => {
    const value = doc(
      { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('one'))] }, { type: 'listItem', content: [p(t('two'))] }] },
      { type: 'panel', attrs: { panelType: 'info' }, content: [p(t('careful'))] },
      { type: 'codeBlock', content: [t('SELECT 1;')] },
      {
        type: 'table',
        content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [p(t('cell A'))] }, { type: 'tableCell', content: [p(t('cell B'))] }] }],
      },
    );
    // A table row stays on one line, with its cells separated by " | ".
    expect(adfToText(value)).toBe('one\ntwo\ncareful\nSELECT 1;\ncell A | cell B');
  });

  it('keeps mention and emoji text but skips cards, media and links', () => {
    const value = doc(
      p(t('Ask '), { type: 'mention', attrs: { id: '557058:abc', text: '@Alex' } }, t(' '), { type: 'emoji', attrs: { shortName: ':smile:', text: '🙂' } }),
      p({ type: 'inlineCard', attrs: { url: 'https://example.test/browse/PLAT-1' } }),
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'x', type: 'file' } }] },
      p({ type: 'text', text: 'docs', marks: [{ type: 'link', attrs: { href: 'https://example.test' } }] }),
    );
    expect(adfToText(value)).toBe('Ask @Alex 🙂\ndocs');
  });

  it('keeps the columns of a decision-log table together, one row per line', () => {
    const cell = (type, ...content) => ({ type, content: [p(...content)] });
    const row = (...cells) => ({ type: 'tableRow', content: cells });
    const value = doc({
      type: 'table',
      content: [
        row(cell('tableHeader', t('Decision')), cell('tableHeader', t('Rationale')), cell('tableHeader', t('Owner'))),
        row(
          cell('tableCell', t('Adopt Postgres')),
          { type: 'tableCell', content: [p(t('One engine')), p(t('to run'))] }, // a cell with two paragraphs
          cell('tableCell', { type: 'mention', attrs: { id: 'x', text: '@Sam' } }),
        ),
        row(cell('tableCell'), cell('tableCell')), // an empty row adds nothing
      ],
    });
    expect(adfToText(value)).toBe('Decision | Rationale | Owner\nAdopt Postgres | One engine to run | @Sam');
  });

  it("marks Confluence's own Decision list items, decided or still open", () => {
    const item = (state, text) => ({ type: 'decisionItem', attrs: { localId: 'a', state }, content: [t(text)] });
    const value = doc(
      p(t('Meeting notes')),
      { type: 'decisionList', attrs: { localId: 'l' }, content: [item('DECIDED', 'Ship on Tuesdays'), item('UNDECIDED', 'Pick a logging vendor'), item('DECIDED', '')] },
    );
    expect(adfToText(value)).toBe('Meeting notes\nDecision: Ship on Tuesdays\nOpen decision: Pick a logging vendor');
  });

  it('reads status lozenges and dates, and ignores a bad date', () => {
    const value = doc(
      p(t('Status: '), { type: 'status', attrs: { text: 'DECIDED', color: 'green' } }, t(' on '), { type: 'date', attrs: { timestamp: String(Date.UTC(2026, 4, 4)) } }),
      p(t('Bad: '), { type: 'date', attrs: { timestamp: 'soon' } }),
    );
    expect(adfToText(value)).toBe('Status: DECIDED on 2026-05-04\nBad:');
  });

  it('reads unknown node types that have content, and ignores ones that do not', () => {
    const value = doc({ type: 'futureNode', content: [p(t('still readable'))] }, { type: 'otherFutureNode', attrs: { a: 1 } });
    expect(adfToText(value)).toBe('still readable');
  });

  it('never throws on malformed or hostile input', () => {
    const cyclic = { type: 'doc', content: [] };
    cyclic.content.push(cyclic);
    expect(typeof adfToText(cyclic)).toBe('string');

    let deep = p(t('deep'));
    for (let i = 0; i < 500; i += 1) deep = { type: 'blockquote', content: [deep] };
    expect(typeof adfToText(deep)).toBe('string');

    expect(adfToText({ type: 'doc', content: 'not an array' })).toBe('');
    expect(adfToText({ type: 'doc', content: [null, 5, 'x', { type: 'text', text: 7 }] })).toBe('x');
  });
});
