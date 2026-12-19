export const CONTEXT_SOURCES = ['tracker', 'granola', 'gmail'];

export function enabledContextSources(config, environment = process.env) {
  const fromConfig = CONTEXT_SOURCES
    .filter((source) => config.context[source] === true)
    .map((source) => (source === 'tracker' ? config.tracker.name : source));
  const fromBoard = (environment.MIZAN_CONTEXT_SOURCES ?? '').split(',').map((source) => source.trim()).filter(Boolean);
  return [...new Set([...fromConfig, ...fromBoard])];
}
