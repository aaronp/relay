# Signed envelopes: design

## Intent

Every relay message, on both permissioned topics and shared rooms, should carry a rich, verifiable envelope:
- the sender's public key;
- a digest of the message;
- the sender's signature over that digest;
- the raw bytes, which can be any data including text;
- an optional content type.

A reader can then check who wrote a message without trusting the server, and apps such as the chat can send binary
or structured data, not only text.

The first consumer is the chat (`chat/`), which will send its engine events as `application/json` bytes over rooms.
We expect to iterate on relay and chat together, so this design keeps the format small and versioned.

## Goals

- One envelope format, defined in `@pritzlaff/relay-client`, used by both kinds of topic.
- One message type returned by `pull` and `watch` everywhere, carrying the verified signer, digest, signature,
  content type and bytes.
- Rooms carry any bytes. The text-only `content` field is replaced.
- No server schema change. The module, maincloud and the stored data stay as they are.
- Old payloads on permissioned topics, which have no envelope, still read. They are marked unsigned.

## Non-goals

- **Server enforcement.** The server does not parse envelopes and does not reject unsigned permissioned posts.
  (That was approach B. It can come later.)
- Encryption on permissioned topics.
- Compatibility with room messages in the v1 inner format. Rooms keep messages for an hour, so after the upgrade old
  room posts are simply dropped as unreadable.
- Streaming or chunking large bodies. The size limits stay as they are: 64 KiB permissioned, 4 KiB shared, both
  including the envelope.

## Anti-goals

The change has failed, even if it works, if any of these happen:
- A message is reported as signed by a key that didn't sign it, or an envelope from one topic verifies on another.
- On a permissioned topic, a message whose signer isn't the server's recorded sender is shown as that sender.
- Reading an old permissioned topic breaks.
- The phrase or code (rooms) reaches the server. That stays as today.

## Approaches

- **A. The client builds the envelope and carries it inside the payload. Chosen.**
  - One binary frame, signed by the sender's key: the login key on permissioned topics, the chat key in rooms.
  - On permissioned topics the frame is the payload. In rooms it is encrypted with the room key.
  - No server change.
  - Cost: the server can't enforce it, so unsigned posts are still possible and are marked as such.
- **B. A server-aware envelope.** New `content_type` and `signature` columns, and `send` verifies them. Rejected for
  now because:
  - it needs a new message table or a data wipe on maincloud;
  - it does nothing for rooms, whose contents the server can't see.
- **C. Like A, but the frame is JSON with a base64 body.** Rejected because base64 adds a third to the size, which
  costs most in rooms, where there are only about 3.7 KB of usable space.

## The frame

```
offset  size  field
0       4     magic  00 72 6c 79   ("\0rly")
4       1     version  01
5       2     header length H, unsigned big-endian
7       H     header: UTF-8 JSON  { "publicKey", "sentAt", "contentType"?, "digest", "signature" }
7+H     …     body: the raw bytes
```

- **The magic** starts with a NUL byte, so ordinary text and JSON payloads, which never start with NUL, are never
  mistaken for a frame. Anything that doesn't start with the magic is a legacy payload.
- **Header fields:**
  - `publicKey`: the sender's lowercase `0x` address.
  - `sentAt`: the sender's clock, as integer milliseconds.
  - `contentType`: optional. Absent means unknown (`application/octet-stream`).
    When present it must be non-empty and contain no control characters (U+0000–U+001F, U+007F) and no lone surrogates: the digest
    separates fields with `\n`, so a newline in it would let the body/type boundary move under a valid signature.
  - `sentAt` must be a safe integer (`Number.isSafeInteger`), so it always prints as plain decimal.
  - `digest`: lowercase hex.
  - `signature`: the EIP-191 `personal_sign` of the text `relay envelope v1\ndigest: <digest>`, labelled like the login
    and room texts so a wallet user can recognise what they are signing.
  - Duplicate header keys: the last one wins (as `JSON.parse` does); verifiers in other languages must do the same.
- **Digest:**

  ```
  digest = sha256hex( utf8("relay envelope v1\n" + topic + "\n" + sentAt + "\n" + (contentType ?? "") + "\n") ‖ body )
  ```

  `topic` is the topic address: `group.topic` for permissioned topics, or the room's `0x` address for rooms. This binds
  the envelope to one topic, so it can't be replayed onto another.

### Verification (`openEnvelope(topic, frame) → Opened | null`)

- **Returns null (drop) when any of these hold:**
  - the bytes start with the magic but the version isn't 01;
  - the header doesn't parse, or a field has the wrong type (`publicKey`, `digest` and `signature` must be strings,
    `sentAt` a finite integer, `contentType` a string if present);
  - the digest doesn't match the recomputed one;
  - the recovered signer isn't `publicKey`.
- Otherwise it returns `{ publicKey: recovered, sentAt, contentType, digest, signature, body }`.
- It never throws.
- **Binding is by topic name, not by relay**: a frame verifies on the same `group.topic` (or room address) on any
  relay. Room addresses (`0x…`, no dot) and `group.topic` names never overlap.
- **Unknown header fields are ignored** *(my call)*, so later optional fields can be added within version 01 and older
  2.x clients keep reading. Such fields are not covered by the digest, so anything that must be signed needs a new
  version.

