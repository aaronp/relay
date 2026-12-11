# Key auth: signed proof of key + URL-resolved permissions

## Intent

The kerits / JWT / policy-SAID model is cumbersome: an OAuth issuer, JWKS caching, audiences, claim paths,
per-topic policy lists, admin subjects, an auth-off switch. Replace it with the simplest model that is still
flexible:

- **Who you are** = a secp256k1 key you can prove you hold (EVM compatible). No issuer, no tokens.
- **What you may do** = an `allow(topic, action, who)` decision with two implementations:
  - **URL**: asks a URL whose pattern the deployment fixes, e.g.
    `GET https://mychain.dev/u/aaron/relay-permissions/{topic}/{action}` → `["0xabc…", "0xdef…"]`.
    Whoever controls that URL controls access; the relay only enforces it.
  - **Fixed keys**: a key list stored on the relay for one topic and action.

## Goals

- Proof of possession via a signature, verified in the module.
- One `allow` function every check goes through, so further implementations can be added without touching
  reducers or views.
- Topics exist implicitly: a key on a topic's `write` list can send to it; the first send creates it.
- Keep what works today: one SpacetimeDB module, live subscriptions from client/CLI/web, `group.topic`
  addresses, `listTopics(group)`, pull/watch/stream with start positions.

## Non-goals (this round)

- Letting anyone but the publisher set fixed keys (e.g. a URL-granted `admin` action). Publisher only for now.
- Wallet (browser extension) signing in the web UI. The signer interface allows it; v1 ships a local key.
- Per-message signatures for after-the-fact verification.
- Migrating existing data. The schema change is incompatible; deployments republish with `--delete-data`.

## Anti-goals

- Anything that brings back an issuer, token refresh, or server-side identity config.
- A relay that can be talked into fetching arbitrary URLs: only the deployment's pattern is ever fetched.
- Fetch failures that grant access. A failed, non-200, slow or malformed fetch = denied (empty list).

## Constraints (found in the code / SDK)

- SpacetimeDB 2.12 reducers are deterministic and cannot do HTTP. **Procedures** can (`ctx.http.fetch`, with
  a `timeout`), and write via `ctx.withTx(...)`. So fetching lives in procedures; reducers and views read a
  cached copy.
- Views can't see who signed what at call time, only `ctx.sender`; reads are filtered through a `session`
  table (as today).
- Module deps: has `@noble/hashes` (keccak_256 available); add `@noble/curves` for secp256k1.

## Approaches considered

1. **Everything in the module (chosen).** Proof via a reducer, permission lists fetched by procedures into an
   `acl` table, reducers/views check the table. One deployable, live subscriptions unchanged.
2. Gateway service in front doing signatures + fetches, talking to SpacetimeDB as one trusted identity.
   Simpler module, but another service to run, and subscriptions would have to be proxied. Rejected.
3. Client fetches its own list and presents it. Untrusted unless the list is signed, which re-introduces
   issuer machinery. Rejected.

## Design

### Identity and proof

- Keys are secp256k1. A caller's identity string is its **EVM address**, lowercased `0x…` (my call: makes
  permission lists readable, matches what EVM tooling and wallets produce, and lets a wallet prove possession
  via `personal_sign` without exposing the public key format).
- Clients connect to SpacetimeDB **anonymously** (SpacetimeDB issues the connection identity), then call
  reducer `prove(signature)`.
- The signed message is EIP-191 `personal_sign` of the text
  `relay login\nidentity: <connection identity hex>`. Binding the connection identity makes a captured
  signature useless to anyone without that connection's SpacetimeDB token, which the module never sees.
  (My call: no database name in the text, because the module can't read its own name in 2.12, and the
  identity binding already covers replay.) Clients take a **fresh anonymous identity per connection**, so
  one connection's disconnect can't drop another's session. The module accepts v = 27/28 and 0/1, recovers
  the address (secp256k1 recovery + keccak_256) and upserts `session { identity, address }`.
- `session` rows are deleted on disconnect. Reconnects prove again (cheap with a local key).
- A connection that never proves has no address. It can still read and write wherever the list allows
  everyone (`"*"`, below).

### Configuration (publisher only)

