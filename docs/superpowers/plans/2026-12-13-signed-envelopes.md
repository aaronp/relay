# Signed Envelopes (relay-client 2.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every relay message, permissioned or shared, carries a signed binary envelope with the sender's key, a
digest, a signature, an optional content type and raw bytes. `pull` and `watch` return one verified `Message` type.
This ships as relay-client 2.0.0.

**Architecture:**
- A pure module, `client/src/envelope.ts`, builds and opens the frame.
- `client/src/shared.ts` encrypts a frame instead of JSON text.
- `client/src/index.ts` frames every signed send and opens every read, mapping to `Message`.
- The CLI, the web panes and the README move to `Message`.
- The SpacetimeDB module is unchanged.

**Tech Stack:**
- Bun, TypeScript.
- `@noble/curves` 1.9 and `@noble/hashes` 1.8 (already installed).
- WebCrypto AES-GCM.
- React and Vite (web).
- `bun test`.

**Spec:** docs/superpowers/specs/2026-12-13-signed-envelopes-design.md

## Global Constraints

**Frame**
- Layout:
  - magic `00 72 6c 79`;
  - version byte `01`;
  - header length, u16 big-endian;
  - the header as UTF-8 JSON: `{ publicKey, sentAt, contentType?, digest, signature }`;
  - then the body bytes.
- Digest:

  ```
  sha256hex( utf8("relay envelope v1\n" + topic + "\n" + sentAt + "\n" + (contentType ?? "") + "\n") ‖ body )
  ```

  `topic` is `group.topic` for permissioned topics, or the room's `0x` address.
- `signature` is the EIP-191 `personal_sign` of the text `digest`.
- `publicKey` is a lowercase `0x` address. `sentAt` is the sender's clock in integer milliseconds.
- `openEnvelope` returns `null` and never throws when any of these is true:
  - the version isn't 01;
  - the header doesn't parse or has the wrong types;
  - the digest doesn't match;
  - the signer recovered from the signature isn't `publicKey`.
- Unknown header fields are ignored.

**Messages**
- Permissioned topics: a frame whose signer isn't the server's `sender` is dropped. A payload without the magic is
  returned with `signed: false`, `publicKey = sender`, the server's digest, and `bytes` = the whole payload.
- Rooms: only framed, verified bodies are returned. Duplicates with the same `publicKey:digest` are dropped within
  each pull or watch.
- A string body defaults to `contentType: 'text/plain; charset=utf-8'`.
- A client with no signer sends raw bytes, unframed.

**Compatibility and release**
- This is a clean break. 1.x readers are not supported, and there is no `raw` send option.
- The module is unchanged and nothing is deployed. Release with `make bump-major`, which gives 2.0.0.
- A signature guarantees authorship only, not freshness or uniqueness. The README says so.

## Review Focus

1. **A legacy raw payload that happens to start with the magic.** It comes from an unproven sender and is dropped,
   because the frame fails to open. It doesn't crash a reader. Test in Task 2.
2. **An empty body or empty string.** It round-trips as zero bytes with its content type. Test in Task 1 (frame) and
   Task 2 (e2e).
3. **A body that fits but whose frame doesn't.** A 65,400-byte permissioned body is rejected with the server's
   `payload too large (… > 65536 bytes)` text, not a client error. Test in Task 2.
4. **A content type so long the header exceeds u16.** `sealEnvelope` throws `envelope header too large` before
   sending. Test in Task 1.
5. **Binary bodies in text-oriented consumers.**
   - CLI `pull` prints `base64:<…>` for non-text bodies, and prints `(unsigned)` for unsigned ones.
   - The web shows `<type>, n bytes`.

   Test in Task 3 (CLI e2e). For the web, the Task 4 manual check covers it.

---

### Task 1: The envelope frame (pure), and rooms carrying frames

**Files:**
- Create: `client/src/envelope.ts`, `client/src/envelope.test.ts`
- Modify: `client/src/shared.ts`, `client/src/shared.test.ts`, `client/src/index.ts` (exports only)

**Interfaces (produced):**
```ts
// client/src/envelope.ts
export type Opened = { publicKey: string; sentAt: number; contentType?: string; digest: string; signature: string; body: Uint8Array };
export function isFrame(bytes: Uint8Array): boolean;                       // starts with the 4 magic bytes
export function envelopeDigest(topic: string, sentAt: number, contentType: string | undefined, body: Uint8Array): string;
export function sealEnvelope(topic: string, signer: Signer, body: Uint8Array,
  opts?: { contentType?: string; sentAt?: number }): Promise<Uint8Array>; // throws 'envelope header too large'
export function openEnvelope(topic: string, frame: Uint8Array): Opened | null;
// client/src/shared.ts (replaces the v1 JSON inner; `Inner` is removed)
export function sealMessage(keys: SharedKeys, identity: Signer, body: Uint8Array,
  opts?: { contentType?: string; sentAt?: number }): Promise<{ payload: Uint8Array; roomSig: string }>;
export function openMessage(keys: SharedKeys, payload: Uint8Array): Promise<Opened | null>; // frame inside, topic = keys.address
```
`deriveShared`, `sharedPostText`, `normalizePhrase` and `normalizeCode` are unchanged. Their pinned room-address
vectors must still pass.

