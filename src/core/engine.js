/**
 * Overlap engine: deterministic, lexical scoring of text against decisions.
 *
 * Pure functions only. This file has no Forge imports and no I/O, so it can be
 * unit-tested in plain Node and reused by every surface (Rovo actions, the
 * issue-created trigger, the UI resolvers).
 *
 * IMPORTANT: this engine compares WORDS, not meaning. A high score means the
 * proposal and a decision use many of the same distinctive words. It does not
 * mean the proposal contradicts the decision. The Rovo agent (or the person
 * reading the result) has to judge that. Never present a score as more.
 *
 * How it works (design.md section 3):
 * 1. Normalise text: strip markup and URLs, lowercase, split into words, drop
 *    stopwords, apply light stemming so "migrate", "migrating" and "migrated"
 *    become the same term. Adjacent words also form two-word terms (bigrams).
 * 2. Turn each decision into a weighted bag of terms: title x3, tags x3,
 *    decision x2, rationale x1, alternative options x1.
 * 3. Weight every term by TF-IDF over the decisions passed in, so words that
 *    appear in every decision ("team", "service") count for little and rare
 *    words ("auth", "kafka") count for a lot.
 * 4. Score = cosine similarity between the query vector and each decision
 *    vector (0 = nothing shared, 1 = identical), plus a small boost when the
 *    decision belongs to the caller's project.
 * 5. Verdict from the best ACTIVE decision: `likely`, `possible` or `none`.
 *    Superseded and reversed decisions can be shown as history but never
 *    drive a verdict.
 */

import {
  BIGRAM_WEIGHT,
  FIELD_WEIGHTS,
  HIGH_CONFIDENCE,
  LIKELY,
  MAX_MATCHED_TERMS,
  MAX_RESULTS,
  MIN_SCORE,
  POSSIBLE,
  PROJECT_BOOST,
} from './config.js';

/**
 * Small English stopword list. These words carry no topic information, so
 * they are removed before scoring. Negations ("not", "no") are removed too:
 * the engine cannot reason about them, and keeping them would make every
 * "do not ..." decision look similar to every other one.
 */
const STOPWORDS = new Set(
  `a about above after again against all also am an and any are as at be because been before being
  below between both but by can could did do does doing done down during each either else etc every
  few for from further get gets got had has have having he her here hers him his how i if in into is
  it its itself just let lets like make makes may me might more most must my no nor not now of off on
  once one only or other our ours out over own per please same shall she should so some such than that
  the their theirs them then there these they this those through to too under until up upon us very
  via was we were what when where which while who whom why will with within without would yes yet you
  your yours`
    .split(/\s+/)
    .filter(Boolean),
);

/** Joins the two words of a bigram term. A space cannot occur inside a word. */
const BIGRAM_SEPARATOR = ' ';

/**
 * Light suffix stripping. Not a full stemmer: just enough so that common
 * plural and verb forms of a word match each other. The same function is
 * applied to queries and decisions, so it only has to be consistent, not
 * linguistically perfect (e.g. "database" becomes "databas" on both sides).
 *
 * @param {string} word - Lowercase word made of letters (and maybe digits).
 * @returns {string} The stem.
 */
export function stem(word) {
  // Words with digits ("oauth2", "s3", "k8s") are names; leave them alone.
  if (word.length <= 3 || /\d/.test(word)) return word;

  let result = word;
  if (result.endsWith('ies') && result.length > 4) {
    result = `${result.slice(0, -3)}y`; // policies -> policy
  } else if (result.endsWith('sses')) {
    result = result.slice(0, -2); // classes -> class
  } else if (result.endsWith('ing') && result.length >= 6) {
    result = result.slice(0, -3); // migrating -> migrat
  } else if (result.endsWith('ed') && result.length >= 5) {
    result = result.slice(0, -2); // migrated -> migrat
  } else if (result.endsWith('s') && !/(ss|us|is)$/.test(result)) {
    result = result.slice(0, -1); // providers -> provider
  }

  // "running" -> "runn" -> "run": undo the doubled final consonant.
  if (/([b-df-hj-np-tv-z])\1$/.test(result) && !/(ll|ss|zz)$/.test(result)) {
    result = result.slice(0, -1);
  }
  // "migrate" -> "migrat", so it matches "migrat" from "migrating".
  if (result.endsWith('e') && result.length > 4) {
    result = result.slice(0, -1);
  }
  return result;
}

/**
 * Splits text into normalised words, keeping the original spelling of each
 * so matched terms can be shown to people in a readable form.
 *
 * @param {unknown} text - Any value; non-strings are treated as empty.
 * @returns {{ stem: string, surface: string }[]} Words in order of appearance.
 */
