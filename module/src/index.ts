import {
  schema,
  table,
  t,
  SenderError,
  type InferSchema,
  type ProcedureCtx,
  type TransactionCtx,
  type ViewCtx,
} from 'spacetimedb/server';
import { Identity, ScheduleAt, TimeDuration, Timestamp } from 'spacetimedb';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { parseAddress } from './policy';
import { fillUrl, listAllows, loginText, normalizeAddress, normalizeKeys, parseKeyList, recoverAddress, sharedPostText } from './keys';

const REFRESH_MICROS = 15_000_000n;
// ponytail: 10 s keeps tests fast; shared cleanup is an index scan, but permissioned retention > 0 full-scans messages each tick.
const CLEANUP_MICROS = 10_000_000n;
const WINDOW_MICROS = 60_000_000n;
const FETCH_TIMEOUT = TimeDuration.fromMillis(5000);

const config = table(
  { name: 'config' },
  {
    id: t.u32().primaryKey(),
    publisher: t.identity(),
    permissionUrl: t.string(),
    cacheSecs: t.u32(),
    // Bound into the login text (see set_login); empty = prove refuses.
    loginHost: t.string(),
    loginDb: t.string(),
  }
);

// Address proven by `prove` for this connection; dropped on disconnect.
const session = table(
  { name: 'session' },
  { identity: t.identity().primaryKey(), address: t.string() }
);

// Key lists fetched from permissionUrl. key = `${action} ${topic}`.
const acl = table(
  { name: 'acl' },
  { key: t.string().primaryKey(), keys: t.array(t.string()), fetchedAt: t.timestamp() }
);

// Publisher-set key lists; override the URL. key = `${action} ${topic}`.
const topicKeys = table(
  { name: 'topic_keys' },
  { key: t.string().primaryKey(), keys: t.array(t.string()) }
);

const topic = table(
  { name: 'topic', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    address: t.string().unique(),
    groupName: t.string().index('btree'),
    name: t.string(),
    createdAt: t.timestamp(),
    lastMessageAt: t.timestamp(),
  }
);

const message = table(
  { name: 'message' },
  {
    id: t.u64().primaryKey().autoInc(),
    topicId: t.u64().index('btree'),
    group: t.string(),
    topic: t.string(),
    sentAt: t.timestamp(),
    sender: t.string(),
    digest: t.string(),
    payload: t.array(t.u8()),
  }
);

// Addresses (lowercased 0x) allowed to manage the relay besides the publisher.
const admin = table({ name: 'admin' }, { address: t.string().primaryKey() });

const topicStats = table(
  { name: 'topic_stats' },
  { topicId: t.u64().primaryKey(), messages: t.u64(), bytes: t.u64() }
);

const refreshTimer = table(
  { name: 'refresh_timer' },
  {
    scheduledId: t.u64().primaryKey().autoInc(),
    scheduledAt: t.scheduleAt(),
  }
);

// Per-kind budgets; 0 = unlimited (retention: keep forever). A missing row means DEFAULT_LIMITS.
const limits = table(
  { name: 'limits', public: true },
  { kind: t.string().primaryKey(), maxPayload: t.u32(), perMinute: t.u32(), maxStoredBytes: t.u64(), retentionSecs: t.u32() }
);

// Per-kind fixed one-minute send window and payload bytes currently held.
const usage = table(
  { name: 'usage' },
  { kind: t.string().primaryKey(), windowStart: t.timestamp(), count: t.u32(), storedBytes: t.u64() }
);

const cleanupTimer = table(
  { name: 'cleanup_timer' },
  {
    scheduledId: t.u64().primaryKey().autoInc(),
    scheduledAt: t.scheduleAt(),
  }
);

const spacetimedb = schema({
  config, session, acl, topicKeys, topic, message, admin, topicStats, refreshTimer, limits, usage, cleanupTimer,
});
export default spacetimedb;

type S = InferSchema<typeof spacetimedb>;
type Db = ViewCtx<S>['db']; // read-only view; reducer/tx dbs satisfy it too
type Action = 'read' | 'write';
type AclRow = { key: string; keys: string[]; fetchedAt: Timestamp };

