import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../scripts/lib/config.mjs';
import { buildMizanPaths } from '../scripts/lib/paths.mjs';
import { commandSkipping, findTestFilesIn } from '../scripts/lib/skipped-tests.mjs';

function project(packageJson) {
  const root = mkdtempSync(join(tmpdir(), 'mizan-skip-'));
  if (packageJson) writeFileSync(join(root, 'package.json'), JSON.stringify(packageJson));
  return root;
}

test('the test command skips files in the way each runner understands', () => {
  const root = project();
  const files = ['test/a.test.ts', 'test/b c.test.ts'];
  assert.equal(commandSkipping('yarn vitest run --maxWorkers=4', files, { projectRoot: root }), "yarn vitest run --maxWorkers=4 --exclude 'test/a.test.ts' --exclude 'test/b c.test.ts'");
  assert.equal(commandSkipping('npx jest', ['src/a.test.js'], { projectRoot: root }), "npx jest --testPathIgnorePatterns 'src/a\\.test\\.js'");
  assert.equal(commandSkipping('python3 -m pytest -q', ['tests/test_a.py'], { projectRoot: root }), "python3 -m pytest -q --ignore='tests/test_a.py'");
  assert.equal(commandSkipping('node --test', ['tests/a.test.mjs'], { projectRoot: root }), null);
  assert.equal(commandSkipping('make check', ['tests/a.test.mjs'], { projectRoot: root, skipFlag: '--skip-file {file}' }), "make check --skip-file 'tests/a.test.mjs'");
  assert.equal(commandSkipping('yarn vitest run', [], { projectRoot: root }), 'yarn vitest run');
  rmSync(root, { recursive: true, force: true });
});

test('a package test script is followed to find the runner', () => {
  const vitest = project({ scripts: { test: 'vitest run' } });
  assert.equal(commandSkipping('npm test', ['test/a.test.ts'], { projectRoot: vitest }), "npm test -- --exclude 'test/a.test.ts'");
  assert.equal(commandSkipping('yarn test', ['test/a.test.ts'], { projectRoot: vitest }), "yarn test --exclude 'test/a.test.ts'");
  assert.equal(commandSkipping('pnpm run test', ['test/a.test.ts'], { projectRoot: vitest }), "pnpm run test --exclude 'test/a.test.ts'");
  const unknown = project({ scripts: { test: 'node --test' } });
  assert.equal(commandSkipping('npm test', ['test/a.test.ts'], { projectRoot: unknown }), null);
  rmSync(vitest, { recursive: true, force: true });
  rmSync(unknown, { recursive: true, force: true });
});

test('the tests the board skips for a task change the test command everywhere the config is read', () => {
  const root = project();
  mkdirSync(join(root, '.mizan', '.local'), { recursive: true });
  writeFileSync(join(root, '.mizan', 'config.json'), JSON.stringify({ commands: { test: 'yarn vitest run' } }));
  assert.equal(loadConfig(buildMizanPaths(root)).commands.test, 'yarn vitest run');
  assert.equal(loadConfig(buildMizanPaths(root)).skippedTests, null);
  const skip = { files: ['test/old.test.ts'], by: 'Board Person', at: '2026-12-21T17:00:00.000Z', reason: 'Fails without this change too.' };
  writeFileSync(join(root, '.mizan', '.local', 'skipped-tests.json'), JSON.stringify(skip));
  const config = loadConfig(buildMizanPaths(root));
  assert.equal(config.commands.test, "yarn vitest run --exclude 'test/old.test.ts'");
  assert.deepEqual(config.skippedTests, skip);
  rmSync(root, { recursive: true, force: true });
});

test('test files are found in a question by their paths', () => {
  const text = 'Two tests fail on a clean copy too: `test/aiDiagnosisEhrPayload.test.tsx` and test/rebuildSectionsMessage.test.ts. Also tests/test_claims.py fails, and src/app.ts is fine. Options: Skip them | Fix them first.';
  assert.deepEqual(findTestFilesIn(text, ['**/*.test.*', '**/*.spec.*', '**/test_*.py']), ['test/aiDiagnosisEhrPayload.test.tsx', 'test/rebuildSectionsMessage.test.ts', 'tests/test_claims.py']);
  assert.deepEqual(findTestFilesIn('No paths here.', ['**/*.test.*']), []);
});
