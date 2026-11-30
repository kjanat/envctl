#!/usr/bin/env bash
# Records the compiler that built a release binary and the C library it links
# statically, as key=value lines in dist/build-info-<binary>.txt next to it,
# which sbom.mjs reads.
#
# Usage: build-info.sh <binary> <compiler command>...
#   build-info.sh dist/envctl-windows-arm64.exe clang --target=aarch64-w64-windows-gnu
set -euo pipefail
shopt -s inherit_errexit 2>/dev/null || true # bash 4.4+. macOS ships 3.2

binary="$1"
shift
cc=("$@")
name="$(basename "${binary}")"
name="${name%.exe}"
os="${name#envctl-}"
os="${os%%-*}"
out="$(dirname "${binary}")/build-info-${name}.txt"

# the first line of a command's output, even when it fails, as cl without a source file does
first() {
	local text
	text="$("$@" 2>&1)" || true
	text="${text%%$'\n'*}"
	printf '%s' "${text%$'\r'}"
}
# a value from /etc/os-release
os_release() {
	local value
	value="$(sed -n "s/^$1=//p" /etc/os-release)"
	value="${value#\"}"
	printf '%s' "${value%\"}"
}

# cl reads extra options from CL and _CL_, and /nologo there would hide its banner.
banner="$(CL='' _CL_='' first "${cc[@]}" --version)"
# gcc's -dumpversion can be only the major version
case "${banner}" in
	Microsoft*) compiler=MSVC dump= ;;
	Apple\ clang*) compiler="Apple clang" dump=-dumpversion ;;
	*clang*) compiler=clang dump=-dumpversion ;;
	*) compiler=gcc dump=-dumpfullversion ;;
esac
if [[ -n "${dump}" ]]; then
	version="$(first "${cc[@]}" "${dump}")"
else
	version="$(sed -n 's/.* Version \([0-9.]*\).*/\1/p' <<<"${banner}")"
fi
{
	echo "compiler=${compiler}"
	echo "compiler_version=${version}"
	echo "compiler_banner=${banner}"
} >"${out}"

case "${os}" in
	linux)
		# musl defines no macro of its own, so the absence of glibc's means musl
		probe="$(printf '#include <stdio.h>\n#ifdef __GLIBC__\nglibc\n#else\nmusl\n#endif\n' | "${cc[@]}" -E -P -x c -)"
		if [[ "${probe##*$'\n'}" == glibc ]]; then
			libc=glibc pkg=libc6-dev cpe=gnu:glibc license=LGPL-2.1-or-later
			upstream="$(first ldd --version)"
			upstream="${upstream##* }"
		else
			libc=musl pkg=musl-dev cpe=musl-libc:musl license=MIT
			# musl's loader prints its version when run without a program
			loaders=(/lib/ld-musl-*.so.1)
			upstream="$("${loaders[0]}" 2>&1 | sed -n 's/^Version //p' || true)"
		fi
		version="${upstream}"
		purl="pkg:generic/${libc}@${upstream}"
		if command -v dpkg-query >/dev/null; then
			arch="$(dpkg --print-architecture)"
			deb="$(dpkg-query -W -f='${Version}' "${pkg}:${arch}")"
			id="$(os_release ID)"
			release="$(os_release VERSION_ID)"
			# scanners compare the distro's version, which carries its patches
			version="${deb}"
			purl="pkg:deb/${id}/${pkg}@${deb}?arch=${arch}&distro=${id}-${release}"
		fi
		{
			echo "libc=${libc}"
			echo "libc_version=${version}"
			echo "libc_purl=${purl}"
			echo "libc_cpe=cpe:2.3:a:${cpe}:${upstream}:*:*:*:*:*:*:*"
			echo "libc_license=${license}"
		} >>"${out}"
		;;
	freebsd)
		release="$(freebsd-version -u)"
		patch=release
		[[ "${release}" =~ -p([0-9]+)$ ]] && patch="p${BASH_REMATCH[1]}"
		{
			echo "libc=FreeBSD libc"
			echo "libc_version=${release}"
			echo "libc_purl=pkg:generic/freebsd-libc@${release}"
			echo "libc_cpe=cpe:2.3:o:freebsd:freebsd:${release%%-*}:${patch}:*:*:*:*:*:*"
		} >>"${out}"
		;;
	windows)
		# crtversion.h belongs to the Visual C++ toolset whose static runtime is linked
		source="$(mktemp -d)/probe.c"
		printf '#ifdef _MSC_VER\n#include <crtversion.h>\nmsvc _VC_CRT_MAJOR_VERSION . _VC_CRT_MINOR_VERSION . _VC_CRT_BUILD_VERSION\n#else\n#include <_mingw.h>\nmingw __MINGW64_VERSION_STR\n#endif\n' >"${source}"
		# cl preprocesses only files, with -EP rather than -E -P
		if [[ "${compiler}" == MSVC ]]; then
			probe="$("${cc[@]}" -nologo -EP "${source}" 2>/dev/null)"
		else
			probe="$("${cc[@]}" -E -P "${source}")"
		fi
		probe="${probe##*$'\n'}"
		probe="${probe//[\"$'\r']/}"
		read -r runtime version <<<"${probe}"
		version="${version// /}"
		if [[ "${runtime}" == msvc ]]; then
			{
				echo "libc=Microsoft C runtime"
				echo "libc_version=${version}"
				echo "libc_purl=pkg:generic/msvc-runtime@${version}"
			} >>"${out}"
		else
			{
				echo "libc=mingw-w64 runtime"
				echo "libc_version=${version}"
				echo "libc_purl=pkg:generic/mingw-w64@${version}"
			} >>"${out}"
		fi
		;;
	darwin) ;; # libSystem is linked dynamically and ships with macOS
	*)
		echo "Unknown platform in ${binary}" >&2
		exit 1
		;;
esac
cat "${out}"
