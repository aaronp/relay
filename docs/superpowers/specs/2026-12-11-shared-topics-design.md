# Shared topics (anonymous rooms): design

This is part 2 of 3: admin console, then shared topics, then CLI for shared topics. It builds on
2026-12-10-key-auth-design.md and 2026-12-11-admin-console-design.md.

## Why

Shared topics exist mainly to **demonstrate relay**, and to drive changes to the core that its users will
need. The demo works like this:
- Anyone opens a "chat room" by typing a phrase, optionally with a code agreed out of band.
- Everyone who knows that phrase (and code) can read the room and post to it.
- Posters show up under pseudonymous identities they control.
- Nothing in a room lasts longer than an hour.

Along the way, relay gains limits (size, rate, storage, retention) as a general concept that applies to every
topic.

## Goals

- **Two kinds of topic:**
  - *permissioned* topics are the existing `group.topic` addresses, gated by key lists or the permission URL;
  - *shared* topics are new. The topic address is the address of a key pair derived from a phrase and an
    optional code.
- **Server-enforced room signatures.** Only someone who knows the phrase and code can post to a shared topic,
  because every post must carry a signature by the room key, and the server checks it.
- **End-to-end content.** The server only ever stores ciphertext for shared topics. Inside the ciphertext is
  a message signed by the sender's own local key: `{ publicKey, signature, hash, content }`.
- **Limits per kind of topic.** Each kind has a maximum payload, a messages-per-minute budget, a storage cap
  and a retention time. A budget is shared by **every topic of that kind**, not tracked per topic, because
  anyone can mint a new shared topic instantly. Shared topics get strict defaults. Admins can edit the limits.
- **Cleanup.** A scheduled job deletes expired messages, and deletes shared topics that have no messages
  left.
- **Client library API.** The web app and the CLI (part 3) use the same code to derive, encrypt, sign and
  verify.
- **Web Rooms pane:**
  - phrase and code fields, plus a Generate button;
  - a chat window;
  - a QR code and a copy-link button. The link opens the same room, on the same relay, on another device.

## Non-goals

- **Fair sharing between rooms.** Someone can use up the shared budget for everyone. The rate budget pauses all
  rooms for up to a minute; at the default rate one sender can also fill the storage cap, which blocks rooms
  until retention frees space. That is accepted for a demo. Add a per-connection limit if it becomes a problem.
- **Replay protection on the server.** A captured post can be posted again until it expires. Clients drop
  duplicates (same sender and hash) within each pull or watch instead.
- **Forward secrecy, membership, kicking, and moderation of shared topics.**
- **CLI support.** That is part 3.
- **Deleting permissioned topics.** Their retention defaults to forever.

## Anti-goals

- **The server must never see the phrase, the code, or message plaintext.** The link carries the phrase and
  code after `#`, which browsers don't send to servers.
- **The server must not be able to link a shared-topic post to the poster's relay login key.**
  - Shared posts are stored with sender `anonymous`. The inner identity key is a different key from the relay
    login key.
  - Rooms run over their **own unproven connection**, one with no signer (decided: option A). The connection
    that posts therefore never maps to a login address, not even during the reducer call.
  - This also lets a fresh device open a room link on a relay where `set_login` was never run.
- **No change to the existing `send` API or to published clients.** Existing tables keep their columns, so
  maincloud upgrades in place without `--delete-data`.

## Approaches considered

1. **Chosen: a separate `send_shared(address, payload, roomSig)` reducer.** It needs no permission-URL fetch,
   so it can be a plain reducer, and `send` is left untouched.
2. **Rejected: reuse `send` with the room signature framed in front of the payload.** The server would have
   to parse payloads it otherwise treats as opaque, and every client would have to know the framing.
3. **Crypto in the client library, not the web app.** The CLI in part 3 needs the same code.
4. **Rejected: deriving the room key with a plain hash of the phrase.** Short phrases could be brute-forced
   instantly. A slow KDF (PBKDF2) raises the cost.
5. **Rejected: per-topic rate limits.** Anyone can create a new topic for free, so a per-topic limit stops
   nothing.

## Design

### Addresses and derivation (client library)

**Shared topic address.** It is `0x` followed by 40 lowercase hex characters: the EVM address of the room
key. It has no dot, so it can never collide with a `group.topic` address.

**Normalization.**
- `phrase` is trimmed, NFC-normalized and lowercased, so phone auto-capitalization doesn't split a room.
- `code` is trimmed and NFC-normalized, but its case is kept.
- An empty phrase is an error. An empty code is allowed and means an open room.

This is the builder's call; see "Left to the builder".

**Derivation.**
```
bits = PBKDF2-HMAC-SHA256(password = utf8(phrase + "\n" + code),
                          salt = utf8("relay shared topic v1"),
                          iterations = 600000, length = 64 bytes)
roomPrivateKey = bits[0..32]   (reduce into the secp256k1 range: mod (n−1), plus 1)
aesKey         = bits[32..64]  (AES-256-GCM)
address        = EVM address of roomPrivateKey, lowercased
```
- `deriveShared(phrase, code?)` is pure and exported. It returns `{ address, roomKey, aesKey }`.
- A unit test pins the address for `('test', '')` and `('test', 'x7Kq')`, so that derivation can never
  change silently.

