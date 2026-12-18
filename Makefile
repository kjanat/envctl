# Windows has three toolchains. Unless WINDOWS_TOOLCHAIN names one, the first
# one installed is used:
#   msvc   clang targeting MSVC, with the latest Visual Studio's headers,
#          libraries, and linker, which clang finds itself. MSVC_CLANG names the
#          clang: the one on PATH, else Visual Studio's own, else LLVM's.
#   cl     Visual Studio's compiler, when a developer prompt (vcvars) set it up.
#   mingw  MinGW-w64: gcc, or MSYS2's clang for ARM64.
# msvc and cl link the static C runtime, so the binary needs no redistributable.
ifeq ($(OS),Windows_NT)
# A clang counts when it targets MSVC and finds Visual Studio's and the Windows
# SDK's headers, not merely when it is installed.
msvc_clang = $(if $(findstring -windows-msvc,$(shell $1 -dumpmachine 2>/dev/null)),$(if \
               $(shell printf '\043include <stdio.h>\n' | $1 -E -x c - >/dev/null 2>&1 && echo ok),$1))
ifeq ($(origin MSVC_CLANG),undefined)
VS_PATH    := $(subst \,/,$(shell "C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe" \
                -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Llvm.Clang \
                -property installationPath 2>/dev/null))
VS_HOST    := $(if $(filter ARM64,$(PROCESSOR_ARCHITECTURE) $(PROCESSOR_ARCHITEW6432)),ARM64,x64)
MSVC_CLANG := $(strip $(or $(call msvc_clang,clang), \
                $(if $(VS_PATH),$(call msvc_clang,"$(VS_PATH)/VC/Tools/Llvm/$(VS_HOST)/bin/clang.exe")), \
                $(call msvc_clang,"C:/Program Files/LLVM/bin/clang.exe")))
