// paths.ts — paths below /api/v1, matched as Express does it: no difference between upper and lower case,
// and one slash at the end is ignored.

const PREFIX = '/api/v1/';

export const isApiPath = (path: string): boolean => path.toLowerCase().startsWith(PREFIX);

export const segmentsOf = (path: string): string[] => path.slice(PREFIX.length).replace(/\/$/, '').split('/');

/** `<method> <path>`, where `:x` is one segment and a last `*` is everything below. */
export function matches(pattern: string, method: string, segments: readonly string[]): boolean {
  const [wanted, path] = pattern.split(' /') as [string, string];
  if (wanted !== '*' && wanted !== method) return false;
  const parts = path.split('/');
  const open = parts.at(-1) === '*';
  if (open) parts.pop();
  if (open ? segments.length < parts.length : segments.length !== parts.length) return false;
  return parts.every((part, i) => (part.startsWith(':') ? segments[i] !== '' : part === segments[i]?.toLowerCase()));
}
