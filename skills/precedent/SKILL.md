---
name: precedent
description: Check a team's recorded decisions before changing architecture, authentication, data stores or dependencies, before reopening a past discussion, and to record a confirmed decision. Uses the Precedent MCP tools check-conflict, find-decisions and record-decision.
---

# Precedent

Precedent remembers the decisions a team has already made, with the reasons and the options they rejected. Use it so you do not quietly undo or re-argue a settled choice.

## Finding the tools

The tools are named below by their base name: `check-conflict`, `find-decisions` and `record-decision`. Your MCP client may show them with an extra prefix or an environment suffix, for example `check-conflict_development`. Match by base name, call the tool exactly as your client lists it, and do not copy a full name from this file. If a tool is not listed, say so to the user and carry on without it.

## 1. Before a risky change: `check-conflict`

Call it BEFORE you plan or edit any of these:

- architecture (service boundaries, patterns, frameworks)
- authentication or authorization (providers, SSO, session handling)
- data stores (databases, schemas, caches, queues)
- dependencies (adding, replacing or upgrading a major version)

Input: `proposal` (required), one or two plain sentences describing what you are about to do. `projectKey` (optional), for example `PLAT`.

Output: a `verdict`, a list of `matches` (active decisions) and a `note`.

| verdict | what to do |
| --- | --- |
| `none` | Carry on. Say that no recorded decision was found. |
| `possible` | Read each match. Carry on only if it clearly does not concern your change. Otherwise treat it as `likely`. |
| `likely` | Stop. Tell the user which decision applies (title, decision, rationale, source links) and ask whether to follow it or replace it. Do not make the change first. |

The match is by words, not meaning. A `likely` verdict can be wrong and a `none` verdict can miss a related decision, so judge the content of each match yourself. Never say a change "contradicts" a decision unless the decision text actually says so.

## 2. Before reopening a discussion: `find-decisions`

Call it when the user, a ticket or a review comment asks "why did we choose X?" or proposes revisiting something.

Input: `query` (plain words; empty lists the most recent decisions), `projectKey` (optional), `includeSuperseded` (optional, `true` to include replaced decisions as history).

Quote the rationale and the rejected alternatives, and give the source links, so the user can see whether the reasons still hold.

## 3. After a confirmed choice: `record-decision`

Call it ONLY after the user has explicitly confirmed the decision in this conversation. Show them the title, decision and rationale first and wait for a yes. Never record your own suggestions, a guess at what the team decided, or a decision you only read about.

Required: `title`, `decision`, `rationale`.

Optional:

- `alternatives`: `option: reason; option: reason`
- `tags`: comma-separated, for example `auth, sso`
- `projectKey`
- `sourceUrls`: Jira issue keys such as `PLAT-12`, or links the user gave you from the same site. Never invent a link. Precedent checks that the user can open each source. If it says it couldn't find, open or confirm one, nothing was saved: tell the user which source failed and ask whether to correct it, retry, or save without a source. Never drop the source or swap in another key yourself.
- `decidedAt`: `YYYY-MM-DD`, only if the user gave one full date. Otherwise leave it empty (it defaults to today).

If the result includes `overlaps`, an active decision looks similar. Tell the user and let them decide. Do not retry with different wording to avoid the warning.

## Rules

- Report what the tools return. Do not invent decisions, reasons or links.
- Some decisions are hidden from the signed-in user because they cannot open the decision's source. A result may say so (`restrictedCount`, a note, or an entry with `redacted`). Tell the user in these words: "N decision(s) exist that you can't access, so they weren't checked." Hidden decisions are removed before anything is compared, so never call them related, relevant or matching, and never guess what they say. `none` can mean "none you can see".
- If a tool call fails or the user is not signed in, say so and continue without the answer. Do not guess.
- These three tools are the whole interface. Replacing or editing a decision is done by people in the Precedent ledger in Jira.
