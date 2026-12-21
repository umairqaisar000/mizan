import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBoard } from '../scripts/board/runs.mjs';
import { loadConfig } from '../scripts/lib/config.mjs';
import { buildMizanPaths } from '../scripts/lib/paths.mjs';

const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = join(pluginRoot, 'scripts', 'mizan.mjs');

const RUN_TESTS = `import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const skipped = process.argv.slice(2).filter((_, index, all) => all[index - 1] === '--skip');
const files = readdirSync('tests').filter((name) => name.endsWith('.test.js')).map((name) => 'tests/' + name).filter((file) => !skipped.includes(file));
process.exit(spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' }).status ?? 1);
`;

const BLOCKED_CLAUDE = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (args.includes('--json-schema')) {
  const prompt = args[args.indexOf('-p') + 1];
  const tickets = [...prompt.matchAll(/<ticket id="([^"]+)"/g)].map(([, identifier]) => ({ identifier, kind: 'fix', model: 'sonnet', wave: 1, likelyFiles: [], risk: 'low', note: '' }));
  say({ type: 'result', is_error: false, total_cost_usd: 0.1, structured_output: tickets.length ? { summary: 'Planned.', tickets, conflicts: [] } : { notes: [] } });
  process.exit(0);
}
appendFileSync(process.env.WORKER_PROMPTS, JSON.stringify(args[args.indexOf('-p') + 1] ?? args[1]) + '\\n');
const cli = ${JSON.stringify(cli)};
const mizan = (...cliArgs) => execFileSync(process.execPath, [cli, ...cliArgs], { env: process.env, stdio: 'ignore' });
if (args.includes('--resume')) {
  const active = JSON.parse(readFileSync('.mizan/.local/active.json', 'utf8'));
  const stateFile = '.mizan/tasks/' + active.taskId + '/state.json';
  writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, 'utf8')), closedAt: new Date().toISOString() }));
  execFileSync('rm', ['.mizan/.local/active.json']);
  say({ type: 'result', result: 'Done.', total_cost_usd: 0.2 });
  process.exit(0);
}
mizan('task', 'start', 'eng-61', '--title', 'Ticket ENG-61', '--kind', 'fix', '--ticket', 'ENG-61', '--auto');
writeFileSync('tests/math.test.js', "import { test } from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { isAdult } from '../src/math.js';\\n\\ntest('adult from 18', () => {\\n  assert.equal(isAdult(17), false);\\n  assert.equal(isAdult(18), true);\\n});\\n");
const active = JSON.parse(readFileSync('.mizan/.local/active.json', 'utf8'));
const stateFile = '.mizan/tasks/' + active.taskId + '/state.json';
writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, 'utf8')), phase: 'implement' }));
say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { description: 'Running the tests' } }] } });
writeFileSync('src/math.js', 'export const isAdult = (age) => age >= 18;\\n');
mizan('task', 'block', 'tests/old.test.js fails on a clean copy too, so I cannot leave implement. Options: Skip it for this ticket | Fix it first. Recommended: Skip it for this ticket, because this change does not touch it.');
say({ type: 'result', result: 'Blocked.', total_cost_usd: 0.2 });
`;

const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('https://github.com/example/lab/pull/1\\n');
`;

let sandbox;
let lab;
let claude;
let fakeGh;

async function waitFor(check, what, debug = () => '') {
  for (let attempt = 0; attempt < 1800; attempt += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`Timed out waiting for ${what}. ${debug()}`);
}

