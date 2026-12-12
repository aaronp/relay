# Shared Topics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add shared topics, which are anonymous rooms derived from a phrase and an optional code. They carry
server-checked room signatures, end-to-end encrypted signed messages, limits per kind of topic, and an hourly
cleanup. The client library gains `client.shared`, and the web app gains a Rooms pane with a QR join link.

**Architecture:**
- **Pure crypto** (`client/src/shared.ts`) handles derivation, the wire format, the room signature and
  verification.
- **The module** gains:
  - `limits` (public), `usage` (private) and a cleanup timer;
  - a `send_shared` reducer;
  - limit enforcement in `send`;
  - a scheduled `cleanup`;
  - `set_limits` and the `admin_usage` view.
- **The client library** wraps these:
  - `client.shared()`, which follows a room by its topic address string, not by topic id;
  - `client.limits()`;
  - `client.admin.setLimits()` and `client.admin.usage()`.
- **The web app** adds:
  - a Rooms pane on its own unproven connection;
  - a focused chat view for `#room=` links;
  - a Limits section in the Admin pane;
  - a "shared" label in the Topics pane.

**Tech Stack:**
- SpacetimeDB 2.12 TS module.
- `@noble/curves` 1.9 and `@noble/hashes` 1.8 (already dependencies). `@noble/hashes` also provides
  `pbkdf2`, `sha256` and `hkdf`.
- WebCrypto `crypto.subtle` AES-GCM, available in browsers and Bun.
- React and Vite.
- The `qrcode` package, the one new dependency, in `web` only.
- `bun test`.

**Spec:** docs/superpowers/specs/2026-12-11-shared-topics-design.md (builds on 2026-12-11-admin-console-design.md
and 2026-12-10-key-auth-design.md)

## Global Constraints

**Addresses and derivation**
- A shared topic address is `^0x[0-9a-f]{40}$`, the EVM address of the room key. Permissioned addresses stay
  `group.topic`.
- Normalization:
  - the phrase is trimmed, then NFC-normalized, then lowercased;
  - the code is trimmed, then NFC-normalized, and keeps its case;
  - an empty phrase throws `phrase is required`.
- Derivation: `PBKDF2-HMAC-SHA256(password = utf8(phrase + "\n" + code), salt = utf8("relay shared topic v1"),
  iterations = 600000, 64 bytes)`.
  - `bits[0..32]` gives the room private key, reduced mod (n−1) then plus 1.
  - `bits[32..64]` is the AES-256-GCM key.
  - Pinned vectors must never change.

**Wire format**
- Payload: `iv(12 random bytes) ‖ AES-256-GCM(aesKey, iv, utf8(JSON inner))`.
- Inner message: `{ v: 1, publicKey, sentAt, content, hash, signature }`.
  - `hash = sha256hex(utf8(JSON.stringify([topicAddress, sentAt, content])))`.
  - `signature` = EIP-191 personal_sign of the text `hash` by the sender key.
  - `publicKey` = the sender's lowercased address.
- Room signature: `personal_sign(roomKey, "relay shared post\ntopic: <address>\npayload: <sha256 hex of payload>")`.

**Limits**

| kind | maxPayload | perMinute | maxStoredBytes | retentionSecs |
|---|---|---|---|---|
| permissioned | 65536 | 0 | 0 | 0 |
| shared | 4096 | 60 | 5242880 | 3600 |

- `0` means unlimited, or keep forever for retention.
- A missing row means these defaults.
- Budgets apply across the **whole kind**, not per topic.

**Error texts** (exact)
- `invalid shared topic "<address>"`
- `payload too large (<n> > <max> bytes)`
- `bad room signature`
- `shared topics are busy; try again in <s>s`, and `permissioned topics are busy; try again in <s>s`
- `shared topics are full; try again later`, and `permissioned topics are full; try again later`
- `kind must be permissioned or shared`
- `admin only`

**Anonymity**
- Shared posts are stored with `sender: 'anonymous'`, `group: ''` and `topic: <address>`. A topic row created
  for a shared topic has `groupName: ''` and `name: <address>`.
- Rooms run over a separate unproven connection (`connect({ uri, db })` with no signer).
- The chat identity key (`relay.chatKey` in localStorage) is never the relay login key.
- Phrase and code never leave the client. In links they go after `#`.

