#include "lines.h"
#include "util.h"

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static char *take_line(const char **p, const char *end) {
	const char *nl = memchr(*p, '\n', (size_t)(end - *p));
	const char *e = nl ? nl : end;
	size_t len = (size_t)(e - *p);
	if (len && (*p)[len - 1] == '\r')
		len--;
	char *s = xmalloc(len + 1);
	memcpy(s, *p, len);
	s[len] = '\0';
	*p = nl ? nl + 1 : end;
	return s;
}

static int all_terminated(const Lines *L) {
	for (size_t i = 0; i < L->n;) {
		int unterm = 0;
		size_t span = logical_span(L, i, &unterm);
		if (unterm)
			return 0;
		i += span;
	}
	return 1;
}

static void read_back(const Lines *L, const char *key, size_t kl, const char *want) {
	long active, commented;
	find_defs(L, key, kl, &active, &commented);
	if (active < 0)
		abort();
	int unterm = 0;
	size_t span = logical_span(L, (size_t)active, &unterm);
	if (unterm)
		abort();
	char *raw = join_span(L, (size_t)active, span);
	char *got = decode_value(raw);
	if (!got || strcmp(got, want))
		abort();
	free(got);
	free(raw);
}

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
	if (memchr(data, '\0', size))
		return 0;
	const char *p = (const char *)data, *end = p + size;
	char *key = take_line(&p, end);
	char *val = take_line(&p, end);
	size_t kl = strlen(key);
	Lines L = {0};
	while (p < end)
		lpush(&L, take_line(&p, end));

	for (size_t i = 0; i < L.n;) {
		size_t span = logical_span(&L, i, NULL);
		Assignment a;
		if (parse_assignment(L.v[i], &a)) {
			char *raw = join_span(&L, i, span);
			free(decode_value(raw));
			free(raw);
		}
		i += span;
	}

	if (valid_keychars(key, kl) && all_terminated(&L)) {
		Lines out = act_set(&L, key, kl, val);
		read_back(&out, key, kl, val);
		lines_free_borrowing(&out, &L);
		out = act_disable(&L, key, kl);
		lines_free_borrowing(&out, &L);
		out = act_enable(&L, key, kl);
		lines_free_borrowing(&out, &L);
		out = act_delete(&L, key, kl);
		lines_free_borrowing(&out, &L);
	}

	lines_free(&L);
	free(key);
	free(val);
	return 0;
}