## The message type

`pull`, `watch` and `stream` on permissioned topics return `Message`, and so do a room's `pull` and `watch`:

```ts
export type Message = {
  id: bigint;
  topic: string;              // the topic address
  group: string;              // '' for rooms
  sentAt: Date;               // the server's receive time
  signedAt?: Date;            // the sender's signed clock, when signed (my call: kept, not thrown away)
  sender: string;             // the server's recorded sender ('anonymous' in rooms)
  signed: boolean;            // true when the bytes came in a verified envelope
  publicKey: string;          // the verified signer; for unsigned messages, = sender
  digest: string;             // the envelope digest; for unsigned messages, the server's digest
  signature?: string;         // only when signed
  contentType?: string;       // from the envelope, when given
  bytes: Uint8Array;          // the body (signed) or the whole payload (unsigned)
};
export function messageText(m: Message): string;  // UTF-8 decode of bytes, for display (displayText applies)
```

- This replaces `Envelope` and `SharedMessage`, which is a breaking change, so this ships as **2.0.0**.
- **Clean break** (decided): 1.x readers are not supported. Once 2.0 ships, every client with a key frames its
  posts, and a 1.x reader sees the frame bytes. There is no `raw` send option.
- **Permissioned topics.** A framed payload whose signer isn't the server's `sender` is dropped, because it may be
  another sender's message reposted. A payload that doesn't start with the magic is returned with `signed: false`,
  which covers legacy and unproven senders.
- **Rooms:**
  - Only framed, verified bodies are returned. Unsigned or unreadable posts are dropped, as today.
  - Duplicates (same `publicKey` and `digest`) are dropped within each `pull` or `watch`, as today.

### What a signature guarantees *(my call)*

**Authorship only.** It shows who wrote a message and that it wasn't altered or moved to another topic. It does not
show freshness or uniqueness:
- On permissioned topics, a server, or the same writer, can store a valid frame twice. Both copies show as signed.
- Apps that care should key on `(publicKey, digest)`. The chat engine already ignores repeated event IDs.
- Rooms keep their per-pull and per-watch duplicate drop.

The README says this plainly.

## Sending

- `client.send(addr, body: Uint8Array | string, opts?: { contentType?: string })`
  - On a client with a signer, it wraps the body in a signed frame. A string body is UTF-8 encoded, and its
    `contentType` defaults to `text/plain; charset=utf-8`.
  - On a client without a signer, it sends the raw bytes unframed and unsigned.
- `room.send(body: Uint8Array | string, opts?: { contentType?: string })` always signs with the room identity. The
  frame is what gets encrypted. The outer room signature and the server's checks are unchanged.
- The size limits count the whole payload, so the frame header uses about 300 bytes of each post. The server's
  `payload too large` text reports the real total.

## Consumers in this repo

- **CLI:**
  - `send -m <text>` sends `text/plain; charset=utf-8`.
  - `send --file` sends the file's bytes, with `--type <content-type>` defaulting to `application/octet-stream`.
  - `--room` accepts `--file` too.
  - `pull` prints `<time> <publicKey> <text>` for `text/*` and JSON bodies, and `base64:<…>` otherwise, marking
    unsigned messages with `(unsigned)`.
  - `--json` prints every `Message` field, with `bytes` as base64.
- **Web:**
  - The Topic pane shows each message's signer, a signed/unsigned badge, the content type and the text (or the size,
    for binary).
  - The Rooms pane shows text bodies, and binary ones as "<type>, n bytes".
  - The send boxes send text.
- **README:** a "Message envelope" section covering the frame, the digest and verification, plus the 2.0 migration
  notes.
- **The chat** (`chat/`) updates its transport separately against 2.0. Its payloads stay opaque bytes, sent as
  `application/json`, and the transport passes `publicKey` up as the sender. The chat's own design records this.

## Testing

- **Unit, in `client/src/envelope.test.ts`:**
  - round trip for text, emoji, binary (all 256 byte values) and an empty body;
  - a pinned frame vector, fixed key and `sentAt`, kept forever;
  - tampering returns null for: a flipped body byte, a changed content type, a changed `sentAt`, a signature from
    another key, a different topic, version 02, a bad header JSON, and wrong field types;
  - legacy detection: `"hello"` and `{"a":1}` are not frames.
- **E2E:**
  - permissioned topics:
    - a signed text message and a binary message round-trip with `signed: true`;
    - a legacy raw payload sent by an unproven sender to a `*` topic reads with `signed: false`;
    - a frame from A reposted by B is dropped;
  - rooms: a binary body and a text body round-trip; an oversize body gets `payload too large`;
  - CLI: `--file` with `--type` round-trips; `--json` shows `contentType` and `signed`.
- The existing suites are updated to the new type.

## Release

- Bump to **2.0.0** with `make bump-major`.
- No `make deploy` is needed, because the module is unchanged.
- The README spells out the migration: `Envelope` becomes `Message`, `payload` becomes `bytes`, and room `content`
  becomes `messageText(m)`.

## Left to the builder

- Internal file layout. `client/src/envelope.ts` is suggested.
- The exact CLI and web display markup.
- Whether `messageText` is a function or a getter. A plain function keeps `Message` a plain object, which is
  preferred.