**Compatibility**
- Additive schema only: no existing table gains or loses a column.
- `send`'s signature and behavior under default limits are unchanged.
- `init` doesn't run on existing databases, so every limits read falls back to the defaults, and the cleanup
  timer is ensured on use.

## Review Focus

1. **Permission-URL fetches.** Shared topics must never trigger permission-URL fetches, neither in `send`
   gating nor in `refresh_reads`. With a permission URL configured, rooms still work and the URL is not
   consulted. Test in Task 2.
2. **Joining an empty room.** A watcher that joins before the first post still receives it. Test in Task 3.
3. **Watchers survive cleanup.** After cleanup deletes the room's topic row, a later post (which creates a new
   row with a new id) still reaches the open watcher. Test in Task 3.
4. **Content near the size cap.** Content whose payload exceeds 4096 bytes is rejected with the server's
   `payload too large` text, not a client crash. Test in Task 3.
5. **Phrase typed differently.** Phrases differing only in case or surrounding spaces join the same room, and
   emoji or non-Latin content round-trips intact. Test in Task 1.

---

### Task 1: Shared-topic crypto (pure)

**Files:**
- Create: `client/src/shared.ts`, `client/src/shared.test.ts`
- Modify: `module/src/keys.ts` and `module/src/keys.test.ts` (add `sharedPostText`)
- Modify: `client/src/index.ts` (export the shared helpers)

**Interfaces (produced):**
```ts
// client/src/shared.ts
export type SharedKeys = { address: string; roomKey: string /* 0x hex */; aesKey: Uint8Array };
export function normalizePhrase(phrase: string): string;            // throws 'phrase is required'
export function normalizeCode(code?: string): string;
export function deriveShared(phrase: string, code?: string): Promise<SharedKeys>;
export function sharedPostText(address: string, payloadSha256Hex: string): string; // the roomSig text
export type Inner = { v: 1; publicKey: string; sentAt: number; content: string; hash: string; signature: string };
export function sealMessage(keys: SharedKeys, identity: Signer, content: string, sentAt?: number):
  Promise<{ payload: Uint8Array; roomSig: string; inner: Inner }>;
export function openMessage(keys: SharedKeys, payload: Uint8Array): Promise<Inner | null>; // null = drop
// module/src/keys.ts
export const sharedPostText: (address: string, payloadSha256Hex: string) => string; // identical text
```
- Use `pbkdf2` from `@noble/hashes/pbkdf2` with `sha256`, so derivation is synchronous-capable and
  runtime-agnostic.
- Use `crypto.subtle` for AES-GCM.
- The bundle must stay browser-safe: `client/src/browser-safe.test.ts` must still pass.

- [ ] **Step 1: Write the failing tests** in `client/src/shared.test.ts`.
  - `deriveShared('test')` and `deriveShared('test', 'x7Kq')` return **pinned** addresses. Run once, paste the
    printed values as literals, and comment them `// pinned: never change`. The two addresses must differ.
  - `deriveShared(' Test ')` gives the same address as `deriveShared('test')`.
  - `deriveShared('test', 'A')` gives a different address from `deriveShared('test', 'a')`.
  - `deriveShared('  ')` rejects with `phrase is required`.
  - Round trip: `sealMessage(k, privateKeySigner(generatePrivateKey()), 'héllo 👋 世界')`, then `openMessage(k,
    payload)`. The result has `content` equal to the input and `publicKey` equal to the signer's address.
  - The payload starts with 12 IV bytes. Two seals of the same content give different payloads.
  - `recoverAddress(sharedPostText(k.address, sha256hex(payload)), roomSig) === k.address`. Import
    `recoverAddress` from `../../module/src/keys`.
  - **Tamper cases, where `openMessage` returns `null` for each:**
    - one flipped payload byte;
    - a payload opened with the keys of a different room;
    - an inner message re-sealed with its `content` changed but the old hash and signature kept. Build this
      with a small helper that encrypts arbitrary inner JSON;
    - an inner message whose hash was computed for a different topic address;
    - `v: 2`;
    - non-JSON plaintext.
  - In `module/src/keys.test.ts`: the module's `sharedPostText('0xab', 'cd')` equals
    `'relay shared post\ntopic: 0xab\npayload: cd'`. Also add one assertion importing the client's version and
    checking the two produce identical text.
- [ ] **Step 2: Run the tests and confirm they fail.** Run `bun test ./client/src/shared.test.ts
  ./module/src/keys.test.ts`. Expected: FAIL, because the module is missing.
