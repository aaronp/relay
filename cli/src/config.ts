import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Config = { server: string; db: string; keyFile: string; chatKeyFile: string };

const DEFAULTS = { server: 'wss://maincloud.spacetimedb.com', db: 'aaronp-relay' };

const dir = () => join(homedir(), '.config', 'relay');

function readStored(): Partial<Config> {
  const f = join(dir(), 'config.json');
  try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; } catch { return {}; }
}

/** Precedence: flag > env > config file > defaults (keyFile: flag > RELAY_KEY_FILE > ~/.config/relay/key; chatKeyFile likewise with RELAY_CHAT_KEY_FILE, ~/.config/relay/chat-key). */
export function loadConfig(flags: { server?: string; db?: string; key?: string; 'chat-key'?: string }): Config {
  const s = readStored();
  const env = process.env;
  return {
    server: flags.server ?? env.RELAY_SERVER ?? s.server ?? DEFAULTS.server,
    db: flags.db ?? env.RELAY_DB ?? s.db ?? DEFAULTS.db,
    keyFile: flags.key ?? env.RELAY_KEY_FILE ?? join(dir(), 'key'),
    chatKeyFile: flags['chat-key'] ?? env.RELAY_CHAT_KEY_FILE ?? join(dir(), 'chat-key'),
  };
}
