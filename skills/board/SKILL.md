---
name: board
description: Open the Mizan board, a local page where the person picks several Linear tickets, an Opus lead plans them and spots clashes, and Claude workers build them in parallel in separate worktrees. Questions from every worker land on the board with the lead's suggestion. Use when the user wants to work on several tickets at once or asks for the board.
disable-model-invocation: true
---

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/mizan.mjs" board` in the background (it keeps running and opens the page at http://127.0.0.1:4646/). It needs no setup in the current folder: it works across every git repo in the workspace folder, which is the folder holding the current repo the first time and is remembered after that (`--workspace <folder>` changes it). If the port is busy, the board is probably already open: tell the user the address.

Then tell the user, in a few lines:
- The first time, the page asks for a Linear personal API key. It is kept in `~/.mizan/linear.json`, readable only by them, and never in the repo.
- The lead and every worker see each ticket's comments, attachments and parent ticket, and each worker reads the ticket in Linear before planning.
- To do shows their open tickets, or every open ticket in one Linear project picked at the top. They tick tickets and press Start. The lead plans first and the workers start right after. Models and the branch pull requests go into (`dev` by default) sit next to the Start button.
- Each worker runs in auto mode in its own worktree next to the repo. Questions show up under Needs you, with the lead's suggestion. Answers are saved as decisions with their name.
- Tests that fail without the ticket's change too can be skipped for that ticket only, from the question (Skip for this ticket). The board changes that ticket's test command, never the worker, and the pull request names the skipped files.
- A worker waiting on someone else (QA, a reply, a build) parks the ticket instead of asking. The board checks Linear every two minutes and wakes it on a new comment or a status change. "Keep waiting" or Just wait on a question parks it too, posting nothing. Ask QA to retest has the lead write the retest note (unless the worker wrote one), then posts it after the person reviews it, moves the ticket to QA, assigns it, and parks it until QA answers. If the fix is not deployed yet, the lead warns above the note instead of writing that into it.
- Removing a ticket that another one waits for asks first, since the waiting ticket would start on its own.
- One board serves every repo. The first time the person picks a ticket from a Linear project, the board asks which repo the project is in and remembers it; a project can span several repos, and each picked ticket has a Repo list to choose between them. A repo without Mizan shows Set up Mizan here, which runs init there (its new files are left uncommitted). Each ticket's worktree, base branch and pull request belong to its own repo.
- If no code change is needed, the worker writes a note for QA instead. The person reviews it on the Done card, and Send to QA posts it on the ticket, moves it to the chosen status and assigns the chosen person. Nothing is posted before they press Send.
- When a worker finishes, the board checks the work itself first: tests unchanged since they were locked, no skipped or weakened tests, the new tests fail without the code change, tests, lint and type check pass in its own run, and the tests catch small bugs planted in the changed lines. A failure goes to Needs you with Send back to the worker or Open the PR anyway (recorded in the pull request). Results are kept in `~/.mizan/outcomes.jsonl`.
- After the pull request opens, the board watches it every 5 minutes. New review comments and failing checks resume the worker, which sorts each into fix or not needed, fixes test-first and drafts replies. The person reviews and edits the replies on the board; only then does the board push, reply, resolve bot threads (never people's) and comment. It never merges.
- When a ticket passes, the board commits it on its own branch, pushes the branch and opens a pull request into the chosen branch, with the check results in the description. The Done card links to it. Nothing is ever merged. This needs `gh auth login`.
- Stopping the board stops its workers. They can resume them from the board later.

Do not start workers yourself from this session.