- [ ] **Step 3: Implement the interfaces above.** Notes:
  - Measure `deriveShared` time once and note it in the report.
  - `openMessage` never throws: any failure returns `null`.
- [ ] **Step 4: Run `bun run test`.** Expected: all pass, including `browser-safe`.
- [ ] **Step 5: Commit.** `feat(client): shared-topic derivation, sealing and verification`

---

### Task 2: Module: limits, send_shared, cleanup, set_limits

**Files:**
- Modify: `module/src/index.ts`
- Regenerate: `client/src/bindings/` with `spacetime generate --lang typescript --out-dir client/src/bindings
  --module-path module`, then delete any stale files.
- Modify: `e2e/harness.ts` if needed.
- Create: `e2e/shared.test.ts`

**Interfaces:**
- **Consumes:** from Task 1, `sharedPostText` in `module/src/keys.ts`; in tests, `deriveShared` and
  `sealMessage` from `client/src/shared.ts`.
- **Produces:**
  - Tables:
    - `limits { kind: string pk, maxPayload: u32, perMinute: u32, maxStoredBytes: u64, retentionSecs: u32 }`,
      public;
    - `usage { kind: string pk, windowStart: timestamp, count: u32, storedBytes: u64 }`, private;
    - `cleanup_timer`, the scheduled table.
  - Reducers:
    - `send_shared(address: string, payload: u8[], roomSig: string)`;
    - `set_limits(kind: string, maxPayload: u32, perMinute: u32, maxStoredBytes: u64, retentionSecs: u32)`,
      admin only;
    - `cleanup`, scheduled, with the same `databaseIdentity` guard as `refresh_reads`.
  - View: `admin_usage: t.array(usage.rowType)`, which is empty for non-admins.
  - Bindings: `conn.reducers.sendShared({ address, payload, roomSig })` and `conn.reducers.setLimits({...})`.

Module behavior (spec §Module; exact texts are in Global Constraints):
- **`getLimits(db, kind)`** returns the row, or the default.
- **The rate window** is a fixed 60 s window from `windowStart`. Once 60 s have passed it resets. `<s>` is
  `ceil(seconds left in the window)`.
- **`send_shared` checks, in order:**
  1. address
  2. size
  3. room signature (recover over `sharedPostText(address, sha256hex(payload))`)
  4. rate
  5. storage (skipped when `maxStoredBytes` is 0)

  It then inserts the topic row if it's missing, inserts the message, bumps `topic_stats`, bumps `usage.count`
  and `usage.storedBytes`, and ensures the cleanup timer exists.
- **`send`:**
  - the `MAX_PAYLOAD` constant becomes `getLimits('permissioned').maxPayload`;
  - permissioned `perMinute` and `maxStoredBytes` are enforced when non-zero, using the permissioned error
    texts;
  - it bumps the permissioned `usage`;
  - it ensures the cleanup timer exists.
- **Shared topics in `allowed` and fetching:**
  - `allowed(addr, 'read', …)` is true for shared addresses;
  - `needsFetch` is false for them;
  - `refresh_reads` skips them.
- **`cleanup`:**
  - for each kind with `retentionSecs > 0`, it deletes messages with `sentAt` older than that and subtracts
    their bytes from `storedBytes`, clamping at 0;
  - it then deletes every shared topic (`groupName === ''`) with no messages left, plus its `topic_stats` and
    `acl` rows;
  - mark the full scan with a `// ponytail:` comment;
  - the timer interval is `CLEANUP_MICROS = 10_000_000n` (10 s), so tests stay fast. Add a `ponytail:` comment
    saying to raise it if the scans get expensive.
- **`set_limits`:**
  - checks admin first;
  - validates `kind`;
  - rejects `retentionSecs > 2592000` with `retentionSecs must be at most 2592000`;
  - upserts the row;
  - ensures the cleanup timer exists.

