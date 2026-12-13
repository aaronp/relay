#!/usr/bin/env bun
import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { connect, deriveShared, generatePrivateKey, privateKeySigner, messageText, setLogLevel, type Client, type Message } from '@pritzlaff/relay-client';
import { parseAfter, parseTopicAddr } from './args';
import { loadConfig, type Config } from './config';
import { VERSION, checkForUpdate } from './version';

const USAGE = `usage:
  relay key new [--force]
  relay key show
  relay topic list [--group <g>] [--json]
  relay send --topic <g.t> (-m <text> | --file <path> [--type <content-type>])
  relay pull --topic <g.t> [--after <id>] [--watch] [--json]
  relay send --room <phrase> [--code <c>] (-m <text> | --file <path> [--type <content-type>])
  relay pull --room <phrase> [--code <c>] [--watch] [--json]
  relay room show --room <phrase> [--code <c>]
rooms connect unproven and sign with a separate chat key: --chat-key <file> (or RELAY_CHAT_KEY_FILE;
  default ~/.config/relay/chat-key, created on first use)
options: --server <ws(s)://...> --db <name> --key <file> (or RELAY_KEY_FILE; default ~/.config/relay/key)
         -v, --version: print the version (RELAY_NO_UPDATE_CHECK=1 turns off the daily new-version check)`;

setLogLevel('warn'); // keep stdout clean for piping

const { values: o, positionals: [cmd, sub] } = parseArgs({
  allowPositionals: true,
  options: {
    group: { type: 'string' }, topic: { type: 'string' }, force: { type: 'boolean' },
    room: { type: 'string' }, code: { type: 'string' }, 'chat-key': { type: 'string' },
    message: { type: 'string', short: 'm' }, file: { type: 'string' }, type: { type: 'string' },
    watch: { type: 'boolean' }, json: { type: 'boolean' }, after: { type: 'string' },
    server: { type: 'string' }, db: { type: 'string' }, key: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
  },
});

const need = (v: string | undefined, flag: string) => {
  if (!v) throw new Error(`missing --${flag}\n${USAGE}`);
  return v;
};

/** The key file's signer, or undefined if the file doesn't exist. */
function loadSigner(cfg: Config) {
  if (!existsSync(cfg.keyFile)) return undefined;
  try {
    return privateKeySigner(readFileSync(cfg.keyFile, 'utf8').trim());
  } catch (e) {
    throw new Error(`invalid key file ${cfg.keyFile}: ${e instanceof Error ? e.message : e}`);
  }
}

/** Writes a fresh private key to file (mode 0600), replacing any existing one. */
function writeKey(file: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Remove first: mode only applies to a new file, so the key never lands in a looser-mode one.
  rmSync(file, { force: true });
  writeFileSync(file, generatePrivateKey() + '\n', { mode: 0o600, flag: 'wx' });
}

/** The room chat identity: never the login key; created on first use. */
function chatSigner(cfg: Config) {
  if (!existsSync(cfg.chatKeyFile)) writeKey(cfg.chatKeyFile);
  try {
    return privateKeySigner(readFileSync(cfg.chatKeyFile, 'utf8').trim());
  } catch (e) {
    throw new Error(`invalid chat key file ${cfg.chatKeyFile}: ${e instanceof Error ? e.message : e}`);
  }
}

/** send / pull / room show on a shared room, over an unproven connection. */
async function runRoom(cfg: Config, key: string, phrase: string): Promise<number> {
  if (o.topic) throw new Error(`use --room or --topic, not both\n${USAGE}`);
  if (key === 'room show') { console.log((await deriveShared(phrase, o.code)).address); return 0; }
  if (key !== 'send' && key !== 'pull') throw new Error(`--room works with send, pull and room show\n${USAGE}`);
  const identity = chatSigner(cfg);
  const c = await connect({ uri: cfg.server, db: cfg.db });
  try {
    const room = await c.shared(phrase, { code: o.code, identity });
    if (key === 'send') { const [b, opts] = await body(); await room.send(b, opts); return 0; }
    if (!o.watch) {
      for (const m of await room.pull()) printMessage(m, o.json);
      return 0;
    }
    const failed = new Promise<never>((_, reject) => room.watch(m => printMessage(m, o.json), reject));
    await Promise.race([c.closed, failed]);
    throw new Error('connection closed');
  } finally {
    c.close();
  }
}