type Kind = 'permissioned' | 'shared';
type Tx = { db: TransactionCtx<S>['db']; timestamp: Timestamp };

const KINDS: Kind[] = ['permissioned', 'shared'];
const DEFAULT_LIMITS = {
  permissioned: { kind: 'permissioned', maxPayload: 65536, perMinute: 0, maxStoredBytes: 0n, retentionSecs: 0 },
  shared: { kind: 'shared', maxPayload: 4096, perMinute: 60, maxStoredBytes: 5242880n, retentionSecs: 3600 },
};

/** Shared topic: the room key's EVM address. Never matches a `group.topic` name. */
const isShared = (address: string) => /^0x[0-9a-f]{40}$/.test(address);
const getLimits = (db: Db, kind: Kind) => db.limits.kind.find(kind) ?? DEFAULT_LIMITS[kind];

/** The kind's usage row, with the rate window reset once 60 s have passed. */
function usageNow({ db, timestamp }: Tx, kind: Kind) {
  const u = db.usage.kind.find(kind);
  if (u && timestamp.microsSinceUnixEpoch - u.windowStart.microsSinceUnixEpoch < WINDOW_MICROS) return u;
  return { kind, windowStart: timestamp, count: 0, storedBytes: u?.storedBytes ?? 0n };
}

/** Rate, then storage, for one more message of `bytes`; the error text, or undefined when it fits. */
function overBudget(tx: Tx, kind: Kind, bytes: number): string | undefined {
  const lim = getLimits(tx.db, kind);
  const u = usageNow(tx, kind);
  if (lim.perMinute && u.count >= lim.perMinute) {
    const left = WINDOW_MICROS - (tx.timestamp.microsSinceUnixEpoch - u.windowStart.microsSinceUnixEpoch);
    return `${kind} topics are busy; try again in ${Math.ceil(Number(left) / 1e6)}s`;
  }
  if (lim.maxStoredBytes && u.storedBytes + BigInt(bytes) > lim.maxStoredBytes) return `${kind} topics are full; try again later`;
}

function ensureCleanupTimer(db: Tx['db']) {
  if (!db.cleanupTimer.count()) db.cleanupTimer.insert({ scheduledId: 0n, scheduledAt: ScheduleAt.interval(CLEANUP_MICROS) });
}

/** Inserts the message (and its topic if missing), bumps topic_stats and usage, ensures the cleanup timer. */
function store(tx: Tx, kind: Kind, address: string, group: string, name: string, sender: string, payload: number[]) {
  const { db, timestamp } = tx;
  let tp = db.topic.address.find(address);
  if (tp) tp = db.topic.id.update({ ...tp, lastMessageAt: timestamp });
  else tp = db.topic.insert({ id: 0n, address, groupName: group, name, createdAt: timestamp, lastMessageAt: timestamp });
  db.message.insert({
    id: 0n,
    topicId: tp.id,
    group: tp.groupName,
    topic: tp.name,
    sentAt: timestamp,
    sender,
    digest: bytesToHex(sha256(Uint8Array.from(payload))),
    payload,
  });
  const st = db.topicStats.topicId.find(tp.id);
  const row = { topicId: tp.id, messages: (st?.messages ?? 0n) + 1n, bytes: (st?.bytes ?? 0n) + BigInt(payload.length) };
  if (st) db.topicStats.topicId.update(row);
  else db.topicStats.insert(row);
  const u = usageNow(tx, kind);
  const next = { ...u, count: u.count + 1, storedBytes: u.storedBytes + BigInt(payload.length) };
  if (db.usage.kind.find(kind)) db.usage.kind.update(next);
  else db.usage.insert(next);
  ensureCleanupTimer(db);
}

const aclKey = (topic: string, action: Action) => `${action} ${topic}`;
const getConfig = (db: Db) => db.config.id.find(0)!;

