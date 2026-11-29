#include "lines.h"
#include "mask.h"
#include "redact.h"
#include "util.h"

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static void feed(const MaskSet *M, MaskStream *ms, ScanState *st, const char *line, size_t len,
                 const char *eol, size_t eollen, char **scan, size_t *scan_cap, char **lit,
                 size_t *lit_cap) {
	size_t n = 0;
	if (scan_text_line(line, len, eol, eollen, scan, scan_cap, &n, st))
		maskstream_apply(M, ms, *scan, n, 0, lit, lit_cap);
}

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
	const char *in = (const char *)data;
	Lines L = {0};
	for (size_t s = 0; s < size;) {
		const char *nl = memchr(in + s, '\n', size - s);
		size_t e = nl ? (size_t)(nl - in) : size;
		size_t len = e - s;
		if (len && in[s + len - 1] == '\r')
			len--;
		char *line = xmalloc(len + 1);
		memcpy(line, in + s, len);
		line[len] = '\0';
		lpush(&L, line);
		s = e + 1;
	}

	MaskSet M;
	MaskStream ms;
	ScanState st;
	char *scan = NULL, *lit = NULL;
	size_t scan_cap = 0, lit_cap = 0;
	maskset_init(&M);
	maskstream_init(&ms);
	scan_state_init(&st);
	maskset_load_lines(&M, &L);
	maskset_build(&M);

	for (size_t s = 0; s < size;) {
		const char *nl = memchr(in + s, '\n', size - s);
		size_t e = nl ? (size_t)(nl - in) : size;
		int crlf = nl && e > s && in[e - 1] == '\r';
		size_t len = e - s - (size_t)crlf;
		feed(&M, &ms, &st, in + s, len, crlf ? "\r\n" : "\n", nl ? (crlf ? 2u : 1u) : 0, &scan,
		     &scan_cap, &lit, &lit_cap);
		s = e + 1;
	}

	size_t n = 0;
	if (scan_text_finish(&scan, &scan_cap, &n, &st))
		maskstream_apply(&M, &ms, scan, n, 0, &lit, &lit_cap);
	maskstream_apply(&M, &ms, NULL, 0, 1, &lit, &lit_cap);

	scan_state_free(&st);
	maskstream_free(&ms);
	maskset_free(&M);
	lines_free(&L);
	free(scan);
	free(lit);
	return 0;
}
