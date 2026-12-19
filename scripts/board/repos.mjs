import { existsSync, readdirSync, renameSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { readJsonFileOrFallback, writeJsonFile } from '../lib/json-files.mjs';

const EMPTY_STATE = { batches: [], runs: [], notes: [], leadCostUsd: 0 };

export const isGitRepo = (path) => existsSync(join(path, '.git'));
export const hasMizan = (path) => existsSync(join(path, '.mizan', 'config.json'));

const SKIPPED_FOLDERS = new Set(['node_modules', 'vendor', 'dist', 'build']);

function childFolders(folder) {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.endsWith('.mizan-worktrees') && !SKIPPED_FOLDERS.has(entry.name))
    .map((entry) => join(folder, entry.name));
}

export function findRepos(workspace) {
  if (!existsSync(workspace)) return [];
  const found = [];
  for (const folder of childFolders(workspace)) {
    if (isGitRepo(folder)) found.push(folder);
    else found.push(...childFolders(folder).filter(isGitRepo));
  }
  return found
    .map((path) => ({ name: relative(workspace, path).split(sep).join('/'), path, setUp: hasMizan(path) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function workspaceRepo(workspace, path) {
  const wanted = resolve(String(path ?? ''));
  const found = findRepos(workspace).find((repo) => repo.path === wanted);
  if (!found) throw new Error(`${basename(wanted)} is not one of the repos in ${workspace}.`);
  return found;
}

export function importOldBoards({ stateFile, repos }) {
  const moved = [];
  for (const repo of repos) {
    const old = join(repo.path, '.mizan', '.local', 'board.json');
    if (!existsSync(old)) continue;
    const previous = readJsonFileOrFallback(old, EMPTY_STATE);
    const state = readJsonFileOrFallback(stateFile, EMPTY_STATE);
    const known = new Set(state.runs.map((run) => run.id));
    state.runs.push(...(previous.runs ?? []).filter((run) => !known.has(run.id)).map((run) => ({ ...run, repo: run.repo ?? repo.path })));
    state.batches.push(...(previous.batches ?? []).filter((batch) => !state.batches.some((other) => other.id === batch.id)));
    state.notes = [...(previous.notes ?? []), ...state.notes].slice(0, 100);
    state.leadCostUsd = (state.leadCostUsd ?? 0) + (previous.leadCostUsd ?? 0);
    writeJsonFile(stateFile, state);
    renameSync(old, `${old}.moved`);
    moved.push(repo.name);
  }
  return moved;
}
