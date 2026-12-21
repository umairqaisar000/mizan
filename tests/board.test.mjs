import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { linearKeyFile, openProjects, projectTickets, saveLinearKey, searchTickets, ticketDiscussion } from '../scripts/board/linear.mjs';
import { createServer as createHttpServer } from 'node:http';
import { createBoard, describeToolUse, failureReason, parseQuestion, runsReadyToStart, sharedFiles, ticketsForPrompt, workerPrompt } from '../scripts/board/runs.mjs';
import { listBaseBranches, preferredBaseBranch } from '../scripts/board/pull-requests.mjs';
import { checkParkedRuns, hasToken, isAllowedHost, startBoardServer } from '../scripts/board/server.mjs';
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
    assert.equal(state.workspace.path, dirname(projectRoot));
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
  const clash = board.snapshot().notes.find((note) => /touch the same code/.test(note.text));
  assert.ok(clash.id);
  board.dismissNote(clash.id);
  assert.equal(board.snapshot().notes.find((note) => note.id === clash.id).dismissed, true);
  assert.throws(() => board.dismissNote('no-such-note'), /No message with that id/);
  const first = await waitFor(() => board.snapshot().runs.find((run) => run.ticket.identifier === 'ENG-1' && run.status === 'needs-you'), 'the first question', () => JSON.stringify(board.snapshot().runs.map(({ status, error, worktree, activity }) => ({ status, error, worktree, activity }))));
  assert.equal(board.snapshot().runs.find((run) => run.ticket.identifier === 'ENG-2').status, 'waiting');
  assert.throws(() => board.dismiss(first.id), /ENG-2 is waiting for ENG-1\. Remove ENG-2 first/);
  assert.ok(board.snapshot().runs.find((run) => run.id === first.id));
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

  board.dismiss(first.id, { releaseWaiting: true });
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
    assert.throws(() => board.start(tickets, { baseBranch: 'nope' }), /nope is not a branch of shop/);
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