- [ ] **Step 1: Write the failing tests** in `client/src/envelope.test.ts`. Use the fixed signer
  `privateKeySigner('0x' + '11'.repeat(32))` and `sentAt = 1700000000000`.
  - **Round trip.** Seal and then open these bodies on topic `g.t`. Each must come back with an equal body, its
    `contentType`, a lowercase `publicKey` equal to the signer's address, and `sentAt` unchanged:
    - `'héllo 👋'` (UTF-8);
    - all 256 byte values;
    - an empty body, with `contentType: 'application/x-empty'`;
    - a body with no contentType, which comes back as `contentType` undefined.
  - **Pinned vector.** The hex of `sealEnvelope('g.t', signer, utf8('hi'), { contentType: 'text/plain; charset=utf-8',
    sentAt: 1700000000000 })` equals a literal. Run it once, paste the output, and comment it `// pinned: never change`.
    The signature is deterministic (RFC 6979).
  - **The digest matches the spec formula.** `envelopeDigest('g.t', 1, undefined, utf8('x'))` equals `sha256hex` of
    `utf8('relay envelope v1\ng.t\n1\n\n') ‖ utf8('x')`.
  - **Tampering:** `openEnvelope` returns `null` for each of these:
    - a flipped body byte;
    - the header's `contentType` changed (rebuild the frame with a helper);
    - `sentAt` changed;
    - a valid frame from topic `g.t` opened as `g.u`;
    - a signature by another key, with `publicKey` left as the original;
    - version byte `02`;
    - header bytes that aren't JSON;
    - `sentAt: "1"` (a string);
    - a header length past the end of the bytes.
  - **Extra header fields.** An unknown extra field (`"x":1`) with an otherwise valid frame still opens. Rebuild it
    with the helper. The extra field isn't digested, so the digest stays valid.
  - **Not frames.** `isFrame(utf8('hello'))` and `isFrame(utf8('{"a":1}'))` are `false`. `isFrame` of a sealed frame
    is `true`.
  - **Oversized header.** `sealEnvelope('g.t', signer, new Uint8Array(), { contentType: 'x'.repeat(70000) })` rejects
    with `envelope header too large`.
- [ ] **Step 2: Update `client/src/shared.test.ts`** to the byte API.
  - **Round trip.** `sealMessage(k, id, utf8('héllo 👋 世界'), { contentType: 'text/plain; charset=utf-8' })` then
    `openMessage` gives the same body and `publicKey`. Also round-trip a binary body.
  - **Room signature.** `roomSig` still recovers to `k.address` over `sharedPostText(k.address, sha256hex(payload))`.
  - **Tampering.** These all give `null`:
    - a flipped payload byte;
    - another room's keys;
    - a frame sealed for another topic and encrypted under this room's key.
  - Remove the tests for the JSON inner (`v: 2`, object content and so on). The envelope tests cover their equivalents.
- [ ] **Step 3: Run `bun test ./client/src/envelope.test.ts ./client/src/shared.test.ts`.** Expected: FAIL, because
  the module is missing.
- [ ] **Step 4: Implement both files.** Sign with `signer.signMessage(digest)`. Verify with `recoverAddress` from
  `./signer`. In `index.ts`, export `isFrame`, `envelopeDigest`, `sealEnvelope`, `openEnvelope` and `type Opened`,
  and stop exporting `Inner`. Don't change `Client` yet. Its room code must still compile: give it a temporary adapter
  that calls `sealMessage(keys, id, utf8(content), { contentType: 'text/plain; charset=utf-8' })` and maps `Opened` to
  the old `SharedMessage`. Task 2 replaces the adapter.
- [ ] **Step 5: Run `bun run test`.** Expected: all pass, including `browser-safe`.
- [ ] **Step 6: Commit.** `feat(client): signed envelope frame; rooms carry frames`

---

### Task 2: Client API on `Message` (2.0 surface)