export function tokenize(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];

  const cleaned = text
    .replace(/<[^>]*>/g, ' ') // HTML / XML tags
    .replace(/https?:\/\/\S+/gi, ' ') // URLs
    .replace(/[*_`~#>[\](){}|]/g, ' ') // markdown and wiki markup characters
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // accents: "décision" -> "decision"
    .toLowerCase()
    .replace(/'s\b/g, '') // possessives: "team's" -> "team"
    .replace(/[^a-z0-9]+/g, ' '); // every other non-alphanumeric is a separator

  const words = [];
  for (const raw of cleaned.split(' ')) {
    if (raw.length < 2) continue; // single letters ("Provider X") add noise
    if (/^\d+$/.test(raw)) continue; // bare numbers (years, counts) add noise
    if (STOPWORDS.has(raw)) continue;
    words.push({ stem: stem(raw), surface: raw });
  }
  return words;
}

/**
 * Turns one piece of text into terms: every word plus every pair of adjacent
 * words. Adds `weight` per occurrence to `vector` and records the first
 * readable spelling of each term in `surfaces` (when provided).
 *
 * @param {unknown} text
 * @param {number} weight - Field weight for this text.
 * @param {Map<string, number>} vector - Accumulates term -> weighted count.
 * @param {Map<string, string>} [surfaces] - Accumulates term -> readable form.
 */
function addTerms(text, weight, vector, surfaces) {
  const words = tokenize(text);
  const add = (term, surface, amount) => {
    vector.set(term, (vector.get(term) ?? 0) + amount);
    if (surfaces && !surfaces.has(term)) surfaces.set(term, surface);
  };

  words.forEach((word, index) => {
    add(word.stem, word.surface, weight);
    const next = words[index + 1];
    if (next) {
      add(
        `${word.stem}${BIGRAM_SEPARATOR}${next.stem}`,
        `${word.surface} ${next.surface}`,
        weight * BIGRAM_WEIGHT,
      );
    }
  });
}

/**
 * Builds the weighted term counts for one decision (step 2 above).
 * Tags and alternatives are processed one by one so that bigrams never join
 * the last word of one tag to the first word of the next.
 *
 * @param {object} decision - Decision as returned by repo.js.
 * @returns {Map<string, number>} term -> weighted count
 */
export function decisionTerms(decision) {
  const vector = new Map();
  addTerms(decision.title, FIELD_WEIGHTS.title, vector);
  for (const tag of decision.tags ?? []) addTerms(tag, FIELD_WEIGHTS.tags, vector);
  addTerms(decision.decision, FIELD_WEIGHTS.decision, vector);
  addTerms(decision.rationale, FIELD_WEIGHTS.rationale, vector);
  for (const alternative of decision.alternatives ?? []) {
    addTerms(alternative?.option, FIELD_WEIGHTS.alternatives, vector);
  }
  return vector;
}

/**
 * Inverse document frequency with smoothing: ln((1 + N) / (1 + df)) + 1.
 * The "+1" terms keep every weight positive, even when there is only one
 * decision or a term appears in all of them.
 *
 * @param {Map<string, number>[]} documents - Term maps, one per decision.
 * @returns {(term: string) => number} IDF lookup.
 */
function buildIdf(documents) {
  const documentFrequency = new Map();
  for (const terms of documents) {
    for (const term of terms.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }
  const total = documents.length;
  return (term) => Math.log((1 + total) / (1 + (documentFrequency.get(term) ?? 0))) + 1;
}

/**
 * Multiplies each count by its IDF and returns the weights and vector length.
 * @param {Map<string, number>} terms
 * @param {(term: string) => number} idf
 */
function weigh(terms, idf) {
  const weights = new Map();
  let sumOfSquares = 0;
  for (const [term, count] of terms) {
    const weight = count * idf(term);
    weights.set(term, weight);
    sumOfSquares += weight * weight;
  }
  return { weights, norm: Math.sqrt(sumOfSquares) };
}

/**
 * Maps a score to the `confidence` label shown to people.
 * @param {number} score
 * @returns {'low'|'medium'|'high'}
 */
export function confidenceFor(score) {
  if (score >= HIGH_CONFIDENCE) return 'high';
  if (score >= LIKELY) return 'medium';
  return 'low';
}

/** Rounds to 3 decimals so scores are readable and stable in output. */
function round(score) {
  return Math.round(score * 1000) / 1000;
}

/**
 * Scores a piece of text against every decision passed in.
 *
 * IDF is computed over `decisions`, so pass the full set you want to compare
 * against (for example all decisions on the site) to get comparable scores.
 *
 * @param {string} text - The query, proposal or issue text.
 * @param {object[]} decisions - Decisions as returned by repo.js.
 * @param {object} [options]
 * @param {string} [options.projectKey] - Caller's project, for the boost.
 * @returns {{ decisionId: string, status: string, score: number,
 *   confidence: 'low'|'medium'|'high', matchedTerms: string[] }[]}
 *   One entry per decision that shares at least one term, best first.
 */
export function scoreDecisions(text, decisions, { projectKey } = {}) {
  if (!Array.isArray(decisions) || decisions.length === 0) return [];

  const queryCounts = new Map();
  const surfaces = new Map();
  addTerms(text, 1, queryCounts, surfaces);
  if (queryCounts.size === 0) return [];

  const documents = decisions.map(decisionTerms);
  const idf = buildIdf(documents);
  const query = weigh(queryCounts, idf);
  const project = typeof projectKey === 'string' ? projectKey.trim().toUpperCase() : '';

  const matches = [];
  decisions.forEach((decision, index) => {
    const document = weigh(documents[index], idf);
    if (document.norm === 0) return;

    // Dot product over shared terms; remember each term's contribution so
    // the strongest ones can be reported as matchedTerms.
    let dot = 0;
    const contributions = [];
    for (const [term, queryWeight] of query.weights) {
      const documentWeight = document.weights.get(term);
      if (documentWeight === undefined) continue;
      const contribution = queryWeight * documentWeight;
      dot += contribution;
      contributions.push({ term, contribution });
    }
    if (dot === 0) return;

    let score = dot / (query.norm * document.norm);
    if (project && decision.projectKey && decision.projectKey.toUpperCase() === project) {
      score += PROJECT_BOOST;
    }
    score = round(Math.min(score, 1));

    matches.push({
      decisionId: decision.id,
      status: decision.status,
      score,
      confidence: confidenceFor(score),
      matchedTerms: contributions
        .sort((a, b) => b.contribution - a.contribution)
        .slice(0, MAX_MATCHED_TERMS)
        .map(({ term }) => surfaces.get(term)),
    });
  });

  // Best score first; ties broken by id so the order is deterministic.
  return matches.sort((a, b) => b.score - a.score || String(a.decisionId).localeCompare(String(b.decisionId)));
}

/**
 * A decision can back a `likely` verdict only if it has evidence a person can
 * check: at least one source or a recorded rationale (requirement R3.3).
 * @param {object} decision
 */
function hasEvidence(decision) {
  const hasSources = Array.isArray(decision?.sources) && decision.sources.length > 0;
  const hasRationale = typeof decision?.rationale === 'string' && decision.rationale.trim() !== '';
  return hasSources || hasRationale;
}

/**
 * Search used by `find-decisions` (requirement R2).
 *
 * @param {string} query
 * @param {object[]} decisions - All decisions to search (any status).
 * @param {object} [options]
 * @param {string} [options.projectKey] - Boost decisions from this project (R2.2).
 * @param {boolean} [options.includeSuperseded] - Also return superseded and
 *   reversed decisions (R2.3). Their `status` field labels them.
 * @param {number} [options.limit] - Max results, capped at MAX_RESULTS.
 * @returns {ReturnType<typeof scoreDecisions>} Empty when nothing reaches
 *   MIN_SCORE (R2.4).
 */
export function findMatches(query, decisions, { projectKey, includeSuperseded = false, limit = MAX_RESULTS } = {}) {
  const cap = Math.max(1, Math.min(Number(limit) || MAX_RESULTS, MAX_RESULTS));
  return scoreDecisions(query, decisions, { projectKey })
    .filter((match) => match.score >= MIN_SCORE)
    .filter((match) => includeSuperseded || match.status === 'active')
    .slice(0, cap);
}

/**
 * Overlap check used by `check-conflict` and the issue-created trigger (R3).
 *
 * Verdict rules:
 * - Only active decisions count. Superseded or reversed ones never appear in
 *   `matches` here and never raise a verdict.
 * - `likely` needs an active match >= LIKELY that has sources or a rationale
 *   (R3.3); without one the verdict drops to `possible`.
 * - `possible` needs an active match >= POSSIBLE.
 * - Otherwise `none`.
 *
 * @param {string} proposal - Proposal text or issue summary + description.
 * @param {object[]} decisions - All decisions (any status). Passing the full
 *   set keeps IDF, and therefore scores, consistent with find-decisions.
 * @param {object} [options]
 * @param {string} [options.projectKey]
 * @returns {{ verdict: 'none'|'possible'|'likely',
 *   matches: ReturnType<typeof scoreDecisions> }}
 *   `matches` holds active decisions scoring >= POSSIBLE, best first, at most
 *   MAX_RESULTS. It is empty when the verdict is `none`.
 */
export function checkConflict(proposal, decisions, { projectKey } = {}) {
  const byId = new Map((decisions ?? []).map((decision) => [decision.id, decision]));
  const matches = scoreDecisions(proposal, decisions, { projectKey })
    .filter((match) => match.status === 'active' && match.score >= POSSIBLE)
    .slice(0, MAX_RESULTS);

  let verdict = 'none';
  if (matches.length > 0) {
    const likelyWithEvidence = matches.some(
      (match) => match.score >= LIKELY && hasEvidence(byId.get(match.decisionId)),
    );
    verdict = likelyWithEvidence ? 'likely' : 'possible';
  }
  return { verdict, matches };
}
