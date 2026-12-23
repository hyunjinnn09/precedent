/**
 * Guards skills/precedent/SKILL.md (Task 9), the instructions an external
 * coding agent reads before it calls Precedent over MCP. The skill must stay
 * short and must agree with the tools and inputs that manifest.yml exposes.
 * Run with: npm test
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const skill = read('../skills/precedent/SKILL.md').replace(/\r\n/g, '\n');
const manifest = parse(read('../manifest.yml'));
const mcp = manifest.modules['rovo:mcp'][0];

/** Splits "---\nfrontmatter\n---\nbody" into parsed frontmatter and body. */
function splitSkill(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  return { meta: match ? parse(match[1]) : null, body: match ? match[2] : '' };
}
const { meta, body } = splitSkill(skill);

/** Returns the section of the body that starts at the given heading. */
function section(heading) {
  const start = body.indexOf(heading);
  const next = body.indexOf('\n## ', start + heading.length);
  return body.slice(start, next === -1 ? undefined : next);
}

describe('skills/precedent/SKILL.md', () => {
  it('has valid frontmatter whose name matches the folder', () => {
    expect(meta).not.toBeNull();
    expect(meta.name).toBe('precedent'); // the Agent Skills standard requires name == folder name
    expect(meta.name).toMatch(/^[a-z0-9-]{1,64}$/);
    expect(meta.description.length).toBeGreaterThan(0);
    expect(meta.description.length).toBeLessThanOrEqual(1024);
  });

  it('stays short', () => {
    expect(skill.split('\n').length).toBeLessThanOrEqual(80);
    expect(skill.length).toBeLessThanOrEqual(5000);
  });

  it('names exactly the tools the MCP module exposes, and no others', () => {
    const allKeys = manifest.modules.action.map((a) => a.key);
    for (const tool of mcp.tools) {
      expect(body).toContain(`\`${tool}\``);
    }
    // Actions that are NOT exposed over MCP must not be mentioned as callable.
    for (const key of allKeys.filter((k) => !mcp.tools.includes(k))) {
      expect(body).not.toContain(key);
    }
  });

  it('uses the real input names of each tool', () => {
    for (const tool of mcp.tools) {
      const inputs = Object.keys(manifest.modules.action.find((a) => a.key === tool).inputs);
      const text = section(`## ${{ 'check-conflict': '1', 'find-decisions': '2', 'record-decision': '3' }[tool]}.`);
      for (const input of inputs) {
        expect(text, `${tool} section should mention input ${input}`).toContain(`\`${input}\``);
      }
    }
  });

  it('tells the agent that names may carry a prefix or environment suffix, and not to hard-code them', () => {
    const text = section('## Finding the tools');
    expect(text).toMatch(/environment suffix/);
    expect(text).toContain('check-conflict_development'); // shown as an example only
    expect(text).toMatch(/Match by base name/);
    expect(text).toMatch(/do not copy a full name from this file/);
    // The example suffix must not appear as an instruction anywhere else.
    expect(body.replace(text, '')).not.toMatch(/_development/);
  });

  it('tells the agent what a hidden (restricted) decision means, and that none can mean "none you can see"', () => {
    const text = section('## Rules');
    expect(text).toMatch(/hidden from the signed-in user/);
    expect(text).toMatch(/restrictedCount/);
    expect(text).toMatch(/never guess what they say/);
    expect(text).toMatch(/none you can see/);
  });
  it('says what to do when a source cannot be opened: nothing was saved, ask, never swap or drop it (Task 5b)', () => {
    const text = section('## 3.');
    expect(text).toMatch(/couldn't find, open or confirm one, nothing was saved/);
    expect(text).toMatch(/correct it, retry, or save without a source/);
    expect(text).toMatch(/Never drop the source or swap in another key yourself/);
  });
  it('says when to call check-conflict: architecture, auth, data stores, dependencies', () => {
    const text = section('## 1.');
    expect(text).toMatch(/BEFORE/);
    for (const topic of [/architecture/, /authentication/, /data stores/, /dependencies/]) {
      expect(text).toMatch(topic);
    }
  });

  it('explains all three verdicts and tells the agent to stop on likely', () => {
    const text = section('## 1.');
    for (const verdict of ['none', 'possible', 'likely']) {
      expect(text).toContain(`\`${verdict}\``);
    }
    expect(text).toMatch(/Stop\./);
    expect(text).toMatch(/by words, not meaning/);
  });

  it('says to ask the user before record-decision, and never to invent links', () => {
    const text = section('## 3.');
    expect(text).toMatch(/ONLY after the user has explicitly confirmed/);
    expect(text).toMatch(/wait for a yes/);
    expect(text).toMatch(/Never invent a link/);
  });
});
