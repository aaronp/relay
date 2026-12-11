# Admin Console Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let publisher-appointed admin relay addresses manage permissions, create topics and see per-topic
traffic from an Admin pane in the web app.

**Architecture:**
- **Module:** gains a private `admin` table and an `isAdmin` gate that replaces the publisher check on
  `set_config` and `set_topic_keys`. It also gains a `create_topic` reducer, a private `topic_stats` table
  that `send` bumps, and admin-only views.
- **Client:** exposes these as `client.admin`.
- **Web app:** shows an Admin pane when `client.admin.isAdmin()` is true.

**Tech Stack:** SpacetimeDB 2.12 TS module, `@pritzlaff/relay-client`, React (Vite) web, bun test.

**Spec:** docs/superpowers/specs/2026-12-11-admin-console-design.md (builds on
docs/superpowers/specs/2026-12-10-key-auth-design.md)

## Global Constraints

**Admin model**
- Admin = the publisher identity, OR a connection whose proven session address is in the `admin` table.
- `add_admin`, `remove_admin` and `set_login` are publisher only. Error: `publisher only`.
- `set_config`, `set_topic_keys` and `create_topic` are admin only. Error: `admin only`. This replaces
  `publisher only` on the first two.
- Admin addresses must match `^0x[0-9a-f]{40}$` after trim and lowercase. Otherwise the error is
  `invalid address "<input>"`.

**Privacy**
- Traffic counters live in a private `topic_stats` table, never on the public `topic` table.
- A non-admin sees nothing from the admin views: an empty array, or `none`.
- No SpacetimeDB token is ever used in or stored by the browser.

**Migration**
- Only add tables, reducers and views. Existing tables keep their columns, so a republish without
  `--delete-data` succeeds on a database published from commit 49aef80.

**Counting and the client API**
- `bytes` counts payload length only. A send that is refused changes no counters.
- `client.admin` methods reject with the server's error text, the same way `Client.send` does.

## Review Focus

1. **Mixed-case admin address.** `add_admin` given an uppercase (checksummed) address must still match the
   lowercased session address. Test in Task 1.
2. **Garbage admin address.** `bob` or `0x123` is rejected with `invalid address "…"`, not stored. Test in
   Task 1.
3. **Unproven connection calling admin reducers.** It gets `admin only`. It must not crash on a missing
   session. Test in Task 1.
4. **Refused send.** It must not bump `topic_stats`. Test in Task 1.
5. **Admin removed while connected.** The same open connection's `isAdmin()` turns false and its views go
   empty. Test in Task 1.

---

### Task 1: Module admin model, stats, admin views, client.admin, Makefile, README

**Files:**
- Modify: `module/src/index.ts`
- Regenerate: `client/src/bindings/`. Run
  `spacetime generate --lang typescript --out-dir client/src/bindings --module-path module`, then delete any
  stale binding files it no longer writes.
- Modify: `client/src/index.ts`
- Modify: `e2e/harness.ts`
- Create: `e2e/admin.test.ts`
- Modify: `Makefile`, `README.md`

**Interfaces:**
- **Module tables:**
  - `admin { address: string primaryKey }` (private)
  - `topic_stats { topicId: u64 primaryKey, messages: u64, bytes: u64 }` (private)
- **Module reducers:**
  - `add_admin(address: string)`
  - `remove_admin(address: string)`
  - `create_topic(address: string)`
- **Module views:** all public. Each returns empty or `none` unless the caller is an admin.
  - `am_admin`: `t.option(admin.rowType)`. It returns the caller's `admin` row. For the publisher it returns
    `{ address: 'publisher' }`.
  - `admin_config`: `t.option(config.rowType)`
  - `admin_topic_keys`: `t.array(topicKeys.rowType)`
  - `admin_topic_stats`: `t.array(topicStats.rowType)`
- **Client (produced for Task 2):**
  ```ts
  export type AdminTopic = TopicInfo & { messages: number; bytes: number; read?: string[]; write?: string[] };
  // read/write: the fixed list, or undefined when that action falls back to the URL
  class Admin {
    isAdmin(): Promise<boolean>;
    config(): Promise<{ permissionUrl: string; cacheSecs: number }>; // rejects 'admin only' when the view is empty
    setConfig(permissionUrl: string, cacheSecs: number): Promise<void>;
    topics(): Promise<AdminTopic[]>; // admins: every topic (all groups) sorted by address, stats default 0; non-admins: []
    setTopicKeys(topic: string, action: 'read' | 'write', keys: string[]): Promise<void>; // [] = use the URL
    createTopic(address: string): Promise<void>;
  }
  // on Client:
  readonly admin: Admin;
  ```
  `AdminTopic` is exported from the package index. Use the existing `#snapshot` and `#call` patterns: subscribe,
  read the cache, unsubscribe. `topics()` subscribes to `SELECT * FROM topic` plus the two admin views.
