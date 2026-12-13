# relay

Topics on [SpacetimeDB](https://spacetimedb.com) with key-based access. You identify with a secp256k1 key
(your identity is its EVM address) and each topic's read and write permissions are lists of addresses, set
by the module publisher or an admin, optionally served from a URL. Messages are opaque bytes; the client wraps
each one in a signed [envelope](#message-envelope) and returns a `Message`
(`{ id, topic, group, sentAt, sender, signed, publicKey, digest, bytes, … }`). The server sets `sentAt` and
`sender` (your address). Topics appear when something is first sent to them.

- **Try it in the browser:** [aaronp.github.io/relay](https://aaronp.github.io/relay/), the hosted reference UI
- **Use it from your app:** [`@pritzlaff/relay-client`](https://www.npmjs.com/package/@pritzlaff/relay-client), see [Library](#library)
- **Use it from a terminal:** [`@pritzlaff/relay-cli`](https://www.npmjs.com/package/@pritzlaff/relay-cli), see [CLI](#cli)

| Path | What |
|---|---|
| `module/` | SpacetimeDB module (TypeScript) |
| `client/` | `@pritzlaff/relay-client`, browser + Bun library |
| `cli/` | `relay` CLI |
| `web/` | reference web UI (Vite + React), [hosted on GitHub Pages](https://aaronp.github.io/relay/) |
| `e2e/` | end-to-end tests against a local SpacetimeDB |

## Keys

Your identity is a secp256k1 key. The address is the lowercased `0x` EVM address. On connect the client
signs this text (EIP-191 `personal_sign`) and calls `prove`, so the module knows which address the connection
owns:

```
relay login
host: <host[:port] the client dialled, lowercased, e.g. maincloud.spacetimedb.com or 127.0.0.1:3025>
db: <database name the client connected to>
identity: <connection identity hex>
```

`host` and `db` come from the client's own settings, not from the server, so a signature only works on the relay
you meant to connect to. That makes it safe to use one key with several servers: a hostile server can't replay
your login on another relay. The module checks the text against its own `host` and `db`, which the publisher sets
once per deployment with `set_login` (`make dev` and `make deploy` do it). Until it is set, `prove` fails with
`login not configured`. Without a key the connection is unproven and only matches lists that contain `"*"`.

```sh
relay key new          # writes ~/.config/relay/key (mode 0600); --force replaces it
relay key show         # prints your address
```

The CLI reads `--key <file>` or `RELAY_KEY_FILE` (default `~/.config/relay/key`). The web UI generates a key
in `localStorage` on first load, shows the address, and has **Replace key**.

## Permissions

Actions are `read` and `write`. Each `(topic, action)` has a list of addresses. Topics are addressed
`group.topic` (names `^[a-z0-9][a-z0-9_-]{0,63}$`, max payload 64 KiB). Only the identity that published the
module, or an admin (see "Admins"), can change permissions.

```sh
# fixed keys for one topic and action; "*" means anyone, including unproven connections
spacetime call -s relay-local aaronp-relay set_topic_keys example.foo write '["0xabc…"]'
spacetime call -s relay-local aaronp-relay set_topic_keys example.foo read '["*"]'
```

- Addresses compare lowercased. An empty list deletes the row. Fixed keys apply immediately.
- **Permission URL:** set a template with `set_config`, e.g.
  `spacetime call -s relay-local aaronp-relay set_config '"https://example.com/{topic}/{action}"' 60`.
  `{topic}` is the full `group.topic` (URL-encoded), `{action}` is `read` or `write`. The URL must answer
  200 with a JSON array of address strings, e.g. `["0xabc…","*"]`.
- Fixed keys for a `(topic, action)` override the URL.
- The last argument, `cacheSecs`, is required (start with 60). It is how long a URL answer is cached. It is the delay before a
  revocation takes effect. Read lists are re-fetched by a 15 s timer, so a read revocation takes at least 15 s
  even when `cacheSecs` is lower. Changing the URL clears the cache.
- Fetches time out after 5 s. A timeout, non-200 status, or anything but a JSON array of strings counts as an
  empty list, so access is denied (and that answer is cached too).

Module API: reducers `prove({ address, signature })` (the client calls it for you), publisher-only
`set_login(host, db)`, `add_admin(address)` and `remove_admin(address)`, admin-only `set_config(permissionUrl, cacheSecs)`,
`set_topic_keys(topic, action, keys)` and `create_topic(address)`, and the `send` procedure. Admins also get the
views `am_admin`, `admin_config`, `admin_topic_keys` and `admin_topic_stats`; `client.admin` wraps them all.

## Admins

The publisher is always an admin. It can name more admins by address; an admin proves its key as usual and can then
change the config and topic keys, create topics and see per-topic message counts, which the web Admin pane does
for you. Only the publisher adds or removes admins:

```sh
make ensure-admin             # key in .env.live (made once), made admin, address printed; paste RELAY_ADMIN_KEY into the UI
make admin-add ADDR=0x…      # on DEPLOY_SERVER/DEPLOY_DB; add LOCAL=1 for SERVER/DB
make admin-remove ADDR=0x…
make admin-list
```

Removal applies to open connections immediately.

## Shared topics

A shared topic is an anonymous room: anyone who knows its phrase (and optional code) can read and post, and
nobody else can. The client stretches `phrase` + `code` (PBKDF2, 600k iterations) into a room key, whose EVM
address is the topic address, and an AES key. Each post is encrypted and signed by your chat identity inside,
and signed by the room key outside; the relay checks only the outer signature, stores the post with sender
`anonymous` and never sees the plaintext. Shared topics ignore permissions and the permission URL.

```ts
import { connect, generatePrivateKey, messageText, privateKeySigner } from '@pritzlaff/relay-client';

const client = await connect({ uri, db });                    // unproven: the room needs no relay login
const room = await client.shared('demo room', { code: 'c0de', identity: privateKeySigner(generatePrivateKey()) });
await room.send('hi');                                         // or bytes + { contentType }; rejects with the server's text (busy, full, too large)
const stop = room.watch(m => console.log(m.publicKey, messageText(m))); // history, then live; verified and deduped
console.log(await room.pull());                                // [] for an empty or unknown room
```

Limits apply per kind of topic, and the budget is shared by every topic of that kind. `0` means unlimited
(for retention: keep forever). Read them with `client.limits()`; admins change them with
`client.admin.setLimits(kind, limits)` (or the `set_limits` reducer) and see current use with `client.admin.usage()`.

| kind | maxPayload | perMinute | maxStoredBytes | retentionSecs |
|---|---|---|---|---|
| permissioned | 65536 | 0 | 0 | 0 |
| shared | 4096 | 60 | 5242880 (5 MiB) | 3600 |

Expired messages, and shared topics left empty, are removed every 10 s.

## Message envelope

With a signer, `client.send` and `room.send` wrap the body in a signed frame, so a reader can check who wrote a
message without trusting the server. Rooms encrypt the frame; permissioned topics store it as the payload.

| offset | size | field |
|---|---|---|
| 0 | 4 | magic `00 72 6c 79` (`"\0rly"`) |
| 4 | 1 | version `01` |
| 5 | 2 | header length `H`, unsigned big-endian |
| 7 | `H` | header: UTF-8 JSON `{ "publicKey", "sentAt", "contentType"?, "digest", "signature" }` |
| 7+`H` | rest | body: the raw bytes |

- `publicKey` is the sender's lowercase `0x` address. `sentAt` is the sender's clock in integer milliseconds and
  must be a safe integer (`Number.isSafeInteger`). `contentType` is optional (absent means unknown, treated as
  `application/octet-stream`); when present it must be non-empty with no control characters (U+0000 to U+001F,
  U+007F) or lone surrogates. `digest` is lowercase hex; `signature` is the EIP-191 `personal_sign` of the text
  `relay envelope v1\ndigest: <digest>`. Duplicate header keys: the last one wins (as `JSON.parse` does).
- The digest binds the frame to one topic (`group.topic`, or the room's `0x` address), so it can't be replayed
  onto another. It is bound to the topic name, not to a relay; room (`0x…`) and `group.topic` addresses never
  overlap:

  ```
  digest = sha256hex( utf8("relay envelope v1\n" + topic + "\n" + sentAt + "\n" + (contentType ?? "") + "\n") ‖ body )
  ```

**Verification** (`openEnvelope(topic, frame)`, which never throws) drops the frame when the version isn't `01`,
the header doesn't parse or a field has the wrong type, the digest doesn't match, or the recovered signer isn't
`publicKey`. Unknown header fields are ignored (and are not signed). On a permissioned topic a frame whose signer
isn't the server's recorded `sender` is dropped too, since it may be another sender's message reposted. In rooms,
only verified frames are returned.

**Unsigned and legacy payloads.** A permissioned payload that doesn't start with the magic (written before 2.0,
or by an unproven sender) is returned with `signed: false`, `publicKey` set to the server's `sender`, and the
whole payload as `bytes`.

**What a signature guarantees: authorship only.** It shows who wrote the message and that it wasn't altered or
moved to another topic. It does not show freshness or uniqueness: a server, or the same writer, can store a valid
frame twice, and both copies show as signed. Apps that care should deduplicate on `publicKey:digest`. Rooms
already drop duplicates within each `pull` or `watch`.

### Migrating from 1.x

- `Envelope` and `SharedMessage` are now one type, `Message`.
- `payload` is now `bytes`; a room's `content` is now `messageText(m)`.
- `send` accepts a string or bytes, plus `{ contentType }`.
- Every 2.0 post is framed, so 1.x readers see the frame bytes; upgrade readers first. Room posts in the 1.x
  format are dropped as unreadable.
- The server is unchanged: no redeploy is needed.

## Run locally

```sh
bun install
spacetime server add --url http://127.0.0.1:3025 relay-local --no-fingerprint   # once
make dev        # starts SpacetimeDB on 127.0.0.1:3025 in the background (data + logs in .spacetime-data/), publishes,
                # and runs set_login '"127.0.0.1:3025"' '"aaronp-relay"'
make status     # what is running; make stop stops it all

export RELAY_SERVER=ws://127.0.0.1:3025 RELAY_DB=aaronp-relay
alias relay='bun cli/src/main.ts'

relay key new
relay key show        # use this address below
spacetime call -s relay-local aaronp-relay set_topic_keys example.foo write '["<your address>"]'
spacetime call -s relay-local aaronp-relay set_topic_keys example.foo read '["<your address>"]'
relay send --topic example.foo -m "hello world"
relay topic list [--group example]
relay pull --topic example.foo
relay pull --topic example.foo --watch

# shared rooms: no grants needed; unproven connection, signed with ~/.config/relay/chat-key (created on first use)
relay room show --room "demo room" --code c0de      # the room's topic address
relay send --room "demo room" --code c0de -m "hi"
relay pull --room "demo room" --code c0de --watch   # <time> <sender chat address> <text>
```

The phrase and code are on the command line, so they end up in your shell history.

SpacetimeDB refuses procedure HTTP to localhost and private addresses, so a local database can't use a
permission URL that points at your machine. Use fixed keys (as above) for local development.

## Web UI

A three-pane reference UI for developers: connection and key on the left, topics in the middle, and the
selected topic's messages, send box and live stream on the right. Server errors are shown word for word.

```sh
make dev
make ui      # then open http://127.0.0.1:5173
```

- On first load it generates a key in `localStorage` and shows the address. **Replace key** swaps it.
  Grant that address read/write with `set_topic_keys` as above.
- Topics appear once something has been sent to them. To send the first message, type its address under
  the topic list and click **Open**.
- SpacetimeDB URL and database changes apply when you click **Reconnect**.

### Hosted on GitHub Pages

CI's `pages` job publishes the UI to https://aaronp.github.io/relay/ after every passing push to `master`.
There it connects to `wss://maincloud.spacetimedb.com` and the `aaronp-relay` database by default.

Docs (install, CLI, library) are at https://aaronp.github.io/relay/docs/.

One-time setup: in the repo, go to **Settings → Pages → Source** and choose **GitHub Actions**.

**Security caveat:** every `aaronp.github.io/*` site shares that origin, so they also share its `localStorage`,
which holds the generated key. That's fine for a test page. For anything real, use a custom domain.

## Tests

```sh
bun run test        # unit tests (+ client build and a browser-safety check)
bun run test:e2e    # needs `make dev` running
```

## Deploy to maincloud

```sh
make deploy                       # = spacetime publish -s maincloud aaronp-relay --module-path module -y
                                  #   + spacetime call … set_login '"maincloud.spacetimedb.com"' '"aaronp-relay"'
spacetime call -s maincloud aaronp-relay set_topic_keys <group.topic> read '["*"]'   # and/or set_config
```

**Breaking change:** the key-auth schema replaces the old one and there is no migration. Republish an existing
deployment with `--delete-data`:
`spacetime publish -s maincloud aaronp-relay --module-path module -y --delete-data`, then run `set_login` as
`make deploy` does (or just run `make deploy` afterwards).

Maincloud database names are shared by everyone, so the default is `aaronp-relay` (`relay` belongs to someone
else). Later deploys keep the data and permissions; a schema change that would delete data is refused instead
of applied. To deploy somewhere else, use `make deploy DEPLOY_SERVER=… DEPLOY_DB=… DEPLOY_HOST=…`, where
`DEPLOY_HOST` is the host[:port] clients dial (it goes into the login text, see [Keys](#keys)).

To undeploy, run `make undeploy`. It runs `spacetime delete -s maincloud aaronp-relay`, which deletes the database
and all of its data, and asks you to confirm first. If CI deploys still run on `master`, the next one creates
the database again, empty. To stop that, disable the workflow or remove the `SPACETIME_TOKEN` secret.

### CI

`.github/workflows/ci.yml` runs on every push and pull request. It runs the unit tests and builds the web UI, then
starts a local SpacetimeDB and runs the e2e tests. If everything passes on a push to `master`, it runs
`make deploy` against maincloud. CI doesn't publish to npm; see [Release to npm](#release-to-npm).

Before the first CI deploy, set up the GitHub repo:
- **Secret `SPACETIME_TOKEN`:** just the SpacetimeDB login token. Set it with
  `make -s show-token | gh secret set SPACETIME_TOKEN`.
  Use the identity that first published the database, because only it can change permissions.
- **Variable `SPACETIME_DB`** (optional): the database name. The default is `aaronp-relay`.

## Release to npm

Releases run from your machine. The client and CLI share a version. Log in to npm once (`npm login`, as an account that can publish to
`@pritzlaff`); `bun publish` uses that login from `~/.npmrc`.

```sh
make bump-patch      # or bump-minor, bump-major
git commit -am "release x.y.z"
make publish         # skips any version that's already on npm, then tags HEAD vx.y.z
git push origin vx.y.z
```

Commit before publishing (`make publish` refuses a dirty tree), because `relay --version` reports the commit the
build came from and the tag goes on that commit. If the client's
schema changed, `make deploy` first (or let CI deploy it), so a release never gets ahead of the live module.

When iterating on an app alongside this repo, skip the release with `bun link` (run `bun run build` in `client/`
after each change, because Vite loads `dist`).

## CLI

The CLI runs on [Bun](https://bun.sh). `relay --version` prints the version and the git SHA it was built from. At
a terminal, the CLI also checks npm at most once a day and says when a newer version is out
(`RELAY_NO_UPDATE_CHECK=1` turns this off).

```sh
curl -fsSL https://aaronp.github.io/relay/install.sh | bash   # installs Bun if needed, then the CLI
# or, if you already have Bun:
bun install -g @pritzlaff/relay-cli
relay --version

# Point it at a server, and make a key (then ask the publisher or an admin to grant its address, see "Permissions").
export RELAY_SERVER=ws://127.0.0.1:3025 RELAY_DB=aaronp-relay
relay key new
relay key show

relay topic list [--group demo] [--json]
relay send --topic demo.news -m "hello"
relay send --topic demo.news --file photo.png --type image/png  # raw bytes; --type defaults to application/octet-stream
relay pull --topic demo.news            # read what's there, then exit
relay pull --topic demo.news --watch    # keep streaming new messages (Ctrl-C to stop)
relay pull --topic demo.news --after 42 # only messages after id 42 (--json shows ids); also works with --watch
```

`-m` sends text (`text/plain; charset=utf-8`); `--file` sends the file's bytes typed by `--type` (default
`application/octet-stream`), and `--type` without `--file` is an error. Rooms take `--file` too. Without a login key
(unsigned) a topic send is the raw bytes, so `--type` is dropped.

`pull` prints `<time> <publicKey> [(unsigned)] <text | base64:…>`: text when the content type (case-insensitive)
is `text/*` or contains `json`, or, when there is no type, when the bytes are valid UTF-8; otherwise `base64:`.
`--json` prints every field, with the bytes as base64.

Options: `--key <file>` / `RELAY_KEY_FILE` (default `~/.config/relay/key`), `--server`, `--db`. Without the
default key file the CLI says so on stderr and connects unproven, which works only where a permission list
contains `"*"`. A missing `--key` / `RELAY_KEY_FILE` file is an error.

## Library

```sh
bun add @pritzlaff/relay-client        # or: npm install @pritzlaff/relay-client
```

To try the script below, run a local server from a checkout of this repo (`make dev`), then grant your key
access (see [Permissions](#permissions)). The script prints its address; run it once, then grant that address:

```sh
spacetime call -s relay-local aaronp-relay set_topic_keys demo.news write '["<address>"]'
spacetime call -s relay-local aaronp-relay set_topic_keys demo.news read '["<address>"]'
```

Save this as `relay-demo.ts` and run `bun relay-demo.ts`.

```ts
import { connect, generatePrivateKey, messageText, privateKeySigner } from '@pritzlaff/relay-client';

// Persist your key somewhere safe in a real app. `signer` is optional: omit it to connect unproven.
const signer = privateKeySigner(process.env.RELAY_KEY ?? generatePrivateKey());
console.log('address:', signer.address);

const client = await connect({ uri: 'ws://127.0.0.1:3025', db: 'aaronp-relay', signer });

// Stream: existing messages first, then each new one as it arrives. Topics are `group.topic`.
let seen = 0;
const allSeen = new Promise<void>(resolve => {
  const stop = client.watch(
    'demo.news',
    msg => {
      console.log(`stream: ${msg.publicKey} ${messageText(msg)}`);
      if (++seen === 3) { stop(); resolve(); }
    },
    err => console.error('watch failed:', err.message),
  );
});

// Send. A body is a string or bytes, up to 64 KiB including the envelope; pass { contentType } for bytes.
// The topic appears when the first message arrives.
await client.send('demo.news', 'first');
await client.send('demo.news', 'second');
await client.send('demo.news', 'third');

console.log(await client.listTopics('demo'));

// Pull: a one-off read, oldest first.
const page = await client.pull('demo.news', { limit: 2 });
console.log('pull:', page.map(msg => messageText(msg)));

// Pull the next page by passing the last id you saw.
const rest = await client.pull('demo.news', { afterId: page.at(-1)!.id });
console.log('next:', rest.map(msg => messageText(msg)));

await allSeen;
client.close();
```

`signer` is any `{ address, signMessage(text) }` (the shape of an EVM wallet account), so a wallet can sign
instead of a raw key. `client.closed` resolves with `'closed'` when the connection ends.

### Following several topics

`client.stream()` follows a set of topics you can change at any time, over the client's one connection. Each
message says which topic it came from (`msg.group`, `msg.topic`).

```ts
const stream = client.stream(
  msg => console.log(`${msg.group}.${msg.topic}: ${messageText(msg)}`),
  (err, addr) => console.error(addr, err.message),  // the topic has left the set
);

stream.add('demo.news');                     // from the beginning
stream.add('demo.alerts', { from: 'now' });  // new messages only
stream.add('demo.chat', { from: lastId });   // resume after a msg.id you saved
stream.remove('demo.alerts');
console.log(stream.topics);                  // ['demo.news', 'demo.chat']
stream.close();
```

- Existing messages arrive in id order, then new ones as they're sent. Ids are shared across topics and always
  increase.
- Removing a topic and adding it again starts from whatever `from` you pass, so the default replays its history.
- `onError` fires for an unknown topic or a failed subscription; the topic leaves the set. A topic you can't
  read is not an error: it just delivers nothing.
- The client doesn't reconnect. If the connection is lost, `client.closed` resolves and the stream stops;
  connect again and re-add topics with `from` set to the last id you saw to resume without gaps or repeats.
- `client.watch(addr, onMessage, onError, { from })` is the single-topic version, with the same behaviour.

In a TypeScript project, use `"moduleResolution": "bundler"` and leave `noUncheckedIndexedAccess` off, because the
package's types are its TypeScript source. Vite 5's default build target rejects top-level `await`, so in a Vite
app call `connect()` inside a function or set `build.target` to `esnext`.

## Known issues

1. **Permission changes lag.** URL answers are cached for `cacheSecs`, so a revoked address keeps access until the
   cache expires (for reads, at least the 15 s refresh tick). Fixed keys apply immediately.
2. Reads go through one `my_messages` view that recomputes on change (SpacetimeDB 2.12 TypeScript views
   take no parameters), and `pull` paging happens on the client. Fine for chat-sized topics.
3. `from: 'now'` downloads the topic's history to find its end, then discards it. A numeric `from` filters on
   the server, so prefer it when you have a saved id.
