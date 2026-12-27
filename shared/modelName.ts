/**
 * A model name travels into a CLI argv slot (`--model {model}`), so a
 * flag-shaped name is an injection attempt, not a model. Shared by
 * the main program (every save/import path) and quarterd (the remote
 * tunnel boundary, round 37) so both sides refuse the same names.
 */
export function modelNameError(model: string): string | null {
  const trimmed = model.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('-')) {
    return `model name "${trimmed}" looks like a command-line flag, not a model name`;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return 'model name contains control characters';
  return null;
}
