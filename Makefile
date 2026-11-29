SHELL := /bin/sh
HOME_DIR := .agent
ENV_FILE := $(HOME_DIR)/env
DB := $(HOME_DIR)/agent.sqlite
AGENT := bun --env-file=$(ENV_FILE) src/cli.ts

#* Setup
.PHONY: $(shell sed -n -e '/^$$/ { n ; /^[^ .\#][^ ]*:/ { s/:.*$$// ; p ; } ; }' $(MAKEFILE_LIST))
.DEFAULT_GOAL := help

help: ## list make commands
	@echo ${MAKEFILE_LIST}
	@awk 'BEGIN {FS = ":.*?## "} /^[a-zA-Z_-]+:.*?## / {printf "\033[36m%-30s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

env: ## Create .agent/ and .agent/env from .env.example; never overwrites it
	@mkdir -p $(HOME_DIR)
	@if [ -e $(ENV_FILE) ]; then echo "$(ENV_FILE) exists; edit it instead" >&2; exit 1; fi
	@(umask 077; cp .env.example $(ENV_FILE))
	@echo "Wrote $(ENV_FILE); fill it in"

setup: ## Install dependencies, then verify .agent/, .agent/env, the definition and the specification
	bun install
	@if [ ! -d $(HOME_DIR) ]; then echo "$(HOME_DIR)/ is missing; run: make env" >&2; exit 1; fi
	@if [ ! -f $(ENV_FILE) ]; then echo "$(ENV_FILE) is missing; run: make env" >&2; exit 1; fi
	@$(AGENT) check

check: ## Verify src/agent.ts, SPECIFICATION.md, .agent/ and the environment
	@$(AGENT) check

#* Run
wake: ## Run one wake
	$(AGENT) wake

dry-run: ## Run one wake with a scripted model and stubbed tools; stores nothing
	$(AGENT) wake --dry-run

submit: ## Put a task in the inbox for the next wake: make submit TASK="..."
	@if [ -z "$(TASK)" ]; then echo 'usage: make submit TASK="..."' >&2; exit 1; fi
	@$(AGENT) submit "$(TASK)"

#* Inspect
journal: ## Show the run journal, newest last; N=<count> limits it
	@$(AGENT) journal -n $(or $(N),20)

memory: ## Show the memory documents
	@$(AGENT) memory

status: ## Show the lock, the waiting inbox tasks, the last wakes and the end of the service log
	@if [ -f $(HOME_DIR)/wake.lock ]; then echo "wake running: pid $$(cat $(HOME_DIR)/wake.lock)"; else echo "no wake running"; fi
	@echo "inbox: $$(ls $(HOME_DIR)/inbox 2>/dev/null | wc -l | tr -d ' ') waiting"
	@echo
	@$(AGENT) journal -n 5 || true
	@echo
	@tail -n 5 $(HOME_DIR)/logs/wake.log 2>/dev/null || true

#* Service
install: ## Install the wake service (launchd on macOS, systemd on Linux)
	$(AGENT) install

uninstall: ## Remove the wake service
	$(AGENT) uninstall

service: ## Print the service files without installing them
	@$(AGENT) install --print

#* Database
backup: ## Copy the database into .agent/backups
	@if [ ! -f $(DB) ]; then echo "no database at $(DB)" >&2; exit 1; fi
	@mkdir -p $(HOME_DIR)/backups
	@target=$(HOME_DIR)/backups/agent-$$(date -u +%Y%m%dT%H%M%SZ).sqlite; rm -f "$$target"; sqlite3 $(DB) "VACUUM INTO '$$target'" && echo "Wrote $$target"

fresh: ## Back up the database, then delete it so the next wake starts with no memory
	@if [ -f $(HOME_DIR)/wake.lock ]; then echo "A wake is running; wait for it" >&2; exit 1; fi
	@if [ -f $(DB) ]; then $(MAKE) --no-print-directory backup; fi
	rm -f $(DB) $(DB)-wal $(DB)-shm

#* Develop
lint: ## Lint with oxlint
	bun run lint

typecheck: ## Type-check
	bun run typecheck

test: ## Run the tests
	bun run test
