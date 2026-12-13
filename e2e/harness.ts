// e2e precondition: `spacetime start --listen-addr 127.0.0.1:3025` is running (the CLI's `relay-local` server; `make dev` adds it).
import { connect, generatePrivateKey, privateKeySigner, type Client } from '../client/src';

/** Sends payload as-is through the send procedure, bypassing the client's envelope; throws the server's text. */
export async function sendRaw(client: Client, address: string, payload: Uint8Array) {
  const err = await client.conn.procedures.send({ address, payload });
  if (err) throw new Error(err);
}

export const URI = process.env.RELAY_TEST_URI ?? 'ws://127.0.0.1:3025';
const SERVER = process.env.RELAY_TEST_SERVER ?? 'relay-local';
const ROOT = new URL('..', import.meta.url).pathname;

function run(args: string[]) {
  const p = Bun.spawnSync(['spacetime', ...args], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(`spacetime ${args.join(' ')} failed:\n${p.stderr}${p.stdout}`);
  return p.stdout.toString();
}

/** Fresh database per test file; permissionUrl stays empty, so only fixed keys (set via `keys`) grant anything. */
export async function setup() {
  const db = `relay-test-${Math.random().toString(36).slice(2, 10)}`;
  try {
    run(['publish', '-s', SERVER, db, '--module-path', 'module', '-y']);
  } catch (e) {
    throw new Error(`could not publish to SpacetimeDB "${SERVER}" — is \`spacetime start\` running?\n${e}`);
  }
  const clients: Client[] = [];
  const track = (c: Client) => (clients.push(c), c);
  const admin = (reducer: string, ...args: string[]) => run(['call', '-s', SERVER, db, reducer, ...args]);
  admin('set_login', JSON.stringify(new URL(URI).host), JSON.stringify(db));
  return {
    uri: URI,
    db,
    /** Calls a reducer as the publisher; args are JSON literals. */
    admin,
    /** Runs SQL as the publisher (sees private tables). */
    sql: (query: string) => run(['sql', '-s', SERVER, db, query]),
    /** Sets the fixed key list for (topic, action) as the publisher; [] removes it. */
    keys: (topic: string, action: 'read' | 'write', list: string[]) =>
      void admin('set_topic_keys', JSON.stringify(topic), JSON.stringify(action), JSON.stringify(list)),
    /** Adds / removes an admin address as the publisher; throws with the module's error text. */
    addAdmin: (address: string) => void admin('add_admin', JSON.stringify(address)),
    removeAdmin: (address: string) => void admin('remove_admin', JSON.stringify(address)),
    /** A connection proven with a fresh secp256k1 key. */
    async user() {
      const client = track(await connect({ uri: URI, db, signer: privateKeySigner(generatePrivateKey()) }));
      return { client, address: client.address! };
    },
    /** An unproven connection. */
    anon: async () => track(await connect({ uri: URI, db })),
    teardown() {
      for (const c of clients) c.close();
      try { run(['delete', '-s', SERVER, db, '-y']); } catch {}
    },
  };
}