- [ ] **Step 1: Write the failing e2e tests** in `e2e/shared.test.ts`. Each test file gets its own fresh database
  from `setup()`. Make a helper `post(client, keys, text)` that uses `sealMessage`, then
  `client.conn.reducers.sendShared(...)`. Tests:
  - **`anyone can post with the room key; stored sender is anonymous even when proven`:** a proven `env.user()`
    posts, and `pull(address)` from an `env.anon()` gets one envelope with `sender === 'anonymous'`,
    `group === ''` and `topic === address`. `openMessage` on its payload returns the content.
  - **`wrong room signature is rejected`:** seal for room A, but sign with room B's key, or post A's payload to
    B's address. The call rejects with `bad room signature`.
  - **`bad address`:** `sendShared({ address: 'g.t', … })` rejects with `invalid shared topic "g.t"`.
  - **`payload over 4096 bytes is rejected`:** the error matches `/payload too large \(\d+ > 4096 bytes\)/`.
  - **`rate budget is shared across rooms`:**
    - as publisher, `env.admin('set_limits', '"shared"', '4096', '2', '0', '3600')`;
    - two posts succeed, one to room A and one to room B;
    - a third, to room C, rejects with `/shared topics are busy; try again in \d+s/`.
  - **`storage cap`:** `set_limits('shared', 4096, 0, 50, 3600)`. The first post rejects with `shared topics are
    full; try again later`.
  - **`cleanup removes expired messages and empty shared topics`:**
    - `set_limits('shared', 4096, 0, 0, 1)`, then post once;
    - poll for up to 30 s until `listTopics()` no longer contains the address;
    - `pull` then rejects as an unknown topic, or returns `[]`. Assert whichever the client does, and note it in
      a comment.
  - **`set_limits is admin only and validates`:**
    - a plain user calling `conn.reducers.setLimits` gets `admin only`;
    - as publisher, kind `'x'` gives `kind must be permissioned or shared`;
    - as publisher, a retention of 2592001 is rejected.
  - **`permissioned send unchanged`:** with fixed write keys, a 65536-byte payload succeeds and a 65537-byte
    payload gets `payload too large (65537 > 65536 bytes)`.
  - **`shared topics ignore the permission URL`** (Review Focus 1):
    - as publisher, `set_config '"http://127.0.0.1:9/{topic}/{action}"' 60`;
    - posting and pulling a room still work;
    - the shared address has no `acl` row. Check with `spacetime sql` as the publisher: `SELECT * FROM acl`
      does not mention the address.
  - **`admin_usage is admin only`:** a non-admin's raw snapshot of `SELECT * FROM admin_usage` is empty, and an
    admin's is not (use the same `viewCounts` pattern as `e2e/admin.test.ts`).
- [ ] **Step 2: Run the tests and confirm they fail.** Run `bun test --timeout 60000 ./e2e/shared.test.ts`,
  outside the sandbox, with local SpacetimeDB running (`make dev`). Expected: FAIL, because `sendShared` is
  missing.
- [ ] **Step 3: Implement the module, then regenerate the bindings.**
- [ ] **Step 4: Run everything.** `bun run test` passes, and `bun run test:e2e` passes (the existing skip
  stays).
- [ ] **Step 5: Check the upgrade path.**
  - Run `git worktree add $TMPDIR/relay-old master`.
  - Publish the old module: `spacetime publish -s relay-local relay-upgrade-check --module-path
    $TMPDIR/relay-old/module -y`.
  - Republish from this tree without `--delete-data`. Expected: success.
  - Then call `send_shared` once on that database (any valid sealed post) to prove that the missing limits
    rows and missing timer are handled.
  - Clean up the database and the worktree.
- [ ] **Step 6: Commit.** `feat(module): shared topics, per-kind limits, cleanup`

---

### Task 3: Client API: client.shared, limits, admin limits

**Files:**
- Modify: `client/src/index.ts`
- Create: `e2e/shared-client.test.ts`
- Modify: `README.md` (add a "Shared topics" section: concept, `client.shared` example, limits table)

**Interfaces:**
- **Consumes:** Task 1 (`deriveShared`, `sealMessage`, `openMessage`) and Task 2 (`sendShared`, `limits`,
  `setLimits`, `admin_usage` bindings).