const NO_FIX_CLAUDE = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (args.includes('--json-schema')) {
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
  const plan = { summary: 'One ticket.', tickets: [{ identifier: 'ENG-9', kind: 'fix', model: 'sonnet', wave: 1, likelyFiles: [], risk: 'low', note: 'Check first.' }], conflicts: [] };
  say({ type: 'result', is_error: false, total_cost_usd: 0.1, structured_output: schema.required.includes('tickets') ? plan : { notes: [] } });
} else {
  const cli = ${JSON.stringify(cli)};
  execFileSync(process.execPath, [cli, 'task', 'start', 'eng-9', '--title', 'Ticket ENG-9', '--kind', 'fix', '--ticket', 'ENG-9', '--auto'], { env: process.env, stdio: 'ignore' });
  writeFileSync('.mizan/.local/qa-note.md', 'Already fixed in build 1.3.2+26 (commit abc123).\\nTo test: open the Automation tab; the card title shows only General.\\n');
  execFileSync(process.execPath, [cli, 'task', 'abandon', 'No fix needed: already fixed in build 26'], { env: process.env, stdio: 'ignore' });
  say({ type: 'result', result: 'No fix needed.', total_cost_usd: 0.2 });
}
`;

test('a ticket that needs no fix ends with a QA note to review, and no pull request', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'mizan-board-nofix-'));
  const shop = join(sandbox, 'shop');
  const noFixClaude = join(sandbox, 'no-fix-claude.cjs');
  const failingGh = join(sandbox, 'gh.cjs');
  writeFileSync(noFixClaude, NO_FIX_CLAUDE);
  writeFileSync(failingGh, '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.GH_CALLED, "yes");\n');
  chmodSync(noFixClaude, 0o755);
  chmodSync(failingGh, 0o755);
  process.env.GH_CALLED = join(sandbox, 'gh-called');
  mkdirSync(shop);
  const inShop = (...args) => execFileSync('git', args, { cwd: shop, encoding: 'utf8' }).trim();
  inShop('init', '-q', '-b', 'main');
  inShop('config', 'user.name', 'Board Person');
  inShop('config', 'user.email', 'board@example.com');
  writeFileSync(join(shop, 'package.json'), JSON.stringify({ name: 'shop', type: 'module' }));
  execFileSync(process.execPath, [cli, 'init'], { cwd: shop, stdio: 'ignore', env: { ...process.env, CLAUDE_PROJECT_DIR: shop } });
  inShop('add', '-A');
  inShop('commit', '-q', '-m', 'start');
  try {
    const board = createBoard({ projectRoot: shop, pluginRoot, claudeCommand: noFixClaude, ghCommand: failingGh });
    board.start([{ id: 'issue-9', identifier: 'ENG-9', title: 'Ticket ENG-9', description: 'Card shows General - 27.', url: 'https://linear.app/x/ENG-9', team: 'ENG' }], { leadModel: 'opus', workerModel: 'sonnet' });
    const run = () => board.snapshot().runs[0];
    await waitFor(() => run()?.qa, 'the QA note', () => JSON.stringify(board.snapshot().runs));
    assert.equal(run().status, 'done');
    assert.equal(run().qa.status, 'draft');
    assert.match(run().qa.note, /Already fixed in build 1\.3\.2\+26/);
    assert.equal(run().pr, undefined);
    assert.equal(existsSync(process.env.GH_CALLED), false);
    assert.throws(() => board.recordSentToQa('nope', {}), /No ticket/);
    board.recordSentToQa(run().id, { note: 'Edited note.', reviewer: { id: 'u-1', name: 'QA Person' }, status: 'In QA Review' });
    assert.equal(run().qa.status, 'sent');
    assert.equal(run().qa.note, 'Edited note.');
    assert.equal(run().qa.reviewer.name, 'QA Person');
    assert.throws(() => board.recordSentToQa(run().id, {}), /already sent/);
    board.stopAll();
  } finally {
    delete process.env.GH_CALLED;
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(`${sandbox}.mizan-worktrees`, { recursive: true, force: true });
  }
});

test('sending to QA posts the reviewed note, sets the status and the reviewer in Linear, and remembers them on this machine', async () => {
  const calls = [];
  const linear = createHttpServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const { query, variables } = JSON.parse(body);
      calls.push({ query, variables });
      const data = query.startsWith('mutation') ? { commentCreate: { success: true }, issueUpdate: { success: true } }
        : { users: { nodes: [{ id: 'u-2', name: 'Zed', active: true }, { id: 'u-1', name: 'Amal', active: true }, { id: 'u-3', name: 'Gone', active: false }] },
          teams: { nodes: [{ states: { nodes: [{ id: 's-1', name: 'Todo', type: 'unstarted' }, { id: 's-2', name: 'In QA Review', type: 'started' }] } }] } };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data }));
    });
  });
  await new Promise((resolveListen) => linear.listen(0, '127.0.0.1', resolveListen));
  process.env.MIZAN_LINEAR_API = `http://127.0.0.1:${linear.address().port}/graphql`;
  saveLinearKey('lin_api_qa');
  const recorded = [];
  const runs = [
    { id: 'r1', status: 'done', ticket: { id: 'issue-9', identifier: 'ENG-9', team: 'ENG' }, qa: { status: 'draft', note: 'Draft.' } },
    { id: 'r2', status: 'done', ticket: { id: 'issue-8', identifier: 'ENG-8', team: 'ENG' }, pr: { status: 'open' } },
    { id: 'r3', status: 'needs-you', ticket: { id: 'issue-7', identifier: 'ENG-7', team: 'ENG' } },
    { id: 'r4', status: 'running', ticket: { id: 'issue-6', identifier: 'ENG-6', team: 'ENG' } },
  ];
  const board = { snapshot: () => ({ runs }), stopAll() {}, recordSentToQa: (id, sent) => recorded.push({ id, sent }) };
  const { url, token, stop } = await startBoardServer({ projectRoot, pluginRoot, port: 0, board });
  const call = (method, path, body) => fetch(`${url}${path}`, { method, headers: { 'x-mizan-token': token }, body: body ? JSON.stringify(body) : undefined }).then(async (response) => ({ status: response.status, body: await response.json() }));
  try {
    const choices = await call('GET', 'api/qa-choices?team=ENG');
    assert.deepEqual(choices.body.users, [{ id: 'u-1', name: 'Amal' }, { id: 'u-2', name: 'Zed' }]);
    assert.deepEqual(choices.body.states.map((state) => state.name), ['Todo', 'In QA Review']);
    assert.equal(choices.body.defaults.stateId, 's-2');
    assert.equal(choices.body.defaults.reviewerId, null);

    assert.equal((await call('POST', 'api/runs/r2/send-to-qa', { note: 'x', reviewerId: 'u-1', stateId: 's-2' })).status, 400);
    assert.equal((await call('POST', 'api/runs/r1/send-to-qa', { note: '  ', reviewerId: 'u-1', stateId: 's-2' })).status, 400);
    const before = calls.length;
    const sent = await call('POST', 'api/runs/r1/send-to-qa', { note: 'Fixed in build 26. Test the Automation tab.', reviewerId: 'u-1', stateId: 's-2' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const writes = calls.slice(before).filter((entry) => entry.query.startsWith('mutation'));
    assert.equal(writes.length, 2);
    assert.match(writes[0].query, /commentCreate/);
    assert.deepEqual(writes[0].variables, { issueId: 'issue-9', body: 'Fixed in build 26. Test the Automation tab.' });
    assert.match(writes[1].query, /issueUpdate/);
    assert.deepEqual(writes[1].variables, { issueId: 'issue-9', input: { stateId: 's-2', assigneeId: 'u-1' } });
    assert.equal(recorded[0].id, 'r1');
    assert.deepEqual(recorded[0].sent.reviewer, { id: 'u-1', name: 'Amal' });
    assert.equal(recorded[0].sent.status, 'In QA Review');

    assert.equal((await call('POST', 'api/runs/r4/send-to-qa', { note: 'Retest please.', reviewerId: 'u-1', stateId: 's-2' })).status, 400);
    const retest = await call('POST', 'api/runs/r3/send-to-qa', { note: 'Retest on build 27.', reviewerId: 'u-1', stateId: 's-2' });
    assert.equal(retest.status, 200, JSON.stringify(retest.body));
    assert.equal(recorded[1].id, 'r3');

    const again = await call('GET', 'api/qa-choices?team=ENG');
    assert.equal(again.body.defaults.reviewerId, 'u-1');
    assert.equal(statSync(join(home, 'board.json')).mode & 0o777, 0o600);
  } finally {
    delete process.env.MIZAN_LINEAR_API;
    rmSync(linearKeyFile(), { force: true });
    rmSync(join(home, 'board.json'), { force: true });
    stop();
    linear.close();
  }
});

