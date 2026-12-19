import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const LINEAR_API = 'https://api.linear.app/graphql';
const OPEN_STATES = { state: { type: { nin: ['completed', 'canceled'] } } };
const ISSUE_FIELDS = 'id identifier title description url priority priorityLabel updatedAt state { name type } team { key name } labels { nodes { name } }';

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
  const response = await fetch(LINEAR_API, {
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
    labels: issue.labels?.nodes?.map((label) => label.name) ?? [],
    updatedAt: issue.updatedAt,
  };
}

export async function myOpenTickets(key) {
  const data = await linearQuery(key, `query Mine($filter: IssueFilter) { viewer { assignedIssues(first: 50, orderBy: updatedAt, filter: $filter) { nodes { ${ISSUE_FIELDS} } } } }`, { filter: OPEN_STATES });
  return data.viewer.assignedIssues.nodes.map(toTicket);
}

export async function searchTickets(key, term) {
  const data = await linearQuery(key, `query Search($term: String!) { searchIssues(term: $term, first: 30) { nodes { ${ISSUE_FIELDS} } } }`, { term });
  return data.searchIssues.nodes.map(toTicket);
}
