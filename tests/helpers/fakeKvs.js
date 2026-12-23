/**
 * In-memory stand-in for the parts of `@forge/kvs` that `src/core/repo.js` uses.
 *
 * The fake loads the entity definitions from the real `manifest.yml`, and it
 * enforces the same rules the Custom Entity Store enforces (per Forge docs):
 * - only declared entities, attributes and indexes can be used;
 * - attribute values must match their declared type;
 * - strings must not be empty or whitespace-only, and null is not allowed;
 * - keys must match the documented key pattern;
 * - a record only appears in an index if it has every indexed attribute;
 * - query pages default to 10 results and cannot exceed 100.
 *
 * Anything the repo does not use yet (where/filters) throws, so a test can't
 * silently pass against behaviour the fake does not model.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const MANIFEST_PATH = fileURLToPath(new URL('../../manifest.yml', import.meta.url));
const KEY_PATTERN = /^(?!\s+$)[a-zA-Z0-9:._\s\-#]+$/;

/**
 * Reads `app.storage.entities` from manifest.yml into a lookup by entity name.
 * Simple indexes (a bare attribute name) are expanded to `{ name, range }`.
 */
export function loadEntitySchemas() {
  const manifest = parse(readFileSync(MANIFEST_PATH, 'utf8'));
  const schemas = {};
  for (const entity of manifest.app.storage.entities) {
    const indexes = {};
    for (const index of entity.indexes ?? []) {
      if (typeof index === 'string') {
        indexes[index] = { partition: [], range: [index] };
      } else {
        indexes[index.name] = { partition: index.partition ?? [], range: index.range ?? [] };
      }
    }
    schemas[entity.name] = { attributes: entity.attributes, indexes };
  }
  return schemas;
}

/** Checks one attribute value against its declared manifest type. */
function checkType(entityName, attribute, type, value) {
  const fail = (why) => {
    throw new Error(`[fake kvs] ${entityName}.${attribute}: ${why}`);
  };
  if (value === null) fail('null is not allowed');
  switch (type) {
    case 'string':
      if (typeof value !== 'string') fail(`expected string, got ${typeof value}`);
      if (value.trim() === '') fail('string must not be empty');
      break;
    case 'boolean':
      if (typeof value !== 'boolean') fail(`expected boolean, got ${typeof value}`);
      break;
    case 'float':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('expected a finite number');
      break;
    case 'integer':
      if (!Number.isInteger(value)) fail('expected an integer');
      break;
    case 'any':
      break;
    default:
      fail(`unknown type ${type}`);
  }
}

/**
 * Creates a fake `kvs` object.
 * @returns {{ entity: Function, dump: Function, counts: { set: number } }}
 */