endif
ifeq ($(origin WINDOWS_TOOLCHAIN),undefined)
WINDOWS_TOOLCHAIN := $(or $(if $(MSVC_CLANG),msvc),$(if $(INCLUDE),$(if $(shell command -v cl 2>/dev/null),cl)),mingw)
endif
endif
ifeq ($(WINDOWS_TOOLCHAIN),msvc)
WINDOWS_AMD64_CC ?= $(MSVC_CLANG) --target=x86_64-pc-windows-msvc
WINDOWS_ARM64_CC ?= $(MSVC_CLANG) --target=aarch64-pc-windows-msvc
WINDOWS_CFLAGS   := -fms-runtime-lib=static
ifeq ($(origin CC),default)
CC := $(MSVC_CLANG)
endif
else ifeq ($(WINDOWS_TOOLCHAIN),cl)
# cl builds for the architecture its developer prompt was set up for.
WINDOWS_AMD64_CC ?= cl
WINDOWS_ARM64_CC ?= cl
WINDOWS_CFLAGS   := -MT
CFLAGS   ?= -nologo -O2 -W4 -WX -std:c11 -Isrc
# cl writes no dependency files, so every object depends on every header.
DEPFLAGS ?=
HEADERS  := $(wildcard src/*.h)
# cl warns D9024 about every input file whose suffix is not .obj.
OBJECT_FILE_SUFFIX := .obj
OBJ_OUT  := -Fo
EXE_OUT  := -Fe
ifeq ($(origin CC),default)
CC := cl
endif
else
WINDOWS_AMD64_CC ?= gcc
WINDOWS_ARM64_CC ?= clang --target=aarch64-w64-windows-gnu
WINDOWS_LDFLAGS  := -static -s
endif
OBJ_OUT ?= -o
EXE_OUT ?= -o
OBJECT_FILE_SUFFIX ?= .o

CC       ?= cc
HOSTCC   ?= $(CC)
CFLAGS   ?= -O2 -Wall -Wextra -Werror -Wpedantic -Wshadow -std=c11 -Isrc
# A checkout asks git; a GitHub tarball has no .git but expands .archive-version.
# Resolved once, and exported so the version tests expect what the build stamps.
ifeq ($(origin VERSION),undefined)
VERSION  := $(or $(shell git describe --tags --abbrev --dirty 2>/dev/null),$(shell sed -n '/^v[0-9]/p' .archive-version 2>/dev/null),unknown)
endif
export VERSION
override CFLAGS += -DENVCTL_VERSION='"$(VERSION)"'
ifneq ($(filter msvc cl,$(WINDOWS_TOOLCHAIN)),)
# Microsoft's C runtime marks standard and POSIX names deprecated in favour of its own.
override CFLAGS += -D_CRT_SECURE_NO_WARNINGS -D_CRT_NONSTDC_NO_DEPRECATE
endif
# -MMD -MP: emit .d dependency files so .h edits rebuild the right .o files.
DEPFLAGS ?= -MMD -MP
PREFIX   ?= $(HOME)/.local
DIST     ?= dist

SRCS := $(sort $(wildcard src/*.c))

# git describe reports a new version without any source file changing.
STAMP := .version

# Release compilers. Each release target is built natively on its own runner.
# Linux links musl statically: MIT licensed, unlike glibc, and runs on any distro.
LINUX_AMD64_CC   ?= musl-gcc
LINUX_ARM64_CC   ?= musl-gcc
DARWIN_CC        ?= $(CC)
DARWIN_AMD64_CC  ?= $(DARWIN_CC)
DARWIN_ARM64_CC  ?= $(DARWIN_CC)
FREEBSD_AMD64_CC ?= $(CC)
FREEBSD_ARM64_CC ?= $(CC)

ifeq ($(OS),Windows_NT)
EXE := .exe
# Windows has no unprivileged symlinks, so `install` copies the binary; Unix
# links it so rebuilds propagate without re-installing.
INSTALL_LINK := cp -f
else
EXE :=
INSTALL_LINK := ln -sf
endif
BIN    := envctl$(EXE)
MANGEN := gen/man$(EXE)
MAN1   := man/envctl.1

# The housekeeping recipes below shell out to coreutils (mkdir/cp/rm). GNU make
# finds an sh.exe on PATH even when launched from PowerShell/cmd, but only routes
# a recipe through it when the line holds a shell metacharacter — otherwise it
# tries a bare CreateProcess, which can't run mkdir/cp/rm (they aren't .exe
# files). So quote every path (the quote forces the shell) and normalise make's
# backslashy $(HOME) to forward slashes (a bare '\' is an escape to sh). No-op
# on Unix, where paths already use '/'.
slash = $(subst \,/,$1)
# Preserve the compiler's shell syntax as text when writing the stamp.
shell_quote = '$(subst ','"'"',$1)'

NPROCS := $(shell getconf _NPROCESSORS_ONLN 2>/dev/null || getconf NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.logicalcpu 2>/dev/null || nproc 2>/dev/null || echo 2)
MAKEFLAGS += -j$(NPROCS)

WASI_SDK ?=
WASI_CC ?= $(if $(WASI_SDK),"$(call slash,$(WASI_SDK))/bin/clang$(EXE)",clang)
WASI_SYSROOT ?=
WASM_CFLAGS ?= -O2 -Wall -Wextra -Werror -Wpedantic -Wshadow -std=c11 -Isrc
WASM_BIN := distribution/wasi/envctl.wasm
WASM_BUILD_STAMP := obj/wasi/.build-configuration

.PHONY: all clean install fmt format test man wasm test-wasm FORCE
.PHONY: release-binaries check-release-binaries checksums sbom

all: $(BIN)

wasm: $(WASM_BIN)

$(WASM_BUILD_STAMP): FORCE
	@mkdir -p "$(@D)"
	@printf '%s\n' $(call shell_quote,$(WASI_CC)) $(call shell_quote,$(WASI_SYSROOT)) $(call shell_quote,$(WASM_CFLAGS)) > "$@.tmp"
	@if cmp -s "$@.tmp" "$@"; then rm -f "$@.tmp"; else mv -f "$@.tmp" "$@"; fi

$(WASM_BIN): $(SRCS) $(wildcard src/*.h) $(STAMP) $(WASM_BUILD_STAMP) Makefile
	$(WASI_CC) --target=wasm32-wasip1 $(if $(WASI_SYSROOT),--sysroot="$(WASI_SYSROOT)") $(WASM_CFLAGS) \
		-DENVCTL_VERSION='"$(VERSION)"' -DENVCTL_HOST_EDIT -Wl,--strip-all $(SRCS) -o $@

test-wasm: wasm
	node --test tests/wasi-host.test.mjs tests/wasi-cli.mjs

# Every build, development or release, uses this one recipe: each source compiles
# into obj/<name>/, so builds with different compilers never share objects, and
# only what changed recompiles. $(call build,name,compiler variable,compile flags,
# link flags,output file)
# Check the configuration every time, but touch its stamp only on a change.
define build
obj/$1/.build-configuration: FORCE
	@mkdir -p "$$(@D)"
	@printf '%s\n' $$(call shell_quote,$$($2) $$(CFLAGS) $3 $$(DEPFLAGS) -c) \
		$$(call shell_quote,$$($2) $$(CFLAGS) $3 $4) > "$$@.tmp"
	@if cmp -s "$$@.tmp" "$$@"; then rm -f "$$@.tmp"; else mv -f "$$@.tmp" "$$@"; fi
obj/$1/%$(OBJECT_FILE_SUFFIX): src/%.c $$(STAMP) obj/$1/.build-configuration $$(HEADERS)
	@mkdir -p "$$(@D)"
	$$($2) $$(CFLAGS) $3 $$(DEPFLAGS) -c $$(OBJ_OUT)$$@ $$<
$5: $$(SRCS:src/%.c=obj/$1/%$(OBJECT_FILE_SUFFIX)) obj/$1/.build-configuration
	@mkdir -p "$$(@D)"
	$$($2) $$(CFLAGS) $3 $4 $$(EXE_OUT)$$@ $$(filter %$(OBJECT_FILE_SUFFIX),$$^)
-include $$(SRCS:src/%.c=obj/$1/%.d)
endef

# The development build: the host's compiler.
$(eval $(call build,dev,CC,,,$(BIN)))

$(STAMP): FORCE
	@printf '%s' '$(VERSION)' > "$@.tmp"
	@if cmp -s "$@.tmp" "$@"; then rm -f "$@.tmp"; else mv -f "$@.tmp" "$@"; fi

FORCE:


# ---------------------------------------------------------------------------
# man page (generated from the CLI registry in src/cli.c)
# ---------------------------------------------------------------------------

man: $(MAN1)

$(MANGEN): gen/man.c src/cli.c src/cli.h
	$(HOSTCC) $(CFLAGS) $(EXE_OUT)$@ gen/man.c src/cli.c

$(MAN1): $(MANGEN)
	mkdir -p "man"
	"./$(MANGEN)" > "$(MAN1)"

# ---------------------------------------------------------------------------
# test
# ---------------------------------------------------------------------------

test: $(BIN) $(MANGEN)
	@"./$(MANGEN)" > "$(MAN1).gen"
	@cmp -s "$(MAN1)" "$(MAN1).gen" || { \
		echo "$(MAN1) is stale: regenerate with 'make man' and commit it" >&2; \
		diff -u "$(MAN1)" "$(MAN1).gen" >&2 || true; \
		rm -f "$(MAN1).gen"; \
		exit 1; \
	}
	@rm -f "$(MAN1).gen"
	@bash tests/run.sh "$(CURDIR)/$(BIN)"
	@bash tests/roundtrip.sh "$(CURDIR)/$(BIN)"
	@bash tests/completions.sh "$(CURDIR)/$(BIN)"

# ---------------------------------------------------------------------------
# release artifacts — one compile of all sources per platform triple
# ---------------------------------------------------------------------------

# A release target is the build above plus the target's compiler and flags.
#   make dist-<target>        builds dist/envctl-<target>
#   make check-dist-<target>  then checks that file's architecture and version,
#                             records its toolchain, and runs the suite on it
# CI and the release workflow run check-dist-<target> on the target's runner.
# $(call release,target,compiler variable,compile flags,link flags,suffix,local-only)
define release
$(call build,$1,$2,$3,$4,$(DIST)/envctl-$1$5)
$(if $6,,RELEASE_BINARIES += envctl-$1$5)
.PHONY: dist-$1 check-dist-$1
dist-$1: $(DIST)/envctl-$1$5
check-dist-$1: dist-$1
	node .github/check-artifact.mjs "$(DIST)/envctl-$1$5" "$$(VERSION)"
	.github/build-info.sh "$(DIST)/envctl-$1$5" $$($2)
	@for suite in run roundtrip completions; do bash "tests/$$$$suite.sh" "$(DIST)/envctl-$1$5" || exit 1; done
endef

$(eval $(call release,linux-amd64,LINUX_AMD64_CC,,-static -s,))
$(eval $(call release,linux-arm64,LINUX_ARM64_CC,,-static -s,))
$(eval $(call release,darwin-amd64,DARWIN_AMD64_CC,-mmacosx-version-min=11.0,,))
$(eval $(call release,darwin-arm64,DARWIN_ARM64_CC,-mmacosx-version-min=11.0,,))
$(eval $(call release,windows-amd64,WINDOWS_AMD64_CC,$(WINDOWS_CFLAGS),$(WINDOWS_LDFLAGS),.exe))
$(eval $(call release,windows-arm64,WINDOWS_ARM64_CC,$(WINDOWS_CFLAGS),$(WINDOWS_LDFLAGS),.exe))
$(eval $(call release,freebsd-amd64,FREEBSD_AMD64_CC,,-static -s,))
$(eval $(call release,freebsd-arm64,FREEBSD_ARM64_CC,,-static -s,,local-only))

RELEASE_BINARIES := $(sort $(RELEASE_BINARIES))

release-binaries:
	@printf '%s\n' $(RELEASE_BINARIES)

check-release-binaries:
	@node .github/release-binaries.mjs "$(DIST)" $(RELEASE_BINARIES)

checksums: check-release-binaries
	@cd "$(DIST)" && sha256sum $(RELEASE_BINARIES) > SHA256SUMS && cat SHA256SUMS

# Writes the release SBOM and has pyspdxtools (spdx-tools) check it against SPDX 2.3.
sbom:
	@node .github/sbom.mjs "$(DIST)"
	pyspdxtools -i "$(DIST)/envctl.spdx.json"

install: $(BIN)
	mkdir -p "$(call slash,$(PREFIX))/bin"
	$(INSTALL_LINK) "$(call slash,$(CURDIR))/$(BIN)" "$(call slash,$(PREFIX))/bin/$(BIN)"
	mkdir -p "$(call slash,$(PREFIX))/share/man/man1"
	cp -f "$(call slash,$(CURDIR))/$(MAN1)" "$(call slash,$(PREFIX))/share/man/man1/envctl.1"
	mkdir -p "$(call slash,$(PREFIX))/share/bash-completion/completions"
	"./$(BIN)" completions bash > "$(call slash,$(PREFIX))/share/bash-completion/completions/envctl"
	mkdir -p "$(call slash,$(PREFIX))/share/zsh/site-functions"
	"./$(BIN)" completions zsh > "$(call slash,$(PREFIX))/share/zsh/site-functions/_envctl"
	mkdir -p "$(call slash,$(PREFIX))/share/fish/vendor_completions.d"
	"./$(BIN)" completions fish > "$(call slash,$(PREFIX))/share/fish/vendor_completions.d/envctl.fish"
	@case "$(PREFIX)" in \
		/usr | /usr/* | /usr/local | /usr/local/*) ;; \
		*) echo "note: add $(PREFIX)/share/zsh/site-functions to \$$fpath before compinit" ;; \
	esac

fmt format:
	npx -y @kjanat/fmt

clean:
	rm -f "envctl" "envctl.exe" "$(WASM_BIN)"
	rm -rf "obj"
	rm -f "gen/man" "gen/man.exe" "$(MAN1).gen" "$(STAMP)" "$(STAMP).tmp"
	rm -rf "$(call slash,$(DIST))"
