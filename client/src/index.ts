import { DbConnection } from './bindings';
import { loginText, type Signer } from './signer';

export { displayText } from './text';
export { generatePrivateKey, loginText, privateKeySigner, type Signer } from './signer';
export { setGlobalLogLevel as setLogLevel } from 'spacetimedb';

export type ConnectOptions = {
  uri: string;
  db: string;
  /** Proves ownership of an address on connect; omit to stay unproven (only "*" permissions apply). */
  signer?: Signer;
};

export type TopicInfo = {
  address: string;
  name: string;
  group: string;
  createdAt: Date;
  lastMessageAt: Date;
};

export type Envelope = {
  id: bigint;
  group: string;
  topic: string;
  sentAt: Date;
  sender: string;
  digest: string;
  payload: Uint8Array;
};

type MessageRow = {
  id: bigint; topicId: bigint; group: string; topic: string;
  sentAt: { microsSinceUnixEpoch: bigint }; sender: string; digest: string; payload: Uint8Array;
};

/** Where to start: the beginning (default), new messages only ('now'), or after a message id you saved. */
export type WatchOptions = { from?: 'now' | bigint };

/** A changeable set of topics delivered through one callback, on the client's one connection. */
export type TopicStream = {
  /** Adding a topic already in the set does nothing. */
  add(addr: string, opts?: WatchOptions): void;
  remove(addr: string): void;
  /** The topics currently in the set. */
  readonly topics: string[];
  close(): void;
};

type Watch = {
  addr: string; onMessage: (e: Envelope) => void; onError?: (err: Error) => void;
  /** Highest message id handled; anything at or below it is skipped. */
  cursor: bigint;
  /** from: 'now' until the first subscription applies; a later resubscribe must not skip what it missed. */
  skipHistory: boolean;
  stop?: () => void;
};

const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;
const toDate = (ts: { microsSinceUnixEpoch: bigint }) => new Date(Number(ts.microsSinceUnixEpoch / 1000n));
const toEnvelope = (m: MessageRow): Envelope => ({
  id: m.id, group: m.group, topic: m.topic, sentAt: toDate(m.sentAt),
  sender: m.sender, digest: m.digest, payload: Uint8Array.from(m.payload),
});

/** Opens a connection; rejects with the server's reason. */
function open(opts: ConnectOptions, onLost: () => void): Promise<DbConnection> {
  return new Promise((resolve, reject) => {
    let connected = false;
    DbConnection.builder()
      .withUri(opts.uri)
      .withDatabaseName(opts.db)
      .withCompression('none')
      .onConnect(conn => { connected = true; resolve(conn); })
      .onConnectError((_ctx, err) => reject(err))
      .onDisconnect((_ctx, err) => (connected ? onLost() : reject(err ?? new Error('disconnected'))))
      .build();
  });
}