const WAITING_CLAUDE = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (args.includes('--json-schema')) {
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
  const plan = { summary: 'Two tickets.', tickets: [
    { identifier: 'ENG-31', kind: 'fix', model: 'sonnet', wave: 1, likelyFiles: ['a.js'], risk: 'low', note: '' },
    { identifier: 'ENG-32', kind: 'fix', model: 'sonnet', wave: 1, likelyFiles: ['b.js'], risk: 'low', note: '' },
  ], conflicts: [] };
  const prompt = args[args.indexOf('-p') + 1];
  if (schema.required.includes('note')) {
    appendFileSync(process.env.LEAD_NOTES_LOG, process.cwd() + '\\n');
    const heard = ['still not fixed', 'Waiting for', 'Please retest'].filter((text) => prompt.includes(text)).join(' + ');
    say({ type: 'result', is_error: false, total_cost_usd: 0.1, structured_output: { ready: !prompt.includes('NOT DEPLOYED'), hold: prompt.includes('NOT DEPLOYED') ? 'The fix is not on staging yet.' : '', note: 'Please retest on build 27. Heard: ' + heard } });
  } else {
    say({ type: 'result', is_error: false, total_cost_usd: 0.1, structured_output: schema.required.includes('tickets') ? plan : { suggestion: '', reason: '', notes: [] } });
  }
} else {
  const cli = ${JSON.stringify(cli)};
  const run = (...cliArgs) => execFileSync(process.execPath, [cli, ...cliArgs], { env: process.env, stdio: 'ignore' });
  const prompt = args[1];
  if (args.includes('--session-id')) {
    const ticket = prompt.split(' ')[1];
    run('task', 'start', ticket.toLowerCase(), '--title', 'Ticket ' + ticket, '--kind', 'fix', '--ticket', ticket, '--auto');
    run('task', 'block', ticket === 'ENG-31'
      ? 'Waiting for: QA to retest on the ticket. Then: close it if the card shows General, ask for the build commit if it shows General - 27.'
      : 'Close now or keep waiting for QA? Options: Keep waiting | Close. Recommended: Keep waiting, because QA has not answered.');
  } else {
    appendFileSync('.mizan/.local/resumed-with.txt', prompt + '\\n---\\n');
    run('task', 'block', 'Waiting for: QA to post a screenshot from the new build. Then: close it.');
  }
  say({ type: 'result', result: 'Waiting.', total_cost_usd: 0.1 });
}
`;

test('a ticket waiting on someone else is parked, not asked again, and wakes only when its Linear ticket changes', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'mizan-board-park-'));
  const shop = join(sandbox, 'shop');
  const waitingClaude = join(sandbox, 'waiting-claude.cjs');
  writeFileSync(waitingClaude, WAITING_CLAUDE);
  chmodSync(waitingClaude, 0o755);
  mkdirSync(shop);
  const inShop = (...args) => execFileSync('git', args, { cwd: shop, encoding: 'utf8' }).trim();
  inShop('init', '-q', '-b', 'main');
  inShop('config', 'user.name', 'Board Person');
  inShop('config', 'user.email', 'board@example.com');
  writeFileSync(join(shop, 'package.json'), JSON.stringify({ name: 'shop', type: 'module' }));
  execFileSync(process.execPath, [cli, 'init'], { cwd: shop, stdio: 'ignore', env: { ...process.env, CLAUDE_PROJECT_DIR: shop } });
  inShop('add', '-A');
  inShop('commit', '-q', '-m', 'start');
  const ticket = (identifier) => ({ id: `issue-${identifier}`, identifier, title: `Ticket ${identifier}`, description: '', url: `https://linear.app/x/${identifier}`, team: 'ENG' });
  let linearIssue = { state: { name: 'QA failed' }, comments: { nodes: [{ body: 'still not fixed', createdAt: '2026-12-17T10:32:20Z', user: { name: 'Fareena' } }] } };
  const linear = createHttpServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: { issue: linearIssue } }));
    });
  });
  await new Promise((resolveListen) => linear.listen(0, '127.0.0.1', resolveListen));
  process.env.MIZAN_LINEAR_API = `http://127.0.0.1:${linear.address().port}/graphql`;
  try {
    const board = createBoard({ projectRoot: shop, pluginRoot, claudeCommand: waitingClaude });
    board.start([ticket('ENG-31'), ticket('ENG-32')], { leadModel: 'opus', workerModel: 'sonnet' });
    const byTicket = (identifier) => board.snapshot().runs.find((run) => run.ticket.identifier === identifier);
    await waitFor(() => byTicket('ENG-31')?.status === 'parked' && byTicket('ENG-32')?.status === 'needs-you', 'one parked and one question', () => JSON.stringify(board.snapshot().runs.map(({ ticket: t, status, error }) => ({ t: t.identifier, status, error }))));
    assert.match(byTicket('ENG-31').parked.reason, /QA to retest/);
    assert.equal(byTicket('ENG-31').question, null);

    assert.throws(() => board.park(byTicket('ENG-31').id), /only a question/i);
    board.answer(byTicket('ENG-32').id, 'Keep waiting');
    assert.equal(byTicket('ENG-32').status, 'parked');
    assert.match(byTicket('ENG-32').parked.reason, /keep waiting for QA/);

    const parkedIds = () => board.snapshot().runs.filter((run) => run.status === 'parked').map((run) => run.ticket.identifier).sort();
    assert.deepEqual(await checkParkedRuns({ board, key: 'lin_key' }), []);
    assert.deepEqual(await checkParkedRuns({ board, key: 'lin_key' }), []);
    assert.deepEqual(parkedIds(), ['ENG-31', 'ENG-32']);

    linearIssue = { state: { name: 'QA failed' }, comments: { nodes: [...linearIssue.comments.nodes, { body: 'Retested on build 27: still shows General - 27', createdAt: new Date(Date.now() + 1000).toISOString(), user: { name: 'Fareena' } }] } };
    assert.deepEqual((await checkParkedRuns({ board, key: 'lin_key' })).sort(), ['ENG-31', 'ENG-32']);
    await waitFor(() => existsSync(join(byTicket('ENG-31').worktree, '.mizan', '.local', 'resumed-with.txt')) && byTicket('ENG-31').status === 'parked', 'ENG-31 to wake and park again');
    const resumedWith = readFileSync(join(byTicket('ENG-31').worktree, '.mizan', '.local', 'resumed-with.txt'), 'utf8');
    assert.match(resumedWith, /Fareena \(20\d\d-\d\d-\d\d\): Retested on build 27: still shows General - 27/);
    assert.doesNotMatch(resumedWith, /still not fixed/);
    assert.match(byTicket('ENG-31').parked.reason, /screenshot from the new build/);
    assert.equal(byTicket('ENG-31').question, null);
    await waitFor(() => byTicket('ENG-32').status === 'parked' && existsSync(join(byTicket('ENG-32').worktree, '.mizan', '.local', 'resumed-with.txt')), 'ENG-32 to wake and park again');
    assert.deepEqual(await checkParkedRuns({ board, key: 'lin_key' }), []);

    linearIssue = { ...linearIssue, state: { name: 'Done' } };
    assert.deepEqual((await checkParkedRuns({ board, key: 'lin_key' })).sort(), ['ENG-31', 'ENG-32']);
    assert.throws(() => board.wake(byTicket('ENG-31').id, 'x'), /not parked/);
    board.stopAll();
  } finally {
    delete process.env.MIZAN_LINEAR_API;
    linear.close();
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(`${sandbox}.mizan-worktrees`, { recursive: true, force: true });
  }
});

