# Relay docs site and one-line install — design

## Intent

People who want to try relay need one page that gets them from nothing to a working CLI and a working library
call, without reading the whole README. It is published next to the existing web UI.

## Goals

- **A docs page at `https://aaronp.github.io/relay/docs/`**, deployed by the existing CI `pages` job. It has four
  sections:
  1. **Install.** The one-liner, plus `bun install -g @pritzlaff/relay-cli` for people who already have Bun.
  2. **CLI.** Keys, topics, `send` and `pull` (including `--watch`), rooms (`--room`, `--code`, `room show`), and
     options and environment variables.
  3. **Library.** Install, `connect`, `send`, `pull`, `watch`, `stream`, rooms with `client.shared()`, signers, and
     limits. Each snippet is runnable.
  4. **Built on relay.** A link to the chat and its terminal client (`npx @pritzlaff/chat-cli`), which is built
     separately in the chat repo.
- **An installer at `https://aaronp.github.io/relay/install.sh`**, for
  `curl -fsSL https://aaronp.github.io/relay/install.sh | bash`. It works like this:
  - It installs Bun with Bun's own installer if `bun` is not found, either on `PATH` or at `~/.bun/bin/bun`.
  - It then runs `bun install -g @pritzlaff/relay-cli` and prints `relay --version`.
  - If Bun's bin folder is not on `PATH`, it prints the line to add.
  - It exits non-zero, with a clear message, on any failure.

## Non-goals

- No prebuilt per-platform binaries. The CLI already runs on Bun. Binaries can come later if wanted.
- No docs framework or site generator. The site is one static HTML page.
- The README stays as the full reference. The docs page is the curated quick start and links to the README for the
  rest (admin, permissions, deploy, release).

## Anti-goals

- The installer must not need `sudo`. It must not touch anything outside Bun's folders and the global Bun install.
- The docs page must not drift into a second README that contradicts the first. Where they overlap, the wording
  comes from the README.

## Approaches

1. **Install Bun, then install the CLI with `bun install -g` (picked).** It reuses the package already published.
   The script stays a few lines long.
2. **Per-platform binaries (`bun build --compile`) attached to GitHub releases.** These would need no runtime. But
   each release would have to build and upload six binaries. Rejected for now.
3. **A docs site generator such as VitePress.** It means more tooling for one page. Rejected.

## Decided

- The page lives at `web/public/docs/index.html` and the installer at `web/public/install.sh`. Vite copies
  `public/` into the build as it is, so the existing `pages` job publishes both with no change.
- The page's look matches the web UI's: dark, the same fonts, and code blocks with a Copy button.
- The installer is tested with a stub `bun` on `PATH`. The test checks that the script runs
  `bun install -g @pritzlaff/relay-cli` and that it fails cleanly when that command fails. It never downloads
  anything.
- The README's "Hosted on GitHub Pages" section and its CLI section point to the docs page and the one-liner.

## Left to the builder

- Section order within the page, the anchors, and whether there is a table of contents.
- The installer's exact messages.
