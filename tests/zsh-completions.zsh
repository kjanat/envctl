# Drive the actual interactive completion widgets in one persistent Zsh.
# Input: one command line per probe; output: numbered raw terminal frames.
set -eu

script=$1
work=$2
zmodload zsh/zpty

zpty -b completion zsh -f -i
trap 'zpty -d completion 2>/dev/null || true' EXIT
trap 'exit 1' INT TERM

# Source a file rather than typing the setup: the ready marker must not appear
# in the echoed setup command before compinit and the generated script finish.
cat > "${work}/zsh.init" <<'INIT'
RPROMPT=
bindkey -e
autoload -Uz compinit
compinit -u -D && source "$1" || exit 1
_probe_end() {
	zle -R
	# Clear the displayed list as well as the buffer: ZLE otherwise redraws
	# the previous probe's candidates on terminals with cursor addressing.
	zle -Rc
	zle -I
	print -r -- ENVCTL_PROBE_DONE
	BUFFER=
	CURSOR=0
}
zle -N _probe_end
# Use an escape sequence rather than a control character such as Ctrl-T,
# which BSD's terminal line discipline consumes as VSTATUS (SIGINFO).
bindkey $'\033[99~' _probe_end
PS1='ENVCTL_READY> '
INIT
zpty -w completion "source ${(q)work}/zsh.init ${(q)script}"

# Wait for an explicit protocol marker, not a heuristic period of silence.
# Keep the partial transcript on timeout; a failed driver must fail the suite.
read_frame() {
	local marker=$1 chunk
	local -i deadline=$((SECONDS + 15))
	REPLY=
	while ((SECONDS < deadline)); do
		if zpty -r -t completion chunk; then
			REPLY+=$chunk
			[[ $REPLY == *"$marker"* ]] && return 0
		else
			zpty -t completion || break
			sleep 0.01
		fi
	done
	print -u2 -r -- "zsh PTY did not produce ${marker}"
	return 1
}

if ! read_frame 'ENVCTL_READY> '; then
	print -r -- "$REPLY" > "${work}/zsh.raw"
	exit 1
fi

integer number=0
while IFS= read -r line; do
	((++number))
	# Tab performs the normal completion. The next widget refreshes the
	# display, emits the end marker and clears the line for the next probe.
	zpty -w -n completion "$line"$'\t\033[99~'
	if ! read_frame ENVCTL_PROBE_DONE; then
		print -u2 -r -- "probe ${number}: ${line}"
		print -r -- "$REPLY" > "${work}/zsh.raw"
		exit 1
	fi
	print -r -- "$REPLY" > "${work}/zsh.${number}.raw"
done