/** Proven with the key file's signer. A missing default key file connects unproven; a missing --key / RELAY_KEY_FILE is an error. */
function client(cfg: Config): Promise<Client> {
  const signer = loadSigner(cfg);
  if (!signer) {
    if (o.key ?? process.env.RELAY_KEY_FILE) throw new Error(`key file ${cfg.keyFile} not found`);
    console.error(`no key file at ${cfg.keyFile}; connecting unproven (run "relay key new")`);
  }
  return connect({ uri: cfg.server, db: cfg.db, signer });
}

/** Plain: `<time> <publicKey>[ (unsigned)] <text or base64:...>`. JSON: every Message field, bytes as base64. */
function printMessage(m: Message, json?: boolean) {
  const b64 = Buffer.from(m.bytes).toString('base64');
  if (json) {
    console.log(JSON.stringify({ ...m, id: String(m.id), sentAt: m.sentAt.toISOString(), signedAt: m.signedAt?.toISOString(), bytes: b64 }));
    return;
  }
  const ct = m.contentType?.toLowerCase();
  const text = (ct ? ct.startsWith('text/') || ct.includes('json') : isUtf8(m.bytes)) ? messageText(m) : `base64:${b64}`;
  console.log(`${m.sentAt.toISOString()} ${m.publicKey}${m.signed ? '' : ' (unsigned)'} ${text}`);
}

const isUtf8 = (b: Uint8Array) => { try { new TextDecoder('utf-8', { fatal: true }).decode(b); return true; } catch { return false; } };

/** -m is always text; --file is raw bytes typed by --type (default application/octet-stream). */
async function body(): Promise<[string | Uint8Array, { contentType?: string }]> {
  if (!o.file) {
    if (o.type) throw new Error('--type needs --file');
    return [need(o.message, 'message (-m)'), {}];
  }
  return [new Uint8Array(await Bun.file(o.file).arrayBuffer()), { contentType: o.type ?? 'application/octet-stream' }];
}

async function run(): Promise<number> {
  if (o.version) { console.log(`relay ${VERSION}`); return 0; }
  const cfg = loadConfig(o);
  if (o.help || !cmd) { console.log(USAGE); return o.help ? 0 : 1; }

  if (cmd === 'key') {
    if (sub === 'new') {
      if (existsSync(cfg.keyFile) && !o.force) throw new Error(`key file ${cfg.keyFile} exists (use --force)`);
      writeKey(cfg.keyFile);
      return 0;
    }
    if (sub === 'show') {
      const signer = loadSigner(cfg);
      if (!signer) throw new Error(`no key file at ${cfg.keyFile} (run "relay key new")`);
      console.log(signer.address.toLowerCase());
      return 0;
    }
    throw new Error(`unknown command "key ${sub ?? ''}"\n${USAGE}`);
  }

  const key = sub ? `${cmd} ${sub}` : cmd;
  if (o.room !== undefined) return runRoom(cfg, key, o.room);
  if (key === 'room show') need(o.room, 'room');
  const c = await client(cfg);
  try {
    switch (key) {
      case 'topic list': {
        for (const t of await c.listTopics(o.group))
          console.log(o.json ? JSON.stringify(t) : `${t.address}\tlast=${t.lastMessageAt.toISOString()}`);
        return 0;
      }
      case 'send': {
        const [b, opts] = await body();
        await c.send(parseTopicAddr(need(o.topic, 'topic')), b, opts);
        return 0;
      }
      case 'pull': {
        const addr = parseTopicAddr(need(o.topic, 'topic'));
        const after = o.after === undefined ? undefined : parseAfter(o.after);
        if (!o.watch) {
          for (const e of await c.pull(addr, { afterId: after })) printMessage(e, o.json);
          return 0;
        }
        const failed = new Promise<never>((_, reject) =>
          c.watch(addr, e => printMessage(e, o.json), reject, { from: after }));
        await Promise.race([c.closed, failed]);
        throw new Error('connection closed');
      }
      default:
        throw new Error(`unknown command "${key}"\n${USAGE}`);
    }
  } finally {
    c.close();
  }
}

// Runs alongside the command rather than before it, so it can't delay it; printed as soon as it's known.
const updateChecked = checkForUpdate();

run().then(
  code => updateChecked.then(() => process.exit(code)),
  e => { console.error(e instanceof Error ? e.message : String(e)); updateChecked.then(() => process.exit(1)); }
);
