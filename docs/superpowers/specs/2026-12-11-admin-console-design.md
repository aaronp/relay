# Admin console — design

Part 1 of 3 (admin console → anonymous rooms → CLI for rooms). Builds on the key-auth design
(2026-12-10-key-auth-design.md).

## Why

Granting topic keys today means running `spacetime call` with the publisher's CLI login. The publisher wants a
page to see and create topics, set the permission URL or fixed key lists, and see traffic per topic, signed in
with an ordinary relay key.

## Goals

- **Admin addresses:** the publisher keeps a list of relay addresses that act as admins.
- **Admin tab:** a tab in the existing web app, visible only when the proven address is an admin. It shows the
  following.
  - The global permission URL and `cacheSecs`, editable.
  - Every topic, with message count, bytes, last message, and whether its permissions are `fixed` or `url`.
  - Per-topic read and write lists, editable. `*` means anyone. Clearing a list falls back to the URL.
  - A "New topic" action that creates the topic row (and optionally sets its lists) before anyone posts.

## Non-goals

- **Per-topic permission URLs.** One deployment-wide pattern is enough (decided).
- **Admins editing the admin list.** Only the publisher does that.
- **Traffic history or charts.** Totals plus last message only.
- **Deleting topics.**

## Anti-goals

- **Traffic must not be public.** Counters must not be readable by non-admins. The `topic` table is public, so
  they don't go on it.
- **Nothing in the browser may be able to republish or delete the database.** In particular, no SpacetimeDB
  token in the browser.

## Approaches considered

- **Chosen: extend the module, and add a tab to the existing web app.** The admin tab reuses the app's
  existing login.
- **Rejected: a separate admin app.** It would need a second build, deploy and login, for no gain.
- **Rejected: deriving traffic from the `message` table.** Rooms (part 2) delete messages after an hour, and
  the scan would be slow.
- **Rejected: counters on the public `topic` row.** It would leak traffic to everyone.
- **Rejected: the console signs in with a pasted SpacetimeDB token.** That token can delete the database.

## Design

**Module**

- **New table `admin`** (private): `{ address: string primary key }`. Addresses are stored lowercased.
- **`isAdmin(ctx)`:** true when `ctx.sender` is the publisher, or when the sender's session address is in
  `admin`. It replaces the publisher check in `set_config` and `set_topic_keys`. `set_login` stays publisher
  only. The error text becomes `admin only`.
- **`add_admin(address)` / `remove_admin(address)`:** publisher only.
  - `add_admin` validates that the address is `0x` plus 40 hex characters, and lowercases it.
  - Removing an absent address is a no-op.
- **`create_topic(address)`:** admin only.
  - It validates the address with `parseAddress`, then inserts the `topic` row with `lastMessageAt =
    createdAt`.
  - An existing topic is a no-op.
- **New table `topic_stats`** (private): `{ topicId: u64 primary key, messages: u64, bytes: u64 }`.
  - `send` upserts it in the same transaction that inserts the message.
  - A missing row reads as 0, so topics from before the upgrade start at zero.
- **Admin-only views** return an empty result or `none` for non-admins:
  - the config row
  - all `topic_keys` rows
  - all `topic_stats` rows
  - the admin list
  - `am_admin: bool`, or an equivalent the client can use to show or hide the tab

  Views in 2.12 take no parameters, so this is one view per table.
- **Upgrade path:** adding tables is an automatic migration. A republish without `--delete-data` must work on
  the database deployed on 2026-12-11.

**Client library** (`@pritzlaff/relay-client`)

- **`client.admin`:** typed wrappers over the views and reducers above, so the web app doesn't use raw
  bindings. The builder picks the exact method names.

**Web**

- **An "Admin" tab or pane**, shown when `am_admin` is true. It holds:
  - the config form
  - the topics table
  - a topic detail panel with read and write list editors and a "Use URL" button that clears both lists
  - a "New topic" form

  The layout follows the sketch below. Styling matches the existing panes.

```
Admin ─────────────────────────────────────────────
Permission URL  [https://…/{topic}/{action}]  Cache secs [60]  [Save]

Topic            Msgs   Bytes   Last        Perms
example.chat      412   38 KB   2m ago      fixed (r:3 w:2)
example.alerts     17    2 KB   1h ago      url
[+ New topic]
```

**Bootstrapping admins**

- The relay CLI connects with its own identity, not the publisher's, so it can't call publisher-only reducers.
  The publisher adds admins with
  `spacetime call -s <server> <db> add_admin '"0x…"'`, wrapped as
  `make admin-add ADDR=0x…` / `make admin-remove ADDR=0x…` (using `DEPLOY_SERVER`/`DEPLOY_DB`; local `make dev`
  uses the local server and db). There are no `relay admin` CLI commands (builder's call: YAGNI).

**Tests (e2e)**

- A non-admin calling `set_config`, `set_topic_keys` or `create_topic` gets `admin only`.
- After `add_admin`, the same proven key succeeds.
- After `remove_admin`, it fails again.
- A non-publisher calling `add_admin` gets `publisher only`.
- `create_topic` makes a topic that `listTopics` shows before any message.
- After N sends, the topic's stats show `messages = N` and the summed byte count.
- A non-admin sees empty admin views.

## Left to the builder

- **Names:** client method names and view names.
- **Web layout details.**
- **Byte count:** whether `bytes` counts payload bytes only. Default: payload length.
