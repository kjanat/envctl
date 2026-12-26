# Contributing

## Build

```sh
make
```

Needs a C11 compiler (`cc` by default). Override with `CC=` / `CFLAGS=` /
`PREFIX=` as usual.  
The build must stay warning-free at `-Wall -Wextra -Wpedantic -Wshadow`.

## Source layout

| Module    | Purpose                                      |
| --------- | -------------------------------------------- |
| `main`    | CLI entry point and argument resolution      |
| `lines`   | Env parsing, logical spans, mutations        |
| `redact`  | Secret detection and the text scanner        |
| `mask`    | Literal value masking with encoding variants |
| `entropy` | Fixed-point Shannon entropy                  |
| `filter`  | `envctl redact` stream mode                  |
| `envsrc`  | Process-environment source (`--env`, `env`)  |
| `diff`    | Unified diff for `--dry-run`                 |
| `fileio`  | Atomic writes and span rendering             |
| `agent`   | Coding agent detection                       |
| `help`    | Usage text                                   |
| `util`    | Memory helpers, `die`, buffers               |

## Test

```sh
make test
```

[`tests/run.sh`] is a harness and holds no test data. Every case is a file in
[`tests/cases/`], and every input and expectation is a file under
[`tests/fixtures/`]. A failure prints the case name and a diff. `V=1 make test`
also prints passing cases. The three suites run concurrently, and ordinary
fixtures use four workers by default. Set `ENVCTL_TEST_JOBS=1` for serial
execution or a different positive worker count to tune the fixture runner.
Each script takes the binary to test as its argument or as `ENVCTL`:

```sh
bash tests/run.sh ./envctl
ENVCTL=dist/envctl-linux-amd64 ./tests/completions.sh
```

A case is a set of `%% <name>` sections. `args` holds one argv element per line,
so a value never passes through shell word splitting. `env` names a fixture that
is copied into a scratch directory, `stdin-file` names one to feed on stdin, and
`stdout`, `stderr`, `file` and `exit` are the expectations. Cases run under `env
-i` so agent detection sees a clean environment; `setenv` opts back in.
`fifo-file` names a fixture served through a FIFO in the scratch directory,
standing in for shell process substitution; `{FIFO}` in `args` expands to its
relative path. Such cases require `plain` mode and are skipped where `mkfifo` is
unusable (including MSYS).

A section runs to the next `%%` marker, and the blank line separating it from
that marker is layout rather than content, so one trailing blank is dropped.
Write two to end a section with a real blank line. When bytes are too subtle for
a section, such as output with no final newline, `stdout-file` points at a
fixture instead.

`mode` selects how the command runs:

| mode         | what it does                                                                        |
| ------------ | ----------------------------------------------------------------------------------- |
| `plain`      | default, stdout to a file                                                           |
| `pty`        | under `script`, so `stdout_isatty()` is true and automatic redaction applies        |
| `nosigpipe`  | under `env --ignore-signal=PIPE` with an early-closing reader, for the `EPIPE` path |
| `epipe-open` | stdin held open past two lines over FIFOs, for the per-write `EPIPE` check          |
| `posix-env`  | `plain`, but skipped on Windows, where the runtime reorders the environment block   |

`pty` needs `script` and `nosigpipe` needs GNU `env`; neither exists on Windows,
where those cases report as skipped in the summary rather than passing silently.
`posix-env` is for environ-order expectations (`envctl env`, `list --env`),
which only hold where the environment block passes through unmodified.

`tests/roundtrip.sh` reuses the decoded-value fixtures to verify that `set`
followed by `get` preserves each value byte-for-byte, repeated `set` makes no
change, and disabling then enabling a value preserves its contents.

Every redaction fix needs a case that fails without it. Leaks and their
regression cases belong together in one commit.

### Completions

[`tests/completions.sh`] runs after the case suite and checks a different thing:
it drives each shell's completion function and asks the parser whether what came
back is valid. Reading the generated scripts cannot catch an emitter that puts
correct data where the shell applies it too widely, which is the defect it
exists for.

It drives bash, zsh, and fish, and fails when one of them is missing rather than
skipping it. `COMPLETIONS_SHELLS` narrows the set, which is how Windows CI runs
it with bash alone and macOS CI with zsh and fish. The completion harness
uses zsh on macOS (defaulting to zsh and fish) and bash elsewhere (defaulting
to all three); each driver still runs the actual shell whose completions it tests.

```sh
COMPLETIONS_SHELLS=bash ./tests/completions.sh ./envctl
```

The final line names the shells it drove, so a green run says what it covered.
It needs bash 4 for `mapfile` and associative arrays; macOS ships 3.2, so CI
installs a newer one there.

### Fuzzing

[`fuzz/`] holds two libFuzzer targets. `redact_fuzzer` feeds its input through
`envctl redact FILE < FILE`. `envfile_fuzzer` reads a key line, a value line and
an env file, and aborts when `set` followed by a read does not return the value.
[ClusterFuzzLite] runs both with ASan and UBSan for five minutes on every pull
request that touches `src/` or `fuzz/`, and for an hour every night on `master`.
The cases in `tests/cases/` seed the corpus.

To fuzz locally with clang:

```sh
clang -g -O1 -std=c11 -Isrc -DENVCTL_VERSION='"fuzz"' \
  -fsanitize=fuzzer,address,undefined $(ls src/*.c | grep -v main.c) \
  fuzz/redact_fuzzer.c -o redact_fuzzer
./redact_fuzzer -max_total_time=60 "$(mktemp -d)" tests/cases
```

libFuzzer writes new inputs into the first directory and only reads the rest.

A crash writes `crash-<sha1>`; rerun `./redact_fuzzer crash-<sha1>` to reproduce
it, and add the input as a case in `tests/cases/` with the fix.

