import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PREFERRED_BASES = ['dev', 'develop', 'development'];
const NETWORK_TIMEOUT_MS = 60_000;

function git(cwd, args, options = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
  } catch (error) {
    throw new Error(gitMessage(error));
  }
}

function gitMessage(error) {
  const lines = String(error.stderr ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => /^(fatal|error):/.test(line)) ?? lines.find((line) => !line.startsWith('hint:')) ?? error.message;
}

function gitOrNull(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

function lastLine(text) {
  return String(text ?? '').trim().split('\n').filter(Boolean).at(-1) ?? '';
}

function refNames(projectRoot, prefix) {
  return (gitOrNull(projectRoot, ['for-each-ref', '--format=%(refname:short)', prefix]) ?? '').split('\n').filter(Boolean);
}

export function listBaseBranches(projectRoot) {
  const remote = refNames(projectRoot, 'refs/remotes/origin').map((name) => name.replace(/^origin\//, '')).filter((name) => name !== 'HEAD' && name !== 'origin');
  const branches = remote.length ? remote : refNames(projectRoot, 'refs/heads');
  return [...new Set(branches)].filter((name) => !name.startsWith('mizan/')).sort();
}

export function preferredBaseBranch(projectRoot, branches) {
  const preferred = PREFERRED_BASES.find((name) => branches.includes(name));
  if (preferred) return preferred;
  const remoteHead = gitOrNull(projectRoot, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])?.replace(/^origin\//, '');
  if (remoteHead && branches.includes(remoteHead)) return remoteHead;
  return ['main', 'master'].find((name) => branches.includes(name)) ?? branches[0] ?? null;
}

export function startPointFor(projectRoot, base) {
  if (!base) return 'HEAD';
  try {
    git(projectRoot, ['fetch', '--quiet', 'origin', base], { timeout: NETWORK_TIMEOUT_MS });
  } catch {
    return gitOrNull(projectRoot, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`]) ? `origin/${base}` : base;
  }
  return `origin/${base}`;
}

export function combineEarlierWork(worktree, branches) {
  for (const branch of branches) {
    try {
      git(worktree, ['merge', '--no-edit', '--quiet', branch]);
    } catch (error) {
      gitOrNull(worktree, ['merge', '--abort']);
      throw new Error(`Could not combine the work from ${branch} automatically: ${error.message}`);
    }
  }
}

export function saveWork(worktree, { message, since }) {
  const branch = git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']);
  git(worktree, ['add', '--all']);
  const hasStagedChanges = gitOrNull(worktree, ['diff', '--cached', '--quiet']) === null;
  if (hasStagedChanges) {
    try {
      git(worktree, ['commit', '--quiet', '-m', message]);
    } catch (error) {
      throw new Error(`Could not commit on ${branch}: ${error.message}`);
    }
  }
  const ahead = since ? Number(gitOrNull(worktree, ['rev-list', '--count', `${since}..HEAD`]) ?? 0) : Number(hasStagedChanges);
  return { branch, hasChanges: ahead > 0 };
}

export function pullRequestBody({ ticket, changeNote, builtOn }) {
  return [
    changeNote?.trim() || `Work for ${ticket.identifier}: ${ticket.title}`,
    '',
    '---',
    `Ticket: [${ticket.identifier}](${ticket.url})`,
    ...builtOn.map((earlier) => `Built on ${earlier.identifier}${earlier.url ? ` (${earlier.url})` : ''}. Merge that one first; this pull request then shows only its own changes.`),
    'Opened by the Mizan board. It is not merged: review it first.',
  ].join('\n');
}

export async function openPullRequest({ worktree, branch, base, title, body, ghCommand }) {
  try {
    await execFileAsync('git', ['push', '--quiet', '-u', 'origin', branch], { cwd: worktree, timeout: NETWORK_TIMEOUT_MS });
  } catch (error) {
    throw new Error(`Could not push ${branch}: ${gitMessage(error)}`);
  }
  try {
    const { stdout } = await execFileAsync(ghCommand, ['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', body], { cwd: worktree, timeout: NETWORK_TIMEOUT_MS });
    return lastLine(stdout);
  } catch (error) {
    const existing = String(error.stderr ?? '').match(/already exists[^\n]*?(https:\/\/\S+)/);
    if (existing) return existing[1];
    if (error.code === 'ENOENT') throw new Error('The GitHub CLI (gh) is not installed. Install it, run "gh auth login", then press Try again.');
    throw new Error(`GitHub did not open the pull request: ${lastLine(error.stderr) || error.message}`);
  }
}
