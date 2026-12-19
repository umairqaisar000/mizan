import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ENV_FILE = /^\.env(\..+)?$/;
const ENV_TEMPLATE = /\.(example|sample|template|dist)$/;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const LAST_PORT = 65_535;

const INSTALLERS = [
  ['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile']],
  ['yarn.lock', 'yarn', ['install', '--frozen-lockfile']],
  ['bun.lock', 'bun', ['install', '--frozen-lockfile']],
  ['bun.lockb', 'bun', ['install', '--frozen-lockfile']],
  ['package-lock.json', 'npm', ['ci', '--no-audit', '--no-fund']],
];

export function copyLocalEnvFiles(projectRoot, worktree) {
  const ignored = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory'], { cwd: projectRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const envFiles = ignored.split('\n')
    .filter((file) => file && !file.endsWith('/') && ENV_FILE.test(basename(file)) && !ENV_TEMPLATE.test(file))
    .sort();
  for (const file of envFiles) {
    const target = join(worktree, file);
    if (existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(projectRoot, file), target);
  }
  return envFiles;
}

export function installCommandFor(worktree) {
  if (!existsSync(join(worktree, 'package.json'))) return null;
  const installer = INSTALLERS.find(([lockfile]) => existsSync(join(worktree, lockfile)));
  if (installer) return { command: installer[1], args: installer[2] };
  return { command: 'npm', args: ['install', '--no-package-lock', '--no-audit', '--no-fund'] };
}

export async function installDependencies(worktree) {
  const install = installCommandFor(worktree);
  if (!install || existsSync(join(worktree, 'node_modules'))) return null;
  try {
    await execFileAsync(install.command, install.args, { cwd: worktree, timeout: INSTALL_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    return { ok: true, command: `${install.command} ${install.args.join(' ')}` };
  } catch (error) {
    const reason = String(error.stderr ?? '').trim().split('\n').filter(Boolean).at(-1) ?? error.message;
    return { ok: false, command: `${install.command} ${install.args.join(' ')}`, reason };
  }
}

function isPortFree(port) {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.once('error', () => resolvePort(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolvePort(true)));
  });
}

export async function findFreePort({ from, taken = [] }) {
  for (let port = from; port <= LAST_PORT; port += 1) {
    if (!taken.includes(port) && await isPortFree(port)) return port;
  }
  throw new Error('No free port for the worker.');
}

export function giveWorkerItsPort(worktree, port) {
  const local = join(worktree, '.mizan', '.local');
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, '.gitignore'), '*\n');
  writeFileSync(join(local, 'app-url'), `http://localhost:${port}\n`);
}