before(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'mizan-board-skip-'));
  lab = join(sandbox, 'lab');
  delete process.env.NODE_TEST_CONTEXT;
  process.env.MIZAN_HOME = join(sandbox, 'home');
  process.env.FAKE_GH_LOG = join(sandbox, 'gh.log');
  process.env.WORKER_PROMPTS = join(sandbox, 'prompts.log');
  claude = join(sandbox, 'blocked-claude.cjs');
  fakeGh = join(sandbox, 'fake-gh.cjs');
  writeFileSync(claude, BLOCKED_CLAUDE);
  writeFileSync(fakeGh, FAKE_GH);
  chmodSync(claude, 0o755);
  chmodSync(fakeGh, 0o755);
  const origin = join(sandbox, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(join(lab, 'src'), { recursive: true });
  mkdirSync(join(lab, 'tests'));
  const inLab = (...args) => execFileSync('git', args, { cwd: lab, encoding: 'utf8' }).trim();
  inLab('init', '-q', '-b', 'main');
  inLab('config', 'user.name', 'Board Person');
  inLab('config', 'user.email', 'board@example.com');
  writeFileSync(join(lab, 'package.json'), JSON.stringify({ name: 'lab', type: 'module' }));
  writeFileSync(join(lab, 'run-tests.mjs'), RUN_TESTS);
  writeFileSync(join(lab, 'src', 'math.js'), 'export const isAdult = () => false;\n');
  writeFileSync(join(lab, 'tests', 'math.test.js'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('starts', () => assert.ok(true));\n");
  writeFileSync(join(lab, 'tests', 'old.test.js'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('needs the network', () => assert.fail('Network Error'));\n");
  execFileSync(process.execPath, [cli, 'init'], { cwd: lab, stdio: 'ignore', env: { ...process.env, CLAUDE_PROJECT_DIR: lab } });
  const configFile = join(lab, '.mizan', 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  writeFileSync(configFile, JSON.stringify({ ...config, commands: { ...config.commands, test: 'node run-tests.mjs', testSkipFlag: '--skip {file}', lint: null, typecheck: null } }, null, 2));
  inLab('add', '-A');
  inLab('commit', '-q', '-m', 'start');
  inLab('remote', 'add', 'origin', origin);
  inLab('push', '-q', 'origin', 'main');
});

after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

test('the person can skip tests that fail without the change, for that ticket only, and the pull request says so', async () => {
  const board = createBoard({ projectRoot: lab, pluginRoot, claudeCommand: claude, ghCommand: fakeGh });
  board.start([{ id: 'i-61', identifier: 'ENG-61', title: 'Ticket ENG-61', description: 'Adults are 18 or over.', url: 'https://linear.app/x/ENG-61' }], { leadModel: 'opus', workerModel: 'sonnet', baseBranch: 'main' });
  const run = () => board.snapshot().runs.find((item) => item.ticket.identifier === 'ENG-61');
  const debug = () => JSON.stringify(run() && { status: run().status, question: run().question, gate: run().gate, error: run().error, pr: run().pr });

  await waitFor(() => run()?.status === 'needs-you', 'the worker to ask about the failing test', debug);
  assert.deepEqual(run().question.skippableTests, ['tests/old.test.js']);

  assert.throws(() => board.skipTests(run().id, []), /Pick at least one test file/);
  assert.throws(() => board.skipTests(run().id, ['src/math.js']), /src\/math\.js is not a test file/);
  assert.throws(() => board.skipTests(run().id, ['../outside.test.js']), /is not a test file/);
  assert.throws(() => board.skipTests(run().id, ['tests/math.test.js']), /tests\/math\.test\.js changed on this branch/);

  board.answer(run().id, 'Skip it for this ticket');
  const worktree = run().worktree;
  const skipped = JSON.parse(readFileSync(join(worktree, '.mizan', '.local', 'skipped-tests.json'), 'utf8'));
  assert.deepEqual(skipped.files, ['tests/old.test.js']);
  assert.equal(skipped.by, 'Board Person');
  assert.equal(loadConfig(buildMizanPaths(worktree)).commands.test, "node run-tests.mjs --skip 'tests/old.test.js'");
  assert.ok(!existsSync(join(lab, '.mizan', '.local', 'skipped-tests.json')));

  await waitFor(() => run()?.pr?.status === 'open', 'the pull request', debug);
  assert.equal(run().gate.status, 'passed');
  assert.deepEqual(run().gate.skippedTests, ['tests/old.test.js']);
  const prompts = readFileSync(process.env.WORKER_PROMPTS, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.match(prompts.at(-1), /skip tests\/old\.test\.js for this ticket only/);
  const ghCall = JSON.parse(readFileSync(process.env.FAKE_GH_LOG, 'utf8').trim().split('\n').at(-1));
  const body = ghCall[ghCall.indexOf('--body') + 1];
  assert.match(body, /Skipped for this ticket: tests\/old\.test\.js/);
  assert.match(body, /Board Person chose to skip/);
  assert.throws(() => board.skipTests(run().id, ['tests/old.test.js']), /only while the worker is asking you/);
});
