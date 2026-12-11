// Pure helpers: no SpacetimeDB imports, so they can be unit tested with bun.

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const validName = (name: string) => NAME.test(name);

export function parseAddress(addr: string): { group: string; topic: string } | null {
  const parts = addr.split('.');
  if (parts.length !== 2 || !validName(parts[0]) || !validName(parts[1])) return null;
  return { group: parts[0], topic: parts[1] };
}