/** The publisher, or a connection whose proven address is in `admin`. */
const isAdmin = (db: Db, sender: Identity) => {
  if (sender.isEqual(getConfig(db).publisher)) return true;
  const who = db.session.identity.find(sender)?.address;
  return who !== undefined && !!db.admin.address.find(who);
};

/** Fixed keys win; else the cached URL list; else nobody. */
function keyListFor(db: Db, topic: string, action: Action): string[] {
  const k = aclKey(topic, action);
  return db.topicKeys.key.find(k)?.keys ?? db.acl.key.find(k)?.keys ?? [];
}

/** Shared topics are readable by anyone (content is end-to-end encrypted); writes go through send_shared. */
const allowed = (db: Db, topic: string, action: Action, who: string | undefined) =>
  (action === 'read' && isShared(topic)) || listAllows(keyListFor(db, topic, action), who);

const isStale = (row: { fetchedAt: Timestamp } | null | undefined, now: Timestamp, cacheSecs: number) =>
  !row || now.microsSinceUnixEpoch - row.fetchedAt.microsSinceUnixEpoch >= BigInt(cacheSecs) * 1_000_000n;

/** True when the URL list for (topic, action) should be (re)fetched. */
const needsFetch = (db: Db, topic: string, action: Action, now: Timestamp) =>
  !isShared(topic) &&
  !db.topicKeys.key.find(aclKey(topic, action)) &&
  isStale(db.acl.key.find(aclKey(topic, action)), now, getConfig(db).cacheSecs);

/** Fetches the key list from permissionUrl. Must run outside a transaction. Any failure = []. */
function fetchList(ctx: ProcedureCtx<S>, topic: string, action: Action): string[] {
  const url = ctx.withTx(tx => getConfig(tx.db).permissionUrl);
  if (!url) return [];
  try {
    const res = ctx.http.fetch(fillUrl(url, topic, action), { timeout: FETCH_TIMEOUT });
    return parseKeyList(res.status, res.text());
  } catch {
    return [];
  }
}

function upsertAcl(db: TransactionCtx<S>['db'], row: AclRow) {
  if (db.acl.key.find(row.key)) db.acl.key.update(row);
  else db.acl.insert(row);
}

export const init = spacetimedb.init(ctx => {
  ctx.db.config.insert({ id: 0, publisher: ctx.sender, permissionUrl: '', cacheSecs: 60, loginHost: '', loginDb: '' });
  ctx.db.refreshTimer.insert({ scheduledId: 0n, scheduledAt: ScheduleAt.interval(REFRESH_MICROS) });
  ensureCleanupTimer(ctx.db);
});

export const onDisconnect = spacetimedb.clientDisconnected(ctx => {
  ctx.db.session.identity.delete(ctx.sender);
});

export const prove = spacetimedb.reducer({ address: t.string(), signature: t.string() }, (ctx, { address, signature }) => {
  const { loginHost: host, loginDb: db } = getConfig(ctx.db);
  if (!host || !db) throw new SenderError('login not configured');
  let recovered: string;
  try {
    recovered = recoverAddress(loginText({ host, db, identity: ctx.sender.toHexString() }), signature);
  } catch {
    throw new SenderError('bad signature');
  }
  // A signature over another text still recovers *some* address; only the claimed one counts.
  if (recovered !== address.trim().toLowerCase()) throw new SenderError('bad signature');
  const row = { identity: ctx.sender, address: recovered };
  if (ctx.db.session.identity.find(ctx.sender)) ctx.db.session.identity.update(row);
  else ctx.db.session.insert(row);
});

export const setConfig = spacetimedb.reducer(
  { permissionUrl: t.string(), cacheSecs: t.u32() },
  (ctx, args) => {
    const cfg = getConfig(ctx.db);
    if (!isAdmin(ctx.db, ctx.sender)) throw new SenderError('admin only');
    if (args.cacheSecs > 86400) throw new SenderError('cacheSecs must be 0–86400');
    if (args.permissionUrl !== cfg.permissionUrl)
      for (const r of [...ctx.db.acl.iter()]) ctx.db.acl.key.delete(r.key);
    ctx.db.config.id.update({ ...cfg, ...args });
  }
);

