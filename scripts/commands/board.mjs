import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { boardSettingsFile, readBoardSettings, saveBoardSettings } from '../board/linear.mjs';
import { findRepos, importOldBoards } from '../board/repos.mjs';
import { createBoard } from '../board/runs.mjs';
import { startBoardServer } from '../board/server.mjs';
import { findPluginRoot } from '../lib/paths.mjs';

const DEFAULT_PORT = 4646;
const OPENERS = { darwin: ['open'], win32: ['cmd', '/c', 'start', ''] };

function chooseWorkspace(flags) {
  if (typeof flags.workspace === 'string') return resolve(flags.workspace);
  const saved = readBoardSettings().workspace;
  if (saved && existsSync(saved)) return saved;
  const here = process.cwd();
  return existsSync(join(here, '.git')) ? dirname(here) : here;
}

export function runBoard({ flags }) {
  const port = flags.port ? Number(flags.port) : DEFAULT_PORT;
  const workspace = chooseWorkspace(flags);
  const repos = findRepos(workspace);
  if (!repos.length) {
    process.stderr.write(`mizan board: no git repos found in ${workspace}. Run it from the folder that holds your repos, or pass --workspace <folder>.\n`);
    process.exitCode = 1;
    return;
  }
  saveBoardSettings({ workspace });
  const stateFile = join(dirname(boardSettingsFile()), 'board-state.json');
  const moved = importOldBoards({ stateFile, repos });
  const pluginRoot = findPluginRoot();
  const board = createBoard({ stateFile, pluginRoot });
  startBoardServer({ workspace, pluginRoot, port, board }).then(({ url }) => {
    if (moved.length) process.stdout.write(`Moved the tickets from the older board in ${moved.join(', ')} to this one.\n`);
    process.stdout.write(`Mizan board is running at ${url} for the repos in ${workspace} (${repos.length} found).\nKeep this running while workers are busy. Press Ctrl+C to stop the board and its workers.\n`);
    if (flags['no-open'] === true) return;
    const [command, ...args] = OPENERS[process.platform] ?? ['xdg-open'];
    spawn(command, [...args, url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }, (error) => {
    process.stderr.write(error.code === 'EADDRINUSE' ? `Port ${port} is busy. The board may already be open at http://127.0.0.1:${port}/, or pick another port with --port.\n` : `mizan board: ${error.message}\n`);
    process.exitCode = 1;
  });
}
