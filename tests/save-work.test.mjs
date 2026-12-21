import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { saveWork } from '../scripts/board/pull-requests.mjs';

const TASK = '2026-12-21-eng-70';

function repo({ tracksMizan }) {
  const root = mkdtempSync(join(tmpdir(), 'mizan-save-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Board Person');
  git('config', 'user.email', 'board@example.com');
  write('src/app.js', 'export const a = 1;\n');
  if (tracksMizan) {
    write('.mizan/config.json', '{}\n');
    write('.mizan/log.jsonl', '{"type":"start"}\n');
    write('.mizan/changes/2026-12-01-older.md', 'Older note.\n');
  }
  git('add', '--all');
  git('commit', '-q', '-m', 'start');
  git('checkout', '-q', '-b', 'mizan/eng-70');
  const since = git('rev-parse', 'HEAD');
  write('src/app.js', 'export const a = 2;\n');
  write('src/new.js', 'export const b = 3;\n');
  write('.mizan/config.json', '{"changed":true}\n');
  write('.mizan/log.jsonl', '{"type":"start"}\n{"type":"more"}\n');
  write('.mizan/decisions.md', 'Shared decisions.\n');
  write(`.mizan/tasks/${TASK}/state.json`, '{}\n');
  write(`.mizan/tasks/${TASK}/plan.md`, 'Plan.\n');
  write(`.mizan/changes/${TASK}.md`, 'This ticket.\n');
  write(`.mizan/rca/${TASK}.md`, 'Root cause.\n');
  write('.mizan/changes/2026-12-05-someone-else.md', 'Another task.\n');
  write('.mizan/rca/2026-12-05-someone-else.md', 'Another root cause.\n');
  write('.mizan/.local/active.json', '{}\n');
  return { root, since, committed: () => git('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort(), left: () => git('status', '--porcelain', '--untracked-files=all') };
}

test('in a repo that does not track .mizan, the commit has the code only', () => {
  const { root, since, committed } = repo({ tracksMizan: false });
  const saved = saveWork(root, { message: 'ENG-70: work', since });
  assert.equal(saved.hasChanges, true);
  assert.deepEqual(committed(), ['src/app.js', 'src/new.js']);
  rmSync(root, { recursive: true, force: true });
});

test('in a repo that tracks .mizan, the commit adds only this ticket\'s own task, change note and root cause', () => {
  const { root, since, committed, left } = repo({ tracksMizan: true });
  saveWork(root, { message: 'ENG-70: work', since });
  assert.deepEqual(committed(), [
    `.mizan/changes/${TASK}.md`,
    `.mizan/rca/${TASK}.md`,
    `.mizan/tasks/${TASK}/plan.md`,
    `.mizan/tasks/${TASK}/state.json`,
    'src/app.js',
    'src/new.js',
  ]);
  assert.match(left(), /\.mizan\/log\.jsonl/);
  assert.match(left(), /\.mizan\/changes\/2026-12-05-someone-else\.md/);
  rmSync(root, { recursive: true, force: true });
});

test('a branch with only Mizan files of other tasks has nothing to save', () => {
  const root = mkdtempSync(join(tmpdir(), 'mizan-save-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Board Person');
  git('config', 'user.email', 'board@example.com');
  writeFileSync(join(root, 'README.md'), 'Hi.\n');
  git('add', '--all');
  git('commit', '-q', '-m', 'start');
  const since = git('rev-parse', 'HEAD');
  mkdirSync(join(root, '.mizan', 'changes'), { recursive: true });
  writeFileSync(join(root, '.mizan', 'changes', 'other.md'), 'Other.\n');
  assert.equal(saveWork(root, { message: 'nothing', since }).hasChanges, false);
  rmSync(root, { recursive: true, force: true });
});
