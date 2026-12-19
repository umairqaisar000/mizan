import { spawn } from 'node:child_process';
import { startBoardServer } from '../board/server.mjs';
import { requireInitializedContext } from '../lib/context.mjs';
import { findPluginRoot } from '../lib/paths.mjs';

const DEFAULT_PORT = 4646;
const OPENERS = { darwin: ['open'], win32: ['cmd', '/c', 'start', ''] };

export function runBoard({ flags }) {
  const { paths } = requireInitializedContext();
  const port = flags.port ? Number(flags.port) : DEFAULT_PORT;
  startBoardServer({ projectRoot: paths.projectRoot, pluginRoot: findPluginRoot(), port }).then(({ url }) => {
    process.stdout.write(`Mizan board is running at ${url}\nKeep this running while workers are busy. Press Ctrl+C to stop the board and its workers.\n`);
    if (flags['no-open'] === true) return;
    const [command, ...args] = OPENERS[process.platform] ?? ['xdg-open'];
    spawn(command, [...args, url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }, (error) => {
    process.stderr.write(error.code === 'EADDRINUSE' ? `Port ${port} is busy. The board may already be open at http://127.0.0.1:${port}/, or pick another port with --port.\n` : `mizan board: ${error.message}\n`);
    process.exitCode = 1;
  });
}
