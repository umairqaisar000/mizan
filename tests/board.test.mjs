import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { linearKeyFile, openProjects, projectTickets, saveLinearKey, searchTickets, ticketDiscussion } from '../scripts/board/linear.mjs';
import { createServer as createHttpServer } from 'node:http';
import { createBoard, failureReason, parseQuestion, runsReadyToStart, sharedFiles, ticketsForPrompt, workerPrompt } from '../scripts/board/runs.mjs';
import { listBaseBranches, preferredBaseBranch } from '../scripts/board/pull-requests.mjs';
import { hasToken, isAllowedHost, startBoardServer } from '../scripts/board/server.mjs';
import { copyLocalEnvFiles, findFreePort, installCommandFor } from '../scripts/board/worktrees.mjs';
import { createServer } from 'node:net';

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

const FINISHING_CLAUDE = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (args.includes('--json-schema')) {
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
  const plan = { summary: 'Two tickets on the same file.', tickets: [
    { identifier: 'ENG-1', kind: 'quick', model: 'sonnet', wave: 1, likelyFiles: ['a.js'], risk: 'low', note: 'First.' },
    { identifier: 'ENG-2', kind: 'quick', model: 'sonnet', wave: 2, likelyFiles: ['a.js'], risk: 'low', note: 'Second.' },
  ], conflicts: [{ tickets: ['ENG-1', 'ENG-2'], why: 'Both change a.js.' }] };
  say({ type: 'result', is_error: false, total_cost_usd: 0.1, structured_output: schema.required.includes('tickets') ? plan : { notes: [] } });
} else {
  const ticket = args[1].split(' ')[1];
  execFileSync(process.execPath, [${JSON.stringify(cli)}, 'task', 'start', ticket.toLowerCase(), '--title', 'Ticket ' + ticket, '--kind', 'quick', '--ticket', ticket, '--auto'], { env: process.env, stdio: 'ignore' });
  writeFileSync(ticket + '.txt', ticket === 'ENG-2' && existsSync('ENG-1.txt') ? 'built on ENG-1' : 'done');
  writeFileSync('.mizan/.local/seen.json', JSON.stringify({ port: process.env.PORT, appUrl: readFileSync('.mizan/.local/app-url', 'utf8').trim(), env: existsSync('.env') ? readFileSync('.env', 'utf8') : null }));
  const active = JSON.parse(readFileSync('.mizan/.local/active.json', 'utf8'));
  const stateFile = '.mizan/tasks/' + active.taskId + '/state.json';
  writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, 'utf8')), closedAt: new Date().toISOString() }));
  rmSync('.mizan/.local/active.json');
  say({ type: 'result', result: 'Done.', total_cost_usd: 0.2 });
}
`;

const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const log = process.env.FAKE_GH_LOG;
appendFileSync(log, JSON.stringify(process.argv.slice(2)) + '\\n');
const opened = readFileSync(log, 'utf8').trim().split('\\n').length;
process.stdout.write('https://github.com/example/shop/pull/' + opened + '\\n');
`;

