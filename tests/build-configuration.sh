#!/usr/bin/env bash
# Exercise the normal build targets in an isolated checkout with one source.
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "${work}"' EXIT
cp Makefile .github/build-info.sh "${work}/"
cd "${work}"
mkdir src
cat >src/probe.c <<'EOF'
#include <stdio.h>

int main(void) {
#ifdef __GLIBC__
    puts("glibc " BUILD_MARKER);
#else
    puts("musl " BUILD_MARKER);
#endif
    return 0;
}
EOF

build() {
	make SRCS=src/probe.c VERSION=v0.8.1 "$@"
}

expect_binary_output() {
	local actual
	actual=$("$1")
	if [[ ${actual} != "$2" ]]; then
		printf '%s reported "%s", expected "%s"\n' "$1" "${actual}" "$2" >&2
		exit 1
	fi
	printf '%s: %s\n' "$1" "${actual}"
}

initial_flags="-std=c11 -DBUILD_MARKER='\"first value\"'"
updated_flags="-std=c11 -DBUILD_MARKER='\"second value\"'"
binary=dist/envctl-linux-amd64

build dist-linux-amd64 LINUX_AMD64_CC=musl-gcc "CFLAGS=${initial_flags}"
expect_binary_output "${binary}" 'musl first value'
build dist-linux-amd64 LINUX_AMD64_CC=cc "CFLAGS=${initial_flags}"
expect_binary_output "${binary}" 'glibc first value'
bash build-info.sh "${binary}" cc
grep -qx 'libc=glibc' dist/build-info-envctl-linux-amd64.txt

build dist-linux-amd64 LINUX_AMD64_CC=cc "CFLAGS=${updated_flags}"
expect_binary_output "${binary}" 'glibc second value'
output=$(build dist-linux-amd64 LINUX_AMD64_CC=cc "CFLAGS=${updated_flags}")
if [[ -n ${output} ]]; then
	printf 'An unchanged configuration rebuilt the binary:\n%s\n' "${output}" >&2
	exit 1
fi
printf 'An unchanged configuration reused the release build.\n'

build envctl CC=cc "CFLAGS=${initial_flags}"
expect_binary_output ./envctl 'glibc first value'
build envctl CC=cc "CFLAGS=${updated_flags}"
expect_binary_output ./envctl 'glibc second value'
