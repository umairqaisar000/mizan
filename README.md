<p align="center">
  <img src="assets/icon.png" alt="Mizan icon" width="120">
</p>

<h1 align="center">Mizan</h1>

Mizan (ميزان, "balance" or "the scales") is a Claude Code plugin that makes AI-written code meet a human engineering standard. Install it once, switch it on per project, and every change goes through the same loop: plan, failing tests, implementation, browser QA, code and security review, and a plain-language change note. Every step is logged with who did it and when.

## What it does

| You get | How |
|---|---|
| Test-first development | A task cannot move to implementation until the test suite fails, and cannot leave it until the type check, lint and tests pass. Tests are locked while code is written. Going back to fix a test needs your approval (`mizan task back test`). |
| Browser testing | A QA agent drives a real Chrome via the bundled Chrome DevTools MCP server: user flows, console errors, failed requests, mobile and desktop layouts, keyboard use and Lighthouse accessibility. |
| No drift, no duplication | Each task has a plan with an explicit file scope, reviewed by a critic before any code. Edits outside the scope are warned or blocked. Reviewers look for duplicated and dead code. |
| Deep root cause analysis | `/mizan:fix` refuses to plan a fix until the root cause is proven with evidence, then requires a regression test and a full RCA document. |
| Readable code, no comments | Comments added to code are blocked (tooling directives such as `@ts-expect-error` are allowed). Standards demand clear names, explicit state and no hidden defaults. |
| Security on every change | Secrets in code are blocked. `.env` and key files cannot be read, searched or written. Risky shell commands are blocked or need your approval. New dependencies need your approval, whichever package manager is used. A security reviewer checks every diff against OWASP. |
| Claude cannot loosen its own rules | Changing Mizan's config, a task's phase or scope, or per-machine state needs your approval. If the config is broken, Mizan blocks edits until it is fixed instead of silently switching off. |
| Never assumes business decisions | Business, product, data and security questions are always asked with options and a recommendation. Technical inferences are announced. Both are recorded in `.mizan/decisions.md`. |
| Audit log | `.mizan/log.jsonl` records every task, phase change, decision and edit with date, author (from `git config user.name`), branch and commit. Edits made outside a task are logged too. |
| Plain-language change notes | Every finished task leaves `.mizan/changes/<date>-<task>.md`, which explains what changed, why, where, how it works and how to check it, for both technical and non-technical readers. |
| Continuity | A handoff file is refreshed at the end of every session and summarized at the start of the next. Corrections become permanent project rules with `/mizan:learn`. |
| Token efficiency | About 1.3k tokens always loaded. Skills, agents and standards load only when used. Hooks cost nothing. Cheaper models run search, tests, QA and writing; the strongest runs planning, RCA and review. Gate output is trimmed to the last lines. |

## Install

From a local folder:

```
/plugin marketplace add /path/to/mizan
/plugin install mizan@mizan
```

From GitHub, once hosted:

```
/plugin marketplace add <owner>/mizan
/plugin install mizan@mizan
```

Then, in each project where you want it:

```
/mizan:init     existing project
/mizan:new      brand new project
```

Mizan does nothing in a project until it is set up there.

Requirements: Node 18 or newer and git, on macOS or Linux. On Windows, use WSL.

## Commands

| Command | Use it for |
|---|---|
| `/mizan:build <feature>` | Any new feature or behaviour change |
| `/mizan:fix <bug>` | Any bug, with root cause analysis |
| `/mizan:quick <change>` | Small, low-risk changes (1 to 3 files, no business decisions) |
| `/mizan:board` | Pick several Linear tickets and have an Opus lead plan them while Claude workers build them in parallel |
| `/mizan:resume` | Pick up the answers to questions asked on the ticket and carry on |
| `/mizan:explain [task, file or "this week"]` | A plain explanation of what was done and why, ready for a standup, review or client question |
| `/mizan:decisions` | Review, accept or reverse what auto mode decided on its own |
| `/mizan:status` | What is in progress and blocked, and recent activity |
| `/mizan:digest [days]` | A plain summary of who changed what |
| `/mizan:handoff` | Leave notes for the next session or person |
| `/mizan:learn <rule>` | Turn a correction into a permanent project rule |
| `/mizan:pr` | A PR description from change notes, with an optional ticket update |
| `/mizan:doctor` | Check that the setup and tools are healthy |

The agents and skills drive the CLI at `.mizan/.local/mizan`, which you can also run yourself.

## Many tickets at once: the board

`/mizan:board` (or `mizan board`) opens a local page at http://127.0.0.1:4646/. One board serves all your repos: it works with every git repo in your workspace folder (the folder that holds the repo you start it from, remembered in `~/.mizan/board.json`; `--workspace <folder>` changes it). Tickets move across five lanes as cards:

