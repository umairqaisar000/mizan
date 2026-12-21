import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBoard } from '../scripts/board/runs.mjs';
import { markSeen, newFeedbackItems } from '../scripts/board/reviews.mjs';

const pluginRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = join(pluginRoot, 'scripts', 'mizan.mjs');
const PR_URL = 'https://github.com/example/lab/pull/7';

const REVIEWING_CLAUDE = `#!/usr/bin/env node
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
const prompt = args[args.indexOf('-p') + 1];
appendFileSync(process.env.WORKER_PROMPTS, JSON.stringify(prompt) + '\\n');
const cli = ${JSON.stringify(cli)};
const mizan = (...cliArgs) => execFileSync(process.execPath, [cli, ...cliArgs], { env: process.env, stdio: 'ignore' });
if (prompt.includes('wants changes')) {
  const replies = JSON.parse(readFileSync('.mizan/review-replies.json.kept', 'utf8'));
  replies.items[1].reply = 'I kept the name, it matches the ticket. The new test covers the limit.';
  writeFileSync('.mizan/review-replies.json', JSON.stringify(replies));
  say({ type: 'result', result: 'Updated.', total_cost_usd: 0.05 });
  process.exit(0);
}
const reviewing = prompt.includes('<pr-feedback>');
mizan('task', 'start', reviewing ? 'eng-81-review' : 'eng-81', '--title', 'Ticket ENG-81', '--kind', 'fix', '--ticket', 'ENG-81', '--auto');
const head = "import { test } from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { isAdult } from '../src/math.js';\\n\\n";
const adult = "test('adult from 18', () => {\\n  assert.equal(isAdult(17), false);\\n  assert.equal(isAdult(18), true);\\n});\\n";
const capped = "test('no one is older than 150', () => {\\n  assert.equal(isAdult(150), true);\\n  assert.equal(isAdult(151), false);\\n});\\n";
writeFileSync('tests/math.test.js', head + adult + (reviewing ? capped : ''));
const active = JSON.parse(readFileSync('.mizan/.local/active.json', 'utf8'));
const stateFile = '.mizan/tasks/' + active.taskId + '/state.json';
writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, 'utf8')), phase: 'implement' }));
say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { description: 'Running the tests' } }] } });
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
writeFileSync('src/math.js', reviewing ? 'export const isAdult = (age) => age >= 18 && age <= 150;\\n' : 'export const isAdult = (age) => age >= 18;\\n');
writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, 'utf8')), closedAt: new Date().toISOString() }));
execFileSync('rm', ['.mizan/.local/active.json']);
if (reviewing) {
  const replies = { items: [
    { key: 'T1', verdict: 'fix', severity: 'must', reply: 'Good catch. Ages over 150 are now refused, with a test.' },
    { key: 'T2', verdict: 'not-needed', severity: 'minor', reply: 'I kept the name, it matches the ticket.' },
    { key: 'C1', verdict: 'fix', severity: 'must', reply: 'The build failed on the missing upper limit. Fixed with the same change.' },
  ] };
  writeFileSync('.mizan/review-replies.json', JSON.stringify(replies));
  writeFileSync('.mizan/review-replies.json.kept', JSON.stringify(replies));
}
say({ type: 'result', result: 'Done.', total_cost_usd: 0.2 });
`;

const FAKE_GH = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');
const out = (text) => process.stdout.write(text + '\\n');
if (args[0] === 'pr' && args[1] === 'create') out(${JSON.stringify(PR_URL)});
else if (args[0] === 'api' && args[1] === 'user') out('mizan-board');
else if (args[0] === 'api' && args[1] === 'graphql' && args.some((arg) => arg.includes('resolveReviewThread'))) out('{"data":{}}');
else if (args[0] === 'api' && args[1] === 'graphql') out(readFileSync(process.env.FAKE_FEEDBACK, 'utf8'));
else if (args[0] === 'pr' && args[1] === 'checks') out(readFileSync(process.env.FAKE_CHECKS, 'utf8'));
else if (args[0] === 'run' && args[1] === 'view') out('step 3\\nError: expected isAdult(200) to be false');
else out('');
`;

const feedback = {
  data: { repository: { pullRequest: {
    state: 'OPEN',
    headRefOid: 'abc123',
    reviewThreads: { nodes: [
      { id: 'THREAD_BOT', isResolved: false, path: 'src/math.js', line: 1, comments: { nodes: [{ databaseId: 501, author: { login: 'coderabbitai', __typename: 'Bot' }, body: 'Ages over 150 are accepted. Add an upper limit.', createdAt: '2026-12-22T09:00:00Z', url: `${PR_URL}#discussion_r501` }] } },
      { id: 'THREAD_PERSON', isResolved: false, path: 'src/math.js', line: 1, comments: { nodes: [{ databaseId: 502, author: { login: 'alice', __typename: 'User' }, body: 'Maybe call it isGrownUp?', createdAt: '2026-12-22T09:05:00Z', url: `${PR_URL}#discussion_r502` }] } },
      { id: 'THREAD_DONE', isResolved: true, path: 'src/math.js', line: 1, comments: { nodes: [{ databaseId: 503, author: { login: 'alice', __typename: 'User' }, body: 'Old point.', createdAt: '2026-12-22T08:00:00Z', url: `${PR_URL}#discussion_r503` }] } },
    ] },
    reviews: { nodes: [] },
  } } },
};

