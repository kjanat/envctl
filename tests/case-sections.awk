# Split all cases into section files, including empty sections.
# Keep the last line of each section pending: exactly one trailing blank
# is layout, even when a section occurs more than once.
BEGIN {
	n = split("args stdout env stdin-file stdin-cmd stdin setenv stdout-file stdout-cmd file stderr exit mode fifo-file", names, " ")
	for (i = 1; i <= n; i++)
		allowed[names[i]] = 1
}
function finish_case() {
	for (key in paths) {
		if (pending[key] != "")
			print pending[key] > paths[key]
		close(paths[key])
		delete paths[key]
		delete pending[key]
	}
	if (errors != "")
		close(errors)
	sec = ""
	errors = ""
}
FNR == 1 {
	finish_case()
	name = FILENAME
	sub(/^.*\//, "", name)
	sub(/\.case$/, "", name)
	dir = ENVIRON["CASE_DIR"] "/" name
}
/^%% / {
	sec = substr($0, 4)
	if (!(sec in allowed)) {
		errors = dir "/.parse-errors"
		print "unknown section: " sec > errors
		sec = ""
		next
	}
	if (!(sec in paths)) {
		paths[sec] = dir "/.section." sec
		printf "%s", "" > paths[sec]
	}
	next
}
sec != "" {
	if (sec in pending)
		print pending[sec] > paths[sec]
	pending[sec] = $0
}
END {
	finish_case()
}
