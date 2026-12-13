import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../public/install.sh");

const stub = (failInstall = false) => `#!/bin/sh
echo "$@" >> "$HOME/bun.log"
if [ "$1" = pm ]; then echo "$HOME/.bun/bin"; exit 0; fi
if [ "$1" = install ]; then
  ${failInstall ? "exit 1" : ""}
  mkdir -p "$HOME/.bun/bin"
  printf '#!/bin/sh\\necho relay 2.0.0\\n' > "$HOME/.bun/bin/relay"
  chmod +x "$HOME/.bun/bin/relay"
fi
`;

function put(path: string, body: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function run(opts: { onPath?: boolean; atHome?: boolean; fail?: boolean; bunUrl?: string }) {
  const home = mkdtempSync(join(tmpdir(), "relay-install-"));
  const bin = join(home, "tmpbin");
  mkdirSync(bin);
  if (opts.onPath) put(join(bin, "bun"), stub(opts.fail));
  if (opts.atHome) put(join(home, ".bun/bin/bun"), stub(opts.fail));
  const p = Bun.spawnSync(["bash"], {
    stdin: readFileSync(script),
    env: {
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      RELAY_INSTALL_BUN_URL: opts.bunUrl ?? "file:///nonexistent",
    },
  });
  const log = existsSync(join(home, "bun.log")) ? readFileSync(join(home, "bun.log"), "utf8") : "";
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), log, home };
}

test("with bun on PATH, it runs bun install -g @pritzlaff/relay-cli and exits 0", () => {
  const r = run({ onPath: true });
  expect(r.code).toBe(0);
  expect(r.log).toContain("install -g @pritzlaff/relay-cli");
  expect(r.out).toContain("relay 2.0.0");
  expect(r.log).not.toContain("x relay");
});

test("with bun only at ~/.bun/bin, it uses it without reinstalling and prints the PATH line", () => {
  const r = run({ atHome: true });
  expect(r.code).toBe(0);
  expect(r.log).toContain("install -g @pritzlaff/relay-cli");
  expect(r.out).toContain(`export PATH="${r.home}/.bun/bin:$PATH"`);
});

test('when bun install fails, it exits non-zero with "relay install:" on stderr', () => {
  const r = run({ onPath: true, fail: true });
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("relay install:");
});

test("without bun, it fetches the Bun installer from RELAY_INSTALL_BUN_URL", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-bunurl-"));
  const fake = join(dir, "install");
  // The fake Bun installer drops the stub bun into $HOME/.bun/bin.
  writeFileSync(
    fake,
    `mkdir -p "$HOME/.bun/bin"\ncat > "$HOME/.bun/bin/bun" <<'STUB'\n${stub()}STUB\nchmod +x "$HOME/.bun/bin/bun"\n`,
  );
  const r = run({ bunUrl: `file://${fake}` });
  expect(r.code).toBe(0);
  expect(r.log).toContain("install -g @pritzlaff/relay-cli");
});
