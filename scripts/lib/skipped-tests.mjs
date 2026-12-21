import { join } from 'node:path';
import { readJsonFileOrFallback } from './json-files.mjs';
import { matchesAnyGlob } from './glob.mjs';

const RUNNERS = [
  { pattern: /\bvitest\b/, flag: (file) => `--exclude ${quote(file)}` },
  { pattern: /\bjest\b/, flag: (file) => `--testPathIgnorePatterns ${quote(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))}` },
  { pattern: /\bpytest\b/, flag: (file) => `--ignore=${quote(file)}` },
];

const PACKAGE_SCRIPT = /^(npm|yarn|pnpm|bun)\s+(?:run\s+)?test\b/;
const PATH_IN_TEXT = /[\w@.-]+(?:\/[\w@.-]+)+\.[A-Za-z]{1,5}\b/g;

const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

function packageTestScript(projectRoot) {
  return readJsonFileOrFallback(join(projectRoot, 'package.json'), {})?.scripts?.test ?? '';
}

function flagFor(command, { projectRoot, skipFlag }) {
  if (skipFlag) return { flag: (file) => skipFlag.replaceAll('{file}', quote(file)), separator: '' };
  const direct = RUNNERS.find((runner) => runner.pattern.test(command));
  if (direct) return { flag: direct.flag, separator: '' };
  const manager = command.match(PACKAGE_SCRIPT)?.[1];
  if (!manager) return null;
  const viaScript = RUNNERS.find((runner) => runner.pattern.test(packageTestScript(projectRoot)));
  if (!viaScript) return null;
  return { flag: viaScript.flag, separator: manager === 'npm' ? ' --' : '' };
}

export function commandSkipping(command, files, { projectRoot, skipFlag = null }) {
  if (!files.length) return command;
  const runner = flagFor(command, { projectRoot, skipFlag });
  if (!runner) return null;
  return `${command}${runner.separator} ${files.map(runner.flag).join(' ')}`;
}

export function findTestFilesIn(text, testPatterns) {
  const found = String(text ?? '').match(PATH_IN_TEXT) ?? [];
  return [...new Set(found.map((path) => path.replace(/^\.\//, '')))].filter((path) => matchesAnyGlob(path, testPatterns));
}
