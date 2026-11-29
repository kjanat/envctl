#!/bin/bash -eu
cc=${CC:?}
cxx=${CXX:?}
work=${WORK:?}
out=${OUT:?}
read -ra cflags <<<"${CFLAGS:?}"
read -ra cxxflags <<<"${CXXFLAGS:?}"
read -ra engine <<<"${LIB_FUZZING_ENGINE:?}"

objs=()
for src in src/*.c; do
	[[ ${src} == src/main.c ]] && continue
	obj="${work}/$(basename "${src}" .c).o"
	"${cc}" "${cflags[@]}" -std=c11 -Isrc -DENVCTL_VERSION='"fuzz"' -c "${src}" -o "${obj}"
	objs+=("${obj}")
done

for harness in fuzz/*_fuzzer.c; do
	name=$(basename "${harness}" .c)
	"${cc}" "${cflags[@]}" -std=c11 -Isrc -c "${harness}" -o "${work}/${name}.o"
	"${cxx}" "${cxxflags[@]}" "${work}/${name}.o" "${objs[@]}" "${engine[@]}" -o "${out}/${name}"
	zip -qj "${out}/${name}_seed_corpus.zip" tests/cases/*.case
done
