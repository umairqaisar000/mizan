---
name: board
description: Open the Mizan board, a local page where the person picks several Linear tickets, an Opus lead plans them and spots clashes, and Claude workers build them in parallel in separate worktrees. Questions from every worker land on the board with the lead's suggestion. Use when the user wants to work on several tickets at once or asks for the board.
disable-model-invocation: true
---

Run `.mizan/.local/mizan board` in the background (it keeps running and opens the page at http://127.0.0.1:4646/). If the port is busy, the board is probably already open: tell the user the address.

Then tell the user, in a few lines:
- The first time, the page asks for a Linear personal API key. It is kept in `~/.mizan/linear.json`, readable only by them, and never in the repo.
- They tick tickets and press Start. The lead plans first and the workers start right after. Models can be changed next to the Start button.
- Each worker runs in auto mode on its own branch `mizan/<ticket>` in a folder next to the repo, and never commits or pushes. Questions show up under Needs you, with the lead's suggestion. Answers are saved as decisions with their name.
- Stopping the board stops its workers. They can resume them from the board later.

Do not start workers yourself from this session.