- **To do.** Your open Linear tickets, with a search. Switch the list at the top to any open Linear project to see every open ticket in it, not only yours; search then stays inside that project. Tick the ones you want and press Start. The first time you pick a ticket from a Linear project, the board asks which repo that project is in and remembers it. A project can span several repos: each picked ticket has a Repo list, and Another repo adds one. A repo without Mizan has Set up Mizan here. The lead model (Opus 5.5 by default) and the worker model (Sonnet 5.5 by default, or "Lead picks" per ticket) sit right above the Start button, with the branch pull requests go into for each repo (`dev` by default, or any branch on origin). Every card shows its repo. Click a ticket's title to read it in full first, with its images (fetched from Linear through the board, so your key never reaches the page).
- **Up next.** The lead reads the code first: it picks feature, fix or quick change for each ticket, and holds back a ticket that touches the same code as another until that one is done. The held-back ticket then starts from the earlier ticket's branch, so it builds on that work.
- **Working.** Each card shows the step it is on, what it is doing now, the model and the cost, with a Stop button.
- **Needs you.** Questions from the workers. Press Answer to see the options, the worker's recommendation, the lead's suggestion and what the worker has done so far. Your answer is saved as a decision with your name and the card moves back to Working. Stopped or failed cards also land here, with Resume. If tests fail that the ticket did not touch and fail without its change too, the worker names them and the question offers Skip for this ticket: the board leaves those files out of that ticket's test runs and checks only (other tickets still run them), records who chose it, and names them in the pull request. Answering "skip" does the same. For a test runner the board does not know, set `commands.testSkipFlag` in `.mizan/config.json`, for example `"--exclude {file}"`. The tab title counts what is waiting, and "Turn on alerts" adds desktop notifications.
- **Checking.** When a worker finishes, the board checks the work itself before any pull request, so a worker cannot mark its own homework. It compares every test file with the copy it locked when the worker left the test phase (a changed, deleted or added test fails), looks for skipped, focused or emptied tests and changed test settings, takes the code change out to see that the new tests fail without it, runs the tests, lint and type check from `.mizan/config.json`, then plants up to ten small bugs in the changed lines (flipped comparisons, swapped true and false, changed numbers) and needs the tests to catch at least 60% of them (`gate.mutationThreshold` in the config changes that). The card shows a bar with one segment per check. If a check fails, the card goes to Needs you with what failed: Send back to the worker resumes it with the report (its tests stay locked), and Open the PR anyway opens it with the failure written into the pull request and your choice recorded. Every result is kept, one line per check run, in `~/.mizan/outcomes.jsonl`, so later the board can learn which checks catch real problems.
- **Ready for you.** The board commits the ticket's work on its own branch, pushes that branch and opens a pull request into the branch you picked, with the checks and their results in the description. The card shows "Review PR" with the link, and See the checks shows each result. Nothing is ever merged: merging is yours, after review.
- **Comments on the pull request.** While the board runs, it looks at each open pull request it made every 5 minutes, for review threads (CodeRabbit, other bots, people), reviews with text and failing GitHub checks. Anything new resumes the ticket's worker, which marks each item "fix" (must, should or minor) or "not needed", fixes what needs fixing test-first, and drafts a short reply for every item. The board runs its own checks on the fixes, then the card waits in Needs you as PR comments. Nothing is pushed or posted until you press Push and send: you can edit any reply, or send the round back to the worker with a note. The board then pushes the fixes to the same pull request, replies in each thread with the commit, resolves bot threads only (threads from people stay open for them), and answers reviews and failed checks in one comment. Check now on the card looks right away. Merged or closed pull requests are no longer watched.

Click any card to see what it decided, its branch and a link to the ticket.

