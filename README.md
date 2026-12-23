# Precedent

Precedent is a Forge app that remembers the decisions your team has made and warns you before you decide the same thing again. It stores each decision with its reason, the options that were rejected and links to where it was made. It then checks new work against that memory in Jira, in Rovo chat and from external coding agents.

> The visibility rules described under "Known limitations" are covered by unit tests and are live-tested only with one account on the development site.

## What it does

| Where | What you get |
| --- | --- |
| **Rovo agent "Precedent"** | Ask "Has this already been decided?" or describe planned work. The agent searches the decision ledger, explains whether the plan really contradicts an earlier decision, and cites the sources. It can also record a decision, replace an old one, and extract decisions from a Confluence page or a Jira issue (it only proposes them; you choose which to save). |
| **Decision Ledger** (Jira, Apps menu) | One page to search, filter, read, replace and delete decisions, with an Alerts tab and buttons to load and remove demo data. |
| **Issue panel** (Jira, on every issue) | Earlier decisions that may apply to the issue you are looking at, with Reaffirm and Supersede buttons. |
| **Automatic comment** (Jira) | When an issue is created and looks like an earlier decision, Precedent posts one short comment with the decision title, a match label and source links. |
| **Rovo MCP tools** (external agents) | `find-decisions`, `check-conflict` and `record-decision` for MCP-compatible clients such as Kiro or Claude Code. A ready-made skill file for coding agents is in [`skills/precedent/SKILL.md`](skills/precedent/SKILL.md). |

Atlassian products and platform features used: **Jira** (global page, issue panel, issue-created trigger, comments), **Confluence** (reading pages as the signed-in user), **Rovo** (agent and `rovo:mcp` module), and Forge storage (Custom Entity Store).

## Instructions for judges

### What you need

- An Atlassian Cloud site with **Jira**. Confluence is optional and is only needed to read Confluence pages.
- **Rovo enabled** on the site if you want to use the agent or external MCP tools. The ledger, issue panel, automatic comment and demo data do not need Rovo (see "What works without Rovo or Confluence" below).
- Jira site administrator rights. The install screen only lists Jira sites that the person administers. On a brand-new site, a site admin may also need to be in the `jira-admins-<site>` Jira admin group before the site appears in the list.
- At least one Jira project where you can create issues. A Confluence space is only needed for the optional page-extraction step.

### 1. Install

1. Open the install link provided in the Devpost submission.
2. Choose your site and install on **Jira**. Approve the permissions screen.
3. If the site is not listed, confirm that you administer the Jira site and, on a brand-new site, that you are in the `jira-admins-<site>` Jira admin group.
4. Continue with step 2 before you test anything that reads Confluence.

### 2. Connect Confluence (needed for "extract decisions from a page")

Precedent can be installed on a Jira-only site. Confluence is optional; connect it only when you want Precedent to read Confluence pages.

1. Go to Atlassian Administration, then **Apps**, then **Sites**, then your site, then **Connected apps**.
2. Open **Precedent** and connect it to **Confluence**. The connect button label may differ between Atlassian environments.

Everything else in this README works without this step.

### 3. Load the demo data

1. In Jira, open the **Apps** menu and choose **Decision Ledger**.
2. Choose **Load demo data**. This creates 10 sample decisions (2 of them superseded). They are flagged as demo records. Loading twice does not create duplicates.

### 4. Run the scripted demo

Start with the Jira-only check below after loading the demo data. The agent steps are optional and require Rovo. The production agent has not been verified on a fresh site; its expected responses below describe the demo, not a confirmed result on that setup.

**A. Automatic comment and issue panel**
1. Create a Jira issue titled `Migrate auth to a new provider`.
2. Expect a **Strong match** comment from Precedent within about a minute. Jira delivers the issue-created event in the background; refresh the issue to see the comment.
3. Open the **Precedent** panel to see the matching decision. Choose **Reaffirm** to keep it or **Supersede** to replace it (a reason is required). If you plan to try the agent or MCP demo next, leave the sample decision active.

**B. Ask the agent**
1. Open Rovo chat from Atlassian Home at `home.atlassian.com`, open the agent selector and pick **Precedent**. On a new free Jira site, the Rovo button may not appear in the Jira top bar.
2. Type: `We want to migrate auth to a new provider. Has this been decided?`
3. Expect: a likely overlap with **Keep our current SSO auth provider** (Jira screens label this "Strong match"), its rationale (customers would have to re-link accounts), the rejected options (Auth0, in-house) and a source. The agent says in its own words whether the plan contradicts the decision.

