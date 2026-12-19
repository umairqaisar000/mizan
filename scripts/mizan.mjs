#!/usr/bin/env node
import { parseArguments } from './lib/arguments.mjs';
import { runBoard } from './commands/board.mjs';
import { runCi } from './commands/ci.mjs';
import { runDecisions } from './commands/decisions.mjs';
import { runDoctor } from './commands/doctor.mjs';
import { runHandoff } from './commands/handoff.mjs';
import { runConcepts, runUnderstood } from './commands/learning.mjs';
import { runInit } from './commands/init.mjs';
import { runDecision, runLog } from './commands/records.mjs';
import { runRule } from './commands/rules.mjs';
import { runCauses } from './commands/causes.mjs';
import { runDigest, runStatus, runWhoami } from './commands/reports.mjs';
import { runQuestions } from './commands/questions.mjs';
import { runScope } from './commands/scope.mjs';
import { runTask } from './commands/task.mjs';

const COMMANDS = {
  init: { run: runInit, usage: 'init [--strictness light|standard|strict] [--ci] [--refresh-commands]' },
  task: { run: runTask, usage: 'task start <slug> --title <title> [--kind feature|fix|quick] [--ticket ID] [--auto|--guided] | next | set-ui yes|no | back <phase> <reason> | block <question> | unblock [answer] | resume <id> | abandon <reason> | clear | show' },
  scope: { run: runScope, usage: 'scope add <path> --reason <why> | remove <path> | list' },
  log: { run: runLog, usage: 'log <summary> [--files a,b]' },
  decision: { run: runDecision, usage: 'decision <text> --kind asked|inferred [--answer <answer>] | --kind auto --category <category> --chosen <option> --options "a | b" --reason <why>' },
  decisions: { run: runDecisions, usage: 'decisions [list] | accept <id> [note] | reverse <id> <reason>' },
  questions: { run: runQuestions, usage: 'questions [list] | add <question> --category <category> --options "a | b" --recommend <option> --why <why> | posted --link <url> | answer <Q-id> --by <who> --answer <what they said> --decision <what you will do> --link <url>' },
  understood: { run: runUnderstood, usage: 'understood <what the person explained back and what was corrected> | understood --skipped <reason>' },
  concepts: { run: runConcepts, usage: 'concepts [list] | add <term> --explain <two plain sentences>' },
  rule: { run: runRule, usage: 'rule [list] | add <rule text> --why <problem it prevents> [--from <task id>] | held <id> <what it prevented> | recurred <id> <how the problem came back> | retire <id> <reason>' },
  causes: { run: runCauses, usage: 'causes [words to search for]' },
  status: { run: runStatus, usage: 'status' },
  digest: { run: runDigest, usage: 'digest [--days 7]' },
  handoff: { run: runHandoff, usage: 'handoff' },
  doctor: { run: runDoctor, usage: 'doctor' },
  whoami: { run: runWhoami, usage: 'whoami' },
  board: { run: runBoard, usage: 'board [--workspace <folder>] [--port 4646] [--no-open]' },
  ci: { run: runCi, usage: 'ci [--base origin/main]' },
};

function usageText() {
  return ['Usage: mizan <command>', ...Object.values(COMMANDS).map(({ usage }) => `  mizan ${usage}`)].join('\n');
}

function main() {
  const [commandName, ...rest] = process.argv.slice(2);
  const command = COMMANDS[commandName];
  if (!command) {
    process.stdout.write(`${usageText()}\n`);
    process.exitCode = commandName ? 1 : 0;
    return;
  }
  try {
    const output = command.run(parseArguments(rest));
    if (output) process.stdout.write(`${output}\n`);
  } catch (error) {
    process.stderr.write(`mizan ${commandName}: ${error.message}\n`);
    process.exitCode = 1;
  }
}

main();
