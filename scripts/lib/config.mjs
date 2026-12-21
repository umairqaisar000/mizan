import { readJsonFile, readJsonFileOrFallback } from './json-files.mjs';
import { commandSkipping } from './skipped-tests.mjs';
import { TASK_MODES } from './modes.mjs';

export const STRICTNESS_LEVELS = ['light', 'standard', 'strict'];

export const TRACKERS = {
  linear: { label: 'Linear', connector: 'Linear' },
  jira: { label: 'Jira', connector: 'Atlassian' },
  github: { label: 'GitHub Issues', cli: 'gh', login: 'gh auth login' },
  gitlab: { label: 'GitLab Issues', cli: 'glab', login: 'glab auth login' },
  'azure-devops': { label: 'Azure DevOps', connector: 'Azure DevOps' },
  asana: { label: 'Asana', connector: 'Asana' },
  clickup: { label: 'ClickUp', connector: 'ClickUp' },
  shortcut: { label: 'Shortcut', connector: 'Shortcut' },
  monday: { label: 'monday.com', connector: 'monday.com' },
  notion: { label: 'Notion', connector: 'Notion' },
  other: { label: 'the tracker', connector: null },
};

export function trackerLabel(config) {
  return TRACKERS[config.tracker.name].label;
}

export function isTrackerUsed(config) {
  return Boolean(config.context.tracker || config.tracker.askQuestions || config.tracker.postUpdates);
}

const POLICY_BY_STRICTNESS = {
  light: {
    outOfScopeEdit: 'off',
    addedComment: 'warn',
    lockedTestEdit: 'warn',
    editWithoutTask: 'log',
    stopGate: false,
    changeNoteRequired: false,
    newDependency: 'allow',
    requireFailingTestsFirst: false,
  },
  standard: {
    outOfScopeEdit: 'warn',
    addedComment: 'deny',
    lockedTestEdit: 'deny',
    editWithoutTask: 'log',
    stopGate: true,
    changeNoteRequired: true,
    newDependency: 'ask',
    requireFailingTestsFirst: true,
  },
  strict: {
    outOfScopeEdit: 'deny',
    addedComment: 'deny',
    lockedTestEdit: 'deny',
    editWithoutTask: 'deny',
    stopGate: true,
    changeNoteRequired: true,
    newDependency: 'ask',
    requireFailingTestsFirst: true,
  },
};

export const DEFAULT_CONFIG = {
  version: 1,
  strictness: 'standard',
  mode: 'guided',
  commands: {
    test: null,
    testSkipFlag: null,
    e2e: null,
    lint: null,
    lintFile: null,
    typecheck: null,
    dev: null,
  },
  appUrl: null,
  paths: {
    tests: [
      '**/*.test.*',
      '**/*.spec.*',
      '**/__tests__/**',
      'tests/**',
      'test/**',
      'e2e/**',
      '**/e2e/**',
      'playwright/**',
      'cypress/**',
    ],
    protected: [
      '.env',
      '.env.*',
      '**/.env',
      '**/.env.*',
      '**/*.pem',
      '**/*.key',
      '**/*.p12',
      '**/*.pfx',
      '**/id_rsa*',
      '**/id_ed25519*',
      '.git/**',
      '.mizan/log.jsonl',
    ],
    protectedExceptions: ['**/.env.example', '**/.env.sample', '**/.env.template', '.env.example', '.env.sample', '.env.template'],
    schemaChanges: [
      '**/migrations/**',
      '**/migration/**',
      '**/prisma/schema.prisma',
      '**/schema.sql',
      '**/alembic/**',
      'db/schema.rb',
      '**/drizzle/**',
    ],
    lintFileExtensions: ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte'],
  },
  log: {
    includeEmail: false,
    trackUsage: true,
  },
  learning: {
    teachBack: 'offer',
  },
  tracker: {
    name: 'linear',
    postUpdates: false,
    askQuestions: false,
    answerers: [],
  },
  context: {
    tracker: false,
    granola: false,
    gmail: false,
  },
  approvals: {
    deployCommandPatterns: [
      '(?:npm|pnpm|yarn|bun)\\s+run\\s+deploy\\b',
      'make\\s+deploy\\b',
      '(?:sh\\s+|bash\\s+|\\./)\\S*deploy\\S*\\.sh\\b',
      '(?:npx\\s+)?vercel\\b.*--prod',
      '(?:npx\\s+)?netlify\\s+deploy\\b.*--prod',
      'kubectl\\s+(?:apply|delete|rollout|scale|patch)\\b',
      'terraform\\s+(?:apply|destroy)\\b',
      'pulumi\\s+(?:up|destroy)\\b',
      'helm\\s+(?:install|upgrade|uninstall|rollback)\\b',
      'docker\\s+push\\b',
      'fly(?:ctl)?\\s+deploy\\b',
      '(?:npx\\s+)?firebase\\s+deploy\\b',
      '(?:npx\\s+)?(?:serverless|sls)\\s+deploy\\b',
      '(?:npx\\s+)?wrangler\\s+(?:deploy|publish)\\b',
      'gcloud\\s+.*\\bdeploy\\b',
      'aws\\s+(?:ecs\\s+update-service|lambda\\s+update-function-code|cloudformation\\s+deploy|s3\\s+sync)\\b',
      'eb\\s+deploy\\b',
    ],
  },
  comments: {
    allowedDirectivePrefixes: [
      '@ts-expect-error',
      '@ts-ignore',
      '@ts-nocheck',
      '@ts-check',
      'eslint-disable',
      'eslint-enable',
      'prettier-ignore',
      'biome-ignore',
      'istanbul ignore',
      'c8 ignore',
      '@vite-ignore',
      'webpackChunkName',
      '@jsxImportSource',
      '<reference',
      'noqa',
      'type: ignore',
      'pragma',
      '@vitest-environment',
      '@jest-environment',
      '#__PURE__',
      '@__PURE__',
      '#__NO_SIDE_EFFECTS__',
      'go:',
      '+build',
      'syntax=',
      'escape=',
      'check=',
      'shellcheck',
      'yaml-language-server',
      '-*- coding',
      'coding:',
      'coding=',
      'vim:',
      'pylint:',
      'mypy:',
      'pyright:',
      'ruff:',
      'fmt:',
      'isort:',
      'nosec',
      'pragma:',
      '@flow',
      'language=',
      'nolint',
      '#region',
      '#endregion',
    ],
  },
  stopGate: {
    maxRetries: 3,
  },
};

