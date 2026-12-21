import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBoard } from '../scripts/board/runs.mjs';

const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = join(pluginRoot, 'scripts', 'mizan.mjs');

const ADD_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, isAdult } from '../src/math.js';\n\ntest('adds', () => assert.equal(add(2, 3), 5));\n";

const GATED_CLAUDE = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (args.includes('--json-schema')) {
  const prompt = args[args.indexOf('-p') + 1];
  const tickets = [...prompt.matchAll(/<ticket id="([^"]+)"/g)].map(([, identifier]) => ({ identifier, kind: 'fix', model: 'sonnet', wave: 1, likelyFiles: [], risk: 'low', note: '' }));
  say({ type: 'result', is_error: false, total_cost_usd: 0.1, structured_output: tickets.length ? { summary: 'Planned.', tickets, conflicts: [] } : { notes: [] } });
  process.exit(0);
}
const cli = ${JSON.stringify(cli)};
const mizan = (...cliArgs) => execFileSync(process.execPath, [cli, ...cliArgs], { env: process.env, stdio: 'ignore' });
const ticket = args[1].includes('<board-gate>') ? process.env.GATE_TICKET_FROM_CWD || process.cwd().split('/').pop() : args[1].split(' ')[1];
const resumed = args.includes('--resume');
mizan('task', 'start', (ticket + (resumed ? '-again' : '')).toLowerCase(), '--title', 'Ticket ' + ticket, '--kind', 'fix', '--ticket', ticket, '--auto');
const add = "import { test } from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { add, isAdult } from '../src/math.js';\\n\\ntest('adds', () => assert.equal(add(2, 3), 5));\\n";
if (resumed) {
  if (!args[1].includes('Tests catch planted bugs')) throw new Error('the gate report was not passed on');
  writeFileSync('tests/boundary.test.js', "import { test } from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { isAdult } from '../src/math.js';\\n\\ntest('adult from 18', () => {\\n  assert.equal(isAdult(17), false);\\n  assert.equal(isAdult(18), true);\\n});\\n");
} else {
  const strong = ticket !== 'ENG-52';
  writeFileSync('tests/math.test.js', add + (strong ? "test('adult from 18', () => {\\n  assert.equal(isAdult(17), false);\\n  assert.equal(isAdult(18), true);\\n});\\n" : "test('adult', () => assert.equal(isAdult(30), true));\\n"));
}
const active = JSON.parse(readFileSync('.mizan/.local/active.json', 'utf8'));
const stateFile = '.mizan/tasks/' + active.taskId + '/state.json';
writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, 'utf8')), phase: 'implement' }));
say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { description: 'Running the tests' } }] } });
pause(1500);
if (!resumed) writeFileSync('src/math.js', 'export const add = (a, b) => a + b;\\nexport const isAdult = (age) => age >= 18;\\n');
if (ticket === 'ENG-53') writeFileSync('tests/math.test.js', readFileSync('tests/math.test.js', 'utf8').replace('isAdult(17), false', 'isAdult(17), isAdult(17)'));
writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, 'utf8')), closedAt: new Date().toISOString() }));
execFileSync('rm', ['.mizan/.local/active.json']);
say({ type: 'result', result: 'Done.', total_cost_usd: 0.2 });
`;

const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
const opened = readFileSync(process.env.FAKE_GH_LOG, 'utf8').trim().split('\\n').length;
process.stdout.write('https://github.com/example/shop/pull/' + opened + '\\n');
`;

let sandbox;
let shop;
let home;
let gatedClaude;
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
  sandbox = mkdtempSync(join(tmpdir(), 'mizan-board-gate-'));
  shop = join(sandbox, 'shop');
  home = join(sandbox, 'home');
  delete process.env.NODE_TEST_CONTEXT;
  process.env.MIZAN_HOME = home;
  process.env.FAKE_GH_LOG = join(sandbox, 'gh.log');
  gatedClaude = join(sandbox, 'gated-claude.cjs');
  fakeGh = join(sandbox, 'fake-gh.cjs');
  writeFileSync(gatedClaude, GATED_CLAUDE);
  writeFileSync(fakeGh, FAKE_GH);
  chmodSync(gatedClaude, 0o755);
  chmodSync(fakeGh, 0o755);
  const origin = join(sandbox, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(join(shop, 'src'), { recursive: true });
  mkdirSync(join(shop, 'tests'));
  const inShop = (...args) => execFileSync('git', args, { cwd: shop, encoding: 'utf8' }).trim();
  inShop('init', '-q', '-b', 'main');
  inShop('config', 'user.name', 'Board Person');
  inShop('config', 'user.email', 'board@example.com');
  writeFileSync(join(shop, 'package.json'), JSON.stringify({ name: 'shop', type: 'module' }));
  writeFileSync(join(shop, 'src', 'math.js'), 'export const add = (a, b) => a + b;\nexport const isAdult = () => false;\n');
  writeFileSync(join(shop, 'tests', 'math.test.js'), ADD_TEST);
  execFileSync(process.execPath, [cli, 'init'], { cwd: shop, stdio: 'ignore', env: { ...process.env, CLAUDE_PROJECT_DIR: shop } });
  const configFile = join(shop, '.mizan', 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  writeFileSync(configFile, JSON.stringify({ ...config, commands: { ...config.commands, test: 'node --test tests/*.test.js', lint: null, typecheck: null } }, null, 2));
  inShop('add', '-A');
  inShop('commit', '-q', '-m', 'start');
  inShop('remote', 'add', 'origin', origin);
  inShop('push', '-q', 'origin', 'main');
});

