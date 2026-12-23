/**
 * ADF (Atlassian Document Format) helpers.
 *
 * Jira Cloud REST API v3 returns issue descriptions and comments as ADF: a JSON
 * tree such as
 *   { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] }
 * The overlap engine only needs plain words, so `adfToText` flattens the tree.
 *
 * This is deliberately forgiving. Descriptions can be null (empty), a plain
 * string (older data or wiki markup) or contain node types we don't know, and
 * the trigger must never fail because of that.
 */

/** Block nodes: their text is separated from the next block by a new line. */
const BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'listItem',
  'bulletList',
  'orderedList',
  'taskItem',
  'taskList',
  'decisionItem',
  'decisionList',
  'panel',
  'rule',
  'table',
  'tableRow',
  'tableCell',
  'tableHeader',
  'expand',
  'nestedExpand',
]);

/** Deepest nesting we follow, so a malformed or hostile tree can't recurse forever. */
const MAX_DEPTH = 50;

/**
 * Text for one node, without trailing new lines.
 * @param {any} node
 * @param {number} depth
 * @returns {string}
 */
function nodeText(node, depth) {
  if (node === null || node === undefined || depth > MAX_DEPTH) return '';
  if (typeof node === 'string') return node;
  if (typeof node !== 'object') return '';

  switch (node.type) {
    case 'text':
      return typeof node.text === 'string' ? node.text : '';
    case 'hardBreak':
      return '\n';
    case 'mention':
      // "@Alex Smith" reads as words; the account id would be noise.
      return typeof node.attrs?.text === 'string' ? node.attrs.text : '';
    case 'emoji':
      return typeof node.attrs?.text === 'string' ? node.attrs.text : '';
    case 'status':
      // A coloured status lozenge, such as "DECIDED" or "REJECTED".
      return typeof node.attrs?.text === 'string' ? node.attrs.text : '';
    case 'date': {
      // Stored as milliseconds since 1970. Shown as YYYY-MM-DD.
      const when = new Date(Number(node.attrs?.timestamp));
      return Number.isNaN(when.getTime()) ? '' : when.toISOString().slice(0, 10);
    }
    case 'decisionItem': {
      // Confluence's own Decision list. These are exactly what we look for, so
      // they are marked clearly in the text.
      const inner = childrenText(node, depth);
      if (!inner) return '';
      return `${node.attrs?.state === 'UNDECIDED' ? 'Open decision' : 'Decision'}: ${inner}`;
    }
    case 'tableRow':
      // One line per row, cells separated by " | ", so a row such as
      // "Decision | Rationale | Owner" keeps its columns together.
      return (Array.isArray(node.content) ? node.content : [])
        .map((cell) => nodeText(cell, depth + 1).replace(/\s*\n\s*/g, ' ').trim())
        .filter((cell) => cell !== '')
        .join(' | ');
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      // Links add URL words that would match nothing useful. Skip them.
      return '';
    case 'media':
    case 'mediaSingle':
    case 'mediaGroup':
    case 'mediaInline':
      return '';
    default:
      break;
  }

  return childrenText(node, depth);
}

/**
 * The text of a node's children. Inline children (text, marks) are joined
 * directly. When the children are blocks (paragraphs, list items, table
 * rows...) each goes on its own line.
 *
 * @param {any} node
 * @param {number} depth
 * @returns {string}
 */
function childrenText(node, depth) {
  const children = Array.isArray(node.content) ? node.content : [];
  const parts = children.map((child) => nodeText(child, depth + 1)).filter((part) => part !== '');
  return parts.join(children.some((child) => BLOCK_TYPES.has(child?.type)) ? '\n' : '');
}

/**
 * Converts an ADF document (or a plain string, or null) to plain text.
 *
 * @param {unknown} value - ADF object, plain string, null or undefined.
 * @returns {string} Trimmed plain text. '' when there is nothing to read.
 */
export function adfToText(value) {
  try {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value.trim();
    return nodeText(value, 0).replace(/\n{3,}/g, '\n\n').trim();
  } catch {
    // A conversion problem must never stop the overlap check.
    return '';
  }
}
