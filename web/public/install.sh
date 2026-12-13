#!/usr/bin/env bash
# relay installer: installs Bun if needed, then the relay CLI.
#   curl -fsSL https://aaronp.github.io/relay/install.sh | bash
main() {
  set -euo pipefail

  fail() { echo "relay install: $*" >&2; exit 1; }

  bun=$(command -v bun || true)
  [ -n "$bun" ] || { [ -x "$HOME/.bun/bin/bun" ] && bun="$HOME/.bun/bin/bun"; } || true

  if [ -z "$bun" ]; then
    echo "Installing Bun..."
    curl -fsSL "${RELAY_INSTALL_BUN_URL:-https://bun.sh/install}" | bash || fail "could not install Bun"
    bun="$HOME/.bun/bin/bun"
    [ -x "$bun" ] || fail "Bun installed but not found at $bun"
  fi

  "$bun" install -g @pritzlaff/relay-cli || fail "bun install -g @pritzlaff/relay-cli failed"
  gbin=$("$bun" pm bin -g) || fail "could not locate Bun's global bin"
  "$gbin/relay" --version || fail "installed, but could not run relay"

  case ":$PATH:" in
    *":$gbin:"*) ;;
    *) echo "Add relay to your PATH:  export PATH=\"$gbin:\$PATH\"" ;;
  esac
}

main "$@"