**Files:**
- Modify: `client/src/index.ts`
- Modify: `client/src/text.ts`, if that's the natural home for `messageText`
- Create: `e2e/envelopes.test.ts`
- Modify: every e2e file that uses `Envelope`, `.payload`, `SharedMessage` or `.content`, so they compile against the
  new types. These are `e2e/stream.test.ts`, `reads.test.ts`, `url.test.ts`, `shared.test.ts`,
  `shared-client.test.ts` and `cli.test.ts`. Change only their reading code, not what they assert.

**Interfaces:**
- **Consumes:** Task 1.
- **Produces** (replacing `Envelope` and `SharedMessage`, which are deleted):
```ts
export type Message = {
  id: bigint; topic: string; group: string; sentAt: Date; sender: string;
  signed: boolean; publicKey: string; digest: string; signature?: string; signedAt?: Date;
  contentType?: string; bytes: Uint8Array;
};
export function messageText(m: Message): string; // displayText(UTF-8 decode, non-fatal) of m.bytes
// Client
send(addr: string, body: Uint8Array | string, opts?: { contentType?: string }): Promise<void>;
pull(addr: string, opts?: { afterId?: bigint; limit?: number }): Promise<Message[]>;
watch(addr: string, onMessage: (m: Message) => void, onError?: (err: Error) => void, opts?: WatchOptions): () => void;
stream(onMessage: (m: Message) => void, onError?: (err: Error, addr: string) => void): TopicStream;
// SharedTopic
send(body: Uint8Array | string, opts?: { contentType?: string }): Promise<void>;
pull(): Promise<Message[]>;  watch(onMessage: (m: Message) => void, onError?: (e: Error) => void): () => void;
```
- **Mapping a row to a `Message`.** `topic` is the full topic address. For permissioned topics that is the topic row's
  `address`, i.e. `group.topic`. For rooms it is the `0x` address.
  - If `isFrame(payload)`, open it with that topic:
    - if it opens and the signer equals `sender` (permissioned), or is any signer (rooms), the message is signed:
      `signed: true`, with the fields from `Opened` and `signedAt = new Date(sentAt)`;
    - otherwise drop it.
  - If the payload isn't a frame:
    - rooms drop it;
    - permissioned topics return it with `signed: false`, `publicKey: sender`, the server's `digest`, and the whole
      payload as `bytes`.
- **Dropping keeps cursors right.** Dropped rows still advance the watch cursor. `pull`'s `limit` applies after
  dropping.

- [ ] **Step 1: Write the failing e2e tests** in `e2e/envelopes.test.ts`.
  - **`signed text and binary round-trip on a permissioned topic`.** A proven user with write and read access sends
    `'hi'` and then `Uint8Array.from([0, 255, 1])` with `{ contentType: 'application/octet-stream' }`. `pull` returns
    two messages, both `signed: true`, with `publicKey === user.address`. The first has
    `messageText === 'hi'` and `contentType` `text/plain; charset=utf-8`; the second's bytes are equal to what was
    sent. `signedAt` is a `Date`.
  - **`legacy raw payload reads unsigned`.** On a topic with `write ['*']` and `read ['*']`, an unproven client
    (`connect` with no signer) sends `utf8('raw')`. A reader gets `signed: false`, `publicKey: 'anonymous'`,
    `messageText === 'raw'`.
  - **`a frame reposted by another sender is dropped`.** A seals a frame for the topic with `sealEnvelope`, and B
    (also a writer) sends those exact bytes as a raw payload, through `conn.procedures.send` directly. A reader's
    `pull` doesn't include B's copy. A's own send of the same frame bytes does appear.
  - **`raw payload starting with the magic is dropped, not fatal`** (Review Focus 1). An unproven `*` writer sends
    `00 72 6c 79 01 ff`. `pull` resolves without it.
  - **`empty body round-trips`** (Review Focus 2). `send(addr, '')` gives one message with zero-length bytes, signed.
  - **`frame overhead counts toward the limit`** (Review Focus 3). `send(addr, new Uint8Array(65400))` rejects with
    `/payload too large \(\d+ > 65536 bytes\)/`.
  - **`room bodies: binary and text`.** Two unproven clients join the same room. One sends
    `Uint8Array.from([1,2,3])` with `{ contentType: 'application/x-test' }`, and the other's `pull` returns it with
    equal bytes, that content type, and `group === ''`.
- [ ] **Step 2: Run the tests and confirm they fail.** Run `bun test --timeout 60000 ./e2e/envelopes.test.ts`
  outside the sandbox, with local SpacetimeDB (`make dev`). Expected: FAIL (type errors or missing fields).
- [ ] **Step 3: Implement it.**
  - Remove the Task 1 adapter.
  - `#watch`, `stream` and the room `watch` all map rows through the one row-to-`Message` function.
  - Room deduplication keys on `${publicKey}:${digest}`.