- **Produces:**
```ts
export type Limits = { maxPayload: number; perMinute: number; maxStoredBytes: number; retentionSecs: number };
export type SharedMessage = { id: bigint; publicKey: string; content: string; sentAt: Date };
export type SharedTopic = {
  address: string;
  send(content: string): Promise<void>;                       // rejects with server text
  pull(): Promise<SharedMessage[]>;                            // verified only, oldest first, [] for empty/unknown room
  watch(onMessage: (m: SharedMessage) => void, onError?: (e: Error) => void): () => void; // history then live
};
// Client:
shared(phrase: string, opts: { code?: string; identity: Signer }): Promise<SharedTopic>;
limits(): Promise<Record<'permissioned' | 'shared', Limits>>; // public table, defaults filled in
// TopicInfo gains: shared: boolean   (group === '')
// client.admin gains:
setLimits(kind: 'permissioned' | 'shared', l: Limits): Promise<void>;
usage(): Promise<Record<'permissioned' | 'shared', { count: number; storedBytes: number }>>; // zeros if no row/non-admin
```
- **Following a room.** Shared `watch` and `pull` follow by **topic address string**: `SELECT * FROM
  my_messages WHERE topic = '<address>'`, never by topic id. Generalize the existing watch machinery
  (`#subscribeWatch`) to match either by `topicId` or by `topic` string, rather than duplicating it.
  - Message ids increase globally, so the id cursor stays valid across cleanup and re-creation.
- **Verification.** Each row passes through `openMessage`. Rows that come back `null` are dropped, and so are
  duplicate `signature`s within one `SharedTopic` instance.
- **Doc comment.** `client.shared` is meant to be called on an unproven client (`connect({ uri, db })`). Say
  this in its doc comment. Don't enforce it.