/** The host (as clients dial it, host[:port]) and db name clients sign into the login text. */
export const setLogin = spacetimedb.reducer({ host: t.string(), db: t.string() }, (ctx, { host, db }) => {
  const cfg = getConfig(ctx.db);
  if (!ctx.sender.isEqual(cfg.publisher)) throw new SenderError('publisher only');
  ctx.db.config.id.update({ ...cfg, loginHost: host.trim().toLowerCase(), loginDb: db.trim() });
});

export const setTopicKeys = spacetimedb.reducer(
  { topic: t.string(), action: t.string(), keys: t.array(t.string()) },
  (ctx, { topic, action, keys }) => {
    if (!isAdmin(ctx.db, ctx.sender)) throw new SenderError('admin only');
    if (!parseAddress(topic)) throw new SenderError(`invalid name "${topic}"`);
    if (action !== 'read' && action !== 'write') throw new SenderError('action must be read or write');
    const key = aclKey(topic, action);
    const list = normalizeKeys(keys);
    const exists = ctx.db.topicKeys.key.find(key);
    if (!list.length) ctx.db.topicKeys.key.delete(key);
    else if (exists) ctx.db.topicKeys.key.update({ key, keys: list });
    else ctx.db.topicKeys.insert({ key, keys: list });
  }
);

const publisherAddress = (ctx: { db: Db; sender: Identity }, address: string) => {
  if (!ctx.sender.isEqual(getConfig(ctx.db).publisher)) throw new SenderError('publisher only');
  return normalizeAddress(address) ?? (() => { throw new SenderError(`invalid address "${address}"`); })();
};

export const addAdmin = spacetimedb.reducer({ address: t.string() }, (ctx, { address }) => {
  const a = publisherAddress(ctx, address);
  if (!ctx.db.admin.address.find(a)) ctx.db.admin.insert({ address: a });
});

export const removeAdmin = spacetimedb.reducer({ address: t.string() }, (ctx, { address }) => {
  ctx.db.admin.address.delete(publisherAddress(ctx, address));
});

/** Makes a topic exist before its first message. */
export const createTopic = spacetimedb.reducer({ address: t.string() }, (ctx, { address }) => {
  if (!isAdmin(ctx.db, ctx.sender)) throw new SenderError('admin only');
  const addr = parseAddress(address);
  if (!addr) throw new SenderError(`invalid name "${address}"`);
  if (ctx.db.topic.address.find(address)) return;
  ctx.db.topic.insert({
    id: 0n, address, groupName: addr.group, name: addr.topic, createdAt: ctx.timestamp, lastMessageAt: ctx.timestamp,
  });
});

export const send = spacetimedb.procedure(
  { address: t.string(), payload: t.array(t.u8()) },
  // Returns the error text (or undefined on success) instead of throwing: a procedure throw is reported by
  // the host as a module-instance "fatal error" (HTTP 500), not an ordinary rejection.
  t.option(t.string()),
  (ctx, { address, payload }) => {
    const addr = parseAddress(address);
    if (!addr) return `invalid name "${address}"`;
    const max = ctx.withTx(tx => getLimits(tx.db, 'permissioned').maxPayload);
    if (max && payload.length > max) return `payload too large (${payload.length} > ${max} bytes)`;

    // HTTP can't run inside a transaction: decide, fetch, then commit. Denials are returned, not thrown, so
    // fetched lists (denials included) stay cached. The read list is only fetched once the write is allowed,
    // so a refused sender can't make the relay fetch more than one (cached) URL.
    const cache = (tx: { db: TransactionCtx<S>['db']; timestamp: Timestamp }, action: Action, keys?: string[]) => {
      if (keys) upsertAcl(tx.db, { key: aclKey(address, action), keys, fetchedAt: tx.timestamp });
    };
    const denied = (tx: { db: TransactionCtx<S>['db']; sender: Identity }) =>
      allowed(tx.db, address, 'write', tx.db.session.identity.find(tx.sender)?.address)
        ? undefined
        : `write to ${address} is not permitted`;

    const writeKeys = ctx.withTx(tx => needsFetch(tx.db, address, 'write', tx.timestamp))
      ? fetchList(ctx, address, 'write')
      : undefined;
    const gate = ctx.withTx(tx => {
      cache(tx, 'write', writeKeys);
      return {
        err: denied(tx),
        needRead: !tx.db.topic.address.find(address) && needsFetch(tx.db, address, 'read', tx.timestamp),
      };
    });
    if (gate.err) return gate.err;
    const readKeys = gate.needRead ? fetchList(ctx, address, 'read') : undefined;

    return ctx.withTx(tx => {
      cache(tx, 'read', readKeys);
      const err = denied(tx); // the lists may have changed since the gate
      if (err) return err;
      const budget = overBudget(tx, 'permissioned', payload.length);
      if (budget) return budget;
      const who = tx.db.session.identity.find(tx.sender)?.address;
      store(tx, 'permissioned', address, addr.group, addr.topic, who ?? 'anonymous', payload);
      return undefined;
    });
  }
);