- **Harness:** `env.addAdmin(address: string)` and `env.removeAdmin(address: string)` call the reducer as the
  publisher.

- [ ] **Step 1: Write the failing e2e tests** in `e2e/admin.test.ts`. Use the same setup and teardown as
  `e2e/writes.test.ts`, and the `enc` helper.

```ts
test('non-admin gets "admin only"', async () => {
  const { client } = await env.user();
  await expect(client.admin.setConfig('', 60)).rejects.toThrow('admin only');
  await expect(client.admin.setTopicKeys('a.b', 'read', ['*'])).rejects.toThrow('admin only');
  await expect(client.admin.createTopic('a.b')).rejects.toThrow('admin only');
  expect(await client.admin.isAdmin()).toBe(false);
  await expect(client.admin.config()).rejects.toThrow('admin only');
  expect(await client.admin.topics()).toEqual([]);  // no stats/keys leak; topics() returns [] for non-admins
});

test('unproven connection gets "admin only"', async () => {
  const a = await env.anon();
  await expect(a.admin.createTopic('a.b')).rejects.toThrow('admin only');
});

test('added admin can manage; removal takes effect on the open connection', async () => {
  const { client, address } = await env.user();
  env.addAdmin(address.toUpperCase().replace('0X', '0x')); // checksum-ish case still matches
  expect(await client.admin.isAdmin()).toBe(true);
  await client.admin.setConfig('https://example.invalid/{topic}/{action}', 30);
  expect(await client.admin.config()).toEqual({ permissionUrl: 'https://example.invalid/{topic}/{action}', cacheSecs: 30 });
  await client.admin.setTopicKeys('adm.t', 'write', [address]);
  env.removeAdmin(address);
  expect(await client.admin.isAdmin()).toBe(false);
  await expect(client.admin.createTopic('adm.u')).rejects.toThrow('admin only');
});

test('add_admin is publisher only and validates', async () => {
  const { client } = await env.user();
  await expect(client.conn.reducers.addAdmin({ address: client.address! })).rejects.toThrow('publisher only');
  expect(() => env.addAdmin('bob')).toThrow('invalid address "bob"');
  expect(() => env.addAdmin('0x123')).toThrow('invalid address "0x123"');
});

test('create_topic shows before any message; repeat is a no-op; bad name rejected', async () => {
  const { client, address } = await env.user();
  env.addAdmin(address);
  await client.admin.createTopic('pre.t');
  await client.admin.createTopic('pre.t');
  expect(await client.listTopics('pre')).toEqual([expect.objectContaining({ address: 'pre.t' })]);
  await expect(client.admin.createTopic('nodot')).rejects.toThrow('invalid name "nodot"');
});

test('stats count accepted sends only; topics() shows perms', async () => {
  const { client, address } = await env.user();
  env.addAdmin(address);
  const other = await env.user();
  await client.admin.setTopicKeys('st.t', 'write', [address]);
  await client.send('st.t', enc('hello'));
  await client.send('st.t', enc('hi'));
  await expect(other.client.send('st.t', enc('nope'))).rejects.toThrow('not permitted');
  const t = (await client.admin.topics()).find(t => t.address === 'st.t')!;
  expect(t).toMatchObject({ messages: 2, bytes: 7, write: [address], read: undefined });
});
```

- [ ] **Step 2: Run the tests and confirm they fail.**
  - Run `bun run test:e2e -- e2e/admin.test.ts`. This needs local SpacetimeDB from `make dev`, and runs
    outside the Bash sandbox.
  - Expected: FAIL. `client.admin` is undefined.

- [ ] **Step 3: Implement the module parts.**
  - Add the tables, reducers and views from Interfaces.
  - Add `isAdmin(db, sender: Identity): boolean`. It is true for the publisher, or when the sender's session
    address is in `admin`.
  - Use it in `set_config` and `set_topic_keys`.
  - In the final transaction of `send`, upsert `topic_stats`: `messages += 1n`, `bytes += payload.length`.
  - `create_topic`:
    - validates with `parseAddress`, using the same `invalid name "<addr>"` text as `send`
    - inserts the topic row with `createdAt = lastMessageAt = ctx.timestamp`
    - does nothing when the topic exists
  - Put the address check (`^0x[0-9a-f]{40}$` after trim and lowercase) in `module/src/keys.ts` as
    `normalizeAddress(s: string): string | null`, with a unit test in the existing keys test file:
    `normalizeAddress(' 0xAB…(40 hex) ')` returns the lowercased value, and `normalizeAddress('bob')` returns
    `null`.
  - Then regenerate the bindings.

- [ ] **Step 4: Implement `client.admin`**, plus the harness helpers `addAdmin` and `removeAdmin`.

- [ ] **Step 5: Run everything.**
  - `bun run test`. Expected: all pass, including the new `normalizeAddress` test.
  - `bun run test:e2e`. Expected: all pass. The 1 skip stays.

