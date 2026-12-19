const FLAGS_WITHOUT_VALUES = new Set(['auto', 'guided', 'ci', 'refresh-commands', 'skip-ticket', 'skipped', 'no-open']);

export function parseArguments(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const [rawName, inlineValue] = token.slice(2).split(/=(.*)/s);
    const nextToken = argv[index + 1];
    if (inlineValue !== undefined) {
      flags[rawName] = inlineValue;
    } else if (FLAGS_WITHOUT_VALUES.has(rawName)) {
      flags[rawName] = true;
    } else if (nextToken !== undefined && !nextToken.startsWith('--')) {
      flags[rawName] = nextToken;
      index += 1;
    } else {
      flags[rawName] = true;
    }
  }
  return { positional, flags };
}

export function requireValue(value, description) {
  if (value === undefined || value === true || value === '') {
    throw new Error(`Missing ${description}.`);
  }
  return value;
}