/** Posts to a shared topic. roomSig proves the room key; the stored sender is always anonymous. */
export const sendShared = spacetimedb.reducer(
  { address: t.string(), payload: t.array(t.u8()), roomSig: t.string() },
  (ctx, { address, payload, roomSig }) => {
    if (!isShared(address)) throw new SenderError(`invalid shared topic "${address}"`);
    const max = getLimits(ctx.db, 'shared').maxPayload;
    if (max && payload.length > max) throw new SenderError(`payload too large (${payload.length} > ${max} bytes)`);
    let signer = '';
    try {
      signer = recoverAddress(sharedPostText(address, bytesToHex(sha256(Uint8Array.from(payload)))), roomSig);
    } catch {}
    if (signer !== address) throw new SenderError('bad room signature');
    const budget = overBudget(ctx, 'shared', payload.length);
    if (budget) throw new SenderError(budget);
    store(ctx, 'shared', address, '', address, 'anonymous', payload);
  }
);

export const setLimits = spacetimedb.reducer(
  { kind: t.string(), maxPayload: t.u32(), perMinute: t.u32(), maxStoredBytes: t.u64(), retentionSecs: t.u32() },
  (ctx, row) => {
    if (!isAdmin(ctx.db, ctx.sender)) throw new SenderError('admin only');
    if (row.kind !== 'permissioned' && row.kind !== 'shared') throw new SenderError('kind must be permissioned or shared');
    if (row.retentionSecs > 2592000) throw new SenderError('retentionSecs must be at most 2592000');
    if (ctx.db.limits.kind.find(row.kind)) ctx.db.limits.kind.update(row);
    else ctx.db.limits.insert(row);
    ensureCleanupTimer(ctx.db);
  }
);

// ponytail: permissioned retention full-scans messages each tick (off by default); add a sentAt index if that gets large.
export const cleanup = spacetimedb.reducer({ onSchedule: cleanupTimer }, { timer: cleanupTimer.rowType }, ctx => {
  if (!ctx.sender.isEqual(ctx.databaseIdentity)) return; // only the scheduler, not clients
  const { db } = ctx;
  for (const kind of KINDS) {
    const { retentionSecs } = getLimits(db, kind);
    if (!retentionSecs) continue;
    const cutoff = ctx.timestamp.microsSinceUnixEpoch - BigInt(retentionSecs) * 1_000_000n;
    let freed = 0n;
    const rows = kind === 'shared'
      ? [...db.topic.groupName.filter('')].flatMap(tp => [...db.message.topicId.filter(tp.id)])
      : [...db.message.iter()].filter(m => m.group !== '');
    for (const m of rows) {
      if (m.sentAt.microsSinceUnixEpoch >= cutoff) continue;
      db.message.id.delete(m.id);
      freed += BigInt(m.payload.length);
    }
    const u = db.usage.kind.find(kind);
    if (u && freed) db.usage.kind.update({ ...u, storedBytes: u.storedBytes > freed ? u.storedBytes - freed : 0n });
  }
  for (const tp of [...db.topic.groupName.filter('')]) {
    if (!db.message.topicId.filter(tp.id).next().done) continue;
    db.topic.id.delete(tp.id);
    db.topicStats.topicId.delete(tp.id);
    db.acl.key.delete(aclKey(tp.address, 'read'));
    db.acl.key.delete(aclKey(tp.address, 'write'));
  }
});