test('a finished ticket becomes a pull request into the chosen branch, the next ticket builds on it, and nothing is merged', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'mizan-board-pr-'));
  const origin = join(sandbox, 'origin.git');
  const shop = join(sandbox, 'shop');
  const finishingClaude = join(sandbox, 'finishing-claude.cjs');
  const fakeGh = join(sandbox, 'gh.cjs');
  writeFileSync(finishingClaude, FINISHING_CLAUDE);
  writeFileSync(fakeGh, FAKE_GH);
  chmodSync(finishingClaude, 0o755);
  chmodSync(fakeGh, 0o755);
  process.env.FAKE_GH_LOG = join(sandbox, 'gh.log');
  const inShop = (...args) => execFileSync('git', args, { cwd: shop, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(shop);
  inShop('init', '-q', '-b', 'main');
  inShop('config', 'user.name', 'Board Person');
  inShop('config', 'user.email', 'board@example.com');
  writeFileSync(join(shop, 'package.json'), JSON.stringify({ name: 'shop', type: 'module', scripts: { test: 'node --test' } }));
  writeFileSync(join(shop, '.gitignore'), '.env\n');
  writeFileSync(join(shop, '.env'), 'SECRET=local-only\n');
  execFileSync(process.execPath, [cli, 'init'], { cwd: shop, stdio: 'ignore', env: { ...process.env, CLAUDE_PROJECT_DIR: shop } });
  inShop('add', '-A');
  inShop('commit', '-q', '-m', 'start');
  inShop('remote', 'add', 'origin', origin);
  inShop('push', '-q', 'origin', 'main');
  inShop('switch', '-q', '-c', 'dev');
  writeFileSync(join(shop, 'dev-only.txt'), 'only on dev');
  inShop('add', '-A');
  inShop('commit', '-q', '-m', 'dev work');
  inShop('push', '-q', 'origin', 'dev');
  inShop('switch', '-q', 'main');
  const devBefore = inShop('rev-parse', 'origin/dev');

  try {
    assert.deepEqual(listBaseBranches(shop), ['dev', 'main']);
    assert.equal(preferredBaseBranch(shop, ['dev', 'main']), 'dev');
    assert.equal(preferredBaseBranch(shop, ['main', 'release']), 'main');

    const board = createBoard({ projectRoot: shop, pluginRoot, claudeCommand: finishingClaude, ghCommand: fakeGh });
    const tickets = ['ENG-1', 'ENG-2'].map((identifier) => ({ id: identifier, identifier, title: `Ticket ${identifier}`, description: 'Do it.', url: `https://linear.app/x/${identifier}` }));
    assert.throws(() => board.start(tickets, { baseBranch: 'nope' }), /not a branch on origin/);
    board.start(tickets, { leadModel: 'opus', workerModel: 'sonnet', baseBranch: 'dev' });

    const runs = () => board.snapshot().runs;
    const byTicket = (identifier) => runs().find((run) => run.ticket.identifier === identifier);
    await waitFor(() => byTicket('ENG-2')?.pr?.status === 'open', 'both pull requests', () => JSON.stringify(runs().map(({ ticket, status, error, pr, branch }) => ({ ticket: ticket.identifier, status, error, pr, branch }))));

    const first = byTicket('ENG-1');
    const second = byTicket('ENG-2');
    assert.equal(first.status, 'done');
    for (const run of [first, second]) {
      const seen = JSON.parse(readFileSync(join(run.worktree, '.mizan', '.local', 'seen.json'), 'utf8'));
      assert.equal(seen.port, String(run.port));
      assert.equal(seen.appUrl, `http://localhost:${run.port}`);
      assert.equal(seen.env, 'SECRET=local-only\n');
      assert.equal(existsSync(join(run.worktree, 'package-lock.json')), false);
    }
    assert.equal(first.pr.url, 'https://github.com/example/shop/pull/1');
    assert.equal(first.pr.base, 'dev');
    assert.equal(second.pr.url, 'https://github.com/example/shop/pull/2');

    const calls = readFileSync(process.env.FAKE_GH_LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    for (const [index, run] of [first, second].entries()) {
      const call = calls[index];
      assert.deepEqual(call.slice(0, 2), ['pr', 'create']);
      assert.equal(call[call.indexOf('--base') + 1], 'dev');
      assert.equal(call[call.indexOf('--head') + 1], run.branch);
      assert.match(call[call.indexOf('--title') + 1], new RegExp(`^${run.ticket.identifier}: Ticket ${run.ticket.identifier}`));
      assert.match(execFileSync('git', ['ls-remote', '--heads', origin, run.branch], { encoding: 'utf8' }), new RegExp(run.branch));
    }
    const secondBody = calls[1][calls[1].indexOf('--body') + 1];
    assert.match(secondBody, /Built on ENG-1/);
    assert.match(secondBody, /pull\/1/);

    const atBranch = (branch, file) => execFileSync('git', ['--git-dir', origin, 'show', `${branch}:${file}`], { encoding: 'utf8' });
    assert.equal(atBranch(first.branch, 'dev-only.txt'), 'only on dev');
    assert.equal(atBranch(second.branch, 'ENG-2.txt'), 'built on ENG-1');
    assert.equal(execFileSync('git', ['--git-dir', origin, 'rev-parse', 'dev'], { encoding: 'utf8' }).trim(), devBefore);
    assert.throws(() => atBranch(second.branch, '.env'));
    assert.throws(() => atBranch(second.branch, '.mizan/.local/app-url'));
    assert.equal(inShop('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    board.stopAll();
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(`${sandbox}.mizan-worktrees`, { recursive: true, force: true });
  }
});

test('a new worktree gets the local env files, but not examples or files inside ignored folders', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'mizan-env-'));
  const repo = join(sandbox, 'repo');
  const worktree = join(sandbox, 'worktree');
  mkdirSync(join(repo, 'apps', 'web'), { recursive: true });
  mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(worktree);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  writeFileSync(join(repo, '.gitignore'), '.env*\n!.env.example\nnode_modules/\n');
  writeFileSync(join(repo, '.env'), 'A=1');
  writeFileSync(join(repo, '.env.local'), 'B=2');
  writeFileSync(join(repo, '.env.example'), 'A=');
  writeFileSync(join(repo, 'apps', 'web', '.env'), 'C=3');
  writeFileSync(join(repo, 'node_modules', 'pkg', '.env'), 'D=4');
  writeFileSync(join(repo, 'apps', 'web', 'index.js'), 'export {};');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  try {
    assert.deepEqual(copyLocalEnvFiles(repo, worktree), ['.env', '.env.local', 'apps/web/.env']);
    assert.equal(readFileSync(join(worktree, 'apps', 'web', '.env'), 'utf8'), 'C=3');
    assert.equal(existsSync(join(worktree, '.env.example')), false);
    assert.equal(existsSync(join(worktree, 'node_modules')), false);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('packages are installed with the lockfile the project uses, without writing a new lockfile', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'mizan-install-'));
  const use = (...files) => {
    rmSync(sandbox, { recursive: true, force: true });
    mkdirSync(sandbox);
    for (const file of files) writeFileSync(join(sandbox, file), '{}');
    return installCommandFor(sandbox);
  };
  try {
    assert.equal(use(), null);
    assert.deepEqual(use('package.json', 'pnpm-lock.yaml'), { command: 'pnpm', args: ['install', '--frozen-lockfile'] });
    assert.deepEqual(use('package.json', 'yarn.lock'), { command: 'yarn', args: ['install', '--frozen-lockfile'] });
    assert.deepEqual(use('package.json', 'bun.lock'), { command: 'bun', args: ['install', '--frozen-lockfile'] });
    assert.deepEqual(use('package.json', 'package-lock.json'), { command: 'npm', args: ['ci', '--no-audit', '--no-fund'] });
    assert.deepEqual(use('package.json'), { command: 'npm', args: ['install', '--no-package-lock', '--no-audit', '--no-fund'] });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('each worker gets a port that is free and not given to another worker', async () => {
  const busy = createServer();
  await new Promise((resolveListen) => busy.listen(0, '127.0.0.1', resolveListen));
  const taken = busy.address().port;
  try {
    const port = await findFreePort({ from: taken, taken: [taken + 1] });
    assert.equal(port, taken + 2);
  } finally {
    busy.close();
  }
});

test('tickets can be listed by Linear project: open projects only, every open ticket in it, and search stays inside it', async () => {
  const asked = [];
  const issue = { id: 'i1', identifier: 'ENG-7', title: 'Fix totals', url: 'https://linear.app/x/ENG-7', priorityLabel: 'High', state: { name: 'Todo' }, team: { key: 'ENG' }, project: { name: 'Billing' }, labels: { nodes: [] } };
  const linear = createHttpServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const { query, variables } = JSON.parse(body);
      asked.push({ query, variables, key: request.headers.authorization });
      const data = query.includes('projects(')
        ? { projects: { nodes: [
          { id: 'p1', name: 'Billing', completedAt: null, canceledAt: null },
          { id: 'p2', name: 'Old launch', completedAt: '2026-01-01', canceledAt: null },
          { id: 'p3', name: 'Dropped', completedAt: null, canceledAt: '2026-01-01' },
        ] } }
        : query.includes('searchIssues') ? { searchIssues: { nodes: [issue] } } : { issues: { nodes: [issue] } };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data }));
    });
  });
  await new Promise((resolveListen) => linear.listen(0, '127.0.0.1', resolveListen));
  process.env.MIZAN_LINEAR_API = `http://127.0.0.1:${linear.address().port}/graphql`;
  try {
    assert.deepEqual(await openProjects('lin_key'), [{ id: 'p1', name: 'Billing' }]);
    const tickets = await projectTickets('lin_key', 'p1');
    assert.equal(tickets[0].identifier, 'ENG-7');
    assert.equal(tickets[0].project, 'Billing');
    assert.deepEqual(asked[1].variables.filter.project, { id: { eq: 'p1' } });
    assert.doesNotMatch(asked[1].query, /assignee|viewer/);
    await searchTickets('lin_key', 'totals', 'p1');
    assert.deepEqual(asked[2].variables.filter.project, { id: { eq: 'p1' } });
    assert.equal(asked[2].variables.term, 'totals');
    assert.ok(asked.every((call) => call.key === 'lin_key'));
  } finally {
    delete process.env.MIZAN_LINEAR_API;
    linear.close();
  }
});

