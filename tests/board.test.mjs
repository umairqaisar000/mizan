import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { linearKeyFile, saveLinearKey } from '../scripts/board/linear.mjs';
import { createBoard, failureReason, parseQuestion, runsReadyToStart, sharedFiles } from '../scripts/board/runs.mjs';
import { hasToken, isAllowedHost, startBoardServer } from '../scripts/board/server.mjs';

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(pluginRoot, 'scripts', 'mizan.mjs');
let projectRoot;
let home;
let fakeClaude;

const FAKE_CLAUDE = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (args.includes('--json-schema')) {
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
  const plan = { summary: 'Two small tickets.', tickets: [
    { identifier: 'ENG-1', kind: 'quick', model: 'haiku', wave: 1, likelyFiles: ['a.js'], risk: 'low', note: 'Keep it small.' },
    { identifier: 'ENG-2', kind: 'quick', model: 'sonnet', wave: 2, likelyFiles: ['a.js'], risk: 'medium', note: 'Runs after ENG-1.' },
  ], conflicts: [{ tickets: ['ENG-1', 'ENG-2'], why: 'Both change a.js.' }] };
  const review = { suggestion: 'A', reason: 'Matches the other ticket.', notes: [{ text: 'ENG-1 asked a pricing question.', level: 'warn' }] };
  say({ type: 'result', is_error: false, total_cost_usd: 0.5, structured_output: schema.required.includes('tickets') ? plan : review });
} else {
  const ticket = args[1].split(' ')[1];
  const run = (...cliArgs) => execFileSync(process.execPath, [${JSON.stringify(cli)}, ...cliArgs], { env: process.env, stdio: 'ignore' });
  if (args.includes('--session-id')) {
    run('task', 'start', ticket.toLowerCase(), '--title', 'Ticket ' + ticket, '--kind', 'quick', '--ticket', ticket, '--auto');
    run('task', 'block', 'Round up or down? Options: A | B. Recommended: A, because it is simpler.');
  }
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { description: 'Running tests' } }] } });
  say({ type: 'result', result: 'Waiting.', total_cost_usd: 0.25 });
}
`;

function git(...args) {
  return execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8' });
}

async function waitFor(check, what, debug = () => '') {
  for (let attempt = 0; attempt < 1500; attempt += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`Timed out waiting for ${what}. ${debug()}`);
}

before(() => {
  const sandbox = mkdtempSync(join(tmpdir(), 'mizan-board-'));
  projectRoot = join(sandbox, 'shop');
  home = join(sandbox, 'home');
  fakeClaude = join(sandbox, 'fake-claude.cjs');
  writeFileSync(fakeClaude, FAKE_CLAUDE);
  chmodSync(fakeClaude, 0o755);
  execFileSync('mkdir', ['-p', projectRoot]);
  delete process.env.NODE_TEST_CONTEXT;
  process.env.MIZAN_HOME = home;
  process.env.CLAUDE_PROJECT_DIR = projectRoot;
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Board Person');
  git('config', 'user.email', 'board@example.com');
  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ name: 'shop', type: 'module', scripts: { test: 'node --test' } }));
  execFileSync(process.execPath, [cli, 'init'], { cwd: projectRoot, stdio: 'ignore' });
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
});

after(() => {
  rmSync(dirname(projectRoot), { recursive: true, force: true });
});

test('a crashed worker shows the error line, not the end of the stack trace', () => {
  const nodeCrash = [
    'node:child_process:1000',
    '    throw err;',
    '    ^',
    '',
    'Error: Command failed: node mizan.mjs task start eng-412',
    '    at checkExecSyncError (node:child_process:891:11)',
    '    at execFileSync (node:child_process:1022:15) {',
    "  status: 1,",
    '}',
    '',
    'Node.js v23.6.1',
  ].join('\n');
  assert.equal(failureReason(nodeCrash, 1), 'Error: Command failed: node mizan.mjs task start eng-412');
  assert.equal(failureReason('API Error: 529 Overloaded\n', 1), 'API Error: 529 Overloaded');
  assert.equal(failureReason('something odd happened\n', 1), 'something odd happened');
  assert.equal(failureReason('', 2), 'Claude stopped with code 2.');
});

test('a worker question is split into the question, options and recommendation', () => {
  assert.deepEqual(parseQuestion('Round up or down? Options: Up | Down. Recommended: Up, because refunds stay whole.'), {
    question: 'Round up or down?',
    options: ['Up', 'Down'],
    recommended: 'Up',
    why: 'refunds stay whole.',
  });
  assert.deepEqual(parseQuestion('Can I get staging access?'), { question: 'Can I get staging access?', options: [], recommended: null, why: null });
});

test('a ticket waits only for the tickets it clashes with, and at most four workers run', () => {
  const run = (id, status, waitsFor = []) => ({ id, batchId: 'b', status, waitsFor, ticket: { identifier: id } });
  assert.deepEqual(runsReadyToStart([run('a', 'running'), run('c', 'running'), run('b', 'waiting', ['a'])]).map((r) => r.id), []);
  assert.deepEqual(runsReadyToStart([run('a', 'done'), run('c', 'running'), run('b', 'waiting', ['a'])]).map((r) => r.id), ['b']);
  assert.deepEqual(runsReadyToStart([run('a', 'needs-you'), run('b', 'waiting', ['a'])]).map((r) => r.id), []);
  assert.deepEqual(runsReadyToStart([run('b', 'waiting', ['removed'])]).map((r) => r.id), ['b']);
  const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => run(id, 'waiting'));
  assert.equal(runsReadyToStart([run('x', 'running'), ...many]).length, 3);
});

test('files changed by two tickets are flagged', () => {
  const runs = [
    { ticket: { identifier: 'ENG-1' }, touchedFiles: ['a.js', 'b.js'] },
    { ticket: { identifier: 'ENG-2' }, touchedFiles: ['a.js'] },
  ];
  assert.deepEqual(sharedFiles(runs), [{ file: 'a.js', tickets: ['ENG-1', 'ENG-2'] }]);
});

test('the Linear key is stored outside the repo, readable only by the owner', () => {
  saveLinearKey('lin_api_test');
  assert.equal(linearKeyFile(), join(home, 'linear.json'));
  assert.equal(statSync(linearKeyFile()).mode & 0o777, 0o600);
  rmSync(linearKeyFile());
});

test('the board only answers its own page, on 127.0.0.1, with its token', async () => {
  assert.equal(isAllowedHost('127.0.0.1:4646', 4646), true);
  assert.equal(isAllowedHost('evil.example:4646', 4646), false);
  assert.equal(hasToken('abc', 'abc'), true);
  assert.equal(hasToken('abd', 'abc'), false);
  assert.equal(hasToken(undefined, 'abc'), false);

  const board = { snapshot: () => ({ runs: [] }), stopAll() {}, start: () => { throw new Error('should not run'); } };
  const { url, token, stop } = await startBoardServer({ projectRoot, pluginRoot, port: 0, board });
  try {
    const page = await fetch(url).then((response) => response.text());
    assert.match(page, new RegExp(token));
    assert.equal((await fetch(`${url}api/state`)).status, 401);
    assert.equal((await fetch(`${url}api/batches`, { method: 'POST', body: '{}' })).status, 401);
    const state = await fetch(`${url}api/state`, { headers: { 'x-mizan-token': token } }).then((response) => response.json());
    assert.equal(state.project.name, 'shop');
    assert.equal(state.linear.connected, false);
  } finally {
    stop();
  }
});

test('a batch is planned by the lead, runs in waves in worktrees, and answers are recorded', async () => {
  const board = createBoard({ projectRoot, pluginRoot, claudeCommand: fakeClaude });
  const tickets = ['ENG-1', 'ENG-2'].map((identifier) => ({ id: identifier, identifier, title: `Ticket ${identifier}`, description: 'Do it.', url: `https://linear.app/x/${identifier}` }));
  board.start(tickets, { leadModel: 'opus', workerModel: 'lead' });
  assert.throws(() => board.start(tickets), /already on the board/);
  await waitFor(() => board.snapshot().batches[0].status === 'running', 'the plan');
  assert.match(board.snapshot().notes.map((note) => note.text).join(), /ENG-1 and ENG-2 touch the same code/);
  const first = await waitFor(() => board.snapshot().runs.find((run) => run.ticket.identifier === 'ENG-1' && run.status === 'needs-you'), 'the first question', () => JSON.stringify(board.snapshot().runs.map(({ status, error, worktree, activity }) => ({ status, error, worktree, activity }))));
  assert.equal(board.snapshot().runs.find((run) => run.ticket.identifier === 'ENG-2').status, 'waiting');
  assert.equal(first.model, 'haiku');
  assert.equal(first.branch, 'mizan/eng-1');
  assert.equal(basename(first.worktree), 'ENG-1');
  assert.ok(existsSync(join(first.worktree, '.mizan', 'config.json')));
  assert.deepEqual(first.question.options, ['A', 'B']);
  assert.equal(first.costUsd, 0.25);

  await waitFor(() => board.snapshot().runs[0].question?.lead, 'the lead suggestion');
  assert.equal(board.snapshot().runs[0].question.lead.suggestion, 'A');
  assert.match(board.snapshot().notes.map((note) => note.text).join(), /pricing question/);

  board.answer(first.id, 'A');
  await waitFor(() => board.snapshot().runs[0].status === 'needs-you' && board.snapshot().runs[0].costUsd === 0.5, 'the resumed worker');
  const log = readFileSync(join(first.worktree, '.mizan', 'log.jsonl'), 'utf8');
  assert.match(log, /Round up or down\?.*-> A \(answered on the Mizan board\)/);
  assert.match(log, /"type":"task-unblocked"/);
  assert.match(log, /Board Person/);
  assert.ok(board.snapshot().runs[0].timeline.some((entry) => entry.type === 'decision'));

  board.dismiss(first.id);
  await waitFor(() => board.snapshot().runs.find((run) => run.ticket.identifier === 'ENG-2')?.status === 'needs-you', 'wave 2 to start');
  board.stopAll();
  git('worktree', 'remove', '--force', first.worktree);
});