**C. Record a decision, check its source, and get an overlap warning**
1. Pick **any existing issue key on your site** (open any issue and copy its key). The steps below call it `<KEY>`.
2. Ask the agent: `Record a decision: use Auth0 for the partner portal login. Reason: the pilot went well. Source: <KEY>.`
3. Rovo shows a review card before the action runs. Approve it.
4. Expect: Precedent first checks, as you, that you can open `<KEY>`. The decision is saved with that issue as its source, and if it resembles an active decision, the agent names that decision and asks whether the new one replaces it. The warning is based on shared words only, and the agent says so.
5. Now try a key that does not exist on your site (for example the project key of any project, followed by `-99999`). Expect: nothing is saved, the agent says it couldn't find or open that key, and asks whether you want to correct it or save without a source. Answer "save without a source" and the decision is saved with no source.

**D. Extract decisions from a page (needs step 2)**
1. Create a Confluence page that contains a line such as `Decision: we will keep Redis for caching because Memcached lacks persistence.` and the plain line `Lunch is at noon on Friday.`
2. Ask the agent: `What was decided on this page? <page link>`
3. Expect: the agent lists only the real decision, with the reason it found, and asks which ones to save. The lunch line is not offered. If a page has no decision, the agent says "No decisions found" and offers nothing to save.

**E. Use it from a coding agent (optional, see the next section)**

**F. Clean up**
After any optional steps you want to try, choose **Remove demo data** in the Decision Ledger. Only demo records are deleted. Delete any decision you created in the demo from the ledger.

### 5. Optional: connect an external coding agent over MCP

External MCP access is a Forge **Preview** feature and is off by default. Rovo must be enabled on the site. External MCP has not been verified on a fresh site.