### Wire format of a shared post

**Payload** (what the server stores): `iv (12 random bytes) ‖ AES-256-GCM(aesKey, iv, utf8(JSON inner))`.

**Inner message:**
```
{ "v": 1, "publicKey": "<sender address 0x…>", "sentAt": <ms>, "content": "<text>",
  "hash": "<hex>", "signature": "<0x…65 bytes>" }
```
- `hash = sha256hex(utf8(JSON.stringify([topicAddress, sentAt, content])))`. The topic is included, so a
  message can't be replayed into another room.
- `signature` is an EIP-191 personal_sign by the sender's key over the text `hash`.
- `publicKey` holds the sender's **address**, which is how relay names keys everywhere.

**Room signature:** `roomSig = personal_sign(roomKey, "relay shared post\ntopic: <address>\npayload: <sha256
hex of payload>")`.

**Client-side verification.** A message is shown only if all of the following hold:
- it decrypts;
- the JSON has the shape above with `v: 1`;
- `hash` recomputes for this topic;
- the signature recovers to `publicKey`;
- the `signature` hasn't been seen already in this room.

Anything else is dropped silently. The displayed time is the server's `sentAt`, which is trusted for
ordering. The inner `sentAt` only feeds the hash.

### Module

**New tables.** Every one is new; no existing table changes.
- **`limits`** is **public**: `{ kind: string pk ('permissioned' | 'shared'), maxPayload: u32, perMinute: u32,
  maxStoredBytes: u64, retentionSecs: u32 }`. A value of `0` means unlimited, or keep forever for
  retention.
  - It is public so clients can show "max 4 KiB".
  - When a row is missing, the defaults below apply. `init` doesn't run on an existing database, so the
    code must never assume the rows exist.

  | kind | maxPayload | perMinute | maxStoredBytes | retentionSecs |
  |---|---|---|---|---|
  | permissioned | 65536 | 0 | 0 | 0 |
  | shared | 4096 | 60 | 5 MiB (5242880) | 3600 |

- **`usage`** is private: `{ kind: string pk, windowStart: timestamp, count: u32, storedBytes: u64 }`.
  - `windowStart` and `count` form a fixed one-minute window: once 60 seconds have passed since
    `windowStart`, the window resets.
  - `storedBytes` is the payload bytes currently held. Cleanup decrements it.
  - Existing permissioned messages from before the upgrade aren't counted. That is acceptable, because the
    permissioned cap defaults to unlimited.
- **`cleanup_timer`** is the scheduled table for `cleanup`, running every 10 s (it reads only shared topics' messages via the topic index; the
  permissioned kind is scanned only when its retention is set).
  - `init` inserts it for fresh databases.
  - Existing databases don't run `init`, so `send`, `send_shared` and `set_limits` also insert it when it is
    missing.

**`send_shared(address, payload, roomSig)`** is a reducer that throws `SenderError` on failure. It runs these
checks in order, each with an exact error:
1. `address` must match `^0x[0-9a-f]{40}$`, else `invalid shared topic "<address>"`.
2. The payload must be no larger than `maxPayload`, else `payload too large (<n> > <max> bytes)`. This is the
   same text `send` uses.
3. `roomSig` must recover to `address` over the post text, else `bad room signature`.
4. The rate budget must not be exhausted, else `shared topics are busy; try again in <s>s`, where `<s>` is the
   seconds left in the window.
5. Storage must stay under the cap, else `shared topics are full; try again later`.

If all checks pass, it does the following:
- If the topic row is missing, it inserts one with `groupName: ''` and `name: address`.
- It inserts the message with `sender: 'anonymous'` (even when the connection is proven), `group: ''` and
  `topic: address`.
- It bumps `topic_stats`, the `count` in `usage`, and `storedBytes` in `usage`.

**`send` (permissioned)** stays procedure-for-procedure the same, except for two changes:
- The `MAX_PAYLOAD` constant becomes the permissioned `maxPayload`.
- The permissioned `perMinute` and `maxStoredBytes` are enforced the same way when they are non-zero, using
  the same error texts but `permissioned topics are …`.

With the defaults, behavior is unchanged.

**Reads.**
- `allowed(topic, 'read', …)` is true for any shared address, so `my_messages`, `pull`, `watch` and `stream`
  work unchanged.
- `send` to a `0x…` address still fails with `invalid name`, because `parseAddress` rejects it. Writing to a
  shared topic is only possible through `send_shared`.

**`cleanup`** is a scheduled reducer, callable only by the scheduler, using the same guard as
`refresh_reads`. For each kind whose `retentionSecs` is greater than 0:
- delete the messages older than the retention time;
- decrement `storedBytes`;
- then delete any shared topic with no messages left, along with its `topic_stats` row.

Mark the full scan with a `ponytail:` comment: a sentAt index or per-topic scan if it gets large.

