import { execFileSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listBaseBranches, preferredBaseBranch } from './pull-requests.mjs';
import { findRepos, workspaceRepo } from './repos.mjs';

function baseBranches(repo) {
  const branches = listBaseBranches(repo);
  return { branches, base: preferredBaseBranch(repo, branches) };
}
import { forgetLinearKey, ticketActivity, myOpenTickets, openProjects, projectTickets, qaChoices, readBoardSettings, readLinearKey, saveBoardSettings, saveLinearKey, searchTickets, sendToQa, ticketDiscussion, whoAmI } from './linear.mjs';
import { DEFAULT_LEAD_MODEL, DEFAULT_WORKER_MODEL, createBoard } from './runs.mjs';

const PAGE = join(dirname(fileURLToPath(import.meta.url)), 'index.html');
const MAX_BODY_BYTES = 1024 * 1024;

export function isAllowedHost(hostHeader, port) {
  return [`127.0.0.1:${port}`, `localhost:${port}`].includes(hostHeader);
}

export function hasToken(header, token) {
  const given = Buffer.from(String(header ?? ''));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) reject(new Error('Request too large.'));
    });
    request.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('Send JSON.')); }
    });
  });
}

const PARKED_CHECK_MS = 2 * 60_000;
const PULL_REQUEST_CHECK_MS = 5 * 60_000;

export async function checkParkedRuns({ board, key, only }) {
  const woke = [];
  const parked = board.snapshot().runs.filter((run) => run.status === 'parked' && (!only || run.id === only));
  for (const run of parked) {
    const activity = await ticketActivity(key, run.ticket.id);
    const seen = run.linearSeen ?? {};
    const after = seen.commentAt && seen.commentAt > run.parked.since ? seen.commentAt : run.parked.since;
    const fresh = activity.comments.filter((comment) => comment.at > after);
    const stateChanged = Boolean(seen.state) && activity.state !== seen.state;
    const latest = activity.comments.at(-1)?.at;
    board.noteLinearSeen(run.id, { state: activity.state, commentAt: latest && latest > (seen.commentAt ?? '') ? latest : seen.commentAt ?? null });
    if (!fresh.length && !stateChanged) continue;
    const update = [
      stateChanged ? `Status changed from ${seen.state} to ${activity.state}.` : `Status: ${activity.state}.`,
      ...fresh.map((comment) => `- ${comment.author} (${comment.at.slice(0, 10)}): ${comment.body}`),
    ].join('\n');
    board.wake(run.id, update);
    woke.push(run.ticket.identifier);
  }
  return woke;
}

const IMAGE_LIMIT_BYTES = 20 * 1024 * 1024;

async function linearImage(target) {
  const uploadsOrigin = process.env.MIZAN_LINEAR_UPLOADS ?? 'https://uploads.linear.app';
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error('Not an image link.');
  }
  if (parsed.origin !== uploadsOrigin) throw new Error('Only images uploaded to Linear are shown.');
  const key = readLinearKey();
  if (!key) throw new Error('Connect Linear first.');
  const answer = await fetch(parsed, { headers: { authorization: key } });
  const type = answer.headers.get('content-type') ?? '';
  if (!answer.ok) throw new Error(`Linear answered ${answer.status} for this image.`);
  if (!/^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(type.split(';')[0].trim())) throw new Error('This upload is not an image.');
  const bytes = Buffer.from(await answer.arrayBuffer());
  if (bytes.length > IMAGE_LIMIT_BYTES) throw new Error('This image is too large to show.');
  return { type: type.split(';')[0].trim(), bytes };
}

