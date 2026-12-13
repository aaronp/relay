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
# The host clients dial for DEPLOY_SERVER; set_login binds logins to it (see README).
DEPLOY_HOST   ?= maincloud.spacetimedb.com

.PHONY: dev stop status dev-status build ui deploy undeploy show-token publish version bump-major bump-minor bump-patch admin-add admin-remove admin-list ensure-admin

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
	spacetime call -s $(SERVER) $(DB) set_login '"$(LISTEN)"' '"$(DB)"'
	@echo "ready. Next: make ui, make status, make stop"

## Stop local SpacetimeDB ($(LISTEN)) and the web UI ($(UI_PORT)) if running.
stop:
	@for port in $(PORT) $(UI_PORT); do \
		pids=$$(lsof -ti tcp:$$port -sTCP:LISTEN); \
		if [ -n "$$pids" ]; then kill $$pids 2>/dev/null && echo "stopped port $$port (pid $$pids)" || echo "could not stop port $$port (pid $$pids)"; \
		else echo "nothing listening on port $$port"; fi; \
	done

## Report what's running: SpacetimeDB, whether $(DB) is published, web UI.
status:
	@echo "server ($(SERVER) @ $(LISTEN)):"
	@spacetime server ping $(SERVER) 2>&1 | tail -1 | sed 's/^/  /'
	@echo "database $(DB):"
	@if spacetime describe -s $(SERVER) $(DB) --json >/dev/null 2>&1; then \
		echo "  published"; \
	else \
		echo "  not published — run: make dev"; \
	fi
	@if $(call listening,$(UI_PORT)); then echo "web UI:   http://127.0.0.1:$(UI_PORT)"; else echo "web UI:   not running"; fi
	@spacetime server ping $(SERVER) >/dev/null 2>&1

dev-status: status

## Build the standalone `relay` binary into dist/relay.
build:
	bun build cli/src/main.ts --compile --outfile dist/relay --define RELAY_SHA=\"$$(git rev-parse --short HEAD)\"

## Start the web reference UI at http://127.0.0.1:5173.
ui:
	bun run --cwd web dev

## Publish the module to $(DEPLOY_DB) on $(DEPLOY_SERVER) (needs `spacetime login`). Keeps data; refuses
## migrations that would delete it. A first deploy also needs permissions (see README).
deploy:
	spacetime publish -s $(DEPLOY_SERVER) $(DEPLOY_DB) --module-path module -y
	spacetime call -s $(DEPLOY_SERVER) $(DEPLOY_DB) set_login '"$(DEPLOY_HOST)"' '"$(DEPLOY_DB)"'

## Delete $(DEPLOY_DB) on $(DEPLOY_SERVER) and ALL its data (spacetime asks you to confirm).
undeploy:
	spacetime delete -s $(DEPLOY_SERVER) $(DEPLOY_DB)

## Print just the SpacetimeDB CLI login token (no prose) — the value for the SPACETIME_TOKEN CI secret.
## e.g. make -s show-token | gh secret set SPACETIME_TOKEN
show-token:
	@spacetime login show --token | awk '/auth token/ {printf "%s", $$NF}'

# Admin targets act on the deployed database; LOCAL=1 targets the local one.
ADMIN_SERVER = $(if $(LOCAL),$(SERVER),$(DEPLOY_SERVER))
ADMIN_DB     = $(if $(LOCAL),$(DB),$(DEPLOY_DB))

## Make ADDR an admin (publisher only): make admin-add ADDR=0x… [LOCAL=1]
admin-add admin-remove:
	@test -n "$(ADDR)" || { echo "usage: make $@ ADDR=0x… [LOCAL=1]"; exit 1; }
	spacetime call -s $(ADMIN_SERVER) $(ADMIN_DB) $(subst -,_,$(@:admin-%=%))_admin '"$(ADDR)"'

## Generate an admin key into $(ENV_FILE) if it has none, make its address an admin, print the address.
## Paste RELAY_ADMIN_KEY from $(ENV_FILE) into the web UI's "Replace key" to use the Admin pane.
ENV_FILE ?= .env.live
ensure-admin:
	@addr=$$(bun scripts/admin-key.ts $(ENV_FILE)) || exit 1; \
		out=$$(spacetime call -s $(ADMIN_SERVER) $(ADMIN_DB) add_admin "\"$$addr\"" 2>&1) || { echo "$$out"; exit 1; }; echo $$addr

## List admin addresses (the publisher is implicit): make admin-list [LOCAL=1]
admin-list:
	spacetime sql -s $(ADMIN_SERVER) $(ADMIN_DB) "SELECT * FROM admin"

## Show the release version (the client's and CLI's package.json, which `bump-*` keep in step)
version:
	@cv=$$(bun -p "require('./client/package.json').version"); lv=$$(bun -p "require('./cli/package.json').version"); \
		echo "$$cv"; [ "$$cv" = "$$lv" ] || echo "warning: cli is $$lv"

## Bump the client and CLI to the next version together. Commit it, then run `make publish` to release it.
bump-major bump-minor bump-patch:
	@for pkg in client cli; do ( cd $$pkg && bun pm version $(@:bump-%=%) --no-git-tag-version ); done

## Publish the client, then the CLI, to npm (needs NPM_TOKEN; .npmrc maps it to the registry). Skips any version
## that's already out; bump a package.json to release it. Then tags the commit v<version> (push the tag yourself).
publish:
	@git diff --quiet HEAD || { echo "commit first: the release is built from, and tagged at, HEAD"; exit 1; }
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
	@v=v$$(bun -p "require('./client/package.json').version"); \
		if git rev-parse -q --verify "refs/tags/$$v" >/dev/null; then \
			[ "$$(git rev-list -n1 $$v)" = "$$(git rev-parse HEAD)" ] || echo "warning: tag $$v already exists on another commit"; \
		else \
			git tag -a "$$v" -m "release $$v" && echo "tagged $$v; push it with: git push origin $$v"; \
		fi
