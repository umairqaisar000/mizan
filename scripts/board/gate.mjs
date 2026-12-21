import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { matchesAnyGlob } from '../lib/glob.mjs';

const DEFAULT_MUTATION_LIMIT = 10;
const DEFAULT_MUTATION_THRESHOLD = 0.6;
const OUTPUT_TAIL_LINES = 15;
const MINIMUM_TEST_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 20 * 60_000;
const MUTABLE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rb|java|kt|cs|php)$/;
const NOT_CODE = /^\s*(?:$|\/\/|#|\*|\/\*|import\s|from\s+\S+\s+import\s|export\s+\{[^}]*\}\s+from\s|export\s+\*\s+from\s|require\(|package\s|using\s)/;
const TEST_SETTINGS = /(?:^|\/)(?:(?:jest|vitest|playwright|karma|cypress|mocha)\.config\.[cm]?[jt]s|\.mocharc\.\w+|pytest\.ini|tox\.ini|setup\.cfg|\.coveragerc|conftest\.py)$/;
const WEAKENING = [
  { pattern: /\b(?:it|test|describe|context)\.(?:skip|todo)\b[^\n]*/, why: 'skips a test' },
  { pattern: /\bx(?:it|test|describe)\s*\([^\n]*/, why: 'skips a test' },
  { pattern: /\b(?:it|test|describe)\.only\b[^\n]*/, why: 'runs only some tests' },
  { pattern: /@pytest\.mark\.(?:skip|xfail)\b[^\n]*/, why: 'skips a test' },
  { pattern: /\bpytest\.skip\([^\n]*/, why: 'skips a test' },
  { pattern: /@unittest\.skip\w*[^\n]*/, why: 'skips a test' },
  { pattern: /\bassert\s+True\b[^\n]*/, why: 'asserts nothing' },
  { pattern: /expect\(\s*true\s*\)\.toBe\(\s*true\s*\)/, why: 'asserts nothing' },
];
const MUTATIONS = [
  [/===/, '!=='], [/!==/, '==='], [/(?<![=!<>])==(?!=)/, '!='], [/!=(?!=)/, '=='],
  [/>=/, '>'], [/>=/, '<'], [/<=/, '<'], [/<=/, '>'], [/ > /, ' >= '], [/ < /, ' <= '],
  [/&&/, '||'], [/\|\|/, '&&'], [/\band\b/, 'or'], [/\bor\b/, 'and'],
  [/\btrue\b/, 'false'], [/\bfalse\b/, 'true'], [/\bTrue\b/, 'False'], [/\bFalse\b/, 'True'],
  [/\bis not None\b/, 'is None'], [/\bis None\b/, 'is not None'], [/\bnot (?=\w)/, ''], [/!(?=[\w(])/, ''],
  [/ \+ /, ' - '], [/ - /, ' + '],
  [/\b\d+\b/, (number) => String(Number(number) + 1)],
];

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const tail = (text) => String(text ?? '').trim().split('\n').slice(-OUTPUT_TAIL_LINES).join('\n');
const isTest = (path, config) => matchesAnyGlob(path, config.paths?.tests ?? []);
const isMizanFile = (path) => path.startsWith('.mizan/') || path === '.mizan';
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

function runCommand(command, cwd, timeoutMs = COMMAND_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn('sh', ['-c', command], { cwd, env: { ...process.env, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let output = '';
    let timedOut = false;
    const keep = (chunk) => { output = (output + chunk).slice(-20_000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: 127, output: error.message, ms: Date.now() - startedAt, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: timedOut ? null : code, output, ms: Date.now() - startedAt, timedOut }); });
  });
}

export function fingerprintTests(worktree, config) {
  const files = git(worktree, ['ls-files', '--cached', '--others', '--exclude-standard']).split('\n').filter(Boolean);
  return Object.fromEntries(files
    .filter((path) => !isMizanFile(path) && isTest(path, config) && existsSync(join(worktree, path)))
    .sort()
    .map((path) => [path, sha256(join(worktree, path))]));
}

function changedFiles(worktree, since) {
  return git(worktree, ['diff', '--no-renames', '--name-status', since, 'HEAD']).split('\n').filter(Boolean).map((line) => {
    const [status, path] = line.split('\t');
    return { status: status[0], path };
  });
}

function addedLines(worktree, since, paths) {
  if (!paths.length) return [];
  const lines = [];
  let file = null;
  let lineNumber = 0;
  for (const line of git(worktree, ['diff', '--no-renames', '-U0', since, 'HEAD', '--', ...paths]).split('\n')) {
    if (line.startsWith('+++ ')) file = line.startsWith('+++ b/') ? line.slice(6) : null;
    else if (line.startsWith('@@')) lineNumber = Number(line.match(/\+(\d+)/)?.[1] ?? 0);
    else if (line.startsWith('+') && file) lines.push({ file, line: lineNumber++, text: line.slice(1) });
  }
  return lines;
}

function checkTestsUnchanged(worktree, config, testLock) {
  const check = { id: 'tests-unchanged', label: 'Tests unchanged since they were locked' };
  if (!testLock?.files) return { ...check, status: 'skip', detail: 'The tests were never locked for this ticket, so this could not be checked.' };
  const now = fingerprintTests(worktree, config);
  const problems = [
    ...Object.entries(testLock.files).filter(([path]) => !(path in now)).map(([path]) => `${path} was deleted after the tests were locked.`),
    ...Object.entries(testLock.files).filter(([path, hash]) => path in now && now[path] !== hash).map(([path]) => `${path} changed after the tests were locked.`),
    ...Object.keys(now).filter((path) => !(path in testLock.files)).map((path) => `${path} was added after the tests were locked.`),
  ];
  return problems.length
    ? { ...check, status: 'fail', detail: problems.join('\n') }
    : { ...check, status: 'pass', detail: Object.keys(testLock.files).length === 1 ? 'The test file matches the locked copy.' : `All ${Object.keys(testLock.files).length} test files match the locked copies.` };
}

function checkNoWeakening(worktree, since, changed, config) {
  const check = { id: 'no-weakening', label: 'No skipped or weakened tests' };
  const testPaths = changed.filter((change) => change.status !== 'D' && isTest(change.path, config) && !isMizanFile(change.path)).map((change) => change.path);
  const findings = [];
  for (const { file, text } of addedLines(worktree, since, testPaths)) {
    for (const { pattern, why } of WEAKENING) {
      const match = text.match(pattern);
      if (match) findings.push(`${file}: "${match[0].trim().slice(0, 80)}" ${why}.`);
    }
  }
  for (const change of changed.filter((item) => TEST_SETTINGS.test(item.path))) findings.push(`${change.path}: the test settings changed.`);
  if (changed.some((change) => change.path === 'package.json' && change.status === 'M')) {
    for (const { text } of addedLines(worktree, since, ['package.json'])) {
      if (/"test[\w:-]*"\s*:/.test(text)) findings.push(`package.json: the test command changed to ${text.trim()}`);
    }
  }
  return findings.length ? { ...check, status: 'fail', detail: findings.join('\n') } : { ...check, status: 'pass', detail: 'No test was skipped, emptied or focused, and the test settings are as before.' };
}

async function checkFailsWithoutChange(worktree, since, changed, sources, testCommand) {
  const check = { id: 'fails-without-change', label: 'Tests fail without the change' };
  if (!sources.length) return { ...check, status: 'skip', detail: 'Only tests or notes changed, so there is no code change to take away.' };
  if (!changed.some((change) => change.status !== 'D' && change.isTest)) return { ...check, status: 'fail', detail: 'No test was added or changed, so nothing proves the change works.' };
  for (const change of sources) {
    if (change.status === 'A') rmSync(join(worktree, change.path), { force: true });
    else git(worktree, ['checkout', since, '--', change.path]);
  }
  let result;
  try {
    result = await runCommand(testCommand, worktree);
  } finally {
    for (const change of sources) {
      if (change.status === 'D') rmSync(join(worktree, change.path), { force: true });
      else git(worktree, ['checkout', 'HEAD', '--', change.path]);
    }
    git(worktree, ['reset', '--quiet']);
  }
  return result.code === 0
    ? { ...check, status: 'fail', detail: 'The tests pass even without the change, so they do not prove it.' }
    : { ...check, status: 'pass', detail: 'With the code change taken out, the tests fail. With it, they pass.' };
}

async function checkCommand(id, label, command, worktree) {
  if (!command) return { check: { id, label, status: 'skip', detail: `No ${id === 'tests-pass' ? 'test' : id} command is set up in .mizan/config.json.` }, ms: 0 };
  const result = await runCommand(command, worktree);
  const status = result.code === 0 ? 'pass' : 'fail';
  const detail = status === 'pass' ? `"${command}" passed in a run by the board.` : `"${command}" ${result.timedOut ? 'timed out' : `failed (exit ${result.code})`}:\n${tail(result.output)}`;
  return { check: { id, label, status, detail }, ms: result.ms };
}

function mutantsFor(lines) {
  const perLine = lines
    .filter(({ file, text }) => MUTABLE_FILE.test(file) && !NOT_CODE.test(text))
    .map(({ file, line, text }) => MUTATIONS
      .filter(([pattern]) => pattern.test(text))
      .map(([pattern, replacement]) => ({ file, line, from: text.trim(), mutated: text.replace(pattern, replacement) }))
      .filter((mutant) => mutant.mutated !== mutant.from && mutant.mutated.trim() !== mutant.from));
  const seen = new Set();
  const ordered = [];
  for (let round = 0; perLine.some((mutants) => mutants[round]); round += 1) {
    for (const mutants of perLine) {
      const mutant = mutants[round];
      const key = mutant && `${mutant.file}:${mutant.line}:${mutant.mutated}`;
      if (mutant && !seen.has(key)) {
        seen.add(key);
        ordered.push(mutant);
      }
    }
  }
  return ordered;
}

async function checkMutation(worktree, since, sources, testCommand, baselineMs, { limit, threshold }) {
  const check = { id: 'mutation', label: 'Tests catch planted bugs' };
  const mutants = mutantsFor(addedLines(worktree, since, sources.filter((change) => change.status !== 'D').map((change) => change.path))).slice(0, limit);
  if (!mutants.length) return { check: { ...check, status: 'skip', detail: 'No changed line of code could be mutated.' }, mutation: { killed: 0, total: 0, survivors: [] } };
  const timeoutMs = Math.max(MINIMUM_TEST_TIMEOUT_MS, baselineMs * 3);
  const survivors = [];
  let killed = 0;
  for (const mutant of mutants) {
    const path = join(worktree, mutant.file);
    const original = readFileSync(path, 'utf8');
    const lines = original.split('\n');
    lines[mutant.line - 1] = mutant.mutated;
    writeFileSync(path, lines.join('\n'));
    try {
      const result = await runCommand(testCommand, worktree, timeoutMs);
      if (result.code === 0) survivors.push({ file: mutant.file, line: mutant.line, from: mutant.from, to: mutant.mutated.trim() });
      else killed += 1;
    } finally {
      writeFileSync(path, original);
    }
  }
  const mutation = { killed, total: mutants.length, survivors, threshold };
  const score = killed / mutants.length;
  const summary = `The tests caught ${killed} of ${mutants.length} small bugs planted in the changed lines (${Math.round(score * 100)}%, needs ${Math.round(threshold * 100)}%).`;
  const missed = survivors.map((survivor) => `Not caught: ${survivor.file}:${survivor.line} "${survivor.from}" became "${survivor.to}".`);
  return { check: { ...check, status: score >= threshold ? 'pass' : 'fail', detail: [summary, ...missed].join('\n') }, mutation };
}

export async function runGate({ worktree, since, config, testLock, mutationLimit = DEFAULT_MUTATION_LIMIT, mutationThreshold = config.gate?.mutationThreshold ?? DEFAULT_MUTATION_THRESHOLD, onProgress = () => {} }) {
  const testCommand = config.commands?.test;
  const changed = changedFiles(worktree, since).map((change) => ({ ...change, isTest: isTest(change.path, config) }));
  const sources = changed.filter((change) => !change.isTest && !isMizanFile(change.path) && !TEST_SETTINGS.test(change.path) && !/\.(?:md|txt)$/i.test(change.path));
  const checks = [];
  onProgress('Checking the tests were not changed');
  checks.push(checkTestsUnchanged(worktree, config, testLock));
  checks.push(checkNoWeakening(worktree, since, changed, config));
  let mutation = { killed: 0, total: 0, survivors: [] };
  if (!testCommand) {
    checks.push({ id: 'tests-pass', label: 'Tests pass in a run by the board', status: 'fail', detail: 'No test command is set up in .mizan/config.json, so nothing could be run.' });
  } else {
    onProgress('Running the tests without the change');
    checks.push(await checkFailsWithoutChange(worktree, since, changed, sources, testCommand));
    onProgress('Running the tests');
    const tests = await checkCommand('tests-pass', 'Tests pass in a run by the board', testCommand, worktree);
    checks.push(tests.check);
    onProgress('Running lint and type checks');
    checks.push((await checkCommand('lint', 'Lint', config.commands.lint, worktree)).check);
    checks.push((await checkCommand('typecheck', 'Type check', config.commands.typecheck, worktree)).check);
    if (tests.check.status === 'pass') {
      onProgress('Planting small bugs to test the tests');
      const mutated = await checkMutation(worktree, since, sources, testCommand, tests.ms, { limit: mutationLimit, threshold: mutationThreshold });
      checks.push(mutated.check);
      mutation = mutated.mutation;
    } else {
      checks.push({ id: 'mutation', label: 'Tests catch planted bugs', status: 'skip', detail: 'Skipped because the tests do not pass.' });
    }
  }
  return { passed: checks.every((check) => check.status !== 'fail'), checks, mutation, skippedTests: config.skippedTests?.files ?? [], skippedBy: config.skippedTests?.by ?? null, at: new Date().toISOString() };
}

export function recordOutcome(entry) {
  const folder = process.env.MIZAN_HOME ?? join(homedir(), '.mizan');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  appendFileSync(join(folder, 'outcomes.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}
