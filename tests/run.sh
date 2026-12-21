#!/usr/bin/env bash
set -u

# The binary under test, from the first argument or ENVCTL.
bin=${1:-${ENVCTL:-}}
[[ -n ${bin} ]] || {
	echo 'usage: run.sh <path-to-envctl>, or set ENVCTL' >&2
	exit 2
}
[[ ${bin} == /* || ${bin} == [A-Za-z]:* ]] || bin=${PWD}/${bin}
[[ -x ${bin} ]] || {
	echo "not executable: ${bin}" >&2
	exit 2
}
readonly bin

root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
readonly root fx=${root}/fixtures

# Keep the worker count explicit and allow serial runs for debugging.
jobs=${ENVCTL_TEST_JOBS:-4}
if [[ ! ${jobs} =~ ^[1-9][0-9]*$ ]] || ((jobs <= 0)); then
	echo 'ENVCTL_TEST_JOBS must be a positive integer' >&2
	exit 2
fi
work=$(mktemp -d) || exit 2
worker_pids=()
cleanup() {
	local pid
	for pid in ${worker_pids[@]+"${worker_pids[@]}"}; do
		kill "${pid}" 2>/dev/null || true
		wait "${pid}" 2>/dev/null || true
	done
	cd /
	rm -rf "${work}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
readonly empty=${work}/.empty
: >"${empty}"

readonly clean_path=/usr/bin:/bin

# Under MSYS2, Git Bash, and Cygwin the binary is native Windows: their ptys
# reach it as pipes, their fifos cannot feed its stdin, and the runtime sorts
# and augments the environment block it hands over.
msys=no
case $(uname -s) in
	MINGW* | MSYS* | CYGWIN*) msys=yes ;;
	*) ;;
esac
readonly msys

# GNU script takes the command as one string, BSD script takes it as argv.
pty_kind=none
if [[ ${msys} == no ]] && command -v script >/dev/null 2>&1; then
	if script --version >/dev/null 2>&1; then
		pty_kind=gnu
	else
		pty_kind=bsd
	fi
fi
readonly pty_kind

nosigpipe=no
if env --ignore-signal=PIPE true >/dev/null 2>&1; then
	nosigpipe=yes
fi
readonly nosigpipe

fifo_ok=no
if [[ ${msys} == no ]] && command -v mkfifo >/dev/null 2>&1 \
	&& mkfifo "${work}/.fifo-probe" >/dev/null 2>&1; then
	fifo_ok=yes
fi
readonly fifo_ok

env_order=yes
[[ ${msys} == yes ]] && env_order=no
readonly env_order

# Some env implementations prepend assignments instead of appending them.
# Probe the launcher independently of envctl so ordered fixtures stay exact.
env_probe=$(env -i ENVCTL_ORDER_FIRST=1 ENVCTL_ORDER_LAST=2) || exit 2
env_reversed=no
[[ ${env_probe} == $'ENVCTL_ORDER_LAST=2\nENVCTL_ORDER_FIRST=1' ]] && env_reversed=yes
readonly env_reversed

declare -i passed=0
declare -a failures=()
declare -a skipped=()

fail_case() {
	local name=$1 known
	for known in ${failures[@]+"${failures[@]}"}; do
		[[ ${known} == "${name}" ]] && return
	done
	failures+=("${name}")
	printf '  FAIL  %s\n' "${name}"
}

# Expectations are byte-exact, so every diff option that ignores whitespace, case,
# blank lines or trailing CR is off limits here; -a keeps a readable diff when a
# fixture looks binary, and -T keeps tab stops honest against the +/- column.
readonly -a diff_opts=(
	-a
	-T
	-u
	-L want
	-L got
)

compare() {
	local name=$1 what=$2 want=$3 got=$4 shown total
	if [[ ! -e ${want} ]]; then
		fail_case "${name}"
		printf '        missing %s expectation\n' "${what}"
		return 1
	fi
	if [[ ! -e ${got} ]]; then
		fail_case "${name}"
		printf '        missing %s result\n' "${what}"
		return 1
	fi
	# Most stderr expectations are empty. Two existing empty regular files
	# are byte-identical without launching cmp.
	if [[ -f ${want} && -f ${got} && ! -s ${want} && ! -s ${got} ]]; then
		return 0
	fi
	if cmp -s "${want}" "${got}"; then
		return 0
	fi
	fail_case "${name}"
	printf '        %s differs\n' "${what}"
	cmp "${want}" "${got}" >"${got}.cmp" 2>&1 || true
	sed \
		-e 's/^.*differ: /first difference at /' \
		-e 's/^cmp: EOF on .* which is empty$/EOF on one input which is empty/' \
		-e 's/^cmp: EOF on .* after byte /EOF after byte /' \
		-e 's/^cmp: EOF on .*$/EOF on one input/' \
		-e 's/^cmp: .*/comparison failed/' \
		-e 's/^/        /' \
		"${got}.cmp"
	diff "${diff_opts[@]}" "${want}" "${got}" >"${got}.diff" 2>&1 || true
	total=$(wc -l <"${got}.diff")
	head -n 14 "${got}.diff" >"${got}.head" || true
	# Fixtures can hold megabyte lines, which CI logs choke on: a line over 200
	# characters shows the 200 around the first difference, with … where cut.
	LC_ALL=C awk -v cmp="${got}.cmp" -v want="${want}" '
		BEGIN {
			# cmp reports the byte and line of the first difference.
			column = 1
			while ((getline l < cmp) > 0)
				if (l ~ /differ:/) { gsub(/,/, "", l); n = split(l, f, " "); byte = f[n - 2]; line = f[n] }
			if (line) {
				for (i = 1; i < line && (getline w < want) > 0; i++) byte -= length(w) + 1
				column = byte
			}
		}
		# Each diff line starts with its marker and a tab (diff -T).
		length($0) <= 202 { print "        " $0; next }
		{
			text = substr($0, 3)
			from = column > 100 ? column - 100 : 1
			printf "        %s%s%s%s\n", substr($0, 1, 2), (from > 1 ? "…" : ""),
				substr(text, from, 200), (from + 199 < length(text) ? "…" : "")
		}' "${got}.head"
	shown=$(wc -l <"${got}.head")
	if ((total > shown)); then
		printf '        ... %d more diff lines\n' "$((total - shown))"
	fi
	return 1
}

run_case() {
	local file=$1 name dir rc want_rc target line
	name=${file##*/}
	name=${name%.case}
	dir=${work}/${name}
	if [[ -f ${dir}/.parse-errors ]]; then
		fail_case "${name}"
		while IFS= read -r line; do printf '        %s\n' "${line}"; done <"${dir}/.parse-errors"
		return
	fi

	local -a argv=() envv=()
	if [[ -f ${dir}/.section.args ]]; then
		while IFS= read -r line; do argv+=("${line}"); done <"${dir}/.section.args"
	fi
	if [[ -f ${dir}/.section.setenv ]]; then
		while IFS= read -r line; do envv+=("${line}"); done <"${dir}/.section.setenv"
	fi

	local base=
	if [[ -f ${dir}/.section.env ]]; then
		target=$(<"${dir}/.section.env")
		base=${target##*/}
		cp "${fx}/${target}" "${dir}/${base}" || {
			fail_case "${name}"
			printf '        cannot copy fixture: %s\n' "${target}"
			return
		}
	fi

	local stdin=/dev/null
	if [[ -f ${dir}/.section.stdin ]]; then
		stdin=${dir}/.section.stdin
	elif [[ -f ${dir}/.section.stdin-file ]]; then
		local rel
		rel=$(<"${dir}/.section.stdin-file")
		stdin=${fx}/${rel}
	elif [[ -f ${dir}/.section.stdin-cmd ]]; then
		bash "${dir}/.section.stdin-cmd" >"${dir}/.stdin" || {
			fail_case "${name}"
			printf '        stdin-cmd failed\n'
			return
		}
		stdin=${dir}/.stdin
	fi

	local mode=plain
	if [[ -f ${dir}/.section.mode ]]; then
		mode=$(<"${dir}/.section.mode")
	fi
	want_rc=0
	if [[ -f ${dir}/.section.exit ]]; then
		want_rc=$(<"${dir}/.section.exit")
	fi

	if [[ ${mode} == pty && ${pty_kind} == none ]]; then
		skipped+=("${name} (no pty available)")
		return
	fi
	if [[ ${mode} == pty ]] && [[ -f ${dir}/.section.stdin || -f ${dir}/.section.stdin-file || -f ${dir}/.section.stdin-cmd ]]; then
		fail_case "${name}"
		printf '        pty mode does not support configured stdin\n'
		return
	fi
	if [[ ${mode} == pty && ${want_rc} =~ ^[0-9]+$ ]] && ((want_rc >= 128)); then
		fail_case "${name}"
		printf '        pty signal-style exit expectation is not portable: %s\n' "${want_rc}"
		return
	fi
	if [[ ${mode} == nosigpipe && ${nosigpipe} == no ]]; then
		skipped+=("${name} (no env --ignore-signal)")
		return
	fi
	if [[ ${mode} == epipe-open && ${fifo_ok} == no ]]; then
		skipped+=("${name} (no usable fifo)")
		return
	fi
	if [[ ${mode} == posix-env && ${env_order} == no ]]; then
		skipped+=("${name} (environment order not preserved)")
		return
	fi
	local first='' second='' third=''
	local -i epipe_input_ok=1
	if [[ ${mode} == epipe-open ]]; then
		{
			IFS= read -r first || epipe_input_ok=0
			if ((epipe_input_ok)); then
				IFS= read -r second || epipe_input_ok=0
			fi
			if ((epipe_input_ok)) && { IFS= read -r third || [[ -n ${third} ]]; }; then
				epipe_input_ok=0
			fi
		} <"${stdin}"
		if ((! epipe_input_ok)); then
			fail_case "${name}"
			printf '        epipe-open stdin needs exactly two newline-terminated lines\n'
			return
		fi
	fi

	# A fifo-file section serves the named fixture through a FIFO, standing in
	# for shell process substitution. {FIFO} in args expands to its relative
	# path, so stderr expectations stay byte-stable.
	local fifo_writer=
	if [[ -f ${dir}/.section.fifo-file ]]; then
		if [[ ${fifo_ok} == no ]]; then
			skipped+=("${name} (no usable fifo)")
			return
		fi
		if [[ ${mode} != plain ]]; then
			fail_case "${name}"
			printf '        fifo-file requires plain mode\n'
			return
		fi
		local frel
		frel=$(<"${dir}/.section.fifo-file")
		mkfifo "${dir}/fifo" || { fail_case "${name}"; return; }
		cat "${fx}/${frel}" >"${dir}/fifo" &
		fifo_writer=$!
		local -i ai
		for ((ai = 0; ai < ${#argv[@]}; ai++)); do
			argv[ai]=${argv[ai]//'{FIFO}'/fifo}
		done
	fi

	# Agent detection reads the environment, so cases run from a clean one and
	# opt into agent behaviour through setenv.
	local -a launch=(env -i "PATH=${clean_path}" ${envv[@]+"${envv[@]}"} "${bin}" ${argv[@]+"${argv[@]}"})
	if [[ ${mode} == posix-env && ${env_reversed} == yes ]]; then
		launch=(env -i)
		local -i ei
		for ((ei = ${#envv[@]} - 1; ei >= 0; ei--)); do
			launch+=("${envv[ei]}")
		done
		launch+=("PATH=${clean_path}" "${bin}" ${argv[@]+"${argv[@]}"})
	fi
	local cmdstr
	case ${mode} in
		plain | posix-env)
			# Each worker owns its current directory; no per-case subshell.
			local previous=${PWD}
			if ! cd "${dir}"; then
				fail_case "${name}"
				return
			fi
			"${launch[@]}" <"${stdin}" >"${dir}/.stdout" 2>"${dir}/.stderr"
			rc=$?
			cd "${previous}" || exit 2
			;;
		pty)
			# The line discipline appends CR to every line, and BSD script
			# echoes the EOF it reads from /dev/null as caret-D plus two
			# erasing backspaces. Strip all of it before comparing;
			# byte-exact line endings are covered by filter-crlf. Keep child
			# and script diagnostics outside the pseudo-terminal.
			: >"${dir}/.stderr"
			if [[ ${pty_kind} == gnu ]]; then
				cmdstr=$(printf '%q ' "${launch[@]}")
				cmdstr+='2>>.stderr'
				(cd "${dir}" && SHELL=${BASH} script -q -e -E never -c "${cmdstr}" /dev/null) \
					<"${stdin}" >"${dir}/.raw" 2>>"${dir}/.stderr"
			else
				(cd "${dir}" && script -q /dev/null \
					/bin/sh -c 'exec 2>>.stderr; exec "$@"' sh "${launch[@]}") \
					<"${stdin}" >"${dir}/.raw" 2>>"${dir}/.stderr"
			fi
			rc=$?
			tr -d '\r\b' <"${dir}/.raw" >"${dir}/.stripped"
			sed -e '1s/^\^D//' -e $'1s/^\x04//' <"${dir}/.stripped" >"${dir}/.stdout"
			;;
		nosigpipe)
			# A reader that closes early, with SIGPIPE ignored, so the write
			# fails with EPIPE instead of the signal killing the process.
			(
				cd "${dir}" || exit 2
				mkfifo .fifo || exit 2
				env --ignore-signal=PIPE "${launch[@]:1}" \
					<"${stdin}" >.fifo 2>.stderr &
				producer=$!
				head -1 <.fifo >.stdout || true
				wait "${producer}"
				producer_rc=$?
				exit "${producer_rc}"
			)
			rc=$?
			;;
		epipe-open)
			# Keep stdin open after the second line. A per-write EPIPE check exits;
			# an EOF-only check blocks until the watchdog kills the producer.
			(
				cd "${dir}" || exit 2
				mkfifo .stdin-fifo .stdout-fifo .watchdog-fifo || exit 2
				exec 3<>.stdin-fifo 4<>.stdout-fifo 5<>.watchdog-fifo || exit 2
				(
					trap '' PIPE
					exec "${launch[@]}"
				) <.stdin-fifo >.stdout-fifo 2>.stderr 3>&- 4>&- 5>&- &
				producer=$!
				printf '%s\n' "${first}" >&3 2>/dev/null 4<&- 5>&- &
				first_writer=$!
				first_out=
				for ((waited = 0; waited < 30; waited++)); do
					chunk=
					if IFS= read -r -t 1 chunk <&4; then
						first_out+=${chunk}$'\n'
						break
					fi
					first_out+=${chunk}
					kill -0 "${producer}" 2>/dev/null && continue
					if IFS= read -r -t 1 chunk <&4; then
						first_out+=${chunk}$'\n'
					else
						first_out+=${chunk}
					fi
					break
				done
				printf '%s' "${first_out}" >.stdout
				exec 4<&-
				kill "${first_writer}" 2>/dev/null || true
				wait "${first_writer}" 2>/dev/null || true
				# Wait on a completion pipe instead of spawning a sleeping child.
				# A fast producer can finish before the watchdog starts reading:
				# the byte remains queued, so there is no signal-handler race.
				(
					if IFS= read -r -t 5 completed <&5; then
						exit 0
					fi
					if kill -0 "${producer}" 2>/dev/null; then
						: >.watchdog-fired
						kill -TERM "${producer}" 2>/dev/null || true
						IFS= read -r -t 1 completed <&5 && exit 0
						kill -KILL "${producer}" 2>/dev/null || true
					fi
				) 3>&- &
				watchdog=$!
				(
					trap '' PIPE
					printf '%s\n' "${second}"
				) >&3 2>/dev/null 5>&- &
				second_writer=$!
				wait "${producer}"
				producer_rc=$?
				kill "${second_writer}" 2>/dev/null || true
				wait "${second_writer}" 2>/dev/null || true
				exec 3>&-
				printf '\n' >&5
				wait "${watchdog}" 2>/dev/null || true
				exec 5>&-
				printf '%s\n' "${producer_rc}" >.producer-status
				[[ ! -e .watchdog-fired ]] || exit 124
				exit "${producer_rc}"
			)
			rc=$?
			;;
		*)
			fail_case "${name}"
			printf '        unknown mode: %s\n' "${mode}"
			return
			;;
	esac

	# A case that never opens the FIFO leaves the writer blocked in open(2);
	# reap it unconditionally so the suite cannot hang.
	if [[ -n ${fifo_writer} ]]; then
		kill "${fifo_writer}" 2>/dev/null || true
		wait "${fifo_writer}" 2>/dev/null || true
	fi

	local ok=1
	if [[ -e ${dir}/.watchdog-fired ]]; then
		fail_case "${name}"
		printf '        epipe-open watchdog killed blocked producer (status %s)\n' \
			"$(<"${dir}/.producer-status")"
		ok=0
	fi
	if [[ ${rc} != "${want_rc}" ]]; then
		fail_case "${name}"
		printf '        exit want %s got %s\n' "${want_rc}" "${rc}"
		ok=0
	fi

	local want_stdout=${empty}
	if [[ -f ${dir}/.section.stdout ]]; then
		want_stdout=${dir}/.section.stdout
	elif [[ -f ${dir}/.section.stdout-file ]]; then
		local wf
		wf=$(<"${dir}/.section.stdout-file")
		want_stdout=${fx}/${wf}
	elif [[ -f ${dir}/.section.stdout-cmd ]]; then
		# The expectation for values the build baked in, computed the same
		# way at run time, from the repo the binary was built in.
		want_stdout=${dir}/.want
		(cd "${root}/.." && bash "${dir}/.section.stdout-cmd") >"${want_stdout}" || {
			fail_case "${name}"
			printf '        stdout-cmd failed\n'
			return
		}
	fi
	compare "${name}" stdout "${want_stdout}" "${dir}/.stdout" || ok=0
	local want_stderr=${empty}
	if [[ -f ${dir}/.section.stderr ]]; then
		want_stderr=${dir}/.section.stderr
	fi
	compare "${name}" stderr "${want_stderr}" "${dir}/.stderr" || ok=0
	if [[ -f ${dir}/.section.file ]]; then
		compare "${name}" "edited file" "${dir}/.section.file" "${dir}/${base}" || ok=0
	fi

	if ((ok)); then
		((++passed))
		[[ -z ${V:-} ]] || printf '  ok    %s\n' "${name}"
	fi
}

# Split the fixture corpus in a single awk invocation. Use relative arguments
# so the Windows command line stays short even with long checkout/temp paths.
case_dirs=()
for case_file in "${root}"/cases/*.case; do
	case_name=${case_file##*/}
	case_dirs+=("./${case_name%.case}")
done
(cd "${work}" && mkdir -p "${case_dirs[@]}") || exit 2
(cd "${root}/cases" && LC_ALL=C CASE_DIR="${work}" awk -f "${root}/case-sections.awk" ./*.case) || exit 2

# A fixture must produce exactly one verdict, even if a setup operation fails.
run_checked_case() {
	local file=$1 name before
	before=$((passed + ${#failures[@]} + ${#skipped[@]}))
	run_case "${file}"
	if ((passed + ${#failures[@]} + ${#skipped[@]} != before + 1)); then
		name=${file##*/}
		fail_case "${name%.case}"
		printf '        case did not report exactly one result\n'
	fi
}

run_worker() {
	local -i index=$1 i
	# The parent alone removes the shared work directory.
	trap - EXIT INT TERM
	for ((i = index; i < ${#ordinary[@]}; i += jobs)); do
		run_checked_case "${ordinary[i]}"
	done
	{
		printf '%s\n' "${passed}"
		local entry
		for entry in ${failures[@]+"${failures[@]}"}; do printf 'F %s\n' "${entry}"; done
		for entry in ${skipped[@]+"${skipped[@]}"}; do printf 'S %s\n' "${entry}"; done
	} >"${work}/worker.${index}.result"
}

if ((jobs == 1)); then
	for case_file in "${root}"/cases/*.case; do
		run_checked_case "${case_file}"
	done
else
	# Only ordinary cases run in parallel. Keep the terminal, pipe/watchdog,
	# and ordered-environment checks serial, outside worker contention.
	ordinary=() special=()
	for case_file in "${root}"/cases/*.case; do
		case_name=${case_file##*/}
		case_dir=${work}/${case_name%.case}
		if [[ -f ${case_dir}/.section.mode || -f ${case_dir}/.section.fifo-file ]]; then
			special+=("${case_file}")
		else
			ordinary+=("${case_file}")
		fi
	done
	((jobs <= ${#ordinary[@]})) || jobs=${#ordinary[@]}
	for ((i = 0; i < jobs; i++)); do
		run_worker "${i}" >"${work}/worker.${i}.log" 2>&1 &
		worker_pids+=("$!")
	done
	for ((i = 0; i < jobs; i++)); do
		# Buffer diagnostics per worker so concurrent output never interleaves.
		worker_rc=0
		wait "${worker_pids[i]}" || worker_rc=$?
		unset 'worker_pids[i]'
		cat "${work}/worker.${i}.log"
		if ((worker_rc != 0)) || [[ ! -f ${work}/worker.${i}.result ]]; then
			printf 'case worker %d failed (status %d)\n' "${i}" "${worker_rc}" >&2
			exit 2
		fi
		{
			IFS= read -r count || exit 2
			((passed += count))
			while IFS= read -r entry; do
				case ${entry} in
					'F '*) failures+=("${entry#F }") ;;
					'S '*) skipped+=("${entry#S }") ;;
					*) exit 2 ;;
				esac
			done
		} <"${work}/worker.${i}.result"
	done
	for case_file in ${special[@]+"${special[@]}"}; do
		run_checked_case "${case_file}"
	done
fi

if ((passed + ${#failures[@]} + ${#skipped[@]} != ${#case_dirs[@]})); then
	printf 'case count mismatch: %d passed, %d failed, %d skipped, %d expected\n' \
		"${passed}" "${#failures[@]}" "${#skipped[@]}" "${#case_dirs[@]}" >&2
	exit 2
fi
printf '\n'
if ((${#skipped[@]})); then
	printf '%d skipped:\n' "${#skipped[@]}"
	printf '  %s\n' "${skipped[@]}"
fi
if ((${#failures[@]} == 0)); then
	printf '%d passed\n' "${passed}"
	exit 0
fi
printf '%d passed, %d FAILED:\n' "${passed}" "${#failures[@]}"
printf '  %s\n' "${failures[@]}"
exit 1
