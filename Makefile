# PENGUIN: development and packaging entry points.
SHELL := /bin/sh
PREFIX ?= $(HOME)/.local
NODE ?= node
NPM ?= npm

.PHONY: build test typecheck pack install uninstall clean

build:
	$(NODE) build.js

test:
	$(NPM) test

typecheck:
	$(NPM) run typecheck

pack:
	./scripts/build-release.sh

install:
	PENGUIN_PREFIX="$(PREFIX)" ./install.sh

uninstall:
	PENGUIN_PREFIX="$(PREFIX)" ./uninstall.sh

# Remove only generated artifacts; never touch sources or the whole dist tree.
clean:
	rm -f dist/penguin.mjs dist/penguin.mjs.map
	rm -rf dist/release