The first time, it asks for a Linear personal API key. It is kept in `~/.mizan/linear.json`, readable only by you, never in the repo. Each worker runs in auto mode in its own git worktree next to its ticket's repo, up to four at once, starting from the latest pull request branch on origin. A new worktree gets your local `.env` files (never committed) and its packages installed with your lockfile, and each worker runs the app on its own port, so browser checks never collide. Before planning, the board reads each ticket's comments, attachments and parent ticket from Linear and gives them to the lead and the workers, and every worker also reads the ticket in Linear itself (images and linked tickets included) before it plans, whatever the project's context settings say. Decisions in the comments count as settled. If a worker is waiting on someone else (QA retesting, a reply on the ticket, a new build), it parks the ticket instead of asking you: the card moves to Up next as Parked, no worker runs, and the board checks the Linear ticket every two minutes. A new comment or a status change wakes the worker with exactly what changed. Answering "Keep waiting", or Just wait on any question, parks it the same way without posting anything, so the same question never comes back on its own. When the wait is on QA, Ask QA to retest (on the question or the parked card) opens a retest note for you to edit: the worker's own note if it wrote one, otherwise the lead writes it from the ticket, its comments, the worker's decisions and the latest commits; Send to QA and wait posts it on the ticket, moves the ticket to QA and assigns it, then parks it. Your own comment and status change do not wake it; QA's answer does. If the lead thinks QA cannot retest yet (the fix is not deployed, or it lives in another repo), it says so above the note and the button reads Send anyway. While a worker runs, the header and its card show what it is doing and in which file. Removing a ticket that another ticket waits for asks first, because the waiting one would then start on its own. If a worker finds the ticket needs no code change (already fixed, cannot be reproduced, or works as intended), it changes nothing and writes a short note for QA: what it checked, where the fix already is, and how to test it. The Done card then says "No fix needed". You review and edit the note, pick who reviews it and the status (both remembered on this computer, in `~/.mizan/board.json`), and Send to QA posts it as a comment on the ticket, then moves and assigns the ticket. Nothing is posted until you press Send. Workers never commit or push themselves; the board does that once, when a ticket is done. Pull requests need the GitHub CLI signed in (`gh auth login`); if it is missing, the Done card says so and has Try again. Only your own browser tab can talk to the board. Ctrl+C stops the board and its workers; Resume picks them up again.

## Guided and auto mode

| | Guided (default) | Auto |
|---|---|---|
| Plan approval | You approve it | Claude approves it and logs that no person has reviewed it yet |
| Business and product questions | Claude asks you, with options and a recommendation | Claude picks its recommendation, logs it as an auto decision, tells you, and keeps going |
| Security and privacy decisions | Asked | Still asked |
| Push, deploy, publish, data deletion, schema changes, new dependencies | Asked | Still asked |
| Tests first, tests locked, checks green, secrets and comments blocked | Enforced | Enforced |
| Where the work goes | Your current branch | A new `mizan/<task>` branch, uncommitted, never pushed |
| At the end | Summary | Summary plus a report of every decision made without asking |

Set the project default with `"mode"` in `.mizan/config.json` (changing it needs your approval), or choose per task: `/mizan:build add CSV export --auto`. Review what auto mode decided with `/mizan:decisions`. Accepting or reversing a decision always needs a person, and every decision and review is in the audit log.

### Asking on the ticket

Auto mode can ask its important questions on the task's ticket instead of guessing, then pause until they are answered. It is off until switched on:

```json
"tracker": { "name": "jira", "askQuestions": true, "answerers": [] }
```

- **What gets asked:** only what a person must supply (evidence, access, a reproduction) and important decisions: what users see or pay, how data is handled, legal or clinical rules, scope, anything costly to undo, and every security or privacy decision. Small choices are still decided and logged.
- **When:** in one comment at one checkpoint, right after the root cause analysis for a fix, or right after the plan is critiqued for a feature. Each question has an id, options, a recommendation and the reason.
- **Answers:** reply on the ticket, for example `Q-1a2b3c: B`. Run `/mizan:resume`, or `/loop 30m /mizan:resume` to check on a schedule. Only the ticket's assignee or creator (reporter in Jira) can answer, or the people listed in `answerers`. A comment that asks for something else, such as a deploy, is reported to you and not acted on.
- **Records:** `.mizan/decisions.md` and the audit log get the question, the options, the recommendation, who asked, who answered, what they said, what Claude did because of it, and links to both comments. The end-of-task report lists them too.
- Push, deploy, publishing, data deletion, schema changes and new dependencies still need your approval in the session, whatever the ticket says.

## Understanding what was done

Claude does most of the work, so Mizan makes sure the person running it can explain it.

- **"If someone asks you":** every change note ends with a one-sentence answer for non-technical people, a three-sentence technical answer, why this approach won, and the 3 to 5 questions you are likely to be asked, with answers.
- **Teach-back:** when a task closes, Claude explains it in plain words and offers two or three questions so you can explain it back. It corrects anything you misunderstood, and the log records that you understood it, or that you skipped it. Set `"learning": { "teachBack": "offer" }` (default), `"required"` (a task cannot close until you do) or `"off"`.
- **`/mizan:explain`:** ask about any task, file, ticket or period and get a plain explanation with references to the records.
- **Learning notes:** concepts you met during a task are explained in two sentences in `~/.mizan/learning.md`. It stays on your computer, and nothing is repeated.

## Learning from every task

Mizan keeps a record of why things were done and whether they worked, so lessons survive new tasks, new people and new models.

