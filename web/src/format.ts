import { displayText } from '@pritzlaff/relay-client';

/** UTF-8 text (control chars escaped), or hex:… when the bytes aren't valid UTF-8. */
export function displayPayload(b: Uint8Array): string {
  try {
    return displayText(new TextDecoder('utf-8', { fatal: true }).decode(b));
  } catch {
    return `hex:${Array.from(b, x => x.toString(16).padStart(2, '0')).join('')}`;
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

/** 'url', or 'fixed (r:… w:…)': a count for a fixed list, '*' for anyone, 'url' when that action uses the URL. */
export function permsLabel(t: { read?: string[]; write?: string[] }): string {
  if (!t.read && !t.write) return 'url';
  const f = (l?: string[]) => (!l ? 'url' : l.includes('*') ? '*' : String(l.length));
  return `fixed (r:${f(t.read)} w:${f(t.write)})`;
}

export function ago(d: Date, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - d.getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** 0x3f2a…91bc */
export const shortAddr = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
