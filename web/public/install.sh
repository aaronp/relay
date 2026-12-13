# relay installer: installs Bun if needed, then the relay CLI.
#   curl -fsSL https://aaronp.github.io/relay/install.sh | bash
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
"$bun" x relay --version || fail "installed, but could not run relay"

case ":$PATH:" in
  *":$HOME/.bun/bin:"*) ;;
  *) echo 'Add Bun to your PATH:  export PATH="$HOME/.bun/bin:$PATH"' ;;
esac