after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

test('the board checks every finished ticket itself before it opens a pull request', async () => {
  const board = createBoard({ projectRoot: shop, pluginRoot, claudeCommand: gatedClaude, ghCommand: fakeGh });
  const ticket = (identifier) => ({ id: `i-${identifier}`, identifier, title: `Ticket ${identifier}`, description: 'Adults are 18 or over.', url: `https://linear.app/x/${identifier}` });
  board.start(['ENG-51', 'ENG-52', 'ENG-53'].map(ticket), { leadModel: 'opus', workerModel: 'sonnet', baseBranch: 'main' });
  const runs = () => board.snapshot().runs;
  const byTicket = (identifier) => runs().find((run) => run.ticket.identifier === identifier);
  const debug = () => JSON.stringify(runs().map(({ ticket: t, status, error, gate, pr }) => ({ t: t.identifier, status, error, gate: gate && { status: gate.status, checks: gate.checks?.map((c) => `${c.id}:${c.status}`) }, pr })));

  await waitFor(() => byTicket('ENG-51')?.pr?.status === 'open', 'the good ticket to open its pull request', debug);
  const good = byTicket('ENG-51');
  assert.equal(good.gate.status, 'passed');
  assert.ok(good.testLock?.files['tests/math.test.js']);
  const calls = () => readFileSync(process.env.FAKE_GH_LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const bodyFor = (identifier) => {
    const call = calls().find((args) => args[args.indexOf('--title') + 1].startsWith(identifier));
    return call && call[call.indexOf('--body') + 1];
  };
  assert.match(bodyFor('ENG-51'), /Checks run by the Mizan board/);
  assert.match(bodyFor('ENG-51'), /Tests fail without the change: passed/);
  assert.match(bodyFor('ENG-51'), /caught \d+ of \d+ small bugs/);

  await waitFor(() => byTicket('ENG-52')?.status === 'needs-you' && byTicket('ENG-53')?.status === 'needs-you', 'both failing tickets to stop at the gate', debug);
  const weak = byTicket('ENG-52');
  assert.equal(weak.gate.status, 'failed');
  assert.equal(weak.gate.checks.find((check) => check.id === 'mutation').status, 'fail');
  assert.equal(weak.pr, undefined);
  const tampered = byTicket('ENG-53');
  assert.equal(tampered.gate.checks.find((check) => check.id === 'tests-unchanged').status, 'fail');

  assert.throws(() => board.decideGate(good.id, 'open-anyway'), /did not fail the checks/);
  assert.throws(() => board.decideGate(weak.id, 'shrug'), /Unknown choice/);

  board.decideGate(tampered.id, 'open-anyway');
  await waitFor(() => byTicket('ENG-53')?.pr?.status === 'open', 'the overridden pull request', debug);
  assert.equal(byTicket('ENG-53').gate.override.by, 'Board Person');
  assert.match(bodyFor('ENG-53'), /opened without passing the checks/i);
  assert.match(bodyFor('ENG-53'), /tests\/math\.test\.js changed after the tests were locked/);

  board.decideGate(weak.id, 'send-back');
  await waitFor(() => byTicket('ENG-52')?.pr?.status === 'open', 'the sent back ticket to pass and open its pull request', debug);
  assert.equal(byTicket('ENG-52').gate.status, 'passed');
  assert.ok(byTicket('ENG-52').testLock.files['tests/boundary.test.js']);

  const outcomes = readFileSync(join(home, 'outcomes.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(outcomes.map((outcome) => `${outcome.ticket}:${outcome.passed}${outcome.override ? ':override' : ''}`).sort(), ['ENG-51:true', 'ENG-52:false', 'ENG-52:true', 'ENG-53:false', 'ENG-53:false:override'].sort());
  assert.equal(outcomes[0].repo, 'shop');
  assert.ok(outcomes.every((outcome) => outcome.checks && outcome.kind === 'fix'));
  assert.ok(!existsSync(join(shop, 'tests', 'boundary.test.js')));
  board.stopAll();
});
