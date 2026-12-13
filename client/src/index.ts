import { DbConnection } from './bindings';
import { isFrame, openEnvelope, sealEnvelope, type Opened } from './envelope';
import { deriveShared, openMessage, sealMessage } from './shared';
import { loginText, type Signer } from './signer';
import { displayText } from './text';

export { displayText } from './text';
export { envelopeDigest, isFrame, openEnvelope, sealEnvelope, type Opened } from './envelope';
export { deriveShared, normalizeCode, normalizePhrase, openMessage, sealMessage, sharedPostText, type SharedKeys } from './shared';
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
  /** A shared topic (anonymous room): its group is ''. */
  shared: boolean;
};

export type Message = {
  id: bigint;
  /** The full topic address: group.topic, or a room's 0x address. */
  topic: string;
  /** '' for rooms. */
  group: string;
  /** The server's receive time. */
  sentAt: Date;
  /** The server's recorded sender ('anonymous' in rooms and for unproven writers). */
  sender: string;
  /** True when the bytes came in a verified envelope. */
  signed: boolean;
  /** The verified signer; for unsigned messages, = sender. */
  publicKey: string;
  /** The envelope digest; for unsigned messages, the server's sha256 of the payload. */
  digest: string;
  signature?: string;
  /** The sender's signed clock. */
  signedAt?: Date;
  contentType?: string;
  /** The body (signed) or the whole payload (unsigned). */
  bytes: Uint8Array;
};

/** The bytes as UTF-8 (invalid sequences replaced), control chars escaped: for display. */
export const messageText = (m: Message) => displayText(new TextDecoder().decode(m.bytes));

const TEXT = 'text/plain; charset=utf-8';
const toBytes = (body: Uint8Array | string, contentType?: string) =>
  typeof body === 'string' ? { bytes: new TextEncoder().encode(body), contentType: contentType ?? TEXT } : { bytes: body, contentType };

type MessageRow = {
  id: bigint; topicId: bigint; group: string; topic: string;
  sentAt: { microsSinceUnixEpoch: bigint }; sender: string; digest: string; payload: Uint8Array;
};

/** A topic as the admin console sees it. read/write: the fixed key list, or undefined when that action uses the URL. */
export type AdminTopic = TopicInfo & { messages: number; bytes: number; read?: string[]; write?: string[] };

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

export type Kind = 'permissioned' | 'shared';
/** 0 = unlimited (retentionSecs: keep forever). */
export type Limits = { maxPayload: number; perMinute: number; maxStoredBytes: number; retentionSecs: number };
/** Same as the module's; applies when the limits table has no row for a kind. */
const DEFAULT_LIMITS: Record<Kind, Limits> = {
  permissioned: { maxPayload: 65536, perMinute: 0, maxStoredBytes: 0, retentionSecs: 0 },
  shared: { maxPayload: 4096, perMinute: 60, maxStoredBytes: 5242880, retentionSecs: 3600 },
};

export type SharedTopic = {
  address: string;
  /** Signed with the room identity; a string defaults to text/plain. Rejects with the server's text. */
  send(body: Uint8Array | string, opts?: { contentType?: string }): Promise<void>;
  /** Verified messages only, oldest first; [] for an empty or unknown room. */
  pull(): Promise<Message[]>;
  /** History, then each new verified message. Returns an unsubscribe function. */
  watch(onMessage: (m: Message) => void, onError?: (e: Error) => void): () => void;
};

type Watch = {
  addr: string;
  /** Follow the shared room by topic string (survives the topic row being deleted and re-created) instead of by topic id. */
  shared?: boolean; onMessage: (m: MessageRow) => void; onError?: (err: Error) => void;
  /** Highest message id handled; anything at or below it is skipped. */
  cursor: bigint;
  /** from: 'now': start after what the topic already holds when the subscription applies. */
  skipHistory: boolean;
  stop?: () => void;
};