- [ ] **Step 4: Update the existing e2e files** to read `Message`:
  - `.payload` becomes `.bytes`;
  - room `.content` becomes `messageText(m)`;
  - `Envelope` becomes `Message`.

  Their assertions must still mean the same thing.
- [ ] **Step 5: Run everything.** `bun run test` and `bun run test:e2e` all pass. The one existing skip stays.
- [ ] **Step 6: Commit.** `feat(client)!: Message with signed envelopes on every topic (2.0 API)`

---

### Task 3: CLI on envelopes

**Files:**
- Modify: `cli/src/main.ts`, `e2e/cli.test.ts`

**Interfaces:**
- **Consumes:** Task 2's `Message`, `messageText`, `send(addr, body, {contentType})` and the room `send`.
- **Produces:**
  - `--type <content-type>`, used with `--file`, defaulting to `application/octet-stream`. `-m` always sends text.
  - `--room` accepts `--file` and `--type`.
  - Plain `pull` lines are `<server time ISO> <publicKey> <text>`, with ` (unsigned)` after `publicKey` when the
    message isn't signed. The text is `messageText` when the content type starts with `text/` or contains `json`, or
    when there is no content type and the bytes decode as valid UTF-8. Otherwise it is `base64:<bytes>`.
  - `--json` prints each message with every `Message` field: `id` as a string, `sentAt` and `signedAt` as ISO
    strings, and `bytes` as base64.

- [ ] **Step 1: Write the failing tests** in `e2e/cli.test.ts`. Update the existing ones to the new JSON fields:
  `bytes` replaces `payload`, and room lines now come from `messageText`.
  - **`--file with --type round-trips`.** Write a temp file with bytes `00 ff 10`. Run
    `send --topic cli.t --file f --type application/x-bin`. Then `pull --topic cli.t --json`. The last line has
    `contentType` `application/x-bin`, `signed: true`, and base64 `bytes` that decode to `00 ff 10`.
  - **`binary prints as base64`** (Review Focus 5). A plain `pull` of that message ends with `base64:AP8Q`.
  - **`room --file`.** `send --room 'cli bin' --file f --type application/x-bin`, then `pull --room 'cli bin' --json`
    shows the same bytes and type.
- [ ] **Step 2: Run `bun test --timeout 60000 ./e2e/cli.test.ts`.** Expected: FAIL.
- [ ] **Step 3: Implement.** Update `USAGE` to list `--type` and room `--file`.
- [ ] **Step 4: Run `bun test --timeout 60000 ./e2e/cli.test.ts` and `bun run --cwd cli build`.** Expected: pass.
- [ ] **Step 5: Commit.** `feat(cli): send files with a content type; show signers and binary bodies`

---

### Task 4: Web panes, README, and version 2.0.0

**Files:**
- Modify: `web/src/TopicPane.tsx`, `web/src/RoomsPane.tsx`, `web/src/format.ts` (if `displayPayload` changes),
  `README.md`
- Modify: `client/package.json` and `cli/package.json`, via `make bump-major`

**Interfaces:**
- **Consumes:** Task 2.
- **Produces:**
  - **Topic pane:** each message shows the shortened `publicKey`, a `signed` or `unsigned` badge, the content type
    when present, and the text. For a binary body it shows `<type>, n bytes` instead of the text. The send box sends
    text. For rooms, the existing "encrypted" display stays.
  - **Rooms pane:** text bodies as now. A non-text body shows as `<type>, n bytes`.
  - **README:**
    - A new **"Message envelope"** section covering the frame layout table, the digest formula, verification rules,
      what a signature guarantees (authorship only; deduplicate on `publicKey:digest`), and unsigned or legacy
      payloads.
    - A **"Migrating from 1.x"** list: `Envelope` becomes `Message`, `payload` becomes `bytes`, room `content` becomes
      `messageText(m)`, `send` accepts strings, and 1.x readers see frame bytes.
    - The library and room examples are updated.

- [ ] **Step 1: Update the two panes and `format.ts`.**
- [ ] **Step 2: Update the README** as above.
- [ ] **Step 3: Run `make bump-major`.** Check that both packages are at `2.0.0`.
- [ ] **Step 4: Verify.**
  - `bun run test` passes, `bun run test:e2e` passes, and `bun run --cwd web build` succeeds.
  - Manual check: run `make dev` and `make ui`, then do the following:
    - In the Topic pane, send to a topic you can write to. The message shows `signed`, your address, and
      `text/plain; charset=utf-8`.
    - In the Rooms pane, two windows exchange messages.
  - If there's no browser, say so and check through a bun script with the client instead. Stop anything you start,
    by PID.
- [ ] **Step 5: Commit.** `feat(web)!: show signers and content types; docs: message envelope; release 2.0.0`