## Format and lint

```sh
kprint fmt                        # clang-format for C, shfmt for shell, plus md/json/yaml
rshellcheck tests/*.sh install.sh # https://github.com/kjanat/shellcheck-rs
```

- kprint: https://github.com/kjanat/kprint, both configured in [`kprint.toml`].  
  Format using `kprint fmt [files...]`, or `make fmt`.
- rshellcheck: https://github.com/kjanat/shellcheck-rs

Every build goes through one Makefile recipe that compiles into `obj/<name>/`.
The release targets add their own compiler and flags: musl on Linux (`musl-gcc`,
from `musl-tools` on Debian and Ubuntu), static linking on Windows and FreeBSD,
and macOS 11 as the minimum. On Windows, the first toolchain found builds: a
clang that targets MSVC (on `PATH`, Visual Studio's own, or LLVM's), then
Visual Studio's `cl` from a developer prompt, then MinGW-w64.
`WINDOWS_TOOLCHAIN=msvc`, `cl`, or `mingw` picks one.

`make check-dist-<target>` builds `dist/envctl-<target>`, checks its
architecture and version, records its toolchain for the SBOM, and runs the suite
on that file:

```sh
make check-dist-linux-amd64
```

CI runs `make test` and `check-dist-<target>` on Linux, macOS, and Windows, and
each release job runs `check-dist-<target>` on the file it uploads. A pull
request that changes the build or release runs the whole release as a dry run.

The setup action has separate tests: `node --test tests/*.test.mjs`. CI also
installs a published release through the action and checks that later steps can
run it from `PATH`. A Windows ARM64 job builds the release artifact, checks its
executable architecture, and runs it to verify its version.

## Labels

| Label            | Use for                                        |
| ---------------- | ---------------------------------------------- |
| `leak`           | A secret escapes redaction                     |
| `false-positive` | Masks something it should not                  |
| `detector`       | Value-shape and key-name heuristics            |
| `filter`         | `envctl redact` stream mode                    |
| `parser`         | Env parsing, spans, quoting                    |
| `diff`           | Dry-run diff output                            |
| `atomicity`      | File writes, atomic replace, mode preservation |
| `agent-detect`   | Coding agent detection and TTY rules           |
| `completions`    | Shell completion scripts and the pwsh module   |
| `portability`    | Windows, macOS, BSD behavior                   |
| `build`          | Makefile, CI, release artifacts                |
| `tests`          | Suite and harness                              |

A working redaction bypass is not an issue; see [SECURITY.md].

## Releasing

Push a version tag; CI builds the seven binaries, writes `SHA256SUMS`, attests
build provenance, and publishes a GitHub Release:

```sh
git tag -s v0.9.0 --cleanup=whitespace -F notes.md
git push origin v0.9.0
```

The tag's message body becomes the release notes, with the generated commit list
appended below it, so write the tag for a reader who was not here. The first
line is the version alone; everything after the blank line is published, with
each paragraph joined onto one line. An empty body fails the release job rather
than shipping a bare commit list. `--cleanup=whitespace` keeps lines that start
with `#`, which git otherwise drops as comments.

The workflow appends the build attestation link and a verification command to
the release notes. Each binary's architecture and embedded version are checked
before upload.

The release then publishes the container image with `docker.yml`. To rebuild an
existing release's image, run `docker.yml` with its tag and `publish` ticked. A
rebuild uses the current distroless base, so the version tag moves to a new
digest that includes the base's fixes.

### npm releases

Before the first release, grant the release workflow access to an existing
npm credential in Beepboop (no token needs to be copied into GitHub):

```sh
beepboop credentials grant kjanat/envctl --registry npm --package '@kjanat/envctl' \
  --access write --workflow release.yml --ref 'refs/tags/v*' --environment npm
```

To publish an existing release (including `v0.9.1`) without changing its tag,
use the npm-only workflow on `master`. If this is the first publication,
grant Beepboop access for that ref instead of the tag ref:

```sh
beepboop credentials grant kjanat/envctl --registry npm --package '@kjanat/envctl' \
  --access write --workflow release.yml --ref refs/heads/master --environment npm
gh workflow run release.yml --repo kjanat/envctl --ref master -f version=v0.9.1 -f publish_npm=true
```

This downloads and checks the published binaries, then tests and publishes the
npm tarball, without rebuilding or modifying the GitHub release. The release
workflow uses the [build](distribution/npm/actions/build), [check](distribution/npm/actions/check),
and [publish](distribution/npm/actions/publish) composite actions for the npm
distribution.

Stable releases use `latest`, prereleases use `next`, and older versions use
`backfill` rather than moving either channel backwards. Publication and retries
verify the tarball's npm registry integrity. A different
immutable tarball needs a new release version. A channel that points at a newer
version is left alone; an older or missing dist-tag fails with the explicit
promotion command rather than undoing a possible intentional rollback.
If publishing fails, rerun the workflow to verify any version that was
published in the meantime.

After the first successful publication, configure trusted publishing with
npm 11.15 or newer:

```sh
npm trust github @kjanat/envctl --repo kjanat/envctl --file release.yml --env npm --allow-publish
npm trust list @kjanat/envctl
```

[`kprint.toml`]: kprint.toml
[`tests/run.sh`]: tests/run.sh
[`tests/completions.sh`]: tests/completions.sh
[`tests/cases/`]: tests/cases/
[`tests/fixtures/`]: tests/fixtures/
[`fuzz/`]: fuzz/
[ClusterFuzzLite]: https://google.github.io/clusterfuzzlite/
[SECURITY.md]: SECURITY.md#reporting

<!-- [`.clang-format`]: .clang-format -->

<!-- markdownlint-disable-file no-bare-urls line-length -->