1. As an admin, go to Atlassian Administration, then **Apps**, then **Sites**, then your site, then **Connected apps**.
2. Choose **View app details** for Precedent, open **Tools**, and turn on `find-decisions`, `check-conflict` and `record-decision`.
3. Add this URL as a remote MCP server in your client (for example in Kiro's `mcp.json`):

   ```json
   {
     "mcpServers": {
       "precedent": {
         "url": "https://mcp.atlassian.com/forge/9aa50742-1c3f-419b-82ae-621f3489e96f"
       }
     }
   }
   ```

4. A browser window opens. Pick your site, review the tools and approve.
5. Ask the client: `Use the precedent check-conflict tool. We plan to migrate auth to a new provider.`
6. Expect: verdict `likely` and the SSO decision. A client may show the tool names with a prefix or suffix, so look for the name that starts with `check-conflict`.
7. Copy [`skills/precedent`](skills/precedent) into the client's skills folder (in Kiro: `.kiro/skills/precedent/`) so the agent knows when to call each tool and asks you before it records anything.

If the client says the app "is not allowed to expose its tools", turn the tools off and on again in step 2. MCP calls also use Rovo credits from your organisation's shared pool, according to the Atlassian admin documentation.

### 6. Optional: connect the Teamwork Graph (so decisions show up in Rovo Search)

This step needs an **organization admin** to create the connection. It is optional: skip it and everything above still works.

1. Go to Atlassian Administration.
2. Choose **Apps**, then **Sites**, then your site, then **Connected apps**.
3. Find **Precedent** and choose **View app details**.
4. Open the **Connections** tab.
5. Under **Teamwork Graph connectors**, choose **Connect** next to Precedent.
6. Enter a connector nickname (for example "Precedent decisions"). The screen summarises what the connector does with data. Expect it to say that permissions are **not** replicated, which means what Precedent sends is visible to everyone on the site. Choose **Connect**.

Once connected, you can choose **Sync to Teamwork Graph** in the Decision Ledger to request a sync of eligible decisions. The graph connection and sync have not been verified on a fresh site.

To undo it, disconnect the connector on the same screen. Live removal of indexed documents after disconnecting has not been verified.

## What works without Rovo or Confluence

| Missing | What still works | What stops, and what the user sees |
| --- | --- | --- |
| **No one creates the Teamwork Graph connection** | Everything. The graph is an extra copy and nothing depends on it. | Nothing is sent to the Teamwork Graph and no call to it is made. Decisions do not appear in Rovo Search. "Sync to Teamwork Graph" on the Decision Ledger says "Not connected yet" and where an organization admin creates the connection. |
| **Rovo not enabled** | Decision Ledger, issue panel, automatic comment, demo data. None of these call Rovo. | The Precedent agent is not available in Rovo chat. External MCP tools cannot be used. |
| **Confluence not connected** | Demo data, decisions that have no source, and decisions whose sources are Jira issues. Jira issues can still be used as sources. | Asking the agent to read a Confluence page returns: "Precedent is not connected to Confluence on this site yet, so it cannot read pages. A site admin needs to connect it (Atlassian administration > Apps)." **Decisions that cite a Confluence page are also shown as restricted to everyone**, because Precedent cannot check whether the person may open the page (see "Visibility" below). Connecting Confluence fixes this straight away. |

## Known limitations

- **Matching is based on words, not meaning.** The overlap check compares shared words and word pairs. It can miss a related decision that uses different words, and it can flag one that only shares vocabulary. The thresholds (0.22 "possible", 0.30 "likely") were tuned on a small set of sample decisions and proposals (see `tests/fixtures`), not on real team data. The agent is told to judge meaning itself, and the automatic comment never claims a contradiction.
- **Scale.** Each check reads and scores all decisions of a status in memory and returns at most 5 matches. Reading stops at 5,000 decisions per status. This suits a team's decision log, not a company-wide archive. Source pages and issues are read up to 20,000 characters; longer ones are cut and the agent says so. Each request also asks Atlassian whether the person may open the decisions' sources, at most **25 distinct sources per request**. A decision whose source is over that limit is shown as restricted ("could not confirm"), never unchecked. A site with more than 25 distinct real sources will therefore see some decisions as restricted until the checks are cached across requests (not built).
- **Sources are checked when you save.** `record-decision` and `supersede-decision` check, as you, that you can open each source before they save. A Jira issue key that does not exist, or a page you cannot open, is refused (nothing is saved) and the agent asks whether to correct it or save without a source. If Atlassian cannot confirm the source (an error, a rate limit, or Confluence not connected), nothing is saved either, and the agent suggests trying again or saving without a source. A source you could open when you saved it can still become restricted later, if its permissions change.
- **The Teamwork Graph copy is minimal, optional, and only for decisions visible to everyone.** Once an organization admin creates the connection (see step 6 above), Precedent copies decisions into the Teamwork Graph so they can be found in Rovo Search and cited by Rovo agents. Only decisions that need no permission check are sent: demo decisions and decisions with no source. A decision with a Jira issue or Confluence page as a source is never sent. What is sent is the title, the status and a link to the Decision Ledger. The rationale, the decision text, rejected options, tags and owner are never sent. The connector cannot check who is searching, so everyone on the site can see what was sent (the connector declares `replicatesPermissions: false` on the admin screen). On a site where nobody creates the connection nothing is ever sent, and nothing else changes.
  - **It is best effort.** The graph connector is designed to follow ledger changes, but deleting or superseding a decision in the live graph has not been verified; the tests for this use a fake graph. If the graph is unreachable, the app is designed not to block recording, replacing or deleting decisions. "Sync to Teamwork Graph" retries failed deletes and reports counts, but fresh-site sync has not been verified.
  - **Disconnecting clears the saved connection.** The app leaves cleanup of indexed documents to Atlassian; that cleanup has not been verified live.
- **Anyone can delete.** There are no roles. Any signed-in user of the site who can use the app can delete, replace or record decisions in the Decision Ledger. They cannot delete, replace or reaffirm a decision shown to them as restricted.
- **Visibility.** Precedent checks, as the signed-in person, whether they can open every source of a decision (the Confluence page or Jira issue). A decision is shown in full only if all its sources, including sources inherited from a replaced decision, can be opened. Otherwise it is replaced by a restricted entry that says "A decision exists that you can't access, so it wasn't checked." and gives no text, date, owner or source. Precedent never calls a hidden decision "related": it is removed before anything is compared, so there is no way to know whether it matters to your question. This happens before searching and ranking, so restricted text cannot influence matches, scores or matched words. The check fails closed: any answer other than a clear "yes" (a 500, a timeout, a missing Confluence connection or consent, or the 25-source limit) hides the decision. Demo sources always pass. What this means in practice:
  - **"No match" means "no match you can see."** Restricted decisions are not searched. Conflict checks and searches say how many were left out, in these words: "N decision(s) exist that you can't access, so they weren't checked."
  - **The ledger** lists restricted decisions as grey "Restricted decision" rows. They count under "Restricted decisions" in the summary strip and in the "Decisions (N)" total, but not under Active, Superseded or Open alerts. Their alerts are not shown.
  - **Alerts still name issues.** The Alerts tab lists the issue key of every alert on a decision you can see, even if you cannot open that issue. Issue visibility is not checked.
  - **The automatic comment cannot check the reader.** It is posted by the app when an issue is created, with no signed-in person to check. It is kept to the decision title, a match label and source links, never the rationale. A decision title, and the source link, can therefore appear on an issue for someone who cannot open the original source.
   - **Over MCP** the same checks run as the person who signed in to the MCP client. This has not been verified on production for decisions with real sources; if Atlassian refuses those checks, such decisions appear as restricted there (demo decisions are unaffected).
- **The automatic comment is delayed and minimal.** In the fresh-site demo it appeared within about a minute. Jira delivers events in the background, so timing can vary. The app posts the comment and is designed to avoid duplicates on repeat delivery.
- **Confluence connection cannot be undone casually.** An app that supports more than one Atlassian product cannot go back to Jira-only while it has installations, and Atlassian lists such apps on the Marketplace only as paid apps. This does not affect an install link.
- **External MCP is a Preview feature.** The admin toggle, the endpoint and the tool names may change.
- **Data stays in your site.** Decisions live in Forge storage for your installation. The app declares no external egress and calls no third-party service or LLM; all language reasoning is done by Rovo.

## How this meets the Forge technology requirement

Precedent is built entirely on Atlassian Forge and has a Forge manifest with these modules: `rovo:agent`, `rovo:mcp`, `action`, `jira:globalPage`, `jira:issueContext` (UI Kit), `trigger` (`avi:jira:created:issue`) and `function`. It integrates Jira, Confluence and Rovo. It stores data in Forge's Custom Entity Store (`storage:app`), reads pages and issues as the signed-in user, and declares no `permissions.external` egress, so all processing runs on Atlassian infrastructure (the deploy output reports the app as eligible for the Runs on Atlassian program).

Scopes: `storage:app`, `read:jira-work`, `write:jira-work` (read the new issue and post the comment) and `read:page:confluence` (read a page as the user).

Bonus prize categories this entry fits: **Best Agents** (`rovo:agent` with reusable actions) and **Best app with Atlassian MCP** (`rovo:mcp` plus `skills/precedent/SKILL.md`).

## What Precedent logs

Precedent writes short log lines through Forge's logging. The developer of the app can read them with Forge's tools and the developer console. The app declares no external egress, so the lines are not sent to any logging service of its own.

**What is logged**
- **Jira issue keys** (for example `PLAT-12`): the issue a check or the automatic comment was about.
- **Comment ids**: the id of the comment Precedent posted.
- **Decision ids**: the generated ids (`d_…`), never the decisions.
- **Counts and result words**: how many decisions were sent to Teamwork Graph, accepted or rejected, "no overlap", "repeat delivery", and similar.
- **The structure of a Teamwork Graph test request**: field names, value types, the length of each text and a few fixed words (such as the document category), never the text itself. This is written only by the development-only diagnostics, which cannot run on a production install.
- **Error kinds**: the error's name and HTTP status (for example `HTTP 403`), and the kind of source (Jira issue or Confluence page) a permission check could not confirm.
- **Short error text from Atlassian** when a call fails: an HTTP status and, for a failed comment, up to 300 characters of Jira's reply. This text describes the problem. Precedent adds no decision text to it, but the wording is Atlassian's.

**What is never logged**
- Decision titles, decision text, rationales, rejected alternatives, tags or owners.
- Jira issue summaries, descriptions or comments, and Confluence page text.
- What people ask the agent: questions, proposals and search words.
- The text of the automatic comment.
- Account ids, names or email addresses.

Forge and Atlassian may keep their own platform records of when functions ran. Those are outside what Precedent writes.

A test reads the source code and fails if a log line could include a decision field, issue text, a search or proposal text, or an account id.

## For maintainers

```
npm test        # unit tests (vitest)
forge lint      # validate manifest.yml
```

The code is vanilla JavaScript with `@forge/react` UI Kit components only. Deterministic code does storage, retrieval and scoring; the Rovo agent does the language reasoning.