// ponytail: serial fetches, one per topic per tick; parallelise or only refresh watched topics if topic counts grow.
export const refreshReads = spacetimedb.procedure(
  { onSchedule: refreshTimer },
  { timer: refreshTimer.rowType },
  t.unit(),
  ctx => {
    if (!ctx.sender.isEqual(ctx.databaseIdentity)) return {}; // only the scheduler, not clients
    const due = ctx.withTx(tx => {
      for (const r of [...tx.db.acl.iter()]) {
        const tp = r.key.slice(r.key.indexOf(' ') + 1);
        if (!tx.db.topic.address.find(tp)) tx.db.acl.key.delete(r.key);
      }
      return [...tx.db.topic.iter()]
        .filter(tp => needsFetch(tx.db, tp.address, 'read', tx.timestamp))
        .map(tp => tp.address);
    });
    if (!due.length) return {};
    const results = due.map(tp => ({ tp, keys: fetchList(ctx, tp, 'read') }));
    ctx.withTx(tx => {
      for (const { tp, keys } of results) upsertAcl(tx.db, { key: aclKey(tp, 'read'), keys, fetchedAt: tx.timestamp });
    });
    return {};
  }
);

export const mySession = spacetimedb.view(
  { name: 'my_session', public: true },
  t.option(session.rowType),
  ctx => ctx.db.session.identity.find(ctx.sender) ?? undefined
);

// 2.12 TS views take no parameters, so this returns every readable message; clients filter by topic_id.
// ponytail: recomputes over all topics/messages on every change. Fine for chat-sized data; switch to a
// query-builder semijoin (or parameterised view when supported) if it gets large.
export const myMessages = spacetimedb.view(
  { name: 'my_messages', public: true },
  t.array(message.rowType),
  ctx => {
    const who = ctx.db.session.identity.find(ctx.sender)?.address;
    return [...ctx.db.topic.iter()]
      .filter(tp => allowed(ctx.db, tp.address, 'read', who))
      .flatMap(tp => [...ctx.db.message.topicId.filter(tp.id)]);
  }
);

// Admin views: empty unless the caller is an admin.
export const amAdmin = spacetimedb.view(
  { name: 'am_admin', public: true },
  t.option(admin.rowType),
  ctx => {
    if (ctx.sender.isEqual(getConfig(ctx.db).publisher)) return { address: 'publisher' };
    const who = ctx.db.session.identity.find(ctx.sender)?.address;
    return (who && ctx.db.admin.address.find(who)) || undefined;
  }
);

export const adminConfig = spacetimedb.view(
  { name: 'admin_config', public: true },
  t.option(config.rowType),
  ctx => (isAdmin(ctx.db, ctx.sender) ? getConfig(ctx.db) : undefined)
);

export const adminTopicKeys = spacetimedb.view(
  { name: 'admin_topic_keys', public: true },
  t.array(topicKeys.rowType),
  ctx => (isAdmin(ctx.db, ctx.sender) ? [...ctx.db.topicKeys.iter()] : [])
);

export const adminTopicStats = spacetimedb.view(
  { name: 'admin_topic_stats', public: true },
  t.array(topicStats.rowType),
  ctx => (isAdmin(ctx.db, ctx.sender) ? [...ctx.db.topicStats.iter()] : [])
);

export const adminUsage = spacetimedb.view(
  { name: 'admin_usage', public: true },
  t.array(usage.rowType),
  ctx => (isAdmin(ctx.db, ctx.sender) ? [...ctx.db.usage.iter()] : [])
);
