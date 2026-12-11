#!/usr/bin/env bun
import { parseArgs } from 'node:util';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { connect, generatePrivateKey, privateKeySigner, setLogLevel, type Client, type Envelope } from '@pritzlaff/relay-client';
import { displayText, parseAfter, parseTopicAddr } from './args';
import { loadConfig, type Config } from './config';
import { VERSION, checkForUpdate } from './version';

const USAGE = `usage:
  relay key new [--force]
  relay key show
  relay topic list --group <g> [--json]
  relay send --topic <g.t> (-m <text> | --file <path>)
  relay pull --topic <g.t> [--after <id>] [--watch] [--json]
options: --server <ws(s)://...> --db <name> --key <file> (or RELAY_KEY_FILE; default ~/.config/relay/key)
         -v, --version: print the version (RELAY_NO_UPDATE_CHECK=1 turns off the daily new-version check)`;

setLogLevel('warn'); // keep stdout clean for piping

const { values: o, positionals: [cmd, sub] } = parseArgs({
  allowPositionals: true,
  options: {
    group: { type: 'string' }, topic: { type: 'string' }, force: { type: 'boolean' },
    message: { type: 'string', short: 'm' }, file: { type: 'string' },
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

/** Proven with the key file's signer. A missing default key file connects unproven; a missing --key / RELAY_KEY_FILE is an error. */
function client(cfg: Config): Promise<Client> {
  const signer = loadSigner(cfg);
  if (!signer) {
    if (o.key ?? process.env.RELAY_KEY_FILE) throw new Error(`key file ${cfg.keyFile} not found`);
    console.error(`no key file at ${cfg.keyFile}; connecting unproven (run "relay key new")`);
  }
  return connect({ uri: cfg.server, db: cfg.db, signer });
}

function printMessage(e: Envelope, json?: boolean) {
  const b64 = Buffer.from(e.payload).toString('base64');
  if (json) {
    console.log(JSON.stringify({ ...e, id: String(e.id), sentAt: e.sentAt.toISOString(), payload: b64 }));
    return;
  }
  let text: string;
  try { text = displayText(new TextDecoder('utf-8', { fatal: true }).decode(e.payload)); } catch { text = `base64:${b64}`; }
  console.log(`${e.sentAt.toISOString()} ${e.sender} ${text}`);
}

async function run(): Promise<number> {
  if (o.version) { console.log(`relay ${VERSION}`); return 0; }
  const cfg = loadConfig(o);
  if (o.help || !cmd) { console.log(USAGE); return o.help ? 0 : 1; }

  if (cmd === 'key') {
    if (sub === 'new') {
      if (existsSync(cfg.keyFile) && !o.force) throw new Error(`key file ${cfg.keyFile} exists (use --force)`);
      mkdirSync(dirname(cfg.keyFile), { recursive: true, mode: 0o700 });
      // Remove first: mode only applies to a new file, so the key never lands in a looser-mode one.
      rmSync(cfg.keyFile, { force: true });
      writeFileSync(cfg.keyFile, generatePrivateKey() + '\n', { mode: 0o600, flag: 'wx' });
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
  const c = await client(cfg);
  try {
    switch (key) {
      case 'topic list': {
        for (const t of await c.listTopics(need(o.group, 'group')))
          console.log(o.json ? JSON.stringify(t) : `${t.address}\tlast=${t.lastMessageAt.toISOString()}`);
        return 0;
      }
      case 'send': {
        const payload = o.file
          ? new Uint8Array(await Bun.file(o.file).arrayBuffer())
          : new TextEncoder().encode(need(o.message, 'message (-m)'));
        await c.send(parseTopicAddr(need(o.topic, 'topic')), payload);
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