function mergeDeep(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : override;
  }
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    merged[key] = mergeDeep(base[key], value);
  }
  return merged;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadConfig(paths) {
  let projectConfig;
  try {
    projectConfig = readJsonFile(paths.config, {});
  } catch (error) {
    throw new Error(`.mizan/config.json is not valid JSON (${error.message}).`);
  }
  const config = mergeDeep(DEFAULT_CONFIG, withLegacyLinearSettings(projectConfig));
  if (!['off', 'offer', 'required'].includes(config.learning.teachBack)) {
    throw new Error(`Unknown learning.teachBack "${config.learning.teachBack}" in .mizan/config.json. Use one of: off, offer, required.`);
  }
  if (!Object.hasOwn(TRACKERS, config.tracker.name)) {
    throw new Error(`Unknown tracker "${config.tracker.name}" in .mizan/config.json. Use one of: ${Object.keys(TRACKERS).join(', ')}.`);
  }
  if (!TASK_MODES.includes(config.mode)) {
    throw new Error(`Unknown mode "${config.mode}" in .mizan/config.json. Use one of: ${TASK_MODES.join(', ')}.`);
  }
  if (!STRICTNESS_LEVELS.includes(config.strictness)) {
    throw new Error(`Unknown strictness "${config.strictness}" in .mizan/config.json. Use one of: ${STRICTNESS_LEVELS.join(', ')}.`);
  }
  return withSkippedTests(config, paths);
}

function withSkippedTests(config, paths) {
  const skipped = paths.skippedTests ? readJsonFileOrFallback(paths.skippedTests, null) : null;
  if (!skipped?.files?.length || !config.commands.test) return { ...config, skippedTests: null };
  const test = commandSkipping(config.commands.test, skipped.files, { projectRoot: paths.projectRoot, skipFlag: config.commands.testSkipFlag });
  return { ...config, commands: { ...config.commands, test: test ?? config.commands.test }, skippedTests: skipped };
}

function withLegacyLinearSettings(projectConfig) {
  const { linear, context, ...rest } = projectConfig;
  if (linear === undefined && context?.linear === undefined) return projectConfig;
  const { linear: legacyContextLinear, ...otherContext } = context ?? {};
  const legacyTracker = linear ? { postUpdates: linear.enabled, askQuestions: linear.askQuestions, answerers: linear.answerers } : {};
  return {
    ...rest,
    tracker: { name: 'linear', ...legacyTracker, ...rest.tracker },
    context: { tracker: legacyContextLinear, ...otherContext },
  };
}

export function policyFor(config) {
  return POLICY_BY_STRICTNESS[config.strictness];
}
