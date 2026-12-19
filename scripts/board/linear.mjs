import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const OPEN_STATES = { state: { type: { nin: ['completed', 'canceled'] } } };
const ISSUE_FIELDS = 'id identifier title description url priority priorityLabel updatedAt state { name type } team { key name } project { name } labels { nodes { name } }';

export function linearKeyFile() {
  return join(process.env.MIZAN_HOME ?? join(homedir(), '.mizan'), 'linear.json');
}

export function readLinearKey() {
  if (!existsSync(linearKeyFile())) return null;
  return JSON.parse(readFileSync(linearKeyFile(), 'utf8')).key ?? null;
}

export function saveLinearKey(key) {
  const file = linearKeyFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ key }), { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function forgetLinearKey() {
  rmSync(linearKeyFile(), { force: true });
}

async function linearQuery(key, query, variables = {}) {
  const response = await fetch(process.env.MIZAN_LINEAR_API ?? 'https://api.linear.app/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: key },
    body: JSON.stringify({ query, variables }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.errors) {
    const message = body.errors?.[0]?.message ?? `Linear answered ${response.status}`;
    throw new Error(response.status === 401 || /authenticat/i.test(message) ? 'Linear did not accept this key.' : message);
  }
  return body.data;
}

export async function whoAmI(key) {
  const { viewer } = await linearQuery(key, 'query { viewer { id name email } }');
  return viewer;
}

function toTicket(issue) {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description ?? '',
    url: issue.url,
    priority: issue.priorityLabel,
    state: issue.state?.name,
    team: issue.team?.key,
    project: issue.project?.name ?? null,
    labels: issue.labels?.nodes?.map((label) => label.name) ?? [],
    updatedAt: issue.updatedAt,
  };
}

export async function myOpenTickets(key) {
  const data = await linearQuery(key, `query Mine($filter: IssueFilter) { viewer { assignedIssues(first: 50, orderBy: updatedAt, filter: $filter) { nodes { ${ISSUE_FIELDS} } } } }`, { filter: OPEN_STATES });
  return data.viewer.assignedIssues.nodes.map(toTicket);
}

function inProject(projectId) {
  return projectId ? { project: { id: { eq: projectId } } } : {};
}

export async function searchTickets(key, term, projectId) {
  const data = await linearQuery(key, `query Search($term: String!, $filter: IssueFilter) { searchIssues(term: $term, first: 30, filter: $filter) { nodes { ${ISSUE_FIELDS} } } }`, { term, filter: inProject(projectId) });
  return data.searchIssues.nodes.map(toTicket);
}

export async function openProjects(key) {
  const data = await linearQuery(key, 'query Projects { projects(first: 100, orderBy: updatedAt) { nodes { id name completedAt canceledAt } } }');
  return data.projects.nodes
    .filter((project) => !project.completedAt && !project.canceledAt)
    .map(({ id, name }) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function projectTickets(key, projectId) {
  const data = await linearQuery(key, `query ProjectIssues($filter: IssueFilter) { issues(first: 100, orderBy: updatedAt, filter: $filter) { nodes { ${ISSUE_FIELDS} } } }`, { filter: { ...OPEN_STATES, ...inProject(projectId) } });
  return data.issues.nodes.map(toTicket);
}

export async function ticketDiscussion(key, issueId) {
  const data = await linearQuery(key, 'query Discussion($id: String!) { issue(id: $id) { comments(first: 100) { nodes { body createdAt user { name } botActor { name } } } attachments(first: 50) { nodes { title url } } parent { identifier title } } }', { id: issueId });
  const issue = data.issue;
  return {
    comments: issue.comments.nodes
      .map((comment) => ({ author: comment.user?.name ?? comment.botActor?.name ?? 'Someone', at: comment.createdAt, body: comment.body ?? '' }))
      .sort((a, b) => a.at.localeCompare(b.at)),
    attachments: issue.attachments.nodes.map(({ title, url }) => ({ title, url })),
    parent: issue.parent ? { identifier: issue.parent.identifier, title: issue.parent.title } : null,
  };
}