test('asking QA to retest posts the note, moves the ticket to QA, and parks it until QA answers, ignoring our own change', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'mizan-board-retest-'));
  const shop = join(sandbox, 'shop');
  const waitingClaude = join(sandbox, 'waiting-claude.cjs');
  writeFileSync(waitingClaude, WAITING_CLAUDE);
  chmodSync(waitingClaude, 0o755);
  mkdirSync(shop);
  const inShop = (...args) => execFileSync('git', args, { cwd: shop, encoding: 'utf8' }).trim();
  inShop('init', '-q', '-b', 'main');
  inShop('config', 'user.name', 'Board Person');
  inShop('config', 'user.email', 'board@example.com');
  writeFileSync(join(shop, 'package.json'), JSON.stringify({ name: 'shop', type: 'module' }));
  execFileSync(process.execPath, [cli, 'init'], { cwd: shop, stdio: 'ignore', env: { ...process.env, CLAUDE_PROJECT_DIR: shop } });
  inShop('add', '-A');
  inShop('commit', '-q', '-m', 'start');
  let linearIssue = { state: { name: 'QA failed' }, comments: { nodes: [{ body: 'still not fixed', createdAt: '2026-12-17T10:32:20Z', user: { name: 'Fareena' } }] } };
  const linear = createHttpServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: { issue: linearIssue } }));
    });
  });
  await new Promise((resolveListen) => linear.listen(0, '127.0.0.1', resolveListen));
  process.env.MIZAN_LINEAR_API = `http://127.0.0.1:${linear.address().port}/graphql`;
  try {
    const board = createBoard({ projectRoot: shop, pluginRoot, claudeCommand: waitingClaude });
    process.env.LEAD_NOTES_LOG = join(sandbox, 'lead-notes.log');
    board.start([{ id: 'issue-ENG-32', identifier: 'ENG-32', title: 'Ticket ENG-32', description: 'NOT DEPLOYED', url: 'https://linear.app/x/ENG-32', team: 'ENG', comments: [{ author: 'Fareena', at: '2026-12-17T10:32:20Z', body: 'still not fixed' }] }], { leadModel: 'opus', workerModel: 'sonnet' });
    const run = () => board.snapshot().runs[0];
    await waitFor(() => run()?.status === 'needs-you', 'the question');
    assert.equal(run().retestNote, '');
    const [first, second] = await Promise.all([board.draftRetestNote(run().id), board.draftRetestNote(run().id)]);
    assert.deepEqual(first, { note: 'Please retest on build 27. Heard: still not fixed', hold: 'The fix is not on staging yet.' });
    assert.equal(second, first);
    assert.equal(await board.draftRetestNote(run().id), first);
    assert.equal(run().retestNote, first.note);
    assert.equal(run().retestHold, 'The fix is not on staging yet.');
    assert.deepEqual(readFileSync(process.env.LEAD_NOTES_LOG, 'utf8').trim().split('\n'), [realpathSync(run().worktree)]);
    writeFileSync(join(run().worktree, '.mizan', '.local', 'qa-note.md'), 'Worker note: retest on build 28.\n');
    assert.equal(run().retestNote, 'Worker note: retest on build 28.');
    assert.equal(run().retestHold, '');
    assert.deepEqual(await board.draftRetestNote(run().id), { note: 'Worker note: retest on build 28.', hold: '' });

    board.recordSentToQa(run().id, { note: 'Please retest on build 27.', reviewer: { id: 'u-1', name: 'Fareena' }, status: 'In QA Review' });
    assert.equal(run().status, 'parked');
    assert.match(run().parked.reason, /^Waiting for: Fareena to retest in In QA Review/);
    assert.equal(run().qa.status, 'sent');

    const sentAt = run().qa.sentAt;
    linearIssue = { state: { name: 'In QA Review' }, comments: { nodes: [...linearIssue.comments.nodes, { body: 'Please retest on build 27.', createdAt: new Date(Date.parse(sentAt) - 500).toISOString(), user: { name: 'Board Person' } }] } };
    assert.deepEqual(await checkParkedRuns({ board, key: 'lin_key' }), []);
    assert.equal(run().status, 'parked');

    linearIssue = { ...linearIssue, state: { name: 'QA failed' } };
    assert.deepEqual(await checkParkedRuns({ board, key: 'lin_key' }), ['ENG-32']);
    board.stopAll();
  } finally {
    delete process.env.MIZAN_LINEAR_API;
    linear.close();
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(`${sandbox}.mizan-worktrees`, { recursive: true, force: true });
  }
});