- **Predict, then check:** every plan says, before any code, which tests will start passing and what behaviour will change. The review marks each prediction HELD or MISSED, and misses are logged and shown in `/mizan:digest`.
- **Done means the goal is met:** the review marks every acceptance criterion MET or NOT MET with evidence. The task cannot pass review while any criterion is NOT MET, even when every test is green.
- **Rules with reasons:** `/mizan:learn` saves each rule with the problem it prevents. Rules build a track record (`mizan rule held`, `mizan rule recurred`), and `/mizan:doctor` flags rules to review: ones whose problem keeps coming back, ones learned with a different model than the team now uses, and ones that have not prevented anything in 60 days. Retiring a rule always needs a person.
- **Root causes remembered:** every RCA gets a short root cause label. Before a new investigation, `mizan causes <words>` finds the same cause in earlier fixes, and causes that keep coming back are flagged in the doctor and the digest.

## What each task costs

Mizan records the tokens each task used, including its subagents, and estimates the cost at Anthropic's API list prices. It reads Claude Code's own session transcript when each turn ends, so nothing extra is sent anywhere.

- `/mizan:status` shows the cost so far of the active task.
- When a task closes or is abandoned, the audit log gets a `task-cost` entry with the tokens and the estimate, by model and by person.
- `/mizan:digest` totals cost per task and per person.
- On a Claude subscription there is no per-token bill: read the estimate as how much of your usage the task took.
- Turn it off with `"log": { "trackUsage": false }`.

## Trackers

Mizan works with the tracker your team uses. Set it once in `.mizan/config.json`:

```json
"tracker": { "name": "jira" }
```

| Tracker | `name` | How Claude reaches it |
|---|---|---|
| Linear | `linear` (default) | Linear connector |
| Jira | `jira` | Atlassian connector |
| GitHub Issues | `github` | `gh` CLI |
| GitLab Issues | `gitlab` | `glab` CLI |
| Azure DevOps, Asana, ClickUp, Shortcut, monday.com, Notion | `azure-devops`, `asana`, `clickup`, `shortcut`, `monday`, `notion` | Their connector |
| Anything else | `other` | Its connector, if Claude has one |

The tracker is used for three things, each off until switched on: reading the ticket as context (`context.tracker`), asking auto mode's important questions (`tracker.askQuestions`), and offering a summary on the ticket when a task or PR is done (`tracker.postUpdates`). Older configs with a `linear` section keep working.

## Reading tickets, meetings and email

A project can let Claude read background for each task, read only. Each source is off until switched on in `.mizan/config.json`:

```json
"context": { "tracker": true, "granola": false, "gmail": false }
```

When a task starts with any source on, a context agent searches them for the ticket and the feature. It writes a short, cited summary to the task's `context.md`: what is being asked, the requirements, the decisions already made (which are then treated as settled, in auto mode too), and the open questions. The task cannot leave its first phase until that summary is filled in. The agent never posts, replies, sends or changes anything. It summarizes instead of copying, and leaves out personal, patient and production details. Each source needs its connector (your tracker, Granola, Gmail) to be available in Claude. If one is missing, the summary says so.

## Strictness

Set in `.mizan/config.json`.

| | light | standard | strict |
|---|---|---|---|
| Failing tests required before implementing | no | yes | yes |
| Tests locked during implementation | warn | block | block |
| Comments added to code | warn | block | block |
| Edits outside the plan's scope | allowed | warn | block |
| Edits with no active task | logged | logged | block |
| Stop with failing tests | allowed | blocked (3 retries) | blocked (3 retries) |
| Change note required | no | yes | yes |
| New dependency | allowed | ask | ask |
| Secrets, `.env`, keys, dangerous commands | block | block | block |

## What it adds to a project

```
.mizan/
  config.json       commands, strictness, options (commit this)
  project.md        project profile read at every planning step
  rules.md          rules learned from the team
  decisions.md      every question asked and inference made
  log.jsonl         audit log, append-only, merges cleanly across branches
  handoff.md        where things stand
  changes/          one plain-language note per finished task
  rca/              one root cause analysis per fix
  tasks/            plan, QA and review records per task
  .local/           per-machine state (git-ignored)
```

## CI

`mizan init --ci` adds `.github/workflows/mizan.yml`. It scans the pull request's commits for secrets with gitleaks, scans for new security findings with semgrep (existing findings do not fail the build), and checks that the pull request adds no code comments or secrets, includes a change note and a log entry, and passes the type check, lint and tests. It installs dependencies with whichever package manager the lockfile shows. This catches changes made by hand or with other tools too. Set the `MIZAN_REPOSITORY` repository variable to where Mizan is hosted (plus a `MIZAN_TOKEN` secret if that repository is private).

## Limits

Hooks are hard gates, and they fail closed: if a check cannot run, the action is blocked with an explanation. Instructions to agents are strong guidance with reviewers as a second line. Mizan reduces risk a great deal, but it cannot promise zero vulnerabilities, and a determined workaround (for example obfuscated shell commands) can get past pattern-based checks. Pair it with human review of the diff and with the CI workflow.

## Developing Mizan

```
npm test
claude plugin validate . --strict
claude --plugin-dir . plugin details mizan
```
