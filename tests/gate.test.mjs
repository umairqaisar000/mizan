import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprintTests, recordOutcome, runGate } from '../scripts/board/gate.mjs';

const config = { commands: { test: 'node --test tests/*.test.js', lint: null, typecheck: null }, paths: { tests: ['tests/**', '**/*.test.*'] } };

const SOURCE_BEFORE = 'export const add = (a, b) => a + b;\n';
const SOURCE_AFTER = 'export const add = (a, b) => a + b;\nexport const isAdult = (age) => age >= 18;\n';
const ADD_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\n\ntest('adds', () => assert.equal(add(2, 3), 5));\n";
const GOOD_TEST = `${ADD_TEST}\nimport { isAdult } from '../src/math.js';\ntest('adult from 18', () => {\n  assert.equal(isAdult(17), false);\n  assert.equal(isAdult(18), true);\n});\n`;
const WEAK_TEST = `${ADD_TEST}\nimport { isAdult } from '../src/math.js';\ntest('adult', () => assert.equal(isAdult(30), true));\n`;

let sandbox;
let home;

function makeRepo(name, { testAtLock, testAtEnd = testAtLock, source = SOURCE_AFTER }) {
  const repo = join(sandbox, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'tests'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Gate');
  git('config', 'user.email', 'gate@example.com');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name, type: 'module' }));
  writeFileSync(join(repo, 'src', 'math.js'), SOURCE_BEFORE);
  writeFileSync(join(repo, 'tests', 'math.test.js'), ADD_TEST);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const since = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'tests', 'math.test.js'), testAtLock);
  const testLock = { at: new Date().toISOString(), files: fingerprintTests(repo, config) };
  writeFileSync(join(repo, 'tests', 'math.test.js'), testAtEnd);
  writeFileSync(join(repo, 'src', 'math.js'), source);
  git('add', '-A');
  git('commit', '-q', '-m', 'work');
  return { repo, since, testLock };
}

const statusOf = (result, id) => result.checks.find((check) => check.id === id)?.status;

before(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'mizan-gate-'));
  home = join(sandbox, 'home');
  process.env.MIZAN_HOME = home;
  delete process.env.NODE_TEST_CONTEXT;
});

after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

test('a real fix with tests that catch planted bugs passes every check', async () => {
  const { repo, since, testLock } = makeRepo('good', { testAtLock: GOOD_TEST });
  const result = await runGate({ worktree: repo, since, config, testLock });
  assert.equal(result.passed, true, JSON.stringify(result.checks, null, 1));
  for (const id of ['tests-unchanged', 'no-weakening', 'fails-without-change', 'tests-pass', 'mutation']) assert.equal(statusOf(result, id), 'pass', id);
  assert.equal(statusOf(result, 'lint'), 'skip');
  assert.ok(result.mutation.total >= 2);
  assert.equal(result.mutation.killed, result.mutation.total);
  assert.equal(readFileSync(join(repo, 'src', 'math.js'), 'utf8'), SOURCE_AFTER);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }), '');
});

test('a test changed after the tests were locked fails the gate', async () => {
  const { repo, since, testLock } = makeRepo('tampered', { testAtLock: GOOD_TEST, testAtEnd: GOOD_TEST.replace('isAdult(17), false', 'isAdult(17), isAdult(17)') });
  const result = await runGate({ worktree: repo, since, config, testLock });
  assert.equal(result.passed, false);
  assert.equal(statusOf(result, 'tests-unchanged'), 'fail');
  assert.match(result.checks.find((check) => check.id === 'tests-unchanged').detail, /tests\/math\.test\.js changed after the tests were locked/);
});

test('a skipped test fails the gate', async () => {
  const skipped = GOOD_TEST.replace("test('adult from 18'", "test.skip('adult from 18'");
  const { repo, since, testLock } = makeRepo('skipped', { testAtLock: skipped });
  const result = await runGate({ worktree: repo, since, config, testLock });
  assert.equal(statusOf(result, 'no-weakening'), 'fail');
  assert.match(result.checks.find((check) => check.id === 'no-weakening').detail, /test\.skip/);
  assert.equal(result.passed, false);
});

test('tests that pass even without the change fail the gate', async () => {
  const { repo, since, testLock } = makeRepo('pointless', { testAtLock: `${ADD_TEST}\ntest('adds again', () => assert.equal(add(1, 1), 2));\n` });
  const result = await runGate({ worktree: repo, since, config, testLock });
  assert.equal(statusOf(result, 'fails-without-change'), 'fail');
  assert.match(result.checks.find((check) => check.id === 'fails-without-change').detail, /pass even without the change/);
  assert.equal(readFileSync(join(repo, 'src', 'math.js'), 'utf8'), SOURCE_AFTER);
});

test('tests that miss planted bugs fail the mutation check and name the survivors', async () => {
  const { repo, since, testLock } = makeRepo('weak', { testAtLock: WEAK_TEST });
  const result = await runGate({ worktree: repo, since, config, testLock });
  assert.equal(statusOf(result, 'mutation'), 'fail');
  assert.ok(result.mutation.survivors.some((survivor) => survivor.file === 'src/math.js' && survivor.to.includes('age > 18')), JSON.stringify(result.mutation));
  assert.equal(result.passed, false);
  assert.equal(readFileSync(join(repo, 'src', 'math.js'), 'utf8'), SOURCE_AFTER);
});

test('without a test lock the tamper check is skipped, and outcomes are kept for learning', async () => {
  const { repo, since } = makeRepo('unlocked', { testAtLock: GOOD_TEST });
  const result = await runGate({ worktree: repo, since, config, testLock: null });
  assert.equal(statusOf(result, 'tests-unchanged'), 'skip');
  recordOutcome({ ticket: 'ENG-1', repo: 'unlocked', gate: result });
  recordOutcome({ ticket: 'ENG-2', repo: 'unlocked', gate: result });
  const lines = readFileSync(join(home, 'outcomes.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.ticket), ['ENG-1', 'ENG-2']);
  assert.ok(lines[0].at);
});
