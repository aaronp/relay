# Local SpacetimeDB on its own port + CLI nickname so it doesn't clash with other local instances (3000/3010).
LISTEN ?= 127.0.0.1:3025
SERVER ?= relay-local
DB     ?= aaronp-relay
UI_PORT ?= 5173
# Own data dir: other local SpacetimeDBs lock the default one (~/.local/share/spacetime/data).
DATA_DIR ?= $(CURDIR)/.spacetime-data
# Where `make deploy` publishes.
DEPLOY_SERVER ?= maincloud
DEPLOY_DB     ?= aaronp-relay

.PHONY: dev stop status dev-status build ui auth-off auth-on deploy undeploy show-token publish bump-major bump-minor bump-patch

PORT       = $(lastword $(subst :, ,$(LISTEN)))
listening  = lsof -ti tcp:$(1) -sTCP:LISTEN >/dev/null 2>&1

## Start SpacetimeDB in the background (log: $(DATA_DIR)/server.log), wait for it, publish the module.
## Safe to re-run: skips the start if something already listens on $(LISTEN); the publish keeps data.
dev:
	@mkdir -p $(DATA_DIR)
	@spacetime server add --url http://$(LISTEN) $(SERVER) --no-fingerprint >/dev/null 2>&1 || true
	@if $(call listening,$(PORT)); then echo "SpacetimeDB already listening on $(LISTEN)"; else \
		nohup spacetime start --listen-addr $(LISTEN) --data-dir $(DATA_DIR) > $(DATA_DIR)/server.log 2>&1 & \
		echo "starting SpacetimeDB on $(LISTEN) (log: $(DATA_DIR)/server.log)"; \
	fi
	@for i in $$(seq 60); do spacetime server ping $(SERVER) >/dev/null 2>&1 && break; sleep 0.5; done; \
		spacetime server ping $(SERVER) >/dev/null 2>&1 || { echo "SpacetimeDB didn't come up; see $(DATA_DIR)/server.log"; tail -5 $(DATA_DIR)/server.log; exit 1; }
	spacetime publish -s $(SERVER) $(DB) --module-path module -y
	@echo "ready. Next: make ui, make status, make stop"

## Stop local SpacetimeDB ($(LISTEN)) and the web UI ($(UI_PORT)) if running.
stop:
	@for port in $(PORT) $(UI_PORT); do \
		pids=$$(lsof -ti tcp:$$port -sTCP:LISTEN); \
		if [ -n "$$pids" ]; then kill $$pids 2>/dev/null && echo "stopped port $$port (pid $$pids)" || echo "could not stop port $$port (pid $$pids)"; \
		else echo "nothing listening on port $$port"; fi; \
	done

## Report what's running: SpacetimeDB, whether $(DB) is published (and auth mode), web UI.
status:
	@echo "server ($(SERVER) @ $(LISTEN)):"
	@spacetime server ping $(SERVER) 2>&1 | tail -1 | sed 's/^/  /'
	@echo "database $(DB):"
	@if spacetime describe -s $(SERVER) $(DB) --json >/dev/null 2>&1; then \
		echo "  published"; \
	else \
		echo "  not published — run: make dev"; \
	fi
	@if spacetime sql -s $(SERVER) $(DB) "SELECT disabled FROM auth_mode" 2>/dev/null | grep -q true; then \
		echo "  AUTH DISABLED — run: make auth-on"; \
	fi
	@if $(call listening,$(UI_PORT)); then echo "web UI:   http://127.0.0.1:$(UI_PORT)"; else echo "web UI:   not running"; fi
	@spacetime server ping $(SERVER) >/dev/null 2>&1

dev-status: status

## Build the standalone `relay` binary into dist/relay.
build:
	bun build cli/src/main.ts --compile --outfile dist/relay --define RELAY_SHA=\"$$(git rev-parse --short HEAD)\"

## Start the web reference UI at http://127.0.0.1:5173 (fixed origin = kerits client_id).
ui:
	bun run --cwd web dev

## Dev only: turn every auth check off for $(DB) on $(SERVER) (anyone can create, send and read; no token needed).
auth-off:
	spacetime call -s $(SERVER) $(DB) set_auth_disabled true

## Turn auth back on (drops all sessions; clients reconnect with a token).
auth-on:
	spacetime call -s $(SERVER) $(DB) set_auth_disabled false

## Publish the module to $(DEPLOY_DB) on $(DEPLOY_SERVER) (needs `spacetime login`). Keeps data; refuses
## migrations that would delete it. A first deploy also needs set_config (see README).
deploy:
	spacetime publish -s $(DEPLOY_SERVER) $(DEPLOY_DB) --module-path module -y

## Delete $(DEPLOY_DB) on $(DEPLOY_SERVER) and ALL its data (spacetime asks you to confirm).
undeploy:
	spacetime delete -s $(DEPLOY_SERVER) $(DEPLOY_DB)

## Print just the SpacetimeDB CLI login token (no prose) — the value for the SPACETIME_TOKEN CI secret.
## e.g. make -s show-token | gh secret set SPACETIME_TOKEN
show-token:
	@spacetime login show --token | awk '/auth token/ {printf "%s", $$NF}'

## Bump the client and CLI to the next version together. Commit it, then run `make publish` to release it.
bump-major bump-minor bump-patch:
	@for pkg in client cli; do ( cd $$pkg && bun pm version $(@:bump-%=%) --no-git-tag-version ); done

## Publish the client, then the CLI, to npm (needs NPM_TOKEN; .npmrc maps it to the registry). Skips any version
## that's already out; bump a package.json to release it.
publish:
	@set -e; for pkg in client cli; do ( \
		cd $$pkg; \
		spec=$$(bun -p "const p = require('./package.json'); p.name + '@' + p.version"); \
		if npm view "$$spec" version 2>/dev/null | grep -q .; then \
			echo "$$spec is already published"; \
		else \
			: "$${NPM_TOKEN:?set NPM_TOKEN to an npm access token to publish $$spec}"; \
			bun publish; \
		fi \
	); done
