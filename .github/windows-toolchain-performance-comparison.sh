#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

(($# >= 1)) || {
	echo "usage: $0 <toolchain>=<binary>..." >&2
	exit 2
}

native_path() {
	if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s' "$1"; fi
}

toolchains=()
binaries=()
for pair in "$@"; do
	[[ "${pair}" == *=* && -f "${pair#*=}" ]] || {
		echo "not a <toolchain>=<binary> pair with an existing binary: ${pair}" >&2
		exit 2
	}
	toolchains+=("${pair%%=*}")
	binaries+=("$(native_path "${pair#*=}")")
done

workspace="$(mktemp -d)"
trap 'rm -rf "${workspace}"' EXIT
synthetic_log="$(native_path "${workspace}/synthetic.log")"
large_env_file="$(native_path "${workspace}/large.env")"
edited_env_file="$(native_path "${workspace}/edited.env")"
edited_key=SERVICE_05000_URL

awk -v lines=200000 '
	function pick(set, n,   text, k) {
		text = ""
		for (k = 0; k < n; k++) text = text substr(set, int(rand() * length(set)) + 1, 1)
		return text
	}
	BEGIN {
		srand(63)
		alnum = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
		hex = "0123456789abcdef"
		while (length(filler) < 65536) filler = filler "segment " pick(alnum, 24) " "
		for (i = 1; i <= lines; i++) {
			if (i % 1000 == 0) { print filler "token=ghp_" pick(alnum, 36) " ${{ secrets.LONG_LINE_TOKEN }}"; continue }
			r = i % 20
			if (r == 0) print "export GITHUB_TOKEN=ghp_" pick(alnum, 36)
			else if (r == 1) print "AWS_SECRET_ACCESS_KEY=" pick(alnum, 40)
			else if (r == 2) print "Authorization: Bearer " pick(alnum, 48)
			else if (r == 3) print "DATABASE_URL=postgres://app:" pick(alnum, 20) "@db.internal:5432/app"
			else if (r == 4) print "  password: " pick(alnum, 16)
			else if (r == 5) print "api key cfat_" pick(alnum, 40) pick(hex, 8)
			else if (r == 6) print "        run: deploy --token ${{ secrets.DEPLOY_TOKEN }} --sha ${{ github.sha }}"
			else if (r == 7) print "commit " pick(hex, 40) " merged into master"
			else printf "2026-12-02T15:%02d:%02d.%03dZ INFO request id=%s path=/api/v1/items/%d status=200 duration_ms=%d\n", int(i / 60) % 60, i % 60, i % 1000, pick(hex, 16), i, i % 997
		}
	}' >"${synthetic_log}"

awk -v services=10000 '
	function pick(set, n,   text, k) {
		text = ""
		for (k = 0; k < n; k++) text = text substr(set, int(rand() * length(set)) + 1, 1)
		return text
	}
	BEGIN {
		srand(63)
		alnum = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
		for (i = 1; i <= services; i++) {
			if (i % 10 == 1) printf "\n# services %05d to %05d\n", i, i + 9
			printf "SERVICE_%05d_URL=https://service-%05d.internal:8443/v1\n", i, i
			printf "export SERVICE_%05d_TOKEN=\"%s\"\n", i, pick(alnum, 32)
		}
	}' >"${large_env_file}"

for index in "${!binaries[@]}"; do
	"${binaries[index]}" redact --no-env <"${synthetic_log}" >"${workspace}/redacted-${index}.log"
	cmp "${workspace}/redacted-0.log" "${workspace}/redacted-${index}.log" || {
		echo "${toolchains[index]} and ${toolchains[0]} redact the synthetic log differently" >&2
		exit 1
	}
done

compare_toolchains() {
	local title="$1" arguments="$2" export_file="${workspace}/table.md"
	shift 2
	local commands=() index
	for index in "${!binaries[@]}"; do
		commands+=(--command-name "${toolchains[index]}" "\"${binaries[index]}\" ${arguments}")
	done
	hyperfine --shell=none --style=basic --export-markdown="${export_file}" "$@" "${commands[@]}" >&2
	printf '### %s\n\n' "${title}"
	cat "${export_file}"
	printf '\n'
}

synthetic_log_bytes="$(wc -c <"${synthetic_log}")"
synthetic_log_lines="$(wc -l <"${synthetic_log}")"
large_env_file_bytes="$(wc -c <"${large_env_file}")"
printf 'Synthetic log: %s bytes in %s lines. Large .env: %s bytes.\n\n' \
	"${synthetic_log_bytes}" "${synthetic_log_lines}" "${large_env_file_bytes}"

compare_toolchains "Startup: \`envctl --version\`" '--version' --warmup=20 --runs=1000
compare_toolchains "Filter throughput: \`envctl redact --no-env\` over the synthetic log" 'redact --no-env' \
	--input="${synthetic_log}" --warmup=2 --min-runs=10
compare_toolchains "Read: \`envctl get\` of ${edited_key} in the large .env" "get \"${large_env_file}\" ${edited_key}" \
	--warmup=5 --min-runs=100
compare_toolchains "Edit: \`envctl set\` of ${edited_key} in a copy of the large .env" \
	"set \"${edited_env_file}\" ${edited_key} https://replacement.internal/v2" \
	--prepare="cp \"${large_env_file}\" \"${edited_env_file}\"" --warmup=5 --min-runs=100
compare_toolchains "Edit: \`envctl delete\` of ${edited_key} in a copy of the large .env" \
	"delete \"${edited_env_file}\" ${edited_key}" \
	--prepare="cp \"${large_env_file}\" \"${edited_env_file}\"" --warmup=5 --min-runs=100

printf '### Binary size\n\n| Toolchain | Bytes |\n| :-- | --: |\n'
for index in "${!binaries[@]}"; do
	binary_bytes="$(wc -c <"${binaries[index]}")"
	printf '| %s | %s |\n' "${toolchains[index]}" "${binary_bytes}"
done