export function startBoardServer({ projectRoot, workspace = dirname(projectRoot), pluginRoot, port, board = createBoard({ projectRoot, pluginRoot }) }) {
  const cliEntryPoint = join(pluginRoot, 'scripts', 'mizan.mjs');
  const withRepo = (ticket) => (ticket?.repo ? { ...ticket, repo: workspaceRepo(workspace, ticket.repo).path } : ticket);
  const token = randomBytes(24).toString('hex');
  let viewer = null;
  const refreshViewer = async () => {
    const key = readLinearKey();
    viewer = key ? await whoAmI(key).catch(() => null) : null;
  };
  refreshViewer();

  const requireLinearKey = () => {
    const key = readLinearKey();
    if (!key) throw new Error('Connect Linear first.');
    return key;
  };

  const withDiscussion = async (tickets) => {
    const key = readLinearKey();
    if (!key || !Array.isArray(tickets)) return tickets;
    return Promise.all(tickets.map(async (ticket) => {
      try {
        return { ...ticket, ...await ticketDiscussion(key, ticket.id) };
      } catch (error) {
        throw new Error(`Could not read the comments on ${ticket.identifier} from Linear: ${error.message}`);
      }
    }));
  };

  const routes = {
    'GET /api/state': () => ({
      linear: { connected: Boolean(viewer), name: viewer?.name ?? null },
      workspace: { name: basename(workspace), path: workspace },
      defaults: { lead: DEFAULT_LEAD_MODEL, worker: DEFAULT_WORKER_MODEL },
      ...board.snapshot(),
    }),
    'POST /api/linear/key': async ({ body }) => {
      const key = String(body.key ?? '').trim();
      if (!key) throw new Error('Paste a Linear personal API key.');
      viewer = await whoAmI(key);
      saveLinearKey(key);
      return { name: viewer.name };
    },
    'DELETE /api/linear/key': () => {
      forgetLinearKey();
      viewer = null;
      return {};
    },
    'GET /api/tickets': async ({ url }) => {
      const key = readLinearKey();
      if (!key) throw new Error('Connect Linear first.');
      const term = url.searchParams.get('q')?.trim();
      const projectId = url.searchParams.get('project') || null;
      if (term) return { tickets: await searchTickets(key, term, projectId) };
      return { tickets: projectId ? await projectTickets(key, projectId) : await myOpenTickets(key) };
    },
    'GET /api/projects': async () => {
      const key = readLinearKey();
      if (!key) throw new Error('Connect Linear first.');
      return { projects: await openProjects(key) };
    },
    'GET /api/repos': () => ({ repos: findRepos(workspace), projectRepos: readBoardSettings().projectRepos ?? {} }),
    'GET /api/repo-branches': ({ url }) => baseBranches(workspaceRepo(workspace, url.searchParams.get('repo')).path),
    'POST /api/project-repo': ({ body }) => {
      const projectId = String(body.projectId ?? '').trim();
      if (!projectId) throw new Error('Which project?');
      const repo = workspaceRepo(workspace, body.repo).path;
      const projectRepos = readBoardSettings().projectRepos ?? {};
      projectRepos[projectId] = [repo, ...(projectRepos[projectId] ?? []).filter((known) => known !== repo)];
      saveBoardSettings({ projectRepos });
      return { projectRepos };
    },
    'POST /api/repos/setup': ({ body }) => {
      const repo = workspaceRepo(workspace, body.repo);
      if (!repo.setUp) execFileSync(process.execPath, [cliEntryPoint, 'init'], { cwd: repo.path, env: { ...process.env, CLAUDE_PROJECT_DIR: repo.path }, stdio: 'ignore' });
      return workspaceRepo(workspace, repo.path);
    },
    'POST /api/start': async ({ body }) => board.start(await withDiscussion((body.tickets ?? []).map(withRepo)), { leadModel: body.leadModel, workerModel: body.workerModel, baseBranch: body.baseBranch, bases: body.bases ?? {} }),
    'GET /api/qa-choices': async ({ url }) => {
      const choices = await qaChoices(requireLinearKey(), url.searchParams.get('team') ?? '');
      const saved = readBoardSettings();
      const reviewerId = choices.users.some((user) => user.id === saved.qaReviewerId) ? saved.qaReviewerId : null;
      const savedState = choices.states.find((state) => state.name === saved.qaStatusName);
      const qaState = savedState ?? choices.states.find((state) => /qa\s*review/i.test(state.name)) ?? null;
      return { ...choices, defaults: { reviewerId, stateId: qaState?.id ?? null } };
    },
    'POST /api/runs/:id/send-to-qa': async ({ body, id }) => {
      const run = board.snapshot().runs.find((candidate) => candidate.id === id);
      const retest = ['needs-you', 'parked'].includes(run?.status);
      if (!retest && run?.qa?.status !== 'draft') throw new Error('This ticket has no QA note waiting to be sent.');
      const note = String(body.note ?? '').trim();
      if (!note) throw new Error('Write the note for QA first.');
      const key = requireLinearKey();
      const choices = await qaChoices(key, run.ticket.team ?? '');
      const reviewer = choices.users.find((user) => user.id === body.reviewerId);
      const qaState = choices.states.find((state) => state.id === body.stateId);
      if (!reviewer) throw new Error('Pick who reviews it in QA.');
      if (!qaState) throw new Error('Pick the status to move the ticket to.');
      await sendToQa(key, { issueId: run.ticket.id, body: note, stateId: qaState.id, assigneeId: reviewer.id });
      saveBoardSettings({ qaReviewerId: reviewer.id, qaStatusName: qaState.name });
      return board.recordSentToQa(id, { note, reviewer, status: qaState.name });
    },
    'POST /api/runs/:id/park': ({ id }) => board.park(id),
    'POST /api/runs/:id/retest-note': ({ id }) => board.draftRetestNote(id),
    'POST /api/notes/:id/dismiss': ({ id }) => board.dismissNote(id),
    'POST /api/runs/:id/check': async ({ id }) => ({ woke: (await checkParkedRuns({ board, key: requireLinearKey(), only: id })).length > 0 }),
    'POST /api/runs/:id/pull-request': ({ id }) => board.retryPullRequest(id),
    'POST /api/runs/:id/gate': ({ id, body }) => board.decideGate(id, body?.choice),
    'POST /api/runs/:id/answer': ({ body, id }) => board.answer(id, body.answer),
    'POST /api/runs/:id/skip-tests': ({ body, id }) => board.skipTests(id, body?.files),
    'POST /api/runs/:id/review-send': ({ body, id }) => board.sendReview(id, { replies: body?.replies ?? {} }),
    'POST /api/runs/:id/review-revise': ({ body, id }) => board.reviseReview(id, body?.note),
    'POST /api/runs/:id/check-comments': async ({ id }) => ({ woke: (await board.checkPullRequests({ only: id })).length > 0 }),
    'POST /api/runs/:id/stop': ({ id }) => board.stop(id),
    'POST /api/runs/:id/resume': ({ id }) => board.resume(id),
    'POST /api/runs/:id/dismiss': ({ id, body }) => board.dismiss(id, { releaseWaiting: body?.releaseWaiting === true }),
  };

  const server = createServer(async (request, response) => {
    const send = (status, payload, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      response.end(type === 'application/json' ? JSON.stringify(payload ?? {}) : payload);
    };
    if (!isAllowedHost(request.headers.host, server.address().port)) return send(403, { error: 'Open the board from 127.0.0.1.' });
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/') {
      return send(200, readFileSync(PAGE, 'utf8').replace('__MIZAN_TOKEN__', token), 'text/html; charset=utf-8');
    }
    if (!hasToken(request.headers['x-mizan-token'], token)) return send(401, { error: 'Missing board token. Reload the page.' });
    if (request.method === 'GET' && url.pathname === '/api/linear-image') {
      try {
        const image = await linearImage(url.searchParams.get('url'));
        response.writeHead(200, { 'content-type': image.type, 'cache-control': 'private, max-age=600', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" });
        return response.end(image.bytes);
      } catch (error) {
        return send(400, { error: error.message });
      }
    }
    const [, , resource, id, action] = url.pathname.split('/');
    const handler = routes[action ? `${request.method} /api/${resource}/:id/${action}` : `${request.method} ${url.pathname}`];
    if (!handler) return send(404, { error: 'Not found.' });
    try {
      const body = request.method === 'POST' ? await readBody(request) : {};
      send(200, await handler({ body, url, id }));
    } catch (error) {
      send(400, { error: error.message });
    }
  });

  const watcher = setInterval(() => {
    const key = readLinearKey();
    if (key) checkParkedRuns({ board, key }).catch(() => {});
  }, PARKED_CHECK_MS);
  watcher.unref();
  const pullRequestWatcher = setInterval(() => {
    board.checkPullRequests().catch(() => {});
  }, PULL_REQUEST_CHECK_MS);
  pullRequestWatcher.unref();

  const stop = () => {
    clearInterval(watcher);
    clearInterval(pullRequestWatcher);
    board.stopAll();
    server.close();
  };
  process.once('SIGINT', () => { stop(); process.exit(0); });
  process.once('SIGTERM', () => { stop(); process.exit(0); });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, token, url: `http://127.0.0.1:${server.address().port}/`, stop }));
  });
}
