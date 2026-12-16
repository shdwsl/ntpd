SHELL := /bin/bash
.DEFAULT_GOAL := help

.PHONY: help install macos arch ios ios-debug ios-open dev test clean clean-all

help: ## Show commands
	@echo "ntpd quick commands:"
	@echo ""
	@echo "  make install           Build + install for this OS (macOS -> brew, Arch -> makepkg)"
	@echo "  make macos             Build + install macOS app & CLI via Homebrew"
	@echo "  make arch              Build + install Arch Linux package via makepkg -sif"
	@echo "  make ios               Release build + install + run on iPhone/iPad (device picker)"
	@echo "  make ios-debug         Debug build + install + stream iOS logs in this terminal"
	@echo "  make ios-open          Open the iOS project in Xcode"
	@echo "  make dev               Run desktop app in dev mode"
	@echo "  make test              Run Rust workspace tests"
	@echo "  make clean             Remove release & packaging build output"
	@echo "  make clean-all         Remove all build output, node_modules, and caches"
	@echo ""
	@echo "iOS overrides:"
	@echo "  make ios DEVICE=<UDID>           Skip device picker"
	@echo "  make ios TEAM=<TEAM_ID>          Explicit Apple signing Team ID"
	@echo "  make ios CONFIGURATION=debug     Override build configuration (release|debug)"

install: ## Build and install for current OS (macOS -> brew, Arch -> makepkg)
	@case "$$(uname -s)" in \
	  Darwin) \
	    ./packaging/macos/install.sh ;; \
	  Linux) \
	    if command -v makepkg >/dev/null 2>&1; then \
	      cd packaging/arch && makepkg -sif; \
	    else \
	      echo "ERROR: makepkg not found (Arch Linux target). Build manually via 'cd apps/app && npx tauri build'." >&2; \
	      exit 1; \
	    fi ;; \
	  *) \
	    echo "ERROR: Unsupported OS: $$(uname -s)" >&2; \
	    exit 1 ;; \
	esac

macos: ## Build and install macOS app + CLI via Homebrew
	@if [[ "$$(uname -s)" != "Darwin" ]]; then \
	  echo "ERROR: 'make macos' must be run on macOS." >&2; \
	  exit 1; \
	fi
	./packaging/macos/install.sh

arch: ## Build and install Arch Linux package via makepkg -sif
	@if ! command -v makepkg >/dev/null 2>&1; then \
	  echo "ERROR: makepkg not found (requires Arch Linux)." >&2; \
	  exit 1; \
	fi
	cd packaging/arch && makepkg -sif

ios: ## Release build, install and launch on iPhone/iPad
	./apps/app/scripts/ios-device.sh

ios-debug: ## Debug build, install and stream iOS stdout/stderr here
	CONFIGURATION=debug CONSOLE=1 ./apps/app/scripts/ios-device.sh

ios-open: ## Open the iOS Xcode project
	open apps/app/src-tauri/gen/apple/ntpd-app.xcodeproj

dev: ## Run desktop app in development mode
	cd apps/app && { [ -d node_modules ] || npm ci --no-audit --no-fund; } && npx tauri dev

test: ## Run Rust workspace tests
	cargo test

clean: ## Remove release and packaging build artifacts
	./scripts/clean.sh --release

clean-all: ## Remove all build artifacts, node_modules, and caches
	./scripts/clean.sh