**`set_limits(kind, maxPayload, perMinute, maxStoredBytes, retentionSecs)`** is admin only.
- `kind` must be `permissioned` or `shared`, else `kind must be permissioned or shared`.
- `retentionSecs` must not exceed 30 days (2592000).

**`admin_usage`** is a view returning `usage` rows, to admins only.

### Client library

```ts
deriveShared(phrase: string, code?: string): Promise<{ address: string; roomKey: string; aesKey: Uint8Array }>
client.shared(phrase: string, opts: { code?: string; identity: Signer }): Promise<SharedTopic>  // call on an unproven client: connect({ uri, db }) with no signer
type SharedTopic = {
  address: string;
  send(content: string): Promise<void>;          // rejects with the server's text
  pull(): Promise<SharedMessage[]>;              // verified messages only, oldest first
  watch(onMessage: (m: SharedMessage) => void, onError?: (e: Error) => void): () => void;
};
type SharedMessage = { id: bigint; publicKey: string; content: string; sentAt: Date };
TopicInfo gains `shared: boolean` (true when group === '').
client.limits(): Promise<Record<'permissioned' | 'shared', Limits>>   // from the public table, defaults filled in
client.admin.setLimits(kind, limits), client.admin.usage()
```
`watch` and `pull` decrypt, verify and dedupe. They subscribe to `my_messages WHERE topic = '<address>'`, not by
topic id (builder check; my call). That way, joining an empty room works before its topic row exists, and
watchers keep receiving after cleanup deletes and later re-creates the topic row with a new id.

### Web

- **Rooms pane.** A new pane next to Topics. It contains:
  - Phrase and Code fields, with Generate and Join buttons;
  - the room address, shown shortened;
  - your chat identity (shortened address, with a "New identity" button);
  - a chat window with each message's shortened sender, time and text, where your own messages are marked;
  - a message box that shows the limit ("max 4 KiB") and the server's error text, such as busy, full or too
    large;
  - a QR code and a Copy link button.
- **Room connection.** The Rooms pane opens its own unproven connection, `connect({ uri, db })` with no
  signer, separate from the logged-in connection the other panes use. The focused link view opens only the
  room connection.
- **Chat identity.** It is a separate key in localStorage (`relay.chatKey`), generated on first use. It is
  never the relay login key.
- **Link.** `<app url>#room=<phrase>&code=<code>&server=<ws url>&db=<db>`, URL-encoded. Opening it:
  - uses that server and db for the room view only. The saved Connection settings are not overwritten (my
    call);
  - joins the room;
  - shows a **focused single-column chat layout** suited to phones, with an "open full app" link.
- **Generate** fills the phrase with `room-` plus 6 random lowercase alphanumeric characters, and the code
  with 8 random alphanumeric characters.
- **New dependency:** a small QR library, such as `qrcode`.
- **Topics pane:** shared topics are labeled "shared" and shown with their shortened address. Opening one
  there shows only ciphertext, because there is no phrase.
- **Admin pane:** gains a Limits section, with an editable row per kind plus current usage.

```
Rooms ───────────────────────────────────────────
Phrase [test            ]  Code [x7Kq    ] [Generate] [Join]
Room 0x3f2a…91bc · you are 0x7d1e…   [New identity]
┌──────────────────────────────────────────┐
│ 0x9a01…  12:01  hello                    │
│ you      12:02  hi!                      │
└──────────────────────────────────────────┘
[ message…                       ] [Send]   max 4 KiB
[QR]  [Copy link]
```

### Tests

**Unit tests (client):**
- `deriveShared` vectors are pinned. Normalization: `' Test '` and `'test'` give the same address, while
  code `'A'` and code `'a'` give different addresses.
- An inner message encrypt, decrypt and verify round trip succeeds.
- A tampered `content` is rejected, and so is the same message under a different topic.

**e2e tests:**
1. Two clients that share a phrase exchange messages. The sender shown is the inner `publicKey`, and the
   stored sender is `anonymous` even from a proven connection.
2. A third client with the same phrase but a different code gets a different address and can't see the
   messages.
3. `send_shared` with a wrong `roomSig` fails with `bad room signature`.
4. A post over 4096 bytes fails with `payload too large`.
5. With `set_limits('shared', 4096, 2, 0, 3600)`, the third post in a minute fails with `shared topics are
   busy`, even across two different rooms.
6. With `maxStoredBytes` small, a post fails with `shared topics are full`.
7. Cleanup: with `retentionSecs: 1`, the messages and the empty shared topic are gone after the next cleanup.
   If the 60 s timer makes this test slow, the builder may make the interval configurable for tests.
8. A non-admin calling `set_limits` gets `admin only`.
9. A permissioned `send` still works, and still enforces 64 KiB.

**Upgrade check:** the module republishes over a database created from the current master without
`--delete-data`.

## Left to the builder

- **Normalization.** The exact rules are above, but the builder may simplify them if NFC proves awkward. If
  so, document it and keep the pinned vectors.
- **PBKDF2 iterations.** If 600000 takes more than about 2 s on a phone, lower it and record the value. The
  value is part of the derivation, so it must never change after release.
- **QR library choice, Generate wordlist and styling.**
- **The cleanup interval** and how tests speed it up.