let sandbox;
let lab;
let origin;

async function waitFor(check, what, debug = () => '') {
  for (let attempt = 0; attempt < 1800; attempt += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`Timed out waiting for ${what}. ${debug()}`);
}

before(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'mizan-board-reviews-'));
  lab = join(sandbox, 'lab');
  delete process.env.NODE_TEST_CONTEXT;
  process.env.MIZAN_HOME = join(sandbox, 'home');
  process.env.FAKE_GH_LOG = join(sandbox, 'gh.log');
  process.env.FAKE_FEEDBACK = join(sandbox, 'feedback.json');
  process.env.FAKE_CHECKS = join(sandbox, 'checks.json');
  process.env.WORKER_PROMPTS = join(sandbox, 'prompts.log');
  writeFileSync(process.env.FAKE_FEEDBACK, JSON.stringify(feedback));
  writeFileSync(process.env.FAKE_CHECKS, JSON.stringify([{ name: 'build', bucket: 'fail', link: 'https://github.com/example/lab/actions/runs/900/job/1' }, { name: 'lint', bucket: 'pass', link: '' }]));
  for (const [name, text] of [['claude.cjs', REVIEWING_CLAUDE], ['gh.cjs', FAKE_GH]]) {
    writeFileSync(join(sandbox, name), text);
    chmodSync(join(sandbox, name), 0o755);
  }
  origin = join(sandbox, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(join(lab, 'src'), { recursive: true });
  mkdirSync(join(lab, 'tests'));
  const inLab = (...args) => execFileSync('git', args, { cwd: lab, encoding: 'utf8' }).trim();
  inLab('init', '-q', '-b', 'main');
  inLab('config', 'user.name', 'Board Person');
  inLab('config', 'user.email', 'board@example.com');
  writeFileSync(join(lab, 'package.json'), JSON.stringify({ name: 'lab', type: 'module' }));
  writeFileSync(join(lab, 'src', 'math.js'), 'export const isAdult = () => false;\n');
  writeFileSync(join(lab, 'tests', 'math.test.js'), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('starts', () => assert.ok(true));\n");
  execFileSync(process.execPath, [cli, 'init'], { cwd: lab, stdio: 'ignore', env: { ...process.env, CLAUDE_PROJECT_DIR: lab } });
  const configFile = join(lab, '.mizan', 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  writeFileSync(configFile, JSON.stringify({ ...config, commands: { ...config.commands, test: 'node --test tests/*.test.js', lint: null, typecheck: null } }, null, 2));
  inLab('add', '-A');
  inLab('commit', '-q', '-m', 'start');
  inLab('remote', 'add', 'origin', origin);
  inLab('push', '-q', 'origin', 'main');
});

after(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

test('new feedback is found once: unresolved threads not answered by us, reviews with text, and failing checks', () => {
  const pr = {
    headSha: 'h1',
    threads: [
      { id: 'A', isResolved: false, path: 'a.js', line: 3, comments: [{ id: 1, author: 'coderabbitai', isBot: true, isMine: false, body: 'Fix this.', url: 'u1' }] },
      { id: 'B', isResolved: false, path: 'a.js', line: 4, comments: [{ id: 2, author: 'bob', isBot: false, isMine: false, body: 'Why?', url: 'u2' }, { id: 3, author: 'me', isBot: false, isMine: true, body: 'Because.', url: 'u3' }] },
      { id: 'C', isResolved: true, path: 'a.js', line: 5, comments: [{ id: 4, author: 'bob', isBot: false, isMine: false, body: 'Done.', url: 'u4' }] },
    ],
    reviews: [{ id: 'R', author: 'bob', isBot: false, body: 'Please add a test for zero.', url: 'u5' }],
    checks: [{ name: 'build', link: 'l', log: 'boom' }],
  };
  const items = newFeedbackItems(pr);
  assert.deepEqual(items.map((item) => `${item.key}:${item.kind}:${item.id}`), ['T1:thread:A', 'R1:review:R', 'C1:check:build@h1']);
  assert.match(items[2].body, /boom/);
  const seen = markSeen({}, items);
  assert.deepEqual(newFeedbackItems(pr, seen), []);
  pr.threads[0].comments.push({ id: 9, author: 'coderabbitai', isBot: true, isMine: false, body: 'Still wrong.', url: 'u9' });
  assert.deepEqual(newFeedbackItems(pr, seen).map((item) => item.id), ['A']);
  assert.deepEqual(newFeedbackItems({ ...pr, headSha: 'h2' }, seen).map((item) => item.id), ['A', 'build@h2']);
});

test('after the pull request opens, review comments and failing checks start a round that the person approves before anything is pushed or posted', async () => {
  const board = createBoard({ projectRoot: lab, pluginRoot, claudeCommand: join(sandbox, 'claude.cjs'), ghCommand: join(sandbox, 'gh.cjs') });
  board.start([{ id: 'i-81', identifier: 'ENG-81', title: 'Ticket ENG-81', description: 'Adults are 18 or over.', url: 'https://linear.app/x/ENG-81' }], { leadModel: 'opus', workerModel: 'sonnet', baseBranch: 'main' });
  const run = () => board.snapshot().runs.find((item) => item.ticket.identifier === 'ENG-81');
  const debug = () => JSON.stringify(run() && { status: run().status, question: run().question, gate: run().gate && { status: run().gate.status, checks: run().gate.checks?.map((c) => `${c.id}:${c.status}:${c.detail}`) }, pr: run().pr, review: run().review && { ...run().review, items: undefined } });
  const ghCalls = () => readFileSync(process.env.FAKE_GH_LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const remoteHead = () => execFileSync('git', ['rev-parse', run().branch], { cwd: origin, encoding: 'utf8' }).trim();
  const remoteBranches = () => execFileSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: origin, encoding: 'utf8' }).trim().split('\n');

  await waitFor(() => run()?.pr?.status === 'open', 'the pull request', debug);
  const firstPush = remoteHead();
  const prBranch = run().branch;

  assert.deepEqual(await board.checkPullRequests(), ['ENG-81']);
  assert.equal(run().status, 'running');
  assert.deepEqual(run().review.items.map((item) => `${item.key}:${item.author}`), ['T1:coderabbitai', 'T2:alice', 'C1:GitHub checks']);
  const prompt = await waitFor(() => readFileSync(process.env.WORKER_PROMPTS, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).find((text) => text.includes('<pr-feedback>')), 'the review message');
  assert.match(prompt, /<pr-feedback>/);
  assert.match(prompt, /Ages over 150 are accepted/);
  assert.match(prompt, /expected isAdult\(200\) to be false/);
  assert.deepEqual(await board.checkPullRequests(), []);

  await waitFor(() => run()?.status === 'needs-you' || run()?.review?.status === 'ready', 'the review round to be ready', debug);
  assert.equal(run().review.status, 'ready', debug());
  assert.equal(run().gate.status, 'passed', debug());
  assert.ok(run().review.commit);
  assert.equal(remoteHead(), firstPush);
  assert.equal(ghCalls().filter((args) => args.includes('-X') || args[1] === 'comment').length, 0);
  assert.equal(run().review.replies.T2.verdict, 'not-needed');
  assert.ok(!existsSync(join(run().worktree, '.mizan', 'review-replies.json')));
  const committed = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: run().worktree, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(committed.filter((path) => !path.startsWith('.mizan/')).sort(), ['src/math.js', 'tests/math.test.js']);
  assert.ok(committed.filter((path) => path.startsWith('.mizan/')).every((path) => path.includes('eng-81-review')));

  board.reviseReview(run().id, 'Mention the test in the reply to alice too.');
  assert.equal(run().status, 'running');
  await waitFor(() => run()?.review?.status === 'ready' && run().status === 'needs-you', 'the revised round', debug);
  assert.match(run().review.replies.T2.reply, /The new test covers the limit/);

  const results = await board.sendReview(run().id, { replies: { T2: 'Kept the name: it matches the ticket wording.' } });
  const short = run().review.history.at(-1).commit.slice(0, 7);
  assert.equal(remoteHead(), run().review.history.at(-1).commit);
  assert.deepEqual(results.map((result) => `${result.key}:${result.status}`).sort(), ['C1:replied', 'T1:resolved', 'T2:replied']);
  const replies = ghCalls().filter((args) => args[0] === 'api' && args.includes('-X'));
  assert.equal(replies.length, 2);
  assert.ok(replies[0].some((arg) => arg.endsWith('/pulls/7/comments/501/replies')));
  assert.ok(replies[0].includes(`body=Good catch. Ages over 150 are now refused, with a test.\n\nFixed in ${short}.`));
  assert.ok(replies[1].includes('body=Kept the name: it matches the ticket wording.'));
  const resolved = ghCalls().filter((args) => args.some((arg) => arg.includes('resolveReviewThread')));
  assert.equal(resolved.length, 1);
  assert.ok(resolved[0].includes('id=THREAD_BOT'));
  const comment = ghCalls().find((args) => args[0] === 'pr' && args[1] === 'comment');
  assert.match(comment[comment.indexOf('--body') + 1], /Check build\*\*\nThe build failed/);
  assert.equal(run().status, 'done');
  assert.equal(run().review.history.at(-1).by, 'Board Person');
  assert.equal(run().branch, prBranch);
  assert.deepEqual(remoteBranches().sort(), ['main', prBranch].sort());
  assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: run().worktree, encoding: 'utf8' }).trim(), prBranch);

  assert.deepEqual(await board.checkPullRequests(), []);
  writeFileSync(process.env.FAKE_FEEDBACK, JSON.stringify({ data: { repository: { pullRequest: { ...feedback.data.repository.pullRequest, state: 'MERGED' } } } }));
  await board.checkPullRequests();
  assert.equal(run().pr.status, 'merged');
  await assert.rejects(board.sendReview(run().id), /no review round waiting/);
});