test('the lead and the workers see the comments, attachments and parent ticket, oldest comment first', async () => {
  const linear = createHttpServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const { variables } = JSON.parse(body);
      assert.equal(variables.id, 'issue-7');
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: { issue: {
        comments: { nodes: [
          { body: 'Decided: keep the old title when unescaping fails.', createdAt: '2026-12-02T10:00:00Z', user: { name: 'Bilal' } },
          { body: 'Seen on staging too.', createdAt: '2026-12-01T10:00:00Z', user: null, botActor: { name: 'Linear' } },
        ] },
        attachments: { nodes: [{ title: 'Screenshot of the panel', url: 'https://uploads.linear.app/shot.png' }] },
        parent: { identifier: 'ENG-1', title: 'Web search polish' },
      } } }));
    });
  });
  await new Promise((resolveListen) => linear.listen(0, '127.0.0.1', resolveListen));
  process.env.MIZAN_LINEAR_API = `http://127.0.0.1:${linear.address().port}/graphql`;
  try {
    const discussion = await ticketDiscussion('lin_key', 'issue-7');
    assert.deepEqual(discussion.comments.map((comment) => comment.author), ['Linear', 'Bilal']);
    const ticket = { identifier: 'ENG-7', title: 'Titles show HTML codes', description: 'Fix it.', url: 'https://linear.app/x/ENG-7', ...discussion };
    for (const prompt of [workerPrompt({ kind: 'fix', ticket }), ticketsForPrompt([ticket])]) {
      assert.match(prompt, /Bilal \(2026-12-02\): Decided: keep the old title when unescaping fails\./);
      assert.match(prompt, /Screenshot of the panel: https:\/\/uploads\.linear\.app\/shot\.png/);
      assert.match(prompt, /Parent ticket: ENG-1 Web search polish/);
      assert.ok(prompt.indexOf('Seen on staging') < prompt.indexOf('Decided'));
    }
    assert.match(workerPrompt({ kind: 'fix', ticket }), /Read the ticket in Linear too/);
  } finally {
    delete process.env.MIZAN_LINEAR_API;
    linear.close();
  }
});

