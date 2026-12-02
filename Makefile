ROOT := $(abspath .)

# Ports: the environment wins, then .env, then the defaults — the same
# precedence the backend (PORT) and Vite (WEB_PORT) use.
env_value = $(shell sed -n 's/^$(1)=//p' $(ROOT)/.env 2>/dev/null | tail -1)
PORT ?= $(or $(call env_value,PORT),8787)
WEB_PORT ?= $(or $(call env_value,WEB_PORT),5173)
export WEB_PORT

.DEFAULT_GOAL := help

# ── Helpers ────────────────────────────────────────────────────────────────────
BOLD  := \033[1m
GREEN := \033[32m
CYAN  := \033[36m
YELLOW:= \033[33m
RESET := \033[0m

.PHONY: help setup build-sandbox dev stop restart logs clean test typecheck native-check

help: ## Show available commands
	@printf "$(BOLD)Sgent — self-hostable AI coding agent$(RESET)\n\n"
	@awk 'BEGIN{FS=":.*##"} /^[a-zA-Z_-]+:.*##/{printf "  $(CYAN)%-18s$(RESET) %s\n",$$1,$$2}' $(MAKEFILE_LIST)
	@printf "\n$(BOLD)Quick start$(RESET)\n"
	@printf "  make setup   # first time only\n"
	@printf "  make dev     # start the app\n"
	@printf "  make stop    # stop the app\n\n"

# ── Setup (run once) ───────────────────────────────────────────────────────────
setup: ## First-time setup: install deps, create .env, build sandbox image
	@printf "$(BOLD)→ Checking prerequisites...$(RESET)\n"
	@node --version >/dev/null 2>&1 || (printf "$(YELLOW)ERROR: node not found (need >=22)$(RESET)\n" && exit 1)
	@node -e "if(+process.versions.node.split('.')[0]<22)process.exit(1)" || \
		(printf "$(YELLOW)ERROR: Node >=22 required (got $$(node -v))$(RESET)\n" && exit 1)
	@pnpm --version >/dev/null 2>&1 || (printf "$(YELLOW)ERROR: pnpm not found — run: npm i -g pnpm$(RESET)\n" && exit 1)
	@docker info >/dev/null 2>&1 || (printf "$(YELLOW)ERROR: Docker not running$(RESET)\n" && exit 1)
	@printf "$(BOLD)→ Installing dependencies...$(RESET)\n"
	@pnpm install
	@if [ ! -f .env ]; then \
		printf "$(BOLD)→ Creating .env...$(RESET)\n"; \
		printf 'ANTHROPIC_API_KEY=sk-ant-...\n\n# Auth: comment out for no-auth (local dev)\n# SGENT_AUTH=none\n# SGENT_PASSWORD=changeme\n\n# PORT=8787\n# HOST=127.0.0.1\n' > .env; \
		printf "  $(GREEN)Created .env$(RESET) — fill in ANTHROPIC_API_KEY before running\n"; \
	else \
		printf "  .env already exists\n"; \
	fi
	@$(MAKE) --no-print-directory build-sandbox
	@printf "\n$(GREEN)$(BOLD)Setup complete.$(RESET) Run $(CYAN)make dev$(RESET) to start.\n\n"

build-sandbox: ## (Re)build the sandbox Docker image
	@printf "$(BOLD)→ Building sandbox Docker image...$(RESET)\n"
	@docker build -f docker/sandbox/Dockerfile -t sgent-sandbox:local . \
		|| (printf "$(YELLOW)Docker build failed$(RESET)\n" && exit 1)
	@printf "  $(GREEN)sgent-sandbox:local ready$(RESET)\n"

# ── Dev ────────────────────────────────────────────────────────────────────────
dev: ## Start backend (:$$PORT, default 8787) + frontend (:$$WEB_PORT, default 5173)
	@if [ -f .dev.pids ]; then \
		printf "$(YELLOW)Sgent already running$(RESET) — run $(CYAN)make stop$(RESET) first.\n"; exit 1; \
	fi
	@if [ ! -f .env ]; then \
		printf "$(YELLOW)No .env found$(RESET) — run $(CYAN)make setup$(RESET) first.\n"; exit 1; \
	fi
	@if ! docker info >/dev/null 2>&1; then \
		printf "$(YELLOW)Docker is not running$(RESET)\n"; exit 1; \
	fi
	@$(MAKE) --no-print-directory native-check
	@mkdir -p logs
	@printf "$(BOLD)→ Starting Sgent...$(RESET)\n"
	@( cd packages/server && \
	   node --env-file=$(ROOT)/.env --watch --import tsx src/index.ts \
	   >> $(ROOT)/logs/server.log 2>&1 ) & echo $$! > .dev.pids
	@printf "  waiting for backend (:$(PORT))"
	@for i in $$(seq 1 60); do \
		if curl -fsS http://localhost:$(PORT)/api/health >/dev/null 2>&1; then \
			printf " $(GREEN)ready$(RESET)\n"; break; \
		fi; \
		if [ "$$i" = "60" ]; then \
			printf " $(YELLOW)timeout$(RESET) — see logs/server.log\n"; exit 1; \
		fi; \
		printf "."; sleep 0.5; \
	done
	@( cd packages/web && \
	   ./node_modules/.bin/vite \
	   >> $(ROOT)/logs/web.log 2>&1 ) & echo $$! >> .dev.pids
	@printf "  waiting for frontend (:$(WEB_PORT))"
	@for i in $$(seq 1 30); do \
		if curl -fsS http://localhost:$(WEB_PORT) >/dev/null 2>&1; then \
			printf " $(GREEN)ready$(RESET)\n"; break; \
		fi; \
		if [ "$$i" = "30" ]; then \
			printf " $(YELLOW)timeout$(RESET) — see logs/web.log\n"; exit 1; \
		fi; \
		printf "."; sleep 0.5; \
	done
	@printf "\n$(GREEN)$(BOLD)Sgent is running$(RESET)\n"
	@printf "  App      → $(CYAN)http://localhost:$(WEB_PORT)$(RESET)\n"
	@printf "  API      → $(CYAN)http://localhost:$(PORT)$(RESET)\n"
	@printf "\n"
	@printf "  Logs     → $(CYAN)make logs$(RESET)  (or tail -f logs/server.log)\n"
	@printf "  Stop     → $(CYAN)make stop$(RESET)\n\n"

stop: ## Stop the running dev stack
	@if [ ! -f .dev.pids ]; then \
		printf "No running stack found.\n"; exit 0; \
	fi
	@printf "$(BOLD)→ Stopping Sgent...$(RESET)\n"
	@while IFS= read -r pid; do \
		if [ -n "$$pid" ] && kill -0 "$$pid" 2>/dev/null; then \
			kill "$$pid" 2>/dev/null && printf "  stopped PID $$pid\n" || true; \
		fi; \
	done < .dev.pids
	@pkill -f "packages/server.*src/index.ts" 2>/dev/null || true
	@pkill -f "packages/web/node_modules/.bin/vite" 2>/dev/null || true
	@rm -f .dev.pids
	@printf "  $(GREEN)Done$(RESET)\n"

restart: ## Restart the dev stack
	@$(MAKE) --no-print-directory stop
	@sleep 1
	@$(MAKE) --no-print-directory dev

# ── Utilities ─────────────────────────────────────────────────────────────────
logs: ## Tail both server and web logs (Ctrl+C to exit)
	@mkdir -p logs
	@touch logs/server.log logs/web.log
	@printf "$(BOLD)Tailing logs$(RESET) (Ctrl+C to stop)...\n\n"
	@tail -f logs/server.log logs/web.log

rebuild-native: ## Rebuild native addons (better-sqlite3) for the active Node version
	@printf "$(BOLD)→ Rebuilding native addons...$(RESET)\n"
	@# -r: better-sqlite3 belongs to packages/core, not the workspace root —
	@# a root-level `pnpm rebuild` silently skips it.
	@pnpm -r rebuild better-sqlite3
	@printf "  $(GREEN)Done$(RESET)\n"

native-check:
	@# Detect a better-sqlite3 ABI mismatch (switching Node versions leaves
	@# the .node binary built for a different MODULE_VERSION than the active
	@# Node). Auto-rebuild and re-verify. Probe from packages/core, where the
	@# dependency resolves.
	@if ! ( cd packages/core && node -e "const D=require('better-sqlite3');new D(':memory:').close()" >/dev/null 2>&1 ); then \
		printf "$(YELLOW)→ better-sqlite3 ABI mismatch — auto-rebuilding for $$(node --version)...$(RESET)\n"; \
		pnpm -r rebuild better-sqlite3 >/dev/null 2>&1 || true; \
		if ! ( cd packages/core && node -e "const D=require('better-sqlite3');new D(':memory:').close()" >/dev/null 2>&1 ); then \
			printf "$(YELLOW)Auto-rebuild failed. Run $(CYAN)make rebuild-native$(RESET) manually.$(RESET)\n"; exit 1; \
		fi; \
		printf "  $(GREEN)rebuilt for $$(node --version)$(RESET)\n"; \
	fi

test: native-check ## Run unit tests across all packages
	@pnpm -r test

typecheck: ## Run TypeScript type-check across all packages
	@pnpm -r typecheck

clean: ## Remove logs, pids, and dist artifacts
	@printf "$(BOLD)→ Cleaning...$(RESET)\n"
	@rm -rf logs .dev.pids packages/*/dist
	@printf "  $(GREEN)Done$(RESET)\n"