export class Client {
  #watches = new Set<Watch>();
  #intentional = false;
  /** Why calls can't run right now, else undefined. */
  #dead?: string;
  #kill!: (e: Error) => void;
  /** Rejects when the connection goes away; raced against every call so none hang. */
  #gone!: Promise<never>;
  #settle!: (r: 'closed') => void;
  /** Resolves when the client stops for good: close() or connection lost. */
  readonly closed = new Promise<'closed'>(r => (this.#settle = r));
  /** The proven address, once connect's prove succeeded. */
  address?: string;

  private constructor(public conn: DbConnection) {
    this.#resetGone();
  }

  static async connect(opts: ConnectOptions): Promise<Client> {
    let lost = () => {};
    const conn = await open(opts, () => lost());
    const client = new Client(conn);
    lost = () => client.#lost();
    if (opts.signer) {
      try {
        await conn.reducers.prove({
          address: opts.signer.address,
          // host and db come from what we dialled, never from the server: a signature only works on this relay.
          signature: await opts.signer.signMessage(loginText({
            host: new URL(opts.uri).host.toLowerCase(),
            db: opts.db,
            identity: conn.identity!.toHexString(),
          })),
        });
      } catch (e) {
        client.close();
        throw e;
      }
      client.address = opts.signer.address.toLowerCase();
    }
    return client;
  }

  /** Rejects with the server's text when the write is refused. */
  async send(addr: string, payload: Uint8Array): Promise<void> {
    const err = await this.#call(() => this.conn.procedures.send({ address: addr, payload }));
    if (err !== undefined && err !== null) throw new Error(err);
  }

  async listTopics(group: string): Promise<TopicInfo[]> {
    const rows = await this.#snapshot(`SELECT * FROM topic WHERE group_name = ${sqlString(group)}`,
      () => [...this.conn.db.topic.iter()].filter(t => t.groupName === group));
    return rows.map(t => ({
      address: t.address,
      name: t.name,
      group: t.groupName,
      createdAt: toDate(t.createdAt),
      lastMessageAt: toDate(t.lastMessageAt),
    }));
  }

  /** Messages you're allowed to read, oldest first. Rejects if the topic doesn't exist; empty if you lack the read policy. */
  // ponytail: paging is client-side over the subscribed set; add server-side paging if topics get large.
  async pull(addr: string, opts: { afterId?: bigint; limit?: number } = {}): Promise<Envelope[]> {
    const id = await this.#topicId(addr);
    const rows = await this.#snapshot(`SELECT * FROM my_messages WHERE topic_id = ${id}`,
      () => [...this.conn.db.myMessages.iter()].filter(m => m.topicId === id));
    return rows
      .filter(m => opts.afterId === undefined || m.id > opts.afterId)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, opts.limit)
      .map(toEnvelope);
  }

  /**
   * Existing messages in id order (see opts.from), then each new one.  Returns an unsubscribe function.
   * onError: unknown topic, topic deleted, or failed subscription (the watch stops).
   */
  watch(
    addr: string,
    onMessage: (e: Envelope) => void,
    onError?: (err: Error) => void,
    opts: WatchOptions = {}
  ): () => void {
    const w: Watch = {
      addr, onMessage, onError,
      cursor: typeof opts.from === 'bigint' ? opts.from : 0n, // ids start at 1
      skipHistory: opts.from === 'now',
    };
    this.#watches.add(w);
    void this.#subscribeWatch(w);
    return () => { this.#watches.delete(w); w.stop?.(); };
  }

  /** Follow a set of topics you can change at any time. Envelopes carry their group and topic. */
  stream(onMessage: (e: Envelope) => void, onError?: (err: Error, addr: string) => void): TopicStream {
    const stops = new Map<string, () => void>();
    const remove = (addr: string) => { stops.get(addr)?.(); stops.delete(addr); };
    return {
      add: (addr, opts) => {
        if (stops.has(addr)) return;
        stops.set(addr, this.watch(addr, onMessage, err => { stops.delete(addr); onError?.(err, addr); }, opts));
      },
      remove,
      get topics() { return [...stops.keys()]; },
      close: () => { for (const addr of [...stops.keys()]) remove(addr); },
    };
  }

  close() {
    this.#intentional = true;
    this.#fail('connection closed');
    this.conn.disconnect();
    this.#settle('closed');
  }

  #resetGone() {
    this.#dead = undefined;
    this.#gone = new Promise<never>((_, reject) => (this.#kill = reject));
    this.#gone.catch(() => {});
  }

  #fail(reason: string) {
    this.#dead = reason;
    this.#kill(new Error(reason));
  }

  /** Runs fn on the live connection; rejects (never hangs) if that connection goes away first. */
  #call<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#dead) return Promise.reject(new Error(this.#dead));
    return Promise.race([fn(), this.#gone]);
  }

  async #subscribeWatch(w: Watch) {
    const fail = (e: unknown) => {
      if (!this.#watches.delete(w)) return;
      w.stop?.();
      w.onError?.(e instanceof Error ? e : new Error(String(e)));
    };
    let id: bigint;
    try { id = await this.#topicId(w.addr); } catch (e) { return fail(e); }
    if (!this.#watches.has(w)) return;
    const conn = this.conn;
    let live = false;
    let stopped = false;
    const removed = () => fail(new Error(`topic ${w.addr} was removed`));
    const deliver = (m: MessageRow) => {
      if (stopped || m.id <= w.cursor) return;
      w.cursor = m.id;
      w.onMessage(toEnvelope(m));
    };
    const onInsert = (_ctx: unknown, m: MessageRow) => { if (live && m.topicId === id) deliver(m); };
    // Before `live`, a delete can just be the access check's own subscription letting go of this row.
    const onTopicDelete = (_ctx: unknown, t: { id: bigint }) => { if (live && t.id === id) removed(); };
    conn.db.myMessages.onInsert(onInsert);
    conn.db.topic.onDelete(onTopicDelete);
    const after = w.cursor > 0n ? ` AND id > ${w.cursor}` : '';
    const handle = conn.subscriptionBuilder()
      .onApplied(() => {
        if (stopped) return handle.unsubscribe();
        if (!conn.db.topic.id.find(id)) return removed(); // deleted after the access check
        // ponytail: from 'now' downloads the topic's history to find its end; add a server-side tail if topics get large.
        // Read the cache, not inserts: rows another subscription already holds fire no insert.
        const rows = [...conn.db.myMessages.iter()].filter(m => m.topicId === id).sort((a, b) => (a.id < b.id ? -1 : 1));
        if (w.skipHistory) w.cursor = rows.at(-1)?.id ?? w.cursor;
        else rows.forEach(deliver);
        w.skipHistory = false;
        live = true;
      })
      .onError(ctx => fail(ctx.event ?? new Error('subscription failed')))
      .subscribe([`SELECT * FROM my_messages WHERE topic_id = ${id}${after}`, `SELECT * FROM topic WHERE id = ${id}`]);
    w.stop = () => {
      stopped = true;
      conn.db.myMessages.removeOnInsert(onInsert);
      conn.db.topic.removeOnDelete(onTopicDelete);
      if (handle.isActive()) handle.unsubscribe();
    };
  }

  /** The topic's id, or throws if it doesn't exist. Read filtering is the server's view's job. */
  async #topicId(addr: string): Promise<bigint> {
    const id = await this.#snapshot(`SELECT * FROM topic WHERE address = ${sqlString(addr)}`,
      () => [...this.conn.db.topic.iter()].find(t => t.address === addr)?.id);
    if (id === undefined) throw new Error(`no such topic ${addr}`);
    return id;
  }

  /** Subscribe, read the applied rows, unsubscribe. */
  #snapshot<T>(sql: string | string[], read: () => T): Promise<T> {
    return this.#call(() => new Promise((resolve, reject) => {
      const handle = this.conn.subscriptionBuilder()
        .onApplied(() => { const rows = read(); handle.unsubscribe(); resolve(rows); })
        .onError(ctx => reject(ctx.event ?? new Error('subscription failed')))
        .subscribe([sql].flat());
    }));
  }

  #lost() {
    if (this.#intentional) return;
    this.#fail('connection closed');
    this.#settle('closed');
  }
}

export const connect = (opts: ConnectOptions) => Client.connect(opts);