test('ticket images are fetched from Linear with the key, only from Linear uploads and only if they are images', async () => {
  const seen = [];
  const uploads = createHttpServer((request, response) => {
    seen.push({ path: request.url, key: request.headers.authorization });
    if (request.url === '/abc/shot.png') {
      response.setHeader('content-type', 'image/png');
      return response.end(Buffer.from([137, 80, 78, 71]));
    }
    response.setHeader('content-type', 'text/html');
    response.end('<script>alert(1)</script>');
  });
  await new Promise((resolveListen) => uploads.listen(0, '127.0.0.1', resolveListen));
  const uploadsOrigin = `http://127.0.0.1:${uploads.address().port}`;
  process.env.MIZAN_LINEAR_UPLOADS = uploadsOrigin;
  saveLinearKey('lin_api_images');
  const board = { snapshot: () => ({ runs: [] }), stopAll() {} };
  const { url, token, stop } = await startBoardServer({ projectRoot, pluginRoot, port: 0, board });
  const image = (target, headers = { 'x-mizan-token': token }) => fetch(`${url}api/linear-image?url=${encodeURIComponent(target)}`, { headers });
  try {
    const ok = await image(`${uploadsOrigin}/abc/shot.png`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/png');
    assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [137, 80, 78, 71]);
    assert.deepEqual(seen[0], { path: '/abc/shot.png', key: 'lin_api_images' });
    assert.equal((await image(`${uploadsOrigin}/abc/page.html`)).status, 400);
    assert.equal((await image('https://evil.example/shot.png')).status, 400);
    assert.equal((await image(`${uploadsOrigin}@evil.example/shot.png`)).status, 400);
    assert.equal((await image(`${uploadsOrigin}/abc/shot.png`, {})).status, 401);
    assert.equal(seen.length, 2);
  } finally {
    delete process.env.MIZAN_LINEAR_UPLOADS;
    rmSync(linearKeyFile(), { force: true });
    stop();
    uploads.close();
  }
});