export function createFakeKvs() {
  const schemas = loadEntitySchemas();
  /** @type {Map<string, Map<string, object>>} entity name -> key -> value */
  const data = new Map(Object.keys(schemas).map((name) => [name, new Map()]));
  // `set` counts writes; set `failNextTransaction` to simulate a storage error.
  // `staleLists` simulates eventually consistent list reads, as a list can
  // right after a write. `true` makes every query return no results; an array
  // of entity names (for example ['decision']) does so for those entities only.
  // Reads by key (get) and writes are never affected.
  const counts = { set: 0, failNextTransaction: false, staleLists: false };

  function entity(entityName) {
    const schema = schemas[entityName];
    if (!schema) throw new Error(`[fake kvs] entity "${entityName}" is not declared in manifest.yml`);
    const rows = data.get(entityName);

    function assertKey(key) {
      if (typeof key !== 'string' || key.length === 0 || key.length > 500 || !KEY_PATTERN.test(key)) {
        throw new Error(`[fake kvs] invalid key "${key}"`);
      }
    }

    return {
      async get(key) {
        assertKey(key);
        const value = rows.get(key);
        return value === undefined ? undefined : structuredClone(value);
      },

      async set(key, value, options = {}) {
        assertKey(key);
        for (const [attribute, attributeValue] of Object.entries(value)) {
          const declared = schema.attributes[attribute];
          if (!declared) throw new Error(`[fake kvs] ${entityName}.${attribute} is not declared`);
          checkType(entityName, attribute, declared.type, attributeValue);
        }
        if (options.keyPolicy === 'FAIL_IF_EXISTS' && rows.has(key)) {
          throw new Error(`[fake kvs] key "${key}" already exists`);
        }
        counts.set += 1;
        // JSON round trip mirrors how the real client serialises values.
        rows.set(key, JSON.parse(JSON.stringify(value)));
      },

      async delete(key) {
        assertKey(key);
        rows.delete(key);
      },

      query() {
        return {
          index(indexName, { partition = [] } = {}) {
            const index = schema.indexes[indexName];
            if (!index) throw new Error(`[fake kvs] index "${indexName}" is not declared on ${entityName}`);
            if (partition.length !== index.partition.length) {
              throw new Error(
                `[fake kvs] index "${indexName}" needs ${index.partition.length} partition value(s), got ${partition.length}`,
              );
            }

            const state = { sort: 'ASC', limit: 10, cursor: undefined };
            const builder = {
              where() {
                throw new Error('[fake kvs] where() is not modelled yet');
              },
              filters() {
                throw new Error('[fake kvs] filters() is not modelled yet');
              },
              sort(order) {
                if (order !== 'ASC' && order !== 'DESC') throw new Error(`[fake kvs] bad sort ${order}`);
                state.sort = order;
                return builder;
              },
              limit(limit) {
                if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
                  throw new Error(`[fake kvs] limit must be 1-100, got ${limit}`);
                }
                state.limit = limit;
                return builder;
              },
              cursor(cursor) {
                state.cursor = cursor;
                return builder;
              },
              async getMany() {
                if (counts.staleLists === true || (Array.isArray(counts.staleLists) && counts.staleLists.includes(entityName))) {
                  return { results: [] };
                }
                const indexed = [...index.partition, ...index.range];
                const rangeAttribute = index.range[0];
                const matches = [...rows.entries()]
                  // Records missing any indexed attribute are not in the index.
                  .filter(([, value]) => indexed.every((attribute) => value[attribute] !== undefined))
                  .filter(([, value]) => index.partition.every((attribute, i) => value[attribute] === partition[i]))
                  .sort(([keyA, a], [keyB, b]) => {
                    const rangeA = rangeAttribute ? a[rangeAttribute] : keyA;
                    const rangeB = rangeAttribute ? b[rangeAttribute] : keyB;
                    if (rangeA !== rangeB) return rangeA < rangeB ? -1 : 1;
                    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
                  });
                if (state.sort === 'DESC') matches.reverse();

                // The cursor is simply the offset of the next page.
                const start = state.cursor ? Number(state.cursor) : 0;
                const page = matches.slice(start, start + state.limit);
                const next = start + state.limit;
                return {
                  results: page.map(([key, value]) => ({ key, value: structuredClone(value) })),
                  ...(next < matches.length ? { nextCursor: String(next) } : {}),
                };
              },
            };
            return builder;
          },
        };
      },
    };
  }

  /**
   * Evaluates transaction conditions (a @forge/kvs Filter). Only `equalTo`
   * is modelled; anything else throws so tests can't pass by accident.
   */
  function conditionsHold(current, filter) {
    if (!filter) return true;
    const items = filter.filters();
    if (items.length === 0) throw new Error('[fake kvs] Builder must have at least one condition set');
    const results = items.map((item) => {
      if (item.condition !== 'EQUAL_TO') throw new Error(`[fake kvs] condition ${item.condition} is not modelled`);
      return current !== undefined && current[item.property] === item.values[0];
    });
    return filter.operator() === 'or' ? results.some(Boolean) : results.every(Boolean);
  }

  /**
   * Minimal model of kvs.transact() for custom entities: all or nothing.
   * Supports set (optional conditions) and check (mandatory conditions).
   */
  function transact() {
    const ops = [];
    const addOp = (op) => {
      if (!op.entityName) throw new Error('[fake kvs] only custom entity transactions are modelled');
      if (ops.some((existing) => existing.key === op.key)) throw new Error('[fake kvs] each key can only be used once');
      ops.push(op);
      return builder;
    };
    const builder = {
      set(key, value, { entityName, conditions } = {}) {
        return addOp({ kind: 'set', key, value, entityName, conditions });
      },
      check(key, { entityName, conditions } = {}) {
        if (!conditions) throw new Error('[fake kvs] check requires conditions');
        return addOp({ kind: 'check', key, entityName, conditions });
      },
      async execute() {
        if (ops.length > 25) throw new Error('[fake kvs] max 25 operations per transaction');
        if (counts.failNextTransaction) {
          counts.failNextTransaction = false;
          throw new Error('[fake kvs] simulated transaction failure');
        }
        // Evaluate every condition before writing anything.
        for (const op of ops) {
          if (!conditionsHold(data.get(op.entityName).get(op.key), op.conditions)) {
            throw new Error(`[fake kvs] transaction condition failed for ${op.key}`);
          }
        }
        for (const op of ops) {
          if (op.kind === 'set') await entity(op.entityName).set(op.key, op.value);
        }
      },
    };
    return builder;
  }

  /** Test helper: raw stored value, bypassing the repo. */
  function dump(entityName, key) {
    return data.get(entityName).get(key);
  }

  // Plain key-value storage (kvs.get, kvs.set, kvs.delete), which the Teamwork
  // Graph connection id uses. It is separate from the custom entities above.
  const plain = new Map();
  async function get(key) {
    return plain.has(key) ? structuredClone(plain.get(key)) : undefined;
  }
  async function set(key, value) {
    plain.set(key, structuredClone(value));
  }
  async function del(key) {
    plain.delete(key);
  }

  /** Test helper: empties every entity. */
  function reset() {
    plain.clear();
    for (const rows of data.values()) rows.clear();
    counts.set = 0;
    counts.staleLists = false;
  }

  return { entity, transact, dump, reset, counts, get, set, delete: del };
}