test('the live activity line says what the worker does and where', () => {
  assert.equal(describeToolUse({ name: 'Edit', input: { file_path: '/repo/scripts/board/runs.mjs' } }), 'Editing board/runs.mjs');
  assert.equal(describeToolUse({ name: 'Read', input: { file_path: '/repo/README.md' } }), 'Reading repo/README.md');
  assert.equal(describeToolUse({ name: 'Grep', input: { pattern: 'parkRun', path: '/repo/scripts/board' } }), 'Searching for parkRun in scripts/board');
  assert.equal(describeToolUse({ name: 'Bash', input: { description: 'Run the board tests', command: 'npm test' } }), 'Run the board tests');
  assert.equal(describeToolUse({ name: 'Bash', input: { command: 'D=.mizan/tasks/2026-12-21-eng-3252; cat $D/plan.md | head -20' } }), 'Running cat');
  assert.equal(describeToolUse({ name: 'Bash', input: { command: 'cd /repo && E2E_BASE_URL=https://x npx playwright test e2e/smoke' } }), 'Running npx playwright');
  assert.equal(describeToolUse({ name: 'Bash', input: { command: '.mizan/.local/mizan task next 2>&1 | tail -8' } }), 'Running mizan task next');
  assert.equal(describeToolUse({ name: 'Bash', input: { command: 'for i in $(seq 1 50); do sleep 10; done' } }), 'Running a shell loop');
  assert.equal(describeToolUse({ name: 'Bash', input: { command: '' } }), 'Running a command');
  assert.equal(describeToolUse({ name: 'mcp__plugin_mizan_chrome-devtools__take_screenshot' }), 'Using the browser: take screenshot');
  assert.equal(describeToolUse({ name: 'mcp__claude_ai_Linear__get_issue' }), 'Using Linear: get issue');
  assert.equal(describeToolUse({ name: 'SubagentHandback' }), 'Subagent handback');
  assert.equal(describeToolUse({ name: 'TodoWrite' }), 'Updating its to-do list');
});