`config` row, set with `set_config` by the identity that published the module (as today's `admin`):

- `permissionUrl`: pattern with `{topic}` and `{action}` placeholders. `{topic}` is the full `group.topic`
  address, URL-encoded. Actions: `read`, `write`. Empty pattern = nothing allowed.
- `cacheSecs`: how long a fetched list is trusted (default 60). This is the revocation delay.

### The `allow` interface

```ts
/** Single gate. `who` is the caller's address, or undefined for an unproven connection. */
function allowed(db, topic: string, action: 'read' | 'write', who: string | undefined): boolean
```

Both implementations produce a key list for `(topic, action)`; `allowed` is true if the list contains `"*"`
or `who`.

- **Fixed keys win**: if `topic_keys` has a row for `(topic, action)`, that list is the answer and no URL is
  fetched. Changes apply immediately (no cache).
- **Otherwise URL**: the cached `acl` row (below). Empty `permissionUrl` = empty list.

Why SpacetimeDB forces fixed keys into this round: procedure HTTP refuses loopback and private addresses
(checked with a spike against 2.12: `refusing to connect to private or special-purpose addresses`; the
server config only has `[module-http] enabled`). So local dev and e2e can't serve permission lists from this
machine; they use fixed keys instead.
Pure parts (template filling, list parsing/normalising, match) live in `policy.ts` style helpers with unit
tests.

### The `acl` cache

Table `acl { key: "<action> <topic>" (pk), keys: string[], fetchedAt: timestamp }`.

- **Fetch**: GET the filled URL with a 5s timeout. 200 + JSON array of strings → keys, lowercased; anything
  else → `[]`. Store either way (a failure is cached for `cacheSecs` too, so a broken endpoint isn't hammered).
- **Writes refresh on demand**: `send` is a procedure. If no fixed keys apply and the `write` row is missing or older than
  `cacheSecs`, fetch first (outside the transaction), then in one `withTx`: store the row, check `allowed`,
  upsert the topic, insert the message.
- Changing `permissionUrl` clears `acl`. `acl` rows for topics that never got created are dropped by the
  refresh tick.
- **Reads refresh on a timer**: a scheduled procedure every `cacheSecs` refetches the `read` list of every
  existing topic. The first send to a new topic also fetches its `read` list, so it's readable right away.
  `// ponytail: one fetch per topic per tick, serially; batch/parallelise or refresh only watched topics if
  topic counts grow.`

### Fixed keys

Table `topic_keys { key: "<action> <topic>" (pk), keys: string[] }`, private. Reducer
`set_topic_keys(topic, action, keys)`, publisher only; an empty `keys` deletes the row (falls back to URL).
Keys are lowercased on write; `"*"` allowed. Setting keys does not create the topic (first send does).

### Tables after the change

- `config` (above). `session { identity pk, address }`. `acl` (above). `topic_keys` (above).
- `topic { address pk, groupName (btree), name, createdAt, lastMessageAt }`. Public; created by the first
  send. Supports `listTopics(group)`.
- `message` unchanged except `sender` holds the address (or `"anonymous"` where `"*"` allowed it).
- Removed: `group`, `auth_mode`, topic policies/owner/expiry/delete policies, admin subjects, `sweep` of
  sessions/topics (the timer now drives the read-list refresh).

### Reducers, procedures, views

- `prove(signature)` reducer; `set_config(permissionUrl, cacheSecs)` and `set_topic_keys(topic, action, keys)`
  reducers (publisher only).
- `send(address, payload)` procedure (payload cap unchanged, 64 KiB).
- `refresh_reads` scheduled procedure.
- `my_messages` view: messages of topics where `allowed(topic, 'read', session.address)`.
- `my_session` view: the caller's session (so clients can show "proved as 0x…").
- Removed: `create_group`, `create_topic`, `delete_topic`, `set_auth_disabled`, `set_admin_subjects`.

### Client library

- `connect({ uri, db, signer? })`. `signer = { address: string; signMessage(text): Promise<hex signature> }`
  (the shape EVM wallets/viem accounts already have). With a signer, connect then `prove`; without, stay
  unproven.
- Helpers: `privateKeySigner(hexKey)`, `generatePrivateKey()` (via `@noble/curves`).
- Keep `send`, `pull`, `watch`, `stream`, `listTopics(group)`, `close`. Drop `createGroup`, `createTopic`,
  `deleteTopic`, `authDisabled`, `config/setConfig/setAuthDisabled`, OAuth + JWT helpers, the direct-token
  websocket (`ws.ts`): anonymous connections use the SDK's default socket.
- Reads of a topic you're not allowed to read return empty / stay silent (as today).

### CLI

- Key at the CLI config dir (hex private key file, 0600). `relay key new`, `relay key show` (prints the
  address to put in permission lists). `--key <file>` override.
- Drop `login`, `group create`, `topic create`, `topic delete`. Keep `topic list`, `send`, `pull [--watch]`.

### Web UI

- Generates a key on first visit into `localStorage`, shows the address, lets you paste/replace a key.
- Drop OAuth login, the admin panel, the auth-off banner, create group/topic forms; topics appear once
  something has been sent.

### Dev setup

- Delete `dev-issuer/`; no local permission server (it couldn't be reached, see above).
- `make dev` publishes as today with no `permissionUrl`. README shows granting access with
  `spacetime call -s relay-local aaronp-relay set_topic_keys example.foo write '["*"]'` (and `read`).

### Tests

- Unit: message text, signature recovery against known vectors (incl. a `personal_sign` from a standard EVM
  library), URL template encoding, list parsing (bad JSON, non-array, mixed case), `allowed` with `"*"`.
- E2E (against `make dev`, fixed keys set per test by the harness as publisher): unproven/proven/wrong-key
  send and read; `"*"`; a signature for another connection identity is rejected; removing a key cuts reads
  and writes; fixed keys override the URL.
- One opt-in URL e2e, skipped unless `RELAY_TEST_PERMISSION_URL` points at a public endpoint: send and read
  allowed via the fetched list; an unreachable URL denies.

### Housekeeping

- The uncommitted admin-subjects work (admin/, AdminPanel, e2e/admin.test.ts, config_table/set_admin_subjects
  bindings) is superseded. Park it on a branch for reference rather than delete it. The Makefile
  `make dev`/`status`/`stop` improvements in the same diff are independent and worth keeping.
- README: rewrite the auth sections around keys and the permission URL.

## Left to the builder

- Exact file split inside module/client, naming of helpers, CLI config file location.
- How the client surfaces `prove` failures (follow the existing error style: server errors shown word for word).
- Whether `refresh_reads` runs every `cacheSecs` or on a fixed short tick that skips fresh rows.
