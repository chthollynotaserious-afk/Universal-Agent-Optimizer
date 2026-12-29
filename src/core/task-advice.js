// Advice only. All safety signals come from the host. Never inspect content,
// grant capabilities, invoke a model or change a request here.
const REQUIREMENTS = ['requiresTools', 'requiresHistory', 'hasMedia', 'hasFiles', 'hasLinks', 'sensitive'];

export function recommendTaskPath(task, config = {}) {
  const full = reason => ({ path: 'full', reason });
  if (task?.type !== 'chat') return full('not_simple_chat');
  for (const flag of REQUIREMENTS) {
    if (task[flag] !== false) return full(task[flag] === true ? flag : 'incomplete_signals');
  }
  const limit = config.maxInputChars ?? 240;
  if (!Number.isSafeInteger(limit) || limit <= 0 ||
      !Number.isSafeInteger(task.inputChars) || task.inputChars <= 0 || task.inputChars > limit) {
    return full('input_limit');
  }
  if (task.fallback || task.urgent) return full('full_required');
  return { path: 'light', reason: 'short_chat' };
}