- [ ] **Step 1: Write the failing e2e tests** in `e2e/shared-client.test.ts`.
  - **`two members exchange messages; sender is the inner identity`:**
    - two `env.anon()` clients, each with its own `privateKeySigner(generatePrivateKey())`, call
      `shared('demo room', { code: 'c0de', identity })`;
    - A sends `hi`, B sends `yo`;
    - B's `pull()` returns `[{content:'hi', publicKey: A.identity.address}, {content:'yo', publicKey:
      B.identity.address}]` in that order.
  - **`different code, different room`:** C with code `other` has a different `address`, and its `pull()`
    returns `[]`.
  - **`watch on an empty room receives the first post`** (Review Focus 2): `watch` before any post, then post.
    `onMessage` is called with that content within 5 s.
  - **`watch survives cleanup and re-creation`** (Review Focus 3):
    - as publisher, `set_limits('shared', 4096, 0, 0, 1)`;
    - watch, post `one`, wait until `listTopics()` no longer has the address (up to 30 s), post `two`;
    - the watcher got `one` then `two`.
  - **`forged and duplicate payloads are dropped`:**
    - use the raw `conn.reducers.sendShared` with a valid room signature but an inner message signed for
      another topic. `pull()` doesn't include it;
    - post the same `{payload, roomSig}` twice. `pull()` shows it once.
  - **`oversize content rejects with server text`** (Review Focus 4): `send('x'.repeat(4000))` rejects with
    `/payload too large/`.
  - **`limits() and admin limits`:**
    - `limits()` on a fresh database equals the defaults table;
    - after an admin `setLimits('shared', {maxPayload: 2048, perMinute: 10, maxStoredBytes: 1000000,
      retentionSecs: 600})`, `limits().shared` matches;
    - `admin.usage().shared.count` is at least 1 after a post;
    - a non-admin's `usage()` returns zeros.
  - **`listTopics marks shared topics`:** after a post, the room's `TopicInfo` has `shared: true`, and a
    permissioned topic has `shared: false`.
- [ ] **Step 2: Run the tests and confirm they fail.** Run `bun test --timeout 60000
  ./e2e/shared-client.test.ts`. Expected: FAIL, because `client.shared` is missing.
- [ ] **Step 3: Implement**, and update the README.
- [ ] **Step 4: Run everything.** `bun run test` and `bun run test:e2e` all pass.
- [ ] **Step 5: Commit.** `feat(client): client.shared rooms, limits, admin limits`

---

### Task 4: Web: Rooms pane, focused link view, QR code, Admin limits

**Files:**
- Create: `web/src/RoomsPane.tsx`
- Modify:
  - `web/src/App.tsx`
  - `web/src/session.ts` and `web/src/session.test.ts` (chat key, room link parse/format)
  - `web/src/AdminPane.tsx` (Limits section)
  - `web/src/TopicsPane.tsx` ("shared" label)
  - `web/src/styles.css`
  - `web/package.json` (add `qrcode` and `@types/qrcode`)

**Interfaces:**
- **Consumes:** Task 3 (`client.shared`, `client.limits`, `admin.setLimits`, `admin.usage`,
  `TopicInfo.shared`) and `connect`, `privateKeySigner` and `generatePrivateKey`.
- **Produces, in `session.ts`:**
```ts
export function loadChatKey(): string;          // localStorage 'relay.chatKey'; generates+saves on first use
export function newChatKey(): string;           // replace and return
export type RoomLink = { phrase: string; code: string; server: string; db: string };
export function roomLink(base: string, l: RoomLink): string;   // `${base}#room=..&code=..&server=..&db=..` URL-encoded
export function parseRoomLink(hash: string): RoomLink | null;  // null unless room= present
export function randomPhrase(): string;         // 'room-' + 6 random [a-z0-9]
export function randomCode(): string;           // 8 random [A-Za-z0-9]
```

- [ ] **Step 1: Write the failing unit tests** in `web/src/session.test.ts`.
  - `parseRoomLink(new URL(roomLink('https://x/app/', {phrase:'my room', code:'Ab&1', server:'wss://h',
    db:'d'})).hash)` round-trips to the same object.
  - `parseRoomLink('#foo=1')` is `null`.
  - `randomPhrase()` matches `/^room-[a-z0-9]{6}$/`.
  - `randomCode()` matches `/^[A-Za-z0-9]{8}$/`.
  - `loadChatKey()` returns the same value twice. After `newChatKey()` it differs. Use the existing localStorage
    shim pattern in the file, if there is one.
- [ ] **Step 2: Run `bun test ./web`.** Expected: FAIL.
- [ ] **Step 3: Implement the `session.ts` helpers.**
- [ ] **Step 4: Build `RoomsPane({ server, db, focused }: { server: string; db: string; focused?: boolean })`.**
  - **Connection.** It owns its **own** connection, `connect({ uri: server, db })` with no signer. It closes
    the connection on unmount or when the server or db changes.
  - **Join form.** Phrase and Code fields, plus Generate (`randomPhrase`/`randomCode`) and Join buttons. Join
    calls `client.shared(phrase, { code, identity: privateKeySigner(loadChatKey()) })` and shows "deriving…"
    while PBKDF2 runs.
  - **Header.** It shows:
    - the shortened room address (`0x3f2a…91bc`);
    - "you are `0x7d1e…`";
    - a New identity button (`newChatKey`, then rejoin).
  - **Chat list.** It comes from `watch`. Each line shows the shortened `publicKey` (or "you"), the time
    (`toLocaleTimeString`) and the content, rendered as text, never HTML. It auto-scrolls to the newest
    message.
  - **Message box.** It has a Send button. Below it, show `max <formatBytes(limits.shared.maxPayload)>` and any
    `send` error verbatim, using the existing `Status`/`useAction`.
  - **QR and link.** Render a QR code (`qrcode` `toDataURL`) of `roomLink(location.origin +
    location.pathname, {phrase, code, server, db})`, plus a Copy link button.
  - **Focused layout.** When `focused`, use a single-column, full-width layout with an "open full app" link
    (the same URL without the hash).
- [ ] **Step 5: Wire it into `App.tsx`.**
  - On load, if `parseRoomLink(location.hash)` returns a link, render only `<RoomsPane focused server={l.server}
    db={l.db} />`, pre-filled and auto-joined. The saved Connection settings are **not** changed.
  - Otherwise render `RoomsPane` as an extra pane using the saved settings.
- [ ] **Step 6: Admin limits and the Topics label.**
  - **Admin pane:** a Limits section. Each kind gets a row of four number inputs (maxPayload, perMinute,
    maxStoredBytes, retentionSecs) and a Save button. Validate them as integers of 0 or more before calling
    `setLimits`. Show current usage (`count` this minute, `formatBytes(storedBytes)`).
  - **Topics pane:** a shared topic shows a "shared" badge and its shortened address.
- [ ] **Step 7: Verify.**
  - `bun run test` passes, and `bun run --cwd web build` succeeds.
  - Manual check, which you may do with a short bun script if no browser is available. Say which you did.
    1. Run `make dev`, then `make ui`.
    2. Join `test`, send a message, and open the copied link in a second browser profile. Both see the message
       attributed to different identities.
    3. Generate a room and confirm the QR code renders.
  - Stop any servers you start, by PID.
- [ ] **Step 8: Commit.** `feat(web): rooms pane with QR join link; admin limits`