const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`;
type Ts = { microsSinceUnixEpoch: bigint };
const toDate = (ts: Ts) => new Date(Number(ts.microsSinceUnixEpoch / 1000n));
const toTopicInfo = (t: { address: string; name: string; groupName: string; createdAt: Ts; lastMessageAt: Ts }): TopicInfo => ({
  address: t.address, name: t.name, group: t.groupName,
  createdAt: toDate(t.createdAt), lastMessageAt: toDate(t.lastMessageAt), shared: t.groupName === '',
});
const sharedSql = (addr: string) => `SELECT * FROM my_messages WHERE topic = ${sqlString(addr)}`;
const isShared = (addr: string) => (m: MessageRow) => m.group === '' && m.topic === addr;
/**
 * A row as a Message, or undefined to drop it. Permissioned: a frame must open and be signed by the stored sender
 * (else it may be someone else's post reposted); anything else is returned unsigned. Rooms pass `room`, the
 * decrypted and opened frame (null when unreadable): only signed bodies are kept.
 */
function toMessage(m: MessageRow, room?: Opened | null): Message | undefined {
  const topic = m.group ? `${m.group}.${m.topic}` : m.topic;
  const base = { id: m.id, topic, group: m.group, sentAt: toDate(m.sentAt), sender: m.sender };
  const payload = Uint8Array.from(m.payload);
  const o = room !== undefined ? room : isFrame(payload) ? openEnvelope(topic, payload) : undefined;
  if (o === undefined) return { ...base, signed: false, publicKey: m.sender, digest: m.digest, bytes: payload };
  if (!o || (room === undefined && o.publicKey !== m.sender)) return undefined;
  return {
    ...base, signed: true, publicKey: o.publicKey, digest: o.digest, signature: o.signature,
    signedAt: new Date(o.sentAt), contentType: o.contentType, bytes: o.body,
  };
}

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
  /** Why calls can't run any more, else undefined. */
  #dead?: string;
  #kill!: (e: Error) => void;
  /** Rejects when the connection goes away; raced against every call so none hang. */
  #gone = new Promise<never>((_, reject) => (this.#kill = reject));
  #settle!: (r: 'closed') => void;
  /** Resolves when the client stops for good: close() or connection lost. */
  readonly closed = new Promise<'closed'>(r => (this.#settle = r));
  /** The proven address, once connect's prove succeeded. */
  address?: string;
  /** Frames every send; unset = raw, unsigned sends. */
  #signer?: Signer;

  /** Relay management; every call except isAdmin() and topics() rejects 'admin only' for non-admins. */
  readonly admin: Admin;

  private constructor(public conn: DbConnection) {
    this.#gone.catch(() => {});
    this.admin = new Admin(conn, (sql, read) => this.#snapshot(sql, read), fn => this.#call(fn));
  }

  static async connect(opts: ConnectOptions): Promise<Client> {
    let lost = () => {};
    const conn = await open(opts, () => lost());
    const client = new Client(conn);
    lost = () => client.#stop();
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
      client.#signer = opts.signer;
    }
    return client;
  }

  /**
   * With a signer, sends the body in a signed envelope (a string defaults to text/plain); without one, the raw bytes.
   * Rejects with the server's text when the write is refused.
   */
  async send(addr: string, body: Uint8Array | string, opts: { contentType?: string } = {}): Promise<void> {
    const { bytes, contentType } = toBytes(body, opts.contentType);
    const payload = this.#signer ? await sealEnvelope(addr, this.#signer, bytes, { contentType }) : bytes;
    const err = await this.#call(() => this.conn.procedures.send({ address: addr, payload }));
    if (err !== undefined && err !== null) throw new Error(err);
  }

  /** Topics in a group, or every topic when group is omitted. */
  async listTopics(group?: string): Promise<TopicInfo[]> {
    const rows = await this.#snapshot(
      group === undefined ? 'SELECT * FROM topic' : `SELECT * FROM topic WHERE group_name = ${sqlString(group)}`,
      () => [...this.conn.db.topic.iter()].filter(t => group === undefined || t.groupName === group));
    return rows.map(toTopicInfo);
  }

  /** Per-kind limits from the public table, defaults filled in. */
  async limits(): Promise<Record<Kind, Limits>> {
    const rows = await this.#snapshot('SELECT * FROM limits', () => [...this.conn.db.limits.iter()]);
    const out = { ...DEFAULT_LIMITS };
    for (const r of rows) {
      if (r.kind in out) out[r.kind as Kind] = { maxPayload: r.maxPayload, perMinute: r.perMinute, maxStoredBytes: Number(r.maxStoredBytes), retentionSecs: r.retentionSecs };
    }
    return out;
  }

  /**
   * Joins the anonymous room named by phrase (and code). Meant for an unproven client (`connect({ uri, db })`
   * with no signer): the relay stores every post as 'anonymous'; `identity` signs inside the encrypted message.
   */
  async shared(phrase: string, opts: { code?: string; identity: Signer }): Promise<SharedTopic> {
    const keys = await deriveShared(phrase, opts.code);
    const { address } = keys;
    /** Decrypts and verifies in order; drops failures and (signer, digest) pairs already in `seen`. Signatures are malleable, so not keyed on them. */
    const open = async (rows: MessageRow[], seen: Set<string>) => {
      const out: Message[] = [];
      for (const r of rows) {
        const m = toMessage(r, await openMessage(keys, r.payload));
        if (!m || seen.has(`${m.publicKey}:${m.digest}`)) continue;
        seen.add(`${m.publicKey}:${m.digest}`);
        out.push(m);
      }
      return out;
    };
    return {
      address,
      send: async (body, sendOpts = {}) => {
        const { bytes, contentType } = toBytes(body, sendOpts.contentType);
        const { payload, roomSig } = await sealMessage(keys, opts.identity, bytes, { contentType });
        await this.#call(() => this.conn.reducers.sendShared({ address, payload, roomSig }));
      },
      pull: async () => {
        const rows = await this.#snapshot(sharedSql(address), () => [...this.conn.db.myMessages.iter()].filter(isShared(address)));
        return open(rows.sort((a, b) => (a.id < b.id ? -1 : 1)), new Set());
      },
      watch: (onMessage, onError) => {
        const seen = new Set<string>();
        let stopped = false;
        let queue = Promise.resolve(); // decrypt is async; keep delivery in id order
        const w: Watch = {
          addr: address, shared: true, onError, cursor: 0n, skipHistory: false,
          onMessage: row => {
            queue = queue.then(async () => (await open([row], seen)).forEach(m => { if (!stopped) onMessage(m); }))
              .catch(err => { if (!stopped) onError?.(err); });
          },
        };
        const unsubscribe = this.#watch(w);
        return () => { stopped = true; unsubscribe(); };
      },
    };
  }

  /** Messages you're allowed to read, oldest first. Rejects if the topic doesn't exist; empty if you can't read it. */
  // ponytail: paging is client-side over the subscribed set; add server-side paging if topics get large.
  async pull(addr: string, opts: { afterId?: bigint; limit?: number } = {}): Promise<Message[]> {
    const id = await this.#topicId(addr);
    const rows = await this.#snapshot(`SELECT * FROM my_messages WHERE topic_id = ${id}`,
      () => [...this.conn.db.myMessages.iter()].filter(m => m.topicId === id));
    return rows
      .filter(m => opts.afterId === undefined || m.id > opts.afterId)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .flatMap(m => toMessage(m) ?? [])
      .slice(0, opts.limit); // after dropping
  }

  /**
   * Existing messages in id order (see opts.from), then each new one.  Returns an unsubscribe function.
   * onError: unknown topic or failed subscription (the watch stops). A topic you can't read just delivers nothing.
   */
  watch(
    addr: string,
    onMessage: (m: Message) => void,
    onError?: (err: Error) => void,
    opts: WatchOptions = {}
  ): () => void {
    const w: Watch = {
      addr, onError,
      onMessage: row => { const m = toMessage(row); if (m) onMessage(m); },
      cursor: typeof opts.from === 'bigint' ? opts.from : 0n, // ids start at 1
      skipHistory: opts.from === 'now',
    };
    return this.#watch(w);
  }

  #watch(w: Watch): () => void {
    this.#watches.add(w);
    void this.#subscribeWatch(w);
    return () => { this.#watches.delete(w); w.stop?.(); };
  }

  /** Follow a set of topics you can change at any time. Messages carry their group and topic. */
  stream(onMessage: (m: Message) => void, onError?: (err: Error, addr: string) => void): TopicStream {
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
    this.#stop();
    this.conn.disconnect();
  }

  /** Rejects pending and future calls and settles `closed`. Idempotent. */
  #stop() {
    if (this.#dead) return;
    this.#dead = 'connection closed';
    this.#kill(new Error(this.#dead));
    this.#settle('closed');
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
    let sql: string;
    let match: (m: MessageRow) => boolean;
    if (w.shared) {
      sql = sharedSql(w.addr);
      match = isShared(w.addr);
    } else {
      let id: bigint;
      try { id = await this.#topicId(w.addr); } catch (e) { return fail(e); }
      if (!this.#watches.has(w)) return;
      sql = `SELECT * FROM my_messages WHERE topic_id = ${id}`;
      match = m => m.topicId === id;
    }
    const conn = this.conn;
    let live = false;
    let stopped = false;
    const deliver = (m: MessageRow) => {
      if (stopped || m.id <= w.cursor) return;
      w.cursor = m.id;
      w.onMessage(m); // dropped rows still advance the cursor
    };
    const onInsert = (_ctx: unknown, m: MessageRow) => { if (live && match(m)) deliver(m); };
    conn.db.myMessages.onInsert(onInsert);
    const after = w.cursor > 0n ? ` AND id > ${w.cursor}` : '';
    const handle = conn.subscriptionBuilder()
      .onApplied(() => {
        if (stopped) return handle.unsubscribe();
        // ponytail: from 'now' downloads the topic's history to find its end; add a server-side tail if topics get large.
        // Read the cache, not inserts: rows another subscription already holds fire no insert.
        const rows = [...conn.db.myMessages.iter()].filter(match).sort((a, b) => (a.id < b.id ? -1 : 1));
        if (w.skipHistory) w.cursor = rows.at(-1)?.id ?? w.cursor;
        else rows.forEach(deliver);
        live = true;
      })
      .onError(ctx => fail(ctx.event ?? new Error('subscription failed')))
      .subscribe(sql + after);
    w.stop = () => {
      stopped = true;
      conn.db.myMessages.removeOnInsert(onInsert);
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
}

class Admin {
  constructor(
    private conn: DbConnection,
    private snapshot: <T>(sql: string | string[], read: () => T) => Promise<T>,
    private call: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {}

  async isAdmin(): Promise<boolean> {
    return (await this.snapshot('SELECT * FROM am_admin', () => [...this.conn.db.amAdmin.iter()])).length > 0;
  }

  /** Rejects 'admin only' for non-admins. */
  async config(): Promise<{ permissionUrl: string; cacheSecs: number }> {
    const [c] = await this.snapshot('SELECT * FROM admin_config', () => [...this.conn.db.adminConfig.iter()]);
    if (!c) throw new Error('admin only');
    return { permissionUrl: c.permissionUrl, cacheSecs: c.cacheSecs };
  }

  setConfig(permissionUrl: string, cacheSecs: number): Promise<void> {
    return this.call(() => this.conn.reducers.setConfig({ permissionUrl, cacheSecs }));
  }

  /** Every topic (all groups) sorted by address; [] for non-admins. */
  async topics(): Promise<AdminTopic[]> {
    const { db } = this.conn;
    const { me, topics, stats, keys } = await this.snapshot(
      ['SELECT * FROM topic', 'SELECT * FROM am_admin', 'SELECT * FROM admin_topic_stats', 'SELECT * FROM admin_topic_keys'],
      () => ({
        me: [...db.amAdmin.iter()],
        topics: [...db.topic.iter()],
        stats: new Map([...db.adminTopicStats.iter()].map(r => [r.topicId, r])),
        keys: new Map([...db.adminTopicKeys.iter()].map(r => [r.key, r.keys])),
      }));
    if (!me.length) return [];
    return topics
      .map(t => ({
        ...toTopicInfo(t),
        messages: Number(stats.get(t.id)?.messages ?? 0n), bytes: Number(stats.get(t.id)?.bytes ?? 0n),
        read: keys.get(`read ${t.address}`), write: keys.get(`write ${t.address}`),
      }))
      .sort((a, b) => (a.address < b.address ? -1 : 1));
  }

  /** keys [] = fall back to the permission URL. */
  setTopicKeys(topic: string, action: 'read' | 'write', keys: string[]): Promise<void> {
    return this.call(() => this.conn.reducers.setTopicKeys({ topic, action, keys }));
  }

  createTopic(address: string): Promise<void> {
    return this.call(() => this.conn.reducers.createTopic({ address }));
  }

  setLimits(kind: Kind, l: Limits): Promise<void> {
    return this.call(() => this.conn.reducers.setLimits({ kind, ...l, maxStoredBytes: BigInt(l.maxStoredBytes) }));
  }

  /** Bytes held, and the message count of the last one-minute window that saw a post (stale until the next post), per kind; zeros for non-admins. */
  async usage(): Promise<Record<Kind, { count: number; storedBytes: number }>> {
    const rows = await this.snapshot('SELECT * FROM admin_usage', () => [...this.conn.db.adminUsage.iter()]);
    const out = { permissioned: { count: 0, storedBytes: 0 }, shared: { count: 0, storedBytes: 0 } };
    for (const r of rows) if (r.kind in out) out[r.kind as Kind] = { count: r.count, storedBytes: Number(r.storedBytes) };
    return out;
  }
}

export type { Admin };

export const connect = (opts: ConnectOptions) => Client.connect(opts);
