/**
 * Wording guard: what Precedent says about decisions the person cannot access.
 *
 * A hidden decision is removed BEFORE anything is compared, so nobody knows
 * whether it has anything to do with the question. Precedent must therefore
 * never call it "related" (or imply it is relevant). It says only that
 * "N decision(s) exist that you can't access, so they weren't checked."
 *
 * This file checks the places the words live: the code, the agent prompt,
 * SKILL.md and the README. The runtime messages are checked where they are
 * produced (actions.test.js and visibilityFlow.test.js).
 * Run with: npm test
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (relative) => readFileSync(join(root, relative), 'utf8').replace(/\r\n/g, '\n');
const manifest = parse(read('manifest.yml'));
const prompt = manifest.modules['rovo:agent'][0].prompt;
const skill = read('skills/precedent/SKILL.md');
const readme = read('README.md');

/** All source files under src/, comments removed. */
function sourceFiles() {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(js|jsx)$/.test(name)) {
        const code = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        files.push({ path: path.slice(root.length).replace(/\\/g, '/'), code });
      }
    }
  };
  walk(join(root, 'src'));
  return files;
}

const SENTENCE = /"N decision\(s\) exist that you can't access, so they weren't\s+checked\."/;

describe('the old wording is gone everywhere', () => {
  const OLD = [/a related decision exists/i, /related decision exists/i, /other decisions? (?:exists?|exist|was|were) .*(?:cannot|can't) access/i, /not compared because the person asking/i];

  it.each([
    ['the agent prompt', () => prompt],
    ['SKILL.md', () => skill],
    ['the README', () => readme],
    ...sourceFiles().map(({ path, code }) => [path, () => code]),
  ])('%s does not use it', (_name, text) => {
    for (const pattern of OLD) expect(text()).not.toMatch(pattern);
  });

  it('no line of code both mentions access, hiding or restriction and says "related"', () => {
    const offenders = [];
    for (const { path, code } of sourceFiles()) {
      code.split('\n').forEach((line, index) => {
        if (/related/i.test(line) && /(can't|cannot|don't have|no) access|restricted|hidden|redact|wasn't checked/i.test(line)) {
          offenders.push(`${path}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe('the agent is told what to say, and not to say "related"', () => {
  it('has the agreed sentence in the prompt, and forbids calling hidden decisions related or relevant', () => {
    expect(prompt).toMatch(SENTENCE);
    expect(prompt).toMatch(/Hidden decisions are removed before anything is compared,\s+so nobody knows whether they matter to the question/);
    expect(prompt).toMatch(/Never call\s+them related, relevant or matching/);
  });

  it('has the agreed sentence in SKILL.md, and forbids calling them related', () => {
    expect(skill).toContain(`"N decision(s) exist that you can't access, so they weren't checked."`);
    expect(skill).toMatch(/never call them related, relevant or matching/);
  });

  it('has the agreed sentence in the README, in the Visibility limitation', () => {
    expect(readme).toContain(`"A decision exists that you can't access, so it wasn't checked."`);
    expect(readme).toContain(`"N decision(s) exist that you can't access, so they weren't checked."`);
    expect(readme).toMatch(/never calls a hidden decision "related"/);
  });
});

describe('screens never assume Rovo is enabled', () => {
  // Precedent also works without Rovo (the ledger, the issue panel, the automatic
  // comment), so no screen may tell a person to use "Rovo chat" or to "ask the agent".
  it.each(sourceFiles().filter(({ path }) => /frontend/.test(path)).map(({ path, code }) => [path, code]))('%s', (_path, code) => {
    expect(code).not.toMatch(/Rovo chat/i);
    expect(code).not.toMatch(/\bask the Precedent agent\b/i);
  });

  it('mentions Rovo on a screen only as optional ("If Rovo is enabled on your site")', () => {
    for (const { path, code } of sourceFiles().filter(({ path }) => /frontend/.test(path))) {
      const lines = code.split('\n').filter((line) => /Rovo/.test(line) && /description=|header=|>\s*[A-Z]/.test(line));
      for (const line of lines) {
        if (/description=/.test(line)) expect(line, path).toMatch(/If Rovo is enabled on your site/);
      }
    }
  });
});