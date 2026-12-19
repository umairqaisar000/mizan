import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBoard } from '../scripts/board/runs.mjs';
import { findRepos, importOldBoards } from '../scripts/board/repos.mjs';
import { startBoardServer } from '../scripts/board/server.mjs';

const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = join(pluginRoot, 'scripts', 'mizan.mjs');

const PARKING_CLAUDE = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (args.includes('--json-schema')) {
  const prompt = args[args.indexOf('-p') + 1];
  const tickets = [...prompt.matchAll(/<ticket id="([^"]+)" repo="([^"]+)">/g)].map(([, identifier]) => ({ identifier, kind: 'fix', model: 'sonnet', wave: 1, likelyFiles: [], risk: 'low', note: '' }));
  say({ type: 'result', is_error: false, total_cost_usd: 0.1, structured_output: { summary: 'Planned.', tickets, conflicts: [] } });
} else {
  const cli = ${JSON.stringify(cli)};
  const ticket = args[1].split(' ')[1];
  const run = (...cliArgs) => execFileSync(process.execPath, [cli, ...cliArgs], { env: process.env, stdio: 'ignore' });
  run('task', 'start', ticket.toLowerCase(), '--title', 'Ticket ' + ticket, '--kind', 'fix', '--ticket', ticket, '--auto');
  run('task', 'block', 'Waiting for: QA to retest. Then: close it.');
  say({ type: 'result', result: 'Waiting.', total_cost_usd: 0.1 });
}
`;

let sandbox;
let workspace;
let home;
let parkingClaude;
const repo = (name) => join(workspace, name);

function makeRepo(name, { mizan }) {
  const root = repo(name);
  mkdirSync(root, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Board Person');
  git('config', 'user.email', 'board@example.com');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name, type: 'module' }));
  if (mizan) execFileSync(process.execPath, [cli, 'init'], { cwd: root, stdio: 'ignore', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
}

async function waitFor(check, what) {
  for (let attempt = 0; attempt < 1500; attempt += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

before(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'mizan-board-repos-'));
  workspace = join(sandbox, 'work');
  home = join(sandbox, 'home');
  delete process.env.NODE_TEST_CONTEXT;
  process.env.MIZAN_HOME = home;
  parkingClaude = join(sandbox, 'parking-claude.cjs');
  writeFileSync(parkingClaude, PARKING_CLAUDE);
  chmodSync(parkingClaude, 0o755);
  makeRepo('api', { mizan: true });
  makeRepo('web', { mizan: true });
  makeRepo('plain', { mizan: false });
  makeRepo(join('group', 'inner'), { mizan: true });
  mkdirSync(join(workspace, 'group', 'node_modules', 'dep', '.git'), { recursive: true });
  mkdirSync(join(workspace, 'notes'));
  mkdirSync(join(workspace, 'api.mizan-worktrees', 'ENG-1'), { recursive: true });
});

after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

test('the repos in the workspace are found, with whether Mizan is set up in each', () => {
  assert.deepEqual(findRepos(workspace), [
    { name: 'api', path: repo('api'), setUp: true },
    { name: 'group/inner', path: repo(join('group', 'inner')), setUp: true },
    { name: 'plain', path: repo('plain'), setUp: false },
    { name: 'web', path: repo('web'), setUp: true },
  ]);
});

test('one board works tickets from different repos, each in a worktree of its own repo', async () => {
  const stateFile = join(home, 'board-state.json');
  const board = createBoard({ stateFile, pluginRoot, claudeCommand: parkingClaude });
  assert.throws(() => board.start([{ id: 'i-40', identifier: 'ENG-40', title: 'No repo', url: 'https://linear.app/x/ENG-40' }]), /Pick the repo for ENG-40/);
  assert.throws(() => board.start([{ id: 'i-41', identifier: 'ENG-41', title: 'Plain', url: 'https://linear.app/x/ENG-41', repo: repo('plain') }]), /Set up Mizan in plain first/);
  assert.throws(() => board.start([{ id: 'i-42', identifier: 'ENG-42', title: 'Elsewhere', url: 'https://linear.app/x/ENG-42', repo: join(workspace, 'notes') }]), /notes is not a git repo/);
  assert.throws(() => board.start([{ id: 'i-43', identifier: 'ENG-43', title: 'Bad base', url: 'https://linear.app/x/ENG-43', repo: repo('api') }], { bases: { [repo('api')]: 'nope' } }), /nope is not a branch of api/);

  board.start([
    { id: 'i-31', identifier: 'ENG-31', title: 'Api ticket', url: 'https://linear.app/x/ENG-31', team: 'ENG', repo: repo('api') },
    { id: 'i-32', identifier: 'ENG-32', title: 'Web ticket', url: 'https://linear.app/x/ENG-32', team: 'ENG', repo: repo('web') },
  ], { leadModel: 'opus', workerModel: 'sonnet' });
  const runs = () => board.snapshot().runs;
  await waitFor(() => runs().length === 2 && runs().every((run) => run.status === 'parked'), 'both tickets to park');
  const [api, web] = ['ENG-31', 'ENG-32'].map((identifier) => runs().find((run) => run.ticket.identifier === identifier));
  assert.equal(api.repo, repo('api'));
  assert.equal(api.worktree, join(workspace, 'api.mizan-worktrees', 'ENG-31'));
  assert.equal(web.repo, repo('web'));
  assert.equal(web.worktree, join(workspace, 'web.mizan-worktrees', 'ENG-32'));
  assert.equal(api.base, 'main');
  assert.ok(existsSync(join(web.worktree, '.mizan', 'config.json')));
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).runs.length, 2);
  board.stopAll();
});

test('an older board kept inside a repo moves to the shared board once', () => {
  const stateFile = join(sandbox, 'moved', 'board-state.json');
  const old = join(repo('web'), '.mizan', '.local', 'board.json');
  writeFileSync(old, JSON.stringify({
    batches: [{ id: 'b-old', status: 'running', tickets: [] }],
    runs: [{ id: 'old1', batchId: 'b-old', ticket: { identifier: 'ENG-9', title: 'Old' }, status: 'parked', activity: [], costUsd: 0.5 }],
    notes: [{ at: '2026-12-18T10:00:00Z', text: 'Old note', level: 'info', runId: null }],
    leadCostUsd: 1.25,
  }));
  assert.deepEqual(importOldBoards({ stateFile, repos: findRepos(workspace) }), ['web']);
  assert.ok(!existsSync(old));
  assert.ok(existsSync(`${old}.moved`));
  const board = createBoard({ stateFile, pluginRoot, claudeCommand: parkingClaude });
  const moved = board.snapshot().runs.find((run) => run.ticket.identifier === 'ENG-9');
  assert.equal(moved.repo, repo('web'));
  assert.equal(board.snapshot().leadCostUsd, 1.25);
  assert.deepEqual(importOldBoards({ stateFile, repos: findRepos(workspace) }), []);
});

test('the server lists repos, remembers each project\'s repos, and sets up Mizan only when asked', async () => {
  const board = createBoard({ stateFile: join(sandbox, 'server', 'board-state.json'), pluginRoot, claudeCommand: parkingClaude });
  const { url, token, stop } = await startBoardServer({ workspace, pluginRoot, port: 0, board });
  const call = async (method, path, body) => {
    const response = await fetch(new URL(path, url), { method, headers: { 'content-type': 'application/json', 'x-mizan-token': token }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  try {
    const state = await call('GET', 'api/state');
    assert.equal(state.body.workspace.name, 'work');
    const listed = await call('GET', 'api/repos');
    assert.deepEqual(listed.body.repos.map((item) => [item.name, item.setUp]), [['api', true], ['group/inner', true], ['plain', false], ['web', true]]);
    assert.deepEqual(listed.body.projectRepos, {});

    assert.equal((await call('POST', 'api/project-repo', { projectId: 'p-1', repo: repo('web') })).status, 200);
    assert.equal((await call('POST', 'api/project-repo', { projectId: 'p-1', repo: repo('api') })).status, 200);
    assert.equal((await call('POST', 'api/project-repo', { projectId: 'p-1', repo: repo('web') })).status, 200);
    assert.deepEqual((await call('GET', 'api/repos')).body.projectRepos, { 'p-1': [repo('web'), repo('api')] });
    const outside = await call('POST', 'api/project-repo', { projectId: 'p-1', repo: join(workspace, 'notes') });
    assert.equal(outside.status, 400);
    assert.match(outside.body.error, /not one of the repos in/);
    const settings = JSON.parse(readFileSync(join(home, 'board.json'), 'utf8'));
    assert.deepEqual(settings.projectRepos, { 'p-1': [repo('web'), repo('api')] });

    assert.deepEqual((await call('GET', `api/repo-branches?repo=${encodeURIComponent(repo('api'))}`)).body, { branches: ['main'], base: 'main' });

    assert.equal((await call('POST', 'api/repos/setup', { repo: join(sandbox, 'home') })).status, 400);
    const setUp = await call('POST', 'api/repos/setup', { repo: repo('plain') });
    assert.equal(setUp.status, 200, JSON.stringify(setUp.body));
    assert.ok(existsSync(join(repo('plain'), '.mizan', 'config.json')));
    assert.equal((await call('GET', 'api/repos')).body.repos.find((item) => item.name === 'plain').setUp, true);
  } finally {
    stop();
  }
});