- [ ] **Step 6: Check the upgrade path.**
  - Run `git stash` if needed, then `git worktree add $TMPDIR/relay-old 49aef80`.
  - Publish the old module to a scratch database:
    `spacetime publish -s relay-local relay-upgrade-check --module-path $TMPDIR/relay-old/module -y`.
  - Republish the new one with `spacetime publish -s relay-local relay-upgrade-check --module-path module -y`,
    without `--delete-data`.
  - Expected: success, with no "manual migration" or "incompatible" error.
  - Clean up with `spacetime delete -s relay-local relay-upgrade-check -y` and
    `git worktree remove $TMPDIR/relay-old`.

- [ ] **Step 7: Add Makefile targets and README.**
  - Add `admin-add`, `admin-remove` and `admin-list`. They use `DEPLOY_SERVER`/`DEPLOY_DB` by default. Passing
    `LOCAL=1` makes them use `SERVER`/`DB` instead.
  - `admin-add` runs `spacetime call -s … … add_admin '"$(ADDR)"'`.
  - `admin-list` runs `spacetime sql -s … … "SELECT * FROM admin"`. The owner can read private tables.
  - `make admin-add` without `ADDR` must fail with a usage message.
  - In the README, add an "Admins" section covering the bootstrap. The publisher runs
    `make admin-add ADDR=0x…`, after which that key can use the web Admin pane. Change "publisher only"
    wording to "admin only" where it applies.

- [ ] **Step 8: Commit.**
  `feat: admin addresses, create_topic, per-topic stats, client.admin`

---

### Task 2: Web Admin pane

**Files:**
- Create: `web/src/AdminPane.tsx`
- Modify: `web/src/App.tsx`, `web/src/format.ts`, `web/src/format.test.ts`, `web/src/styles.css` (only if a
  class is needed)

**Interfaces:**
- **Consumes:** `client.admin` and `AdminTopic` from Task 1.
- **Produces, in `format.ts`:**
  - `formatBytes(n: number): string`
  - `permsLabel(t: { read?: string[]; write?: string[] }): string`

- [ ] **Step 1: Write the failing unit tests** in `web/src/format.test.ts`.

```ts
test('formatBytes', () => {
  expect(formatBytes(512)).toBe('512 B');
  expect(formatBytes(38912)).toBe('38 KB');       // < 1 MiB: whole KB, rounded
  expect(formatBytes(1572864)).toBe('1.5 MB');    // ≥ 1 MiB: one decimal
});
test('permsLabel', () => {
  expect(permsLabel({})).toBe('url');
  expect(permsLabel({ read: ['0xa', '0xb', '0xc'], write: ['0xa', '0xb'] })).toBe('fixed (r:3 w:2)');
  expect(permsLabel({ write: ['*'] })).toBe('fixed (r:url w:*)');
});
```

- [ ] **Step 2: Run `bun test ./web`.** Expected: FAIL, because the imports are missing.

- [ ] **Step 3: Implement `formatBytes` and `permsLabel`.**

- [ ] **Step 4: Build the `AdminPane({ client }: { client: Client })` component.** Use the existing `Field`,
  `Status` and `useAction` helpers. It has four parts:
  - **Config row:** Permission URL and Cache secs fields, with a Save button that calls `setConfig`. Values are
    loaded from `config()` on mount.
  - **Topics table:** columns Topic, Msgs, Bytes (`formatBytes`), Last (relative, e.g. "2m ago"), Perms
    (`permsLabel`). It has a Refresh button, and clicking a row selects it.
  - **Detail panel** for the selected topic:
    - two textareas, Read and Write, one address per line
    - Save, which calls `setTopicKeys` for both actions. Empty or whitespace-only lines are dropped, and an
      empty list means `[]`.
    - "Use URL", which sets both lists to `[]`
    - a refresh after each save
  - **New topic:** an address field plus a Create button that calls `createTopic`, then refreshes.

  The layout follows the spec sketch.

- [ ] **Step 5: Wire it into `App.tsx`.**
  - After a connection is set, call `conn.admin.isAdmin()` and keep the result in state. Treat an error as
    `false`.
  - Reset it to `false` on disconnect.
  - Render `<AdminPane client={client} />` as an extra pane only when it's true.

- [ ] **Step 6: Verify.**
  - `bun run test` passes.
  - `bun run --cwd web build` succeeds.
  - Manual check (report what you saw):
    - Run `make dev`, then `make ui`, and open the app.
    - Copy the address shown, run `make admin-add LOCAL=1 ADDR=<it>`, and click Reconnect. The Admin pane
      appears.
    - Create `demo.t`, set its write list to your address, send a message from the Topic pane, then refresh
      Admin: Msgs is 1.

- [ ] **Step 7: Commit.** `feat(web): admin pane`
