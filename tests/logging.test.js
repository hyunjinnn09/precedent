/**
 * Logging guard: what Precedent writes to its logs.
 *
 * The README ("What Precedent logs") and the privacy policy say Precedent logs
 * issue keys, comment ids, decision ids, counts and error kinds, and never
 * decision text, issue text, what people ask, or account ids. This test reads
 * the source code and fails if a log line could include any of those.
 * Run with: npm test
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Every call that writes a log line: console.x(...) and logger.x(...) / logger.x?.(...). */
const LOG_CALL = /\b(?:console|logger)\.(?:log|error|warn|info|debug)\??\.?\(/;

/**
 * Things that must not appear inside a log call. Each is a property or
 * variable that holds text a person wrote or an identity.
 */
const FORBIDDEN = [
  [/\.(?:title|rationale|decision|alternatives|tags|summary|description|text|body|query|proposal|reason)\b/, 'decision or issue text'],
  [/\$\{\s*(?:title|rationale|decision|summary|description|text|body|query|proposal|reason|accountId|email|displayName)\s*\}/, 'text in a template'],
  [/accountId|ownerAccountId|displayName|emailAddress|\bemail\b/i, 'an identity'],
];

/** The log calls in a piece of code: the call and the lines it spans (up to the statement's end). */
export function logCalls(code) {
  const lines = code.split('\n');
  const calls = [];
  lines.forEach((line, index) => {
    if (!LOG_CALL.test(line)) return;
    let text = line;
    let end = index;
    while (!/;\s*$/.test(lines[end]) && end < index + 6 && end + 1 < lines.length) {
      end += 1;
      text += `\n${lines[end]}`;
    }
    calls.push({ line: index + 1, text });
  });
  return calls;
}

/** What is wrong with a log call, if anything. */
export function problemsIn(call) {
  // Look only at what is logged, not at the words "title" inside the message text itself.
  const logged = call.text.replace(/'[^'\n]*'|"[^"\n]*"/g, "''").replace(/`([^`]*)`/g, (_m, inner) => inner.replace(/[^${}.\w?()\s,]/g, ' '));
  return FORBIDDEN.filter(([pattern]) => pattern.test(logged)).map(([, why]) => why);
}

function sourceFiles() {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(js|jsx)$/.test(name)) {
        const code = readFileSync(path, 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/^\s*\/\/.*$/gm, '');
        files.push({ path: path.slice(root.length).replace(/\\/g, '/'), code });
      }
    }
  };
  walk(join(root, 'src'));
  return files;
}

describe('no log line can include decision text, issue text, what people ask, or an identity', () => {
  const all = sourceFiles().flatMap(({ path, code }) => logCalls(code).map((call) => ({ ...call, path })));

  it('finds the log calls (so this check is not empty)', () => {
    expect(all.length).toBeGreaterThanOrEqual(25);
    expect(new Set(all.map((call) => call.path)).size).toBeGreaterThanOrEqual(6);
  });

  it('finds none that interpolate forbidden values', () => {
    const offenders = all
      .map((call) => ({ call, problems: problemsIn(call) }))
      .filter((entry) => entry.problems.length > 0)
      .map(({ call, problems }) => `${call.path}:${call.line} (${problems.join(', ')}): ${call.text.trim().split('\n')[0]}`);
    expect(offenders).toEqual([]);
  });

  describe('the detector itself', () => {
    it.each([
      ['console.error(`failed for ${decision.title}`);', 'decision or issue text'],
      ['logger.log(`issue says ${issue.summary}`);', 'decision or issue text'],
      ['logger.error(`asked ${query}`);', 'text in a template'],
      ['console.error(`by ${context.accountId}`);', 'an identity'],
      ['logger.log(\n  `x ${proposal}`,\n);', 'text in a template'],
    ])('catches %s', (code, why) => {
      const [call] = logCalls(code);
      expect(problemsIn(call)).toContain(why);
    });

    it.each([
      'logger.log(`[issue-created] ${issueKey}: posted comment ${commentId} for ${created.length} decision(s)`);',
      "console.error(`[site] could not read the site URL: ${error.message}`);",
      'logger.error(`[visibility] could not check a ${source.type}: ${describe(error)}`);',
      'logger.log(`[graph] backfill after ${action}: ${report.status}, sent ${report.sent}`);',
    ])('allows %s', (code) => {
      const [call] = logCalls(code);
      expect(problemsIn(call)).toEqual([]);
    });
  });
});
