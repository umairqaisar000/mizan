import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const NETWORK_TIMEOUT_MS = 60_000;
const LOG_LINES_KEPT = 120;
const KNOWN_BOTS = /\[bot\]$|^(coderabbitai|copilot-pull-request-reviewer|sonarcloud|codecov|github-actions|dependabot)$/i;

const FEEDBACK_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state
      headRefOid
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          path
          line
          comments(first: 50) { nodes { databaseId author { login __typename } body createdAt url } }
        }
      }
      reviews(last: 30) { nodes { id databaseId state body createdAt url author { login __typename } } }
    }
  }
}`;

const RESOLVE_MUTATION = 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }';

export function parsePullRequestUrl(url) {
  const match = String(url ?? '').match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (!match) throw new Error(`Not a GitHub pull request link: ${url}`);
  return { owner: match[1], name: match[2], number: Number(match[3]) };
}

const isBot = (author) => author?.__typename === 'Bot' || KNOWN_BOTS.test(author?.login ?? '');

async function gh(ghCommand, args, cwd) {
  try {
    const { stdout } = await execFileAsync(ghCommand, args, { cwd, timeout: NETWORK_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('The GitHub CLI (gh) is not installed. Install it and run "gh auth login".');
    if (error.code === 8 && error.stdout) return error.stdout;
    throw new Error(`GitHub: ${String(error.stderr ?? '').trim().split('\n').at(-1) || error.message}`);
  }
}

async function failedCheckLog(ghCommand, link, cwd) {
  const runId = String(link ?? '').match(/\/actions\/runs\/(\d+)/)?.[1];
  if (!runId) return '';
  try {
    const log = await gh(ghCommand, ['run', 'view', runId, '--log-failed'], cwd);
    return log.trim().split('\n').slice(-LOG_LINES_KEPT).join('\n');
  } catch {
    return '';
  }
}

export async function pullRequestFeedback({ url, ghCommand, cwd }) {
  const { owner, name, number } = parsePullRequestUrl(url);
  const me = (await gh(ghCommand, ['api', 'user', '--jq', '.login'], cwd)).trim();
  const answer = JSON.parse(await gh(ghCommand, ['api', 'graphql', '-f', `query=${FEEDBACK_QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`], cwd));
  const pullRequest = answer.data.repository.pullRequest;
  const threads = pullRequest.reviewThreads.nodes.map((thread) => ({
    id: thread.id,
    isResolved: thread.isResolved,
    path: thread.path,
    line: thread.line,
    comments: thread.comments.nodes.map((comment) => ({ id: comment.databaseId, author: comment.author?.login ?? 'ghost', isBot: isBot(comment.author), isMine: comment.author?.login === me, body: comment.body, at: comment.createdAt, url: comment.url })),
  }));
  const reviews = pullRequest.reviews.nodes
    .filter((review) => review.body?.trim() && review.author?.login !== me)
    .map((review) => ({ id: review.id, author: review.author?.login ?? 'ghost', isBot: isBot(review.author), state: review.state, body: review.body, at: review.createdAt, url: review.url }));
  const checkRows = pullRequest.state === 'OPEN' ? JSON.parse((await gh(ghCommand, ['pr', 'checks', String(number), '--repo', `${owner}/${name}`, '--json', 'name,bucket,link'], cwd)).trim() || '[]') : [];
  const checks = [];
  for (const row of checkRows.filter((check) => check.bucket === 'fail')) {
    checks.push({ name: row.name, link: row.link, log: await failedCheckLog(ghCommand, row.link, cwd) });
  }
  return { state: pullRequest.state, headSha: pullRequest.headRefOid, threads, reviews, checks };
}

export function newFeedbackItems(feedback, seen = {}) {
  const items = [];
  for (const thread of feedback.threads) {
    const last = thread.comments.at(-1);
    if (thread.isResolved || !last || last.isMine || seen.threads?.[thread.id] === last.id) continue;
    const first = thread.comments[0];
    items.push({ kind: 'thread', id: thread.id, commentId: last.id, author: first.author, isBot: first.isBot, path: thread.path, line: thread.line, url: last.url, body: thread.comments.filter((comment) => !comment.isMine).map((comment) => `${comment.author}: ${comment.body}`).join('\n\n') });
  }
  for (const review of feedback.reviews) {
    if (seen.reviews?.[review.id]) continue;
    items.push({ kind: 'review', id: review.id, author: review.author, isBot: review.isBot, url: review.url, body: review.body });
  }
  for (const check of feedback.checks) {
    const id = `${check.name}@${feedback.headSha}`;
    if (seen.checks?.[id]) continue;
    items.push({ kind: 'check', id, author: 'GitHub checks', isBot: true, url: check.link, body: `Check "${check.name}" failed.${check.log ? `\nEnd of the failed log:\n${check.log}` : ''}` });
  }
  const counts = { thread: 0, review: 0, check: 0 };
  return items.map((item) => ({ ...item, key: `${{ thread: 'T', review: 'R', check: 'C' }[item.kind]}${(counts[item.kind] += 1)}` }));
}

export function markSeen(seen = {}, items) {
  const next = { threads: { ...seen.threads }, reviews: { ...seen.reviews }, checks: { ...seen.checks } };
  for (const item of items) {
    if (item.kind === 'thread') next.threads[item.id] = item.commentId;
    if (item.kind === 'review') next.reviews[item.id] = true;
    if (item.kind === 'check') next.checks[item.id] = true;
  }
  return next;
}

export async function replyToThread({ url, commentId, body, ghCommand, cwd }) {
  const { owner, name, number } = parsePullRequestUrl(url);
  await gh(ghCommand, ['api', '-X', 'POST', `repos/${owner}/${name}/pulls/${number}/comments/${commentId}/replies`, '-f', `body=${body}`], cwd);
}

export async function resolveThread({ threadId, ghCommand, cwd }) {
  await gh(ghCommand, ['api', 'graphql', '-f', `query=${RESOLVE_MUTATION}`, '-F', `id=${threadId}`], cwd);
}

export async function commentOnPullRequest({ url, body, ghCommand, cwd }) {
  await gh(ghCommand, ['pr', 'comment', url, '--body', body], cwd);
}

export async function pushBranch({ worktree, branch }) {
  try {
    await execFileAsync('git', ['push', '--quiet', 'origin', branch], { cwd: worktree, timeout: NETWORK_TIMEOUT_MS });
  } catch (error) {
    throw new Error(`Could not push ${branch}: ${String(error.stderr ?? '').trim().split('\n').at(-1) || error.message}`);
  }
}
