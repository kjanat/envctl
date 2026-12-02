#define _GNU_SOURCE
#include "redact.h"

#include "agent.h"
#include "entropy.h"
#include "util.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Segment boundaries are '_', the lower-to-upper transition of camelCase, and
 * either edge of a digit run, so secretAccessKey, SECRET_ACCESS_KEY, and
 * sha512passwd all split the same way. */
static int seg_break_before(const char *k, const char *p) {
	if (p == k || p[-1] == '_')
		return 1;
	if (!isdigit((unsigned char)p[-1]) != !isdigit((unsigned char)p[0]))
		return 1;
	return isupper((unsigned char)p[0]) && !isupper((unsigned char)p[-1]);
}

static int seg_break_after(const char *p, size_t n) {
	if (p[n] == '\0' || p[n] == '_')
		return 1;
	if (!isdigit((unsigned char)p[n - 1]) != !isdigit((unsigned char)p[n]))
		return 1;
	return isupper((unsigned char)p[n]) && !isupper((unsigned char)p[n - 1]);
}

static int paranoid;

void redact_set_paranoid(int on) { paranoid = on; }

static int starts_ci(const char *p, const char *w) {
	for (size_t i = 0; w[i]; i++) {
		unsigned char a = (unsigned char)p[i];
		if (!a || toupper(a) != toupper((unsigned char)w[i]))
			return 0;
	}
	return 1;
}

/* Case-insensitive segment match: (^|_|camel)seg(_|camel|$). */
static int has_segment_ci(const char *k, const char *seg) {
	size_t n = strlen(seg);
	if (!n)
		return 0;
	for (const char *p = k; *p; p++) {
		if (starts_ci(p, seg) && seg_break_before(k, p) && seg_break_after(p, n))
			return 1;
	}
	return 0;
}

/* Trailing segment with something before it: the camelCase twin of "_SEG". */
static int final_segment_ci(const char *k, const char *seg) {
	size_t kn = strlen(k), n = strlen(seg);
	if (!n || kn <= n)
		return 0;
	const char *p = k + kn - n;
	for (size_t i = 0; i < n; i++) {
		if (toupper((unsigned char)p[i]) != toupper((unsigned char)seg[i]))
			return 0;
	}
	return seg_break_before(k, p);
}

static int ends_with_ci_n(const char *k, size_t kn, const char *suf) {
	size_t sn = strlen(suf);
	if (!sn || kn < sn)
		return 0;
	for (size_t i = 0; i < sn; i++) {
		if (toupper((unsigned char)k[kn - sn + i]) != toupper((unsigned char)suf[i]))
			return 0;
	}
	return 1;
}

static int ends_with_ci(const char *k, const char *suf) {
	return ends_with_ci_n(k, strlen(k), suf);
}

static const char *last_segment(const char *k) {
	const char *last = k;
	for (const char *p = k; *p; p++) {
		if (seg_break_before(k, p))
			last = p;
	}
	return last;
}

static int compound_word_ci(const char *k, const char *w) {
	return has_segment_ci(k, w) || ends_with_ci(last_segment(k), w);
}

static int strong_word_ci(const char *k, const char *w) {
	char plural[32];
	size_t n = strlen(w);
	if (compound_word_ci(k, w))
		return 1;
	if (!n || n + 2 > sizeof(plural))
		return 0;
	memcpy(plural, w, n);
	plural[n] = 'S';
	plural[n + 1] = '\0';
	return compound_word_ci(k, plural);
}

static int compound_pair_ci(const char *k, const char *head, const char *tail) {
	const char *seg = last_segment(k);
	size_t sn = strlen(seg), tn = strlen(tail);
	if (!tn || sn <= tn || !ends_with_ci_n(seg, sn, tail))
		return 0;
	return ends_with_ci_n(seg, sn - tn, head);
}

static const char *mem_find(const char *h, size_t hn, const char *needle) {
	size_t nn = strlen(needle);
	if (!nn || hn < nn)
		return NULL;
	for (size_t i = 0; i + nn <= hn; i++) {
		if (memcmp(h + i, needle, nn) == 0)
			return h + i;
	}
	return NULL;
}

static int mem_prefix(const char *h, size_t hn, const char *pfx) {
	size_t pn = strlen(pfx);
	return hn >= pn && memcmp(h, pfx, pn) == 0;
}

static int mem_prefix_ci(const char *h, size_t hn, const char *pfx) {
	size_t pn = strlen(pfx);
	if (hn < pn)
		return 0;
	for (size_t i = 0; i < pn; i++) {
		if (toupper((unsigned char)h[i]) != toupper((unsigned char)pfx[i]))
			return 0;
	}
	return 1;
}

static int actions_context(const char *w, size_t n) {
	static const char *const names[] = {"github", "env",   "vars",  "secrets",
	                                    "inputs", "steps", "needs", "matrix",
	                                    "runner", "job",   "jobs",  "strategy"};
	size_t k = 0;
	while (k < n && w[k] != '.' && w[k] != '*')
		k++;
	for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
		if (strlen(names[i]) == k && mem_prefix_ci(w, k, names[i]))
			return 1;
	}
	return 0;
}

static int actions_expression_keyword(const char *w, size_t n) {
	return (n == 4 && (memcmp(w, "true", 4) == 0 || memcmp(w, "null", 4) == 0)) ||
	       (n == 5 && memcmp(w, "false", 5) == 0);
}

/* Length of a `${{ ... }}` expression that only combines context references,
 * such as `${{ secrets.TOKEN || github.token }}`. A literal, as in `${{ 12345678 }}`,
 * is the value itself, so an expression without a reference or with a number is 0. */
static size_t actions_expression(const char *b, size_t bn) {
	if (!mem_prefix(b, bn, "${{"))
		return 0;
	int context = 0;
	size_t word = 0;
	for (size_t i = 3; i + 1 < bn; i++) {
		unsigned char c = (unsigned char)b[i];
		int wordch = isalnum(c) || (c && strchr("_-.*", c));
		if (word && !wordch) {
			size_t next = i;
			while (next < bn && (b[next] == ' ' || b[next] == '\t'))
				next++;
			if (actions_context(b + word, i - word))
				context = 1;
			else if (!(next < bn && b[next] == '(') &&
			         !actions_expression_keyword(b + word, i - word))
				return 0;
			word = 0;
		}
		if (b[i] == '}' && b[i + 1] == '}')
			return context ? i + 2 : 0;
		if (wordch) {
			if (!word && isdigit(c))
				return 0;
			if (!word)
				word = i;
		} else if (!c || !strchr(" \t|&!()[],=<>", c)) {
			return 0;
		}
	}
	return 0;
}

static int whole_actions_expression(const char *b, size_t bn) {
	return bn != 0 && actions_expression(b, bn) == bn;
}

static int pathish_key_suffix(const char *k) {
	return final_segment_ci(k, "FILE") || final_segment_ci(k, "PATH") ||
	       final_segment_ci(k, "ENDPOINT") || final_segment_ci(k, "NAME") ||
	       final_segment_ci(k, "VERSION") || final_segment_ci(k, "LENGTH") ||
	       final_segment_ci(k, "DIR") || final_segment_ci(k, "HOME");
}

static int identifier_key_suffix(const char *k) { return final_segment_ci(k, "ID"); }

static int webhook_key_name(const char *k) {
	return strong_word_ci(k, "WEBHOOK") && !identifier_key_suffix(k) &&
	       !final_segment_ci(k, "NAME");
}

static int qualified_key_name(const char *k) {
	static const char *const qual[] = {
	    "API",    "ACCESS", "SECRET",  "PRIVATE", "AUTH",   "SIGNING",   "ENCRYPTION",
	    "MASTER", "CLIENT", "SESSION", "APP",     "SHARED", "PRESHARED", NULL,
	};
	int keyed = has_segment_ci(k, "KEY") || has_segment_ci(k, "KEYS");
	for (int i = 0; qual[i]; i++) {
		if (keyed && has_segment_ci(k, qual[i]))
			return 1;
		if (compound_pair_ci(k, qual[i], "KEY") || compound_pair_ci(k, qual[i], "KEYS"))
			return 1;
	}
	return 0;
}

static int strong_secret_key_name(const char *k) {
	static const char *const words[] = {
	    "PASSWORD", "PASSPHRASE",   "SECRET",   "TOKEN", "CREDENTIAL",
	    "KEYSTORE", "PRESHAREDKEY", "MNEMONIC", NULL,
	};
	static const struct {
		const char *head;
		const char *tail;
	} pairs[] = {
	    {"DATABASE", "URL"}, {"DB", "URL"}, {"CONNECTION", "STRING"},
	    {"SEED", "PHRASE"},  {NULL, NULL},
	};
	if (webhook_key_name(k))
		return 1;
	for (int i = 0; words[i]; i++) {
		if (strong_word_ci(k, words[i]))
			return 1;
	}
	if (has_segment_ci(k, "PASSWD") || has_segment_ci(k, "PWD") || has_segment_ci(k, "PASS") ||
	    has_segment_ci(k, "DSN") || has_segment_ci(k, "PKCS12") || has_segment_ci(k, "P12") ||
	    has_segment_ci(k, "PFX") || has_segment_ci(k, "PSK"))
		return 1;
	for (int i = 0; pairs[i].head; i++) {
		if (has_segment_ci(k, pairs[i].head) && has_segment_ci(k, pairs[i].tail))
			return 1;
		if (compound_pair_ci(k, pairs[i].head, pairs[i].tail))
			return 1;
	}
	return qualified_key_name(k);
}

static int suspicious_key_name(const char *k) {
	if (strong_secret_key_name(k))
		return 1;
	if (identifier_key_suffix(k))
		return 0;
	return has_segment_ci(k, "KEY") || has_segment_ci(k, "API") || has_segment_ci(k, "AUTH") ||
	       has_segment_ci(k, "BEARER") || has_segment_ci(k, "ACCESS") ||
	       has_segment_ci(k, "CRED") || has_segment_ci(k, "PASS") || has_segment_ci(k, "JWT") ||
	       has_segment_ci(k, "OAUTH") || has_segment_ci(k, "SESSION") ||
	       has_segment_ci(k, "COOKIE");
}

static int digestish_key_name(const char *k) {
	static const char *const words[] = {
	    "SHA",      "SHA1", "SHA256", "SHA512",   "HASH", "DIGEST",
	    "CHECKSUM", "ETAG", "COMMIT", "REVISION", "SRI",  NULL,
	};
	size_t kn = strlen(k);
	for (int i = 0; words[i]; i++) {
		size_t wn = strlen(words[i]);
		if (kn < wn || !ends_with_ci(k, words[i]))
			continue;
		if (kn == wn || seg_break_before(k, k + kn - wn))
			return 1;
	}
	return 0;
}

static int is_trivial_word(const char *v, size_t n) {
	/* "read" and "write" join the list for the access levels a permissions
	 * block grants — id-token: write is a GitHub Actions scope, not a token. */
	static const char *const trivial[] = {
	    "",        "0",        "1",         "true",      "false",      "yes",         "no",
	    "on",      "off",      "debug",     "info",      "warn",       "error",       "trace",
	    "null",    "none",     "localhost", "127.0.0.1", "production", "development", "test",
	    "staging", "changeme", "read",      "write",     NULL,
	};
	for (int i = 0; trivial[i]; i++) {
		const char *t = trivial[i];
		if (strlen(t) != n)
			continue;
		size_t j = 0;
		for (; j < n; j++) {
			if (toupper((unsigned char)v[j]) != toupper((unsigned char)t[j]))
				break;
		}
		if (j == n)
			return 1;
	}
	return 0;
}

static int is_trivial_value(const char *v, size_t n) {
	if (is_trivial_word(v, n))
		return 1;
	if (n) {
		size_t i = 0;
		if (v[0] == '-' || v[0] == '+')
			i++;
		if (i < n) {
			size_t j = i;
			while (j < n && isdigit((unsigned char)v[j]))
				j++;
			if (j == n && n <= 6)
				return 1;
		}
	}
	return 0;
}

static int is_pem_private_n(const char *b, size_t bn) {
	return mem_find(b, bn, "BEGIN") != NULL && mem_find(b, bn, "PRIVATE KEY") != NULL;
}

int is_pem_private(const char *v) { return is_pem_private_n(v, strlen(v)); }

static size_t lead_ws_n(const char *in, size_t n);

static int standalone_public_pem(const char *b, size_t bn) {
	static const char *const pub[] = {
	    "CERTIFICATE REQUEST", "CERTIFICATE", "PUBLIC KEY", "RSA PUBLIC KEY", "EC PUBLIC KEY", NULL,
	};
	size_t i = lead_ws_n(b, bn);
	if (!mem_prefix(b + i, bn - i, "-----BEGIN "))
		return 0;
	const char *s = b + i + 11;
	size_t left = bn - i - 11;
	const char *e = mem_find(s, left, "-----");
	if (!e)
		return 0;
	size_t ln = (size_t)(e - s);
	for (int k = 0; pub[k]; k++) {
		if (strlen(pub[k]) != ln || memcmp(s, pub[k], ln) != 0)
			continue;
		char end[64];
		int m = snprintf(end, sizeof(end), "-----END %s-----", pub[k]);
		return m > 0 && (size_t)m < sizeof(end) && mem_find(e, (size_t)(b + bn - e), end) != NULL;
	}
	return 0;
}

/* Go's DSN grammar wraps the host in a protocol instead of a scheme:
 * user:pass@tcp(host:port)/db. */
static int go_dsn_host(const char *b, size_t bn, const char *at) {
	size_t left = (size_t)(b + bn - (at + 1));
	return mem_prefix(at + 1, left, "tcp(") || mem_prefix(at + 1, left, "unix(");
}

static int is_credentialed_url(const char *b, size_t bn) {
	const char *scheme = mem_find(b, bn, "://");
	const char *userinfo;
	int schemed = scheme != NULL, relative = 0;
	if (schemed) {
		userinfo = scheme + 3;
	} else if (mem_prefix(b, bn, "//")) {
		relative = 1;
		userinfo = b + 2;
	} else {
		userinfo = b;
	}
	const char *end = b + bn;
	const char *at = NULL;
	const char *colon = NULL;
	for (const char *p = userinfo; p < end; p++) {
		if (*p == '/')
			break;
		if (*p == '@') {
			at = p;
			break;
		}
		if (*p == ':' && !colon)
			colon = p;
	}
	if (!at || at == userinfo)
		return 0;
	const char *secret_part = colon ? colon + 1 : userinfo;
	size_t secret_len = (size_t)(at - secret_part);
	if (secret_len && actions_expression(secret_part, secret_len) == secret_len)
		return colon && should_mask_token(userinfo, (size_t)(colon - userinfo));
	if (colon)
		return schemed || relative || go_dsn_host(b, bn, at);
	/* Token-as-username: git remotes print PAT-embedded URLs this way. A real
	 * login name before '@' is short and rarely worth masking. */
	size_t un = (size_t)(at - userinfo);
	return schemed && un >= 8 && !is_trivial_value(userinfo, un);
}

static int is_plain_path(const char *b, size_t bn) {
	if (!bn || is_credentialed_url(b, bn))
		return 0;
	if (b[0] == '/' || b[0] == '\\')
		return 1;
	if (b[0] == '.' && bn >= 2 &&
	    (b[1] == '/' || b[1] == '\\' || (b[1] == '.' && bn >= 3 && (b[2] == '/' || b[2] == '\\'))))
		return 1;
	if (bn >= 3 && ((b[0] >= 'A' && b[0] <= 'Z') || (b[0] >= 'a' && b[0] <= 'z')) && b[1] == ':' &&
	    (b[2] == '\\' || b[2] == '/'))
		return 1;
	return 0;
}

static int is_b64url_char(unsigned char c) { return isalnum(c) || c == '-' || c == '_'; }

/* Three dotted segments is the compact serialization, but it is also the shape
 * of an ordinary identifier chain: a CI expression like steps.publish.outputs
 * is three segments and 21 characters. What a JWT adds is that its first two
 * segments are a base64url JSON object — the header and the claims set — so
 * both open with the encoding of '{' and the byte after it, "ey". */
static int jwt_json_segment(const char *b, size_t n) {
	return n >= 2 && b[0] == 'e' && b[1] == 'y';
}

static int is_jwt_shape(const char *b, size_t bn) {
	if (bn < 20)
		return 0;
	size_t i = 0;
	int segs = 0;
	while (i < bn) {
		size_t s = i;
		while (i < bn && b[i] != '.') {
			if (!is_b64url_char((unsigned char)b[i]))
				return 0;
			i++;
		}
		if (i == s)
			return 0;
		segs++;
		if (segs <= 2 && !jwt_json_segment(b + s, i - s))
			return 0;
		if (i < bn && b[i] == '.')
			i++;
		else
			break;
	}
	return segs == 3 && i == bn;
}

/* Body alphabets. A token issuer picks one and stays in it, so the alphabet
 * is as much a part of the format as the marker that opens it. */
enum {
	TB_B62 = 0,        /* base62, the default token alphabet */
	TB_DASH = 1u << 0, /* '-' */
	TB_UNDER = 1u << 1,
	TB_DOT = 1u << 2,
	TB_B64 = 1u << 3,   /* '+', '/', '=' */
	TB_UPPER = 1u << 4, /* upper case and digits only */
};

typedef struct {
	const char *pfx;
	size_t min; /* shortest body the format ever issues, with margin */
	unsigned body;
} TokenMarker;

static int token_body_char(unsigned char c, unsigned body) {
	if (body & TB_UPPER)
		return isdigit(c) || (c >= 'A' && c <= 'Z');
	if (isalnum(c))
		return 1;
	if ((body & TB_DASH) && c == '-')
		return 1;
	if ((body & TB_UNDER) && c == '_')
		return 1;
	if ((body & TB_DOT) && c == '.')
		return 1;
	return (body & TB_B64) && (c == '+' || c == '/' || c == '=');
}

/* The leading run is measured, not required to reach the end: a token quoted
 * in prose or pasted into a URL keeps whatever trails it. */
static int token_body_run(const char *b, size_t bn, size_t off, const TokenMarker *m) {
	size_t run = 0;
	while (off + run < bn && token_body_char((unsigned char)b[off + run], m->body))
		run++;
	return run >= m->min;
}

/* A marker alone is not a token. Whole namespaces of ordinary variables open
 * with one — npm hands every script it runs npm_command, npm_config_*, and
 * npm_package_* — so each marker also states the body it introduces: the
 * opaque run its issuer always puts right after it. */
static int known_token_prefix(const char *b, size_t bn) {
	static const TokenMarker mark[] = {
	    {"ghp_", 20, TB_B62},
	    {"gho_", 20, TB_B62},
	    {"ghu_", 20, TB_B62},
	    {"ghs_", 20, TB_B62},
	    {"ghr_", 20, TB_B62},
	    {"github_pat_", 20, TB_B62 | TB_UNDER},
	    {"glpat-", 16, TB_B62 | TB_DASH | TB_UNDER},
	    {"gpat-", 16, TB_B62 | TB_DASH | TB_UNDER},
	    {"sk-ant-", 16, TB_B62 | TB_DASH | TB_UNDER},
	    {"sk-proj-", 16, TB_B62 | TB_DASH | TB_UNDER},
	    {"sk-live-", 16, TB_B62},
	    {"sk_live_", 16, TB_B62},
	    {"rk_live_", 16, TB_B62},
	    {"sk_test_", 16, TB_B62},
	    {"rk_test_", 16, TB_B62},
	    {"xoxb-", 16, TB_B62 | TB_DASH},
	    {"xoxp-", 16, TB_B62 | TB_DASH},
	    {"xoxa-", 16, TB_B62 | TB_DASH},
	    {"xoxr-", 16, TB_B62 | TB_DASH},
	    {"xoxs-", 16, TB_B62 | TB_DASH},
	    /* npm issues base62(uuid): 36 characters, never a '_' or a '-'. */
	    {"npm_", 24, TB_B62},
	    {"pypi-", 16, TB_B62 | TB_DASH | TB_UNDER},
	    {"dop_v1_", 32, TB_B62},
	    {"whsec_", 16, TB_B62},
	    /* Cloudflare: 40 alphanumerics, then an 8-character hex CRC32. */
	    {"cfk_", 40, TB_B62},
	    {"cfut_", 40, TB_B62},
	    {"cfat_", 40, TB_B62},
	    {"cfast_", 40, TB_B62},
	    {"AGE-SECRET-KEY-1", 16, TB_B62},
	    {"AKIA", 16, TB_UPPER},
	    {"ASIA", 16, TB_UPPER},
	    {"ABIA", 16, TB_UPPER},
	    {"ACCA", 16, TB_UPPER},
	    {"AIza", 24, TB_B62 | TB_DASH | TB_UNDER},
	    {"SG.", 24, TB_B62 | TB_DASH | TB_UNDER | TB_DOT},
	    {"LS0tLS1", 8, TB_B62 | TB_B64},
	    /* Vendor-neutral secret-key convention, so the body carries the weight. */
	    {"sk-", 17, TB_B62 | TB_DASH | TB_UNDER},
	    {NULL, 0, TB_B62},
	};
	for (int i = 0; mark[i].pfx; i++) {
		if (mem_prefix(b, bn, mark[i].pfx) && token_body_run(b, bn, strlen(mark[i].pfx), &mark[i]))
			return 1;
	}
	return 0;
}

static int aws_access_key_shape(const char *b, size_t bn) {
	if (bn != 20 || !mem_prefix(b, bn, "A3T"))
		return 0;
	for (size_t i = 3; i < bn; i++) {
		unsigned char c = (unsigned char)b[i];
		if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')))
			return 0;
	}
	return 1;
}

static int is_uuid_shape(const char *b, size_t bn) {
	static const int dashes[] = {8, 13, 18, 23, -1};
	if (bn != 36)
		return 0;
	for (int i = 0; dashes[i] >= 0; i++) {
		if (b[dashes[i]] != '-')
			return 0;
	}
	for (size_t i = 0; i < bn; i++) {
		if (b[i] == '-')
			continue;
		if (!isxdigit((unsigned char)b[i]))
			return 0;
	}
	return 1;
}

static int is_authz_char(unsigned char c) {
	return isalnum(c) || c == '+' || c == '/' || c == '=' || c == '.' || c == '_' || c == '-';
}

static int authorization_value(const char *b, size_t bn, int explicit_key) {
	static const char *const scheme[] = {"Bearer", "Basic", NULL};
	size_t i = 0;
	int explicit = explicit_key;
	if (mem_prefix_ci(b, bn, "Authorization:")) {
		explicit = 1;
		i = strlen("Authorization:");
		while (i < bn && (b[i] == ' ' || b[i] == '\t'))
			i++;
	}
	for (int s = 0; scheme[s]; s++) {
		if (!mem_prefix_ci(b + i, bn - i, scheme[s]))
			continue;
		size_t j = i + strlen(scheme[s]);
		if (j >= bn || (b[j] != ' ' && b[j] != '\t'))
			continue;
		while (j < bn && (b[j] == ' ' || b[j] == '\t'))
			j++;
		size_t k = j;
		while (k < bn && is_authz_char((unsigned char)b[k]))
			k++;
		size_t min = explicit ? (s == 1 ? 4u : 1u) : 8u;
		if (k - j >= min)
			return 1;
	}
	return 0;
}

/* A byte that cannot appear inside a URL, so a URL may begin after it. */
static int url_boundary_char(unsigned char c) {
	return isspace(c) || strchr("\"'`<>,;()[]{}|\\=", c) != NULL;
}

/* The host must open the authority. A plain substring search let both
 * not-hooks.slack.com and example.com/hooks.slack.com borrow the match, the
 * second because a path segment is free to look exactly like a hostname. So
 * the only bytes that may precede the host are the scheme's "://", a userinfo
 * "@", or something no URL can contain. Notably not '/'. The trailing path in
 * each pattern already anchors the right-hand side. */
static const char *host_at_authority(const char *b, size_t bn, const char *host) {
	size_t hn = strlen(host);
	for (size_t i = 0; i + hn <= bn; i++) {
		if (memcmp(b + i, host, hn) != 0)
			continue;
		if (i == 0 || b[i - 1] == '@' || url_boundary_char((unsigned char)b[i - 1]))
			return b + i;
		if (i >= 3 && memcmp(b + i - 3, "://", 3) == 0)
			return b + i;
	}
	return NULL;
}

/* A webhook whose URL is itself the credential. The trailing secret segment
 * must be present, so a bare host stays visible. */
static int is_webhook_url_shape(const char *b, size_t bn) {
	static const char *const hosts[] = {
	    "hooks.slack.com/services/", "hooks.slack.com/workflows/",   "hooks.slack.com/triggers/",
	    "discord.com/api/webhooks/", "discordapp.com/api/webhooks/", NULL,
	};
	for (int i = 0; hosts[i]; i++) {
		const char *p = host_at_authority(b, bn, hosts[i]);
		if (!p)
			continue;
		const char *tail = p + strlen(hosts[i]);
		const char *end = tail;
		while (end < b + bn && *end != '?' && *end != '#')
			end++;
		const char *last = NULL;
		for (const char *q = tail; q < end; q++) {
			if (*q == '/')
				last = q;
		}
		if (last && last != tail && (size_t)(end - last - 1) >= 8)
			return 1;
	}
	return 0;
}

/* Query pairs with no scheme and no '?' to anchor on; Azure SAS tokens are
 * handed around in this form. */
static int query_string_shape(const char *b, size_t bn) {
	size_t i = 0;
	int pairs = 0;
	while (i < bn) {
		size_t ns = i;
		while (i < bn && b[i] != '=' && b[i] != '&' && b[i] != ';')
			i++;
		if (i == bn || b[i] != '=' || i == ns)
			return 0;
		for (size_t j = ns; j < i; j++) {
			unsigned char c = (unsigned char)b[j];
			if (!isalnum(c) && c != '_' && c != '-' && c != '.')
				return 0;
		}
		while (i < bn && b[i] != '&' && b[i] != ';')
			i++;
		pairs++;
		if (i < bn)
			i++;
	}
	return pairs > 0;
}

/* The length of `${{ ... }}` at in, safe or not; braces inside '...' don't close it. */
static size_t actions_expression_span(const char *in, size_t n) {
	if (!mem_prefix(in, n, "${{"))
		return 0;
	int quoted = 0;
	for (size_t i = 3; i < n; i++) {
		if (in[i] == '\'')
			quoted = !quoted;
		else if (!quoted && in[i] == '}' && i + 1 < n && in[i + 1] == '}')
			return i + 2;
	}
	return n;
}

static size_t url_parameter_end(const char *b, size_t bn, size_t start) {
	size_t end = start;
	while (end < bn) {
		size_t expression = b[end] == '$' ? actions_expression_span(b + end, bn - end) : 0;
		if (expression)
			end += expression;
		else if (isspace((unsigned char)b[end]) || b[end] == '&' || b[end] == ';' || b[end] == '#')
			break;
		else
			end++;
	}
	return end;
}

static const char *value_body_n(const char *raw, size_t n, size_t *len);
static int is_redaction_marker(const char *b, size_t bn);

static int url_sensitive_param(const char *b, size_t bn) {
	static const struct {
		const char *name;
		int bare; /* matchable with no scheme to anchor on */
	} names[] = {
	    {"token", 1},
	    {"api_key", 1},
	    {"apikey", 1},
	    {"access_token", 1},
	    {"refresh_token", 1},
	    {"id_token", 1},
	    {"signature", 1},
	    {"sig", 1},
	    {"key", 0},
	    {"secret", 1},
	    {"password", 1},
	    {"x-amz-signature", 1},
	    {"x-amz-credential", 1},
	    {"x-amz-security-token", 1},
	    {NULL, 0},
	};
	int schemed = mem_find(b, bn, "://") != NULL;
	size_t start = 0;
	if (schemed) {
		while (start < bn && b[start] != '?')
			start++;
		if (start == bn)
			return 0;
		start++;
	} else if (!query_string_shape(b, bn)) {
		return 0;
	}
	while (start < bn) {
		size_t end = url_parameter_end(b, bn, start);
		size_t eq = start;
		while (eq < end && b[eq] != '=')
			eq++;
		if (eq < end) {
			size_t nn = eq - start, vn = end - eq - 1;
			const char *value = b + eq + 1;
			if (!schemed)
				value = value_body_n(value, vn, &vn);
			for (int i = 0; names[i].name; i++) {
				if (!schemed && !names[i].bare)
					continue;
				if (strlen(names[i].name) != nn || !mem_prefix_ci(b + start, nn, names[i].name))
					continue;
				if (vn >= 8 && !is_trivial_value(value, vn) &&
				    !whole_actions_expression(value, vn) && !is_redaction_marker(value, vn))
					return 1;
				break;
			}
		}
		if (end < bn && (b[end] == '#' || isspace((unsigned char)b[end])))
			break;
		start = end + 1;
	}
	return 0;
}

static size_t shell_word_end(const char *in, size_t n, size_t i, char enclosing);
static char enclosing_quote(const char *in, size_t i);
static size_t connection_string_field_end(const char *b, size_t bn, size_t start);
static int is_keychar(unsigned char c);

static size_t connection_string_password_key_length(const char *b, size_t bn) {
	static const char *const names[] = {
	    "password=", "pwd=", "sslkey=", "sslpassword=", "accountkey=", "sharedaccesskey=", NULL,
	};
	for (int i = 0; names[i]; i++) {
		if (mem_prefix_ci(b, bn, names[i]))
			return strlen(names[i]);
	}
	return 0;
}

static int follows_connection_string_field(const char *b, size_t start) {
	while (start && isspace((unsigned char)b[start - 1]))
		start--;
	if (!start || b[start - 1] != ';')
		return 0;
	size_t i = start - 1;
	while (i && b[i - 1] != ';' && b[i - 1] != '=')
		i--;
	if (!i || b[i - 1] != '=')
		return 0;
	size_t key_end = --i;
	while (i && is_keychar((unsigned char)b[i - 1]))
		i--;
	return i != key_end;
}

static size_t assignment_expression_end(const char *b, size_t bn, size_t key_start,
                                        size_t value_start, size_t expression_end) {
	size_t prefix_len = value_start - key_start;
	if (mem_find(b + key_start, prefix_len, "://") && memchr(b + key_start, '?', prefix_len))
		return url_parameter_end(
		    b, shell_word_end(b, bn, expression_end, enclosing_quote(b, key_start)),
		    expression_end);
	if (connection_string_password_key_length(b + key_start, prefix_len) == prefix_len &&
	    follows_connection_string_field(b, key_start))
		return connection_string_field_end(b, bn, expression_end);
	return shell_word_end(b, bn, expression_end, enclosing_quote(b, key_start));
}

static size_t connection_string_field_end(const char *b, size_t bn, size_t start) {
	size_t end = start;
	while (end < bn && b[end] != ';')
		end++;
	while (end > start && isspace((unsigned char)b[end - 1]))
		end--;
	return end;
}

static int conn_string_at(const char *b, size_t bn, size_t i) {
	size_t key_len = connection_string_password_key_length(b + i, bn - i);
	if (!key_len || i + key_len == bn)
		return 0;
	size_t start = i + key_len, end = connection_string_field_end(b, bn, start);
	size_t value_len;
	const char *value = value_body_n(b + start, end - start, &value_len);
	/* A leading assignment with no separate field also occurs in shell
	 * commands. Its next shell word does not belong to the password. */
	size_t expression = i == 0 && end == bn ? actions_expression(value, value_len) : 0;
	if (expression && shell_word_end(value, value_len, expression, 0) == expression)
		return 0;
	return value_len && !whole_actions_expression(value, value_len) &&
	       !is_redaction_marker(value, value_len);
}

static int conn_string_secret(const char *b, size_t bn) {
	if (conn_string_at(b, bn, 0))
		return 1;
	for (size_t i = 0; i < bn; i++) {
		if (b[i] != ';')
			continue;
		size_t j = i + 1;
		while (j < bn && (b[j] == ' ' || b[j] == '\t'))
			j++;
		if (conn_string_at(b, bn, j))
			return 1;
	}
	return 0;
}

/* Modular-crypt-format password hash: $id$[param$...]salt$hash, the shape of
 * /etc/shadow and htpasswd entries. The id set is closed, so "$HOME$PATH"
 * style shell strings cannot qualify, and the final field must be long enough
 * to be hash output rather than a price or a positional parameter. */
static int is_crypt_hash_shape(const char *b, size_t bn) {
	static const char *const ids[] = {
	    "1",
	    "2",
	    "2a",
	    "2b",
	    "2x",
	    "2y",
	    "5",
	    "6",
	    "7",
	    "y",
	    "gy",
	    "md5",
	    "sha1",
	    "scrypt",
	    "argon2i",
	    "argon2d",
	    "argon2id",
	    "pbkdf2",
	    "pbkdf2-sha1",
	    "pbkdf2-sha256",
	    "pbkdf2-sha512",
	    NULL,
	};
	if (bn < 8 || b[0] != '$')
		return 0;
	size_t ide = 1;
	while (ide < bn && b[ide] != '$')
		ide++;
	if (ide == bn)
		return 0;
	int known = 0;
	for (int i = 0; !known && ids[i]; i++)
		known = strlen(ids[i]) == ide - 1 && memcmp(b + 1, ids[i], ide - 1) == 0;
	if (!known)
		return 0;
	size_t last = ide;
	for (size_t i = ide + 1; i < bn; i++) {
		unsigned char c = (unsigned char)b[i];
		if (c == '$')
			last = i;
		else if (!isalnum(c) && strchr("./+=,-", c) == NULL)
			return 0;
	}
	return last > ide && bn - last - 1 >= 16;
}

/* A crypt hash travels as one span, but the ','-joined parameters of argon2
 * and scrypt sit on a prose delimiter, so the token walk splits them. Given a
 * token starting at '$', return the end of the maximal crypt span when it
 * forms a valid hash, or 0 when it does not. Trailing commas are prose. */
static size_t crypt_span_end(const char *b, size_t bn, size_t s) {
	size_t ce = s;
	while (ce < bn && (isalnum((unsigned char)b[ce]) || strchr("$./+=,-", b[ce]) != NULL))
		ce++;
	while (ce > s && b[ce - 1] == ',')
		ce--;
	if (ce > s && is_crypt_hash_shape(b + s, ce - s))
		return ce;
	return 0;
}

static int json_private_object(const char *in, size_t n);

static int is_private_jwk(const char *b, size_t bn) { return json_private_object(b, bn); }

static int private_key_material(const char *b, size_t bn) {
	return is_pem_private_n(b, bn) || mem_find(b, bn, "PuTTY-User-Key-File") != NULL ||
	       is_private_jwk(b, bn);
}

/* Strict padded base64: '+/' alphabet only, 4-byte alignment, and one or two
 * '=' confined to the tail. Distinguishes encoded data from path-like values. */
static int strict_b64_padded(const char *b, size_t bn) {
	if (bn < 4 || bn % 4 || b[bn - 1] != '=')
		return 0;
	size_t body = bn - 1;
	if (b[body - 1] == '=')
		body--;
	for (size_t i = 0; i < body; i++) {
		unsigned char c = (unsigned char)b[i];
		if (!isalnum(c) && c != '+' && c != '/')
			return 0;
	}
	return 1;
}

/* Unpadded standard base64. Length must be one base64 can emit, and separator
 * slashes must be too sparse to be a path: they fall at 1-in-64 by chance
 * here, against roughly 1-in-7 in a directory path. Adjacent slashes cannot
 * be separators, so a run counts for nothing. */
static int strict_b64_unpadded(const char *b, size_t bn) {
	if (bn < 24 || bn % 4 == 1)
		return 0;
	size_t seps = 0;
	for (size_t i = 0; i < bn; i++) {
		unsigned char c = (unsigned char)b[i];
		if (!isalnum(c) && c != '+' && c != '/')
			return 0;
		if (c == '/' && (i == 0 || b[i - 1] != '/') && (i + 1 == bn || b[i + 1] != '/'))
			seps++;
	}
	return seps * 16 <= bn;
}

static int entropy_secret(const char *b, size_t bn) {
	if (bn < 16)
		return 0;
	if (is_uuid_shape(b, bn) || is_plain_path(b, bn) || mem_find(b, bn, "://"))
		return 0;
	int hex = 1, b64 = 1, tok = 1, slashes = 0;
	for (size_t i = 0; i < bn; i++) {
		unsigned char c = (unsigned char)b[i];
		if (isspace(c))
			return 0;
		if (c == '/')
			slashes++;
		if (!isxdigit(c))
			hex = 0;
		if (!is_authz_char(c))
			b64 = 0;
		if (!isprint(c) || c == ':')
			tok = 0;
	}
	/* Slashes read as a relative path unless the value is strict base64. */
	if (slashes >= 2 && !strict_b64_padded(b, bn) && !strict_b64_unpadded(b, bn))
		return 0;
	uint32_t h = shannon_q16(b, bn);
	if (hex)
		return bn >= 32 && h > 196608u;
	if (b64)
		return bn >= 24 && h > 229376u;
	if (tok)
		return bn >= 16 && h > 229376u;
	return 0;
}

static const char *value_body_n(const char *raw, size_t n, size_t *len) {
	const char *p = raw ? raw : "";
	size_t i = 0;
	while (i < n && (p[i] == ' ' || p[i] == '\t'))
		i++;
	p += i;
	n -= i;
	if (n >= 2 && (p[0] == '"' || p[0] == '\'' || p[0] == '`') && p[n - 1] == p[0]) {
		if (len)
			*len = n - 2;
		return p + 1;
	}
	if (len)
		*len = n;
	return p;
}

const char *value_body(const char *raw, size_t *len) {
	return value_body_n(raw, raw ? strlen(raw) : 0, len);
}

static int is_text_delim(unsigned char c);
static char *key_run(const char *s, size_t n);
static char *tail_key_run(const char *s, size_t n);
static int should_mask_body(const char *key, const char *b, size_t bn, int deep);

static size_t assign_split(const char *b, size_t bn, char **key) {
	size_t eq = 0;
	*key = NULL;
	while (eq < bn && b[eq] != '=')
		eq++;
	if (eq == bn || eq + 1 == bn)
		return 0;
	*key = tail_key_run(b, eq);
	return *key ? eq + 1 : 0;
}

static int assigned_secret(const char *b, size_t bn) {
	char *key;
	size_t vs = assign_split(b, bn, &key);
	if (!key)
		return 0;
	size_t expression = actions_expression(b + vs, bn - vs);
	if (expression && assignment_expression_end(b, bn, 0, vs, vs + expression) == vs + expression) {
		free(key);
		return 0;
	}
	int hit = should_mask_body(key, b + vs, bn - vs, 0);
	free(key);
	return hit;
}

static int embedded_secret_token(const char *b, size_t bn) {
	size_t p = 0;
	while (p < bn) {
		while (p < bn && is_text_delim((unsigned char)b[p]))
			p++;
		size_t s = p, trim_floor = p;
		size_t xn = actions_expression(b + s, bn - s);
		if (xn) {
			p = s + xn;
			continue;
		}
		if (p < bn && b[p] == '$') {
			size_t ce = crypt_span_end(b, bn, s);
			if (ce && ce - s < bn)
				return 1;
		}
		while (p < bn && !is_text_delim((unsigned char)b[p]))
			p++;
		const char *eqp = memchr(b + s, '=', p - s);
		if (eqp) {
			size_t vs = (size_t)(eqp - b) + 1;
			size_t vx = actions_expression(b + vs, bn - vs);
			if (vx) {
				trim_floor = vs + vx;
				p = assignment_expression_end(b, bn, s, vs, trim_floor);
			}
		}
		size_t te = p;
		while (te > trim_floor && strchr(".,;:)]}\"'", b[te - 1]))
			te--;
		if (te > s && (size_t)(te - s) < bn &&
		    (should_mask_token(b + s, te - s) || assigned_secret(b + s, te - s)))
			return 1;
	}
	return 0;
}

static int is_redaction_marker(const char *b, size_t bn) {
	static const char *const markers[] = {"<redacted>", "<redacted:credentials>",
	                                      "<redacted:private-key>"};
	for (size_t i = 0; i < sizeof markers / sizeof *markers; i++)
		if (bn == strlen(markers[i]) && !memcmp(b, markers[i], bn))
			return 1;
	return 0;
}

static int should_mask_body(const char *key, const char *b, size_t bn, int deep) {
	if (whole_actions_expression(b, bn))
		return 0;
	if (is_redaction_marker(b, bn))
		return 0;
	if (private_key_material(b, bn))
		return 1;
	if (known_token_prefix(b, bn) || aws_access_key_shape(b, bn))
		return 1;
	if (is_credentialed_url(b, bn))
		return 1;
	if (url_sensitive_param(b, bn) || is_webhook_url_shape(b, bn))
		return 1;
	int authz_key = strlen(key) == strlen("Authorization") && ends_with_ci(key, "Authorization");
	if (authorization_value(b, bn, authz_key))
		return 1;
	if (conn_string_secret(b, bn))
		return 1;
	if (is_jwt_shape(b, bn))
		return 1;
	if (is_crypt_hash_shape(b, bn))
		return 1;
	if (digestish_key_name(key))
		return 0;
	if (webhook_key_name(key) || (strong_secret_key_name(key) && !pathish_key_suffix(key)))
		return !(is_trivial_value(b, bn) || is_plain_path(b, bn));
	if (standalone_public_pem(b, bn))
		return 0;
	if (deep && (assigned_secret(b, bn) || embedded_secret_token(b, bn)))
		return 1;
	if (!suspicious_key_name(key) && !paranoid)
		return 0;
	return entropy_secret(b, bn);
}

int should_mask(const char *key, const char *val) {
	if (!val)
		val = "";
	size_t bn;
	const char *b = value_body(val, &bn);
	return should_mask_body(key, b, bn, 1);
}

const char *redact_token_n(const char *b, size_t bn) {
	if (private_key_material(b, bn))
		return "<redacted:private-key>";
	if (is_credentialed_url(b, bn) || url_sensitive_param(b, bn) || conn_string_secret(b, bn) ||
	    is_webhook_url_shape(b, bn))
		return "<redacted:credentials>";
	return "<redacted>";
}

const char *redact_token(const char *key, const char *val) {
	(void)key;
	if (!val)
		val = "";
	size_t bn;
	const char *b = value_body(val, &bn);
	return redact_token_n(b, bn);
}

#define TOKEN_MIN 12

static int all_lower_alpha(const char *b, size_t bn) {
	for (size_t i = 0; i < bn; i++) {
		if (b[i] < 'a' || b[i] > 'z')
			return 0;
	}
	return 1;
}

static int short_secret_shape(const char *b, size_t bn) {
	int lower = 0, upper = 0, digit = 0, other = 0;
	for (size_t i = 0; i < bn; i++) {
		unsigned char c = (unsigned char)b[i];
		if (islower(c))
			lower = 1;
		else if (isupper(c))
			upper = 1;
		else if (isdigit(c))
			digit = 1;
		else
			other = 1;
	}
	if (lower + upper + digit + other < 2)
		return 0;
	return shannon_q16(b, bn) >= (5u << 15);
}

int literal_maskable(const char *key, const char *val) {
	if (!val)
		return 0;
	size_t bn;
	const char *b = value_body(val, &bn);
	if (bn < 6)
		return 0;
	if (bn < 8 && !short_secret_shape(b, bn))
		return 0;
	if (is_trivial_value(b, bn) || is_plain_path(b, bn))
		return 0;
	if (bn < 16 && all_lower_alpha(b, bn) && !strong_secret_key_name(key))
		return 0;
	return should_mask(key, val);
}

/* A KEY=VALUE token was already judged with its key in hand, so the keyless
 * floor must not overrule the digest and path guards that spared it. */
static int assignment_shaped(const char *b, size_t bn) {
	char *key = NULL;
	assign_split(b, bn, &key);
	int shaped = key != NULL;
	free(key);
	return shaped;
}

/* Shape alone, with no keyless entropy floor. A caller that already asked a
 * key about this value uses this, so paranoia cannot overrule the answer. */
static int token_shape_secret(const char *s, size_t n) {
	if (n < TOKEN_MIN)
		return 0;
	return private_key_material(s, n) || known_token_prefix(s, n) || aws_access_key_shape(s, n) ||
	       is_credentialed_url(s, n) || url_sensitive_param(s, n) || authorization_value(s, n, 0) ||
	       conn_string_secret(s, n) || is_jwt_shape(s, n) || is_webhook_url_shape(s, n) ||
	       is_crypt_hash_shape(s, n);
}

int should_mask_token(const char *s, size_t n) {
	if (n < TOKEN_MIN)
		return 0;
	return token_shape_secret(s, n) ||
	       (paranoid && !assignment_shaped(s, n) && entropy_secret(s, n));
}

static int alphanumeric_character_class(unsigned char c) {
	if (isupper(c))
		return 0;
	if (islower(c))
		return 1;
	return 2;
}

static int alphanumeric_run_looks_random(const char *s, size_t n) {
	int seen[3] = {0, 0, 0};
	size_t class_changes = 0;
	for (size_t i = 0; i < n; i++) {
		int cls = alphanumeric_character_class((unsigned char)s[i]);
		seen[cls] = 1;
		if (i > 0 && cls != alphanumeric_character_class((unsigned char)s[i - 1]))
			class_changes++;
	}
	return n >= 16 && seen[0] && seen[1] && seen[2] && class_changes * 4 >= n;
}

static int keyless_token_has_random_looking_run_or_is_long_hex(const char *s, size_t n) {
	int hex = 1;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (!isalnum(c) && c != '-' && c != '_' && c != '+' && c != '/' && c != '=')
			return 0;
		if (!isxdigit(c))
			hex = 0;
	}
	if (hex && n >= 32)
		return 1;
	for (size_t i = 0; i < n;) {
		while (i < n && !isalnum((unsigned char)s[i]))
			i++;
		size_t start = i;
		while (i < n && isalnum((unsigned char)s[i]))
			i++;
		if (alphanumeric_run_looks_random(s + start, i - start))
			return 1;
	}
	return 0;
}

static int padded_base64_token_looks_random(const char *s, size_t n) {
	return strict_b64_padded(s, n) &&
	       (paranoid || keyless_token_has_random_looking_run_or_is_long_hex(s, n));
}

static int keyless_token_has_secret_shape_or_entropy(const char *s, size_t n) {
	if (n < TOKEN_MIN)
		return 0;
	if (token_shape_secret(s, n))
		return 1;
	if (assignment_shaped(s, n) && !padded_base64_token_looks_random(s, n))
		return 0;
	return (paranoid || keyless_token_has_random_looking_run_or_is_long_hex(s, n)) &&
	       entropy_secret(s, n);
}

int want_redact(RedactWhen when) {
	switch (when) {
	case WHEN_NEVER:
		return 0;
	case WHEN_ALWAYS:
		return 1;
	case WHEN_AGENT:
		return detect_agent();
	case WHEN_TTY:
		return stdout_isatty();
	case WHEN_AUTO:
		break;
	}
	return detect_agent() && stdout_isatty();
}

void print_value(const char *key, const char *val, int redact) {
	if (redact && should_mask(key, val)) {
		printf("%s\n", redact_token(key, val));
		return;
	}
	fputs_display(val);
	putchar('\n');
}

#define PEM_BEGIN "-----BEGIN "
#define PRIVKEY_TOKEN "<redacted:private-key>"
#define PEM_CARRY_MAX 512

static int pem_begin_label(const char *in, size_t n, char *label, size_t cap, size_t *begin_off,
                           size_t *begin_end) {
	const char *p = mem_find(in, n, PEM_BEGIN);
	if (!p)
		return 0;
	const char *s = p + sizeof(PEM_BEGIN) - 1;
	size_t left = (size_t)((in + n) - s);
	const char *e = mem_find(s, left, "-----");
	if (!e || e == s)
		return 0;
	if (begin_off)
		*begin_off = (size_t)(p - in);
	if (begin_end)
		*begin_end = (size_t)(e + 5 - in);
	size_t ln = (size_t)(e - s);
	if (ln >= cap) {
		label[0] = '\0';
		return mem_find(s, ln, "PRIVATE KEY") ? 2 : 0;
	}
	memcpy(label, s, ln);
	label[ln] = '\0';
	return 1;
}

static const char *pem_end_at(const char *in, size_t n, const char *label) {
	if (!*label) {
		const char *p = mem_find(in, n, "-----END ");
		if (!p)
			return NULL;
		size_t left = (size_t)((in + n) - p);
		const char *e = mem_find(p + 9, left - 9, "-----");
		if (!e || !mem_find(p + 9, (size_t)(e - (p + 9)), "PRIVATE KEY"))
			return NULL;
		return e + 5;
	}
	char end[256];
	int k = snprintf(end, sizeof(end), "-----END %s-----", label);
	if (k < 0 || (size_t)k >= sizeof(end))
		return NULL;
	const char *p = mem_find(in, n, end);
	return p ? p + k : NULL;
}

static int is_text_delim(unsigned char c) {
	return isspace(c) || c < 0x20 || c == 0x7f || c == ',' || c == ';' || c == '\'' || c == '"' ||
	       c == '(' || c == ')' || c == '[' || c == ']' || c == '{' || c == '}' || c == '<' ||
	       c == '>' || c == '`';
}

static int is_keychar(unsigned char c) { return isalnum(c) || c == '_' || c == '-'; }

static int escaped_blank_at(const char *in, size_t s, size_t p) {
	return p > s && in[p - 1] == '\\' && (in[p] == ' ' || in[p] == '\t');
}

static int query_value_continues_past_comma(const char *in, size_t n, size_t s, size_t p) {
	return p + 1 < n && in[p] == ',' && !is_text_delim((unsigned char)in[p + 1]) &&
	       memchr(in + s, '?', p - s) && memchr(in + s, '=', p - s);
}

static size_t lead_ws_n(const char *in, size_t n) {
	size_t i = 0;
	while (i < n && (in[i] == ' ' || in[i] == '\t'))
		i++;
	return i;
}

static int pem_body_line(const char *in, size_t n) {
	while (n > 0 && (in[n - 1] == '\r' || in[n - 1] == '\n'))
		n--;
	size_t i = lead_ws_n(in, n);
	if (n - i < 16)
		return 0;
	for (size_t j = i; j < n; j++) {
		unsigned char c = (unsigned char)in[j];
		if (!isalnum(c) && c != '+' && c != '/' && c != '=')
			return 0;
	}
	return 1;
}

static int eq_ci_n(const char *s, size_t n, const char *lit) {
	if (strlen(lit) != n)
		return 0;
	for (size_t i = 0; i < n; i++) {
		if (toupper((unsigned char)s[i]) != toupper((unsigned char)lit[i]))
			return 0;
	}
	return 1;
}

static int authz_run(const char *s, size_t n, size_t min) {
	if (n < min)
		return 0;
	for (size_t i = 0; i < n; i++) {
		if (!is_authz_char((unsigned char)s[i]))
			return 0;
	}
	return 1;
}

static size_t closed_actions_expression_span(const char *in, size_t n);

static int unbalanced_closer(const char *v, size_t n) {
	long curly = 0, square = 0;
	int string = 0, escape = 0;
	for (size_t i = 0; i < n; i++) {
		size_t expression =
		    !string && v[i] == '$' ? closed_actions_expression_span(v + i, n - i) : 0;
		if (expression) {
			i += expression - 1;
			continue;
		}
		if (string) {
			if (escape)
				escape = 0;
			else if (v[i] == '\\')
				escape = 1;
			else if (v[i] == '"')
				string = 0;
			continue;
		}
		if (v[i] == '"')
			string = 1;
		else if (v[i] == '{')
			curly++;
		else if (v[i] == '}')
			curly--;
		else if (v[i] == '[')
			square++;
		else if (v[i] == ']')
			square--;
	}
	return curly < 0 || square < 0;
}

static const char *unescaped_quote(const char *s, size_t n, char quote, int *backslash) {
	int odd = backslash ? *backslash : 0;
	for (size_t i = 0; i < n; i++) {
		if (s[i] == '\\') {
			odd = !odd;
			continue;
		}
		if (s[i] == quote && !odd) {
			if (backslash)
				*backslash = 0;
			return s + i;
		}
		odd = 0;
	}
	if (backslash)
		*backslash = odd;
	return NULL;
}

static int yaml_node_value_follows_property(const char *in, size_t n, size_t i) {
	i += lead_ws_n(in + i, n - i);
	return i < n && in[i] && !strchr("#}],\r\n", in[i]);
}

static size_t yaml_properties_end(const char *in, size_t n, size_t i) {
	while (i < n && (in[i] == '&' || in[i] == '!')) {
		size_t j = i;
		while (j < n && in[j] != ' ' && in[j] != '\t')
			j++;
		if (!yaml_node_value_follows_property(in, n, j))
			return i;
		i = j + lead_ws_n(in + j, n - j);
	}
	return i;
}

static size_t search_result_prefix_end(const char *in, size_t n) {
	size_t i = 0;
	while (i < n && in[i] != ' ' && in[i] != '\t')
		i++;
	if (i < 3 || (in[i - 1] != '-' && in[i - 1] != ':'))
		return 0;
	size_t d = i - 1;
	while (d > 0 && isdigit((unsigned char)in[d - 1]))
		d--;
	return d < i - 1 && d > 0 && in[d - 1] == in[i - 1] ? i : 0;
}

static int token_starts_yaml_mapping_key(const char *in, size_t key_start) {
	size_t i = search_result_prefix_end(in, key_start);
	for (;;) {
		i += lead_ws_n(in + i, key_start - i);
		if (i + 1 < key_start && (in[i] == '-' || in[i] == '?') &&
		    (in[i + 1] == ' ' || in[i + 1] == '\t')) {
			i++;
			continue;
		}
		break;
	}
	if (i == key_start)
		return 1;
	size_t k = i;
	while (k < key_start && is_keychar((unsigned char)in[k]))
		k++;
	if (k == i || k >= key_start || in[k] != ':')
		return 0;
	k++;
	k += lead_ws_n(in + k, key_start - k);
	return k < key_start && (in[k] == '{' || in[k] == '[');
}

static int mask_assignment(const char *in, size_t inlen, char **out, size_t *outcap, size_t *len,
                           ScanState *st) {
	size_t i = lead_ws_n(in, inlen);
	int quoted_key = 0;
	int colon_separator = 0;
	if (i < inlen && in[i] == '"') {
		quoted_key = 1;
		i++;
	}

	size_t ks = i;
	while (i < inlen && is_keychar((unsigned char)in[i]))
		i++;
	size_t ke = i;
	if (ke == ks)
		return 0;
	if (quoted_key) {
		if (i >= inlen || in[i] != '"')
			return 0;
		i++;
	}

	size_t gap = i;
	while (gap < inlen && (in[gap] == ' ' || in[gap] == '\t'))
		gap++;
	if (gap < inlen && in[gap] == '=')
		i = gap;

	if (i >= inlen)
		return 0;
	if (in[i] == '=') {
		if (quoted_key)
			return 0;
		i++;
	} else if (in[i] == ':') {
		if (!quoted_key && !(i + 1 < inlen && (in[i + 1] == ' ' || in[i + 1] == '\t')))
			return 0;
		colon_separator = 1;
		i++;
	} else {
		return 0;
	}

	size_t vs = i;
	while (vs < inlen && (in[vs] == ' ' || in[vs] == '\t'))
		vs++;
	if (colon_separator)
		vs = yaml_properties_end(in, inlen, vs);

	size_t ve = inlen;
	for (int trimmed = 1; trimmed && ve > vs;) {
		trimmed = 0;
		while (ve > vs && (in[ve - 1] == ' ' || in[ve - 1] == '\t' || in[ve - 1] == '\r')) {
			ve--;
			trimmed = 1;
		}
		if (ve > vs && in[ve - 1] == ',') {
			ve--;
			trimmed = 1;
			continue;
		}
		if (ve > vs && (in[ve - 1] == '}' || in[ve - 1] == ']') &&
		    unbalanced_closer(in + vs, ve - vs)) {
			ve--;
			trimmed = 1;
		}
	}
	if (ve == vs)
		return 0;

	size_t kl = ke - ks;
	char *kbuf = xmalloc(kl + 1);
	for (size_t j = 0; j < kl; j++)
		kbuf[j] = in[ks + j] == '-' ? '_' : in[ks + j];
	kbuf[kl] = '\0';
	if (colon_separator && !quoted_key && eq_ci_n(kbuf, kl, "Authorization") &&
	    mem_prefix_ci(in + vs, ve - vs, "Basic ")) {
		free(kbuf);
		return 0;
	}

	size_t vl = ve - vs;
	char *vbuf = xmalloc(vl + 1);
	memcpy(vbuf, in + vs, vl);
	vbuf[vl] = '\0';

	int quoted = vbuf[0] == '"' || vbuf[0] == '\'';
	int parity = 0;
	const char *close =
	    quoted && vl > 1 ? unescaped_quote(vbuf + 1, vl - 1, vbuf[0], &parity) : NULL;
	int q = close == vbuf + vl - 1;
	int uq = quoted && !close;
	int spaced = memchr(vbuf, ' ', vl) != NULL || memchr(vbuf, '\t', vl) != NULL;
	size_t bn;
	const char *body = value_body_n(vbuf, vl, &bn);
	int masked = should_mask_body(kbuf, body, bn, 1);
	(void)spaced;

	if (masked && uq && st) {
		buf_put(out, outcap, len, in, vs + 1);
		const char *tok = redact_token_n(body, bn);
		buf_put(out, outcap, len, tok, strlen(tok));
		buf_put(out, outcap, len, vbuf, 1);
		st->quote_ch = vbuf[0];
		st->quote_n = 0;
		st->quote_backslash = parity;
	} else if (masked) {
		buf_put(out, outcap, len, in, vs);
		if (q)
			buf_put(out, outcap, len, vbuf, 1);
		const char *tok = redact_token_n(body, bn);
		buf_put(out, outcap, len, tok, strlen(tok));
		if (q)
			buf_put(out, outcap, len, vbuf, 1);
		buf_put(out, outcap, len, in + ve, inlen - ve);
	}

	free(vbuf);
	free(kbuf);
	return masked;
}

static char *key_run(const char *s, size_t n) {
	if (!n)
		return NULL;
	if (!isalpha((unsigned char)s[0]) && s[0] != '_')
		return NULL;
	for (size_t i = 0; i < n; i++) {
		if (!is_keychar((unsigned char)s[i]))
			return NULL;
	}
	char *k = xmalloc(n + 1);
	for (size_t i = 0; i < n; i++)
		k[i] = s[i] == '-' ? '_' : s[i];
	k[n] = '\0';
	return k;
}

static char *tail_key_run(const char *s, size_t n) {
	size_t ks = n;
	while (ks > 0 && is_keychar((unsigned char)s[ks - 1]))
		ks--;
	for (size_t i = ks; i + 2 < n; i++) {
		if (s[i] != '-' || !isdigit((unsigned char)s[i + 1]))
			continue;
		size_t j = i + 1;
		while (j < n && isdigit((unsigned char)s[j]))
			j++;
		if (j < n && s[j] == '-')
			ks = j + 1;
	}
	while (ks < n && !isalpha((unsigned char)s[ks]) && s[ks] != '_')
		ks++;
	return key_run(s + ks, n - ks);
}

static char *pending_key_whole(const char *s, size_t n, int *whole) {
	char *k = key_run(s, n);
	*whole = k != NULL;
	return k ? k : tail_key_run(s, n);
}

/* Whitespace then a lone '=', the separator mask_assignment already accepts. */
static int spaced_eq_follows(const char *in, size_t inlen, size_t from) {
	size_t i = from;
	while (i < inlen && (in[i] == ' ' || in[i] == '\t'))
		i++;
	if (i == from || i >= inlen || in[i] != '=')
		return 0;
	return i + 1 >= inlen || in[i + 1] != '=';
}

static int value_follows_on_line(const char *in, size_t inlen, size_t from) {
	size_t i = from;
	while (i < inlen && (in[i] == ' ' || in[i] == '\t'))
		i++;
	if (i >= inlen || strchr("\r\n#,;", in[i]))
		return 0;
	if (!strchr(")]}", in[i]))
		return 1;
	return i + 1 < inlen && !isspace((unsigned char)in[i + 1]) && !strchr(")]},;", in[i + 1]);
}

static int keyed_mask(const char *key, const char *v, size_t vn) {
	size_t bn;
	const char *b = value_body_n(v, vn, &bn);
	return should_mask_body(key, b, bn, 1);
}

static int hex_value(unsigned char c) {
	if (c >= '0' && c <= '9')
		return c - '0';
	if (c >= 'a' && c <= 'f')
		return c - 'a' + 10;
	if (c >= 'A' && c <= 'F')
		return c - 'A' + 10;
	return -1;
}

static char *json_key_decode(const char *s, size_t n, size_t *decoded_len) {
	char *decoded = xmalloc(n + 1);
	size_t out = 0;
	for (size_t i = 0; i < n;) {
		unsigned char c = (unsigned char)s[i++];
		if (c > 0x7f || c < 0x20) {
			free(decoded);
			return NULL;
		}
		if (c == '\\') {
			if (i >= n) {
				free(decoded);
				return NULL;
			}
			c = (unsigned char)s[i++];
			switch (c) {
			case '"':
			case '\\':
			case '/':
				break;
			case 'b':
				c = '\b';
				break;
			case 'f':
				c = '\f';
				break;
			case 'n':
				c = '\n';
				break;
			case 'r':
				c = '\r';
				break;
			case 't':
				c = '\t';
				break;
			case 'u': {
				if (i + 4 > n) {
					free(decoded);
					return NULL;
				}
				unsigned value = 0;
				for (size_t j = 0; j < 4; j++) {
					int digit = hex_value((unsigned char)s[i + j]);
					if (digit < 0) {
						free(decoded);
						return NULL;
					}
					value = value * 16u + (unsigned)digit;
				}
				if (value > 0x7fu) {
					free(decoded);
					return NULL;
				}
				c = (unsigned char)value;
				i += 4;
				break;
			}
			default:
				free(decoded);
				return NULL;
			}
		}
		decoded[out++] = (char)c;
	}
	decoded[out] = '\0';
	*decoded_len = out;
	return decoded;
}

static int json_whitespace(unsigned char c) {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

static int json_string_value_is_single_token_without_assignment(const char *v, size_t n) {
	for (size_t i = 0; i < n; i++)
		if (is_text_delim((unsigned char)v[i]) || v[i] == '=')
			return 0;
	return 1;
}

static int mask_json_pair(const char *in, size_t inlen, size_t *p, char **out, size_t *outcap,
                          size_t *len) {
	if (in[*p] != '"')
		return 0;
	int parity = 0;
	const char *key_end = unescaped_quote(in + *p + 1, inlen - *p - 1, '"', &parity);
	if (!key_end)
		return 0;
	size_t ke = (size_t)(key_end - in);
	size_t colon = ke + 1;
	while (colon < inlen && json_whitespace((unsigned char)in[colon]))
		colon++;
	if (colon >= inlen || in[colon] != ':')
		return 0;
	size_t quote = colon + 1;
	while (quote < inlen && json_whitespace((unsigned char)in[quote]))
		quote++;
	if (quote >= inlen || in[quote] != '"')
		return 0;

	size_t decoded_len = 0;
	char *decoded = json_key_decode(in + *p + 1, ke - *p - 1, &decoded_len);
	if (!decoded)
		return 0;
	char *key = key_run(decoded, decoded_len);
	free(decoded);
	if (!key)
		return 0;
	parity = 0;
	const char *value_end = unescaped_quote(in + quote + 1, inlen - quote - 1, '"', &parity);
	if (!value_end) {
		free(key);
		return 0;
	}
	size_t ve = (size_t)(value_end - in);
	int hit = ve > quote + 1 && keyed_mask(key, in + quote + 1, ve - quote - 1);
	int digest_key = digestish_key_name(key);
	free(key);
	if (!hit && digest_key &&
	    json_string_value_is_single_token_without_assignment(in + quote + 1, ve - quote - 1)) {
		buf_put(out, outcap, len, in + *p, ve + 1 - *p);
		*p = ve + 1;
		return 1;
	}
	if (!hit)
		return 0;

	buf_put(out, outcap, len, in + *p, quote + 1 - *p);
	const char *tok = redact_token_n(in + quote + 1, ve - quote - 1);
	buf_put(out, outcap, len, tok, strlen(tok));
	buf_put(out, outcap, len, "\"", 1);
	*p = ve + 1;
	return 1;
}

static const char *closing_quote_after(const char *in, size_t n, size_t open) {
	if (open + 1 >= n)
		return NULL;
	if (in[open] == '"')
		return unescaped_quote(in + open + 1, n - open - 1, '"', NULL);
	return memchr(in + open + 1, in[open], n - open - 1);
}

/* Like actions_expression_span, but 0 when the expression never closes. */
static size_t closed_actions_expression_span(const char *in, size_t n) {
	size_t span = actions_expression_span(in, n);
	return span >= 5 && mem_prefix(in + span - 2, 2, "}}") ? span : 0;
}

static int shell_assignment_follows_ampersand(const char *in, size_t n, size_t ampersand) {
	size_t start = ampersand + 1;
	if (start == n || !(isalpha((unsigned char)in[start]) || in[start] == '_'))
		return 0;
	size_t end = start + 1;
	while (end < n && (isalnum((unsigned char)in[end]) || in[end] == '_'))
		end++;
	return end < n && in[end] == '=';
}

/* mask_tokens asks about one line at rising offsets; this resumes from its last answer. */
struct quote_scan {
	const char *in;
	size_t pos, next;
	char open;
};
static struct quote_scan quote_scan;

/* The quote left open before i, if i sits inside a quoted shell argument. */
static char enclosing_quote(const char *in, size_t i) {
	size_t j = 0;
	char open = 0;
	if (in == quote_scan.in && i >= quote_scan.pos) {
		j = quote_scan.next;
		open = quote_scan.open;
	}
	for (; j < i; j++) {
		if (in[j] == '\\' && open != '\'')
			j++;
		else if (!open && (in[j] == '"' || in[j] == '\''))
			open = in[j];
		else if (in[j] == open)
			open = 0;
	}
	if (in == quote_scan.in && i >= quote_scan.pos) {
		quote_scan.pos = i;
		quote_scan.next = j;
		quote_scan.open = open;
	}
	return open;
}

static size_t shell_word_end(const char *in, size_t n, size_t i, char enclosing) {
	/* Inside a quoted argument, the value runs to a blank or the closing quote;
	 * `|`, `;`, and `&` there are literal. */
	while (enclosing && i < n && in[i] != enclosing && !isspace((unsigned char)in[i])) {
		size_t expression = in[i] == '$' ? actions_expression_span(in + i, n - i) : 0;
		int escaped = in[i] == '\\' && i + 1 < n &&
		              (enclosing == '"' || in[i + 1] == ' ' || in[i + 1] == '\t');
		i += expression ? expression : escaped ? 2 : 1;
	}
	if (enclosing) {
		if (i == n || in[i] != enclosing)
			return i;
		size_t after = shell_word_end(in, n, i + 1, 0);
		return after > i + 1 ? after : i;
	}
	while (i < n) {
		unsigned char c = (unsigned char)in[i];
		unsigned char next = i + 1 < n ? (unsigned char)in[i + 1] : 0;
		size_t expression = c == '$' ? actions_expression_span(in + i, n - i) : 0;
		if (expression) {
			i += expression;
		} else if (c == '\\' && next) {
			i += 2;
		} else if (c == '"' || c == '\'') {
			const char *cl = closing_quote_after(in, n, i);
			if (!cl)
				return n;
			i = (size_t)(cl - in) + 1;
		} else if (isspace(c) || strchr(";|()[]{}<>`", c) ||
		           (c == '&' && (!next || isspace(next) || next == '&' ||
		                         shell_assignment_follows_ampersand(in, n, i))) ||
		           (c == ',' && (!next || isspace(next)))) {
			break;
		} else {
			i++;
		}
	}
	return i;
}

static int yaml_mapping_separator(const char *in, size_t n, size_t i) {
	if (i == n || in[i] != ',')
		return 0;
	size_t key_start = i + 1;
	if (key_start == n)
		return 1;
	size_t key_end;
	if (in[key_start] == '"' || in[key_start] == '\'') {
		const char *close = closing_quote_after(in, n, key_start);
		while (close && in[key_start] == '\'' && close + 1 < in + n && close[1] == '\'')
			close = closing_quote_after(in, n, (size_t)(close + 1 - in));
		if (!close)
			return 0;
		key_end = (size_t)(close - in) + 1;
	} else {
		/* Plain keys may hold inner spaces, as in `region name:`. */
		key_start += lead_ws_n(in + key_start, n - key_start);
		key_end = key_start;
		while (key_end < n && in[key_end] != '\n' && !strchr(":,[]{}#", in[key_end]))
			key_end++;
		if (key_end == key_start)
			return 0;
		/* A plain key's colon is followed by a space or the end of the value. */
		return key_end < n && in[key_end] == ':' &&
		       (key_end + 1 == n || isspace((unsigned char)in[key_end + 1]) ||
		        strchr(",]}", in[key_end + 1]));
	}
	key_end += lead_ws_n(in + key_end, n - key_end);
	return key_end < n && in[key_end] == ':';
}

/* The end of a YAML plain scalar: inner spaces, `&`, and quotes are part of it. */
static size_t yaml_word_end(const char *in, size_t n, size_t i) {
	size_t start = i;
	while (i < n) {
		unsigned char c = (unsigned char)in[i];
		size_t expression = c == '$' ? actions_expression_span(in + i, n - i) : 0;
		if (expression)
			i += expression;
		else if (c == '\\' && i + 1 < n)
			i += 2;
		else if (c == '\n' || c == '\r' || c == ']' || c == '}' ||
		         yaml_mapping_separator(in, n, i) ||
		         (c == ',' && (i + 1 == n || isspace((unsigned char)in[i + 1]))) ||
		         (c == '#' && i > start && isspace((unsigned char)in[i - 1])))
			break;
		else
			i++;
	}
	while (i > start && isspace((unsigned char)in[i - 1]))
		i--;
	return i;
}

/* Whether the value at i follows `;KEY=` for a connection-string password key. */
static int connection_string_value_at(const char *in, size_t i) {
	if (!i || in[i - 1] != '=')
		return 0;
	size_t k = i - 1;
	while (k && is_keychar((unsigned char)in[k - 1]))
		k--;
	return connection_string_password_key_length(in + k, i - k) == i - k &&
	       follows_connection_string_field(in, k);
}

/* The end of the value that starts at value_start, scanning on from i. */
static size_t value_word_end(const char *in, size_t n, size_t value_start, size_t i, int yaml) {
	if (connection_string_value_at(in, value_start))
		return connection_string_field_end(in, n, i);
	if (yaml)
		return yaml_word_end(in, n, i);
	return shell_word_end(in, n, i, enclosing_quote(in, value_start));
}

static void mask_tokens(const char *in, size_t inlen, char **out, size_t *outcap, size_t *len,
                        ScanState *st) {
	size_t p = 0;
	size_t scheme = 0;
	char *pend = NULL;
	int pend_is_yaml_mapping_key = 0;
	struct quote_scan outer_scan = quote_scan;
	quote_scan.in = in;
	quote_scan.pos = quote_scan.next = 0;
	quote_scan.open = 0;

	while (p < inlen) {
		if (mask_json_pair(in, inlen, &p, out, outcap, len)) {
			free(pend);
			pend = NULL;
			scheme = 0;
			continue;
		}
		if (is_text_delim((unsigned char)in[p])) {
			if (pend && (in[p] == '"' || in[p] == '\'')) {
				char qc = in[p];
				const char *cl = closing_quote_after(in, inlen, p);
				if (cl) {
					size_t is = p + 1, ie = (size_t)(cl - in);
					size_t we = ie + 1;
					unsigned char next = we < inlen ? (unsigned char)in[we] : 0;
					int prose_punctuation = next && strchr(".!?", next) &&
					                        (we + 1 == inlen || isspace((unsigned char)in[we + 1]));
					if (!prose_punctuation)
						we = value_word_end(in, inlen, p, we, pend_is_yaml_mapping_key);
					if (we > ie + 1) {
						size_t wn = we - p;
						if (keyed_mask(pend, in + p, wn)) {
							const char *tok = redact_token_n(in + p, wn);
							buf_put(out, outcap, len, tok, strlen(tok));
						} else {
							buf_put(out, outcap, len, in + p, wn);
						}
						p = we;
						free(pend);
						pend = NULL;
						scheme = 0;
						continue;
					}
					if (ie == is || whole_actions_expression(in + is, ie - is) ||
					    is_redaction_marker(in + is, ie - is)) {
						buf_put(out, outcap, len, in + p, ie + 1 - p);
						p = ie + 1;
						free(pend);
						pend = NULL;
						scheme = 0;
						continue;
					}
					if (keyed_mask(pend, in + is, ie - is)) {
						const char *tok = redact_token_n(in + is, ie - is);
						buf_put(out, outcap, len, &qc, 1);
						buf_put(out, outcap, len, tok, strlen(tok));
						buf_put(out, outcap, len, &qc, 1);
						p = ie + 1;
						free(pend);
						pend = NULL;
						scheme = 0;
						continue;
					}
				} else {
					size_t is = p + 1;
					int hot = is < inlen ? keyed_mask(pend, in + is, inlen - is)
					                     : strong_secret_key_name(pend);
					if (hot) {
						const char *tok =
						    is < inlen ? redact_token_n(in + is, inlen - is) : "<redacted>";
						buf_put(out, outcap, len, &qc, 1);
						buf_put(out, outcap, len, tok, strlen(tok));
						buf_put(out, outcap, len, &qc, 1);
						if (st) {
							st->quote_ch = qc;
							st->quote_n = 0;
						}
						free(pend);
						pend = NULL;
						p = inlen;
						continue;
					}
				}
			}
			if (pend && in[p] == '<') {
				size_t ae = p + 1;
				while (ae < inlen && in[ae] != '>' && !isspace((unsigned char)in[ae]))
					ae++;
				if (ae < inlen && in[ae] == '>' && ae > p + 1) {
					ae = value_word_end(in, inlen, p, ae + 1, pend_is_yaml_mapping_key) - 1;
					size_t an = ae + 1 - p;
					if (keyed_mask(pend, in + p, an)) {
						const char *tok = redact_token_n(in + p, an);
						buf_put(out, outcap, len, tok, strlen(tok));
					} else {
						buf_put(out, outcap, len, in + p, an);
					}
					p = ae + 1;
					free(pend);
					pend = NULL;
					scheme = 0;
					continue;
				}
			}
			buf_put(out, outcap, len, in + p, 1);
			p++;
			continue;
		}

		size_t xn = 0;
		if (in[p] == '$')
			xn = pend ? actions_expression_span(in + p, inlen - p)
			          : actions_expression(in + p, inlen - p);
		int safe_expression = whole_actions_expression(in + p, xn);
		size_t word_end = p + xn;
		if (xn && pend)
			word_end = value_word_end(in, inlen, p, word_end, pend_is_yaml_mapping_key);
		if (xn && pend && (!safe_expression || word_end > p + xn)) {
			size_t we = word_end;
			if (keyed_mask(pend, in + p, we - p)) {
				const char *tok = redact_token_n(in + p, we - p);
				buf_put(out, outcap, len, tok, strlen(tok));
			} else {
				buf_put(out, outcap, len, in + p, we - p);
			}
			p = we;
			free(pend);
			pend = NULL;
			scheme = 0;
			continue;
		}
		if (safe_expression) {
			buf_put(out, outcap, len, in + p, xn);
			p += xn;
			free(pend);
			pend = NULL;
			scheme = 0;
			continue;
		}

		size_t s = p, trim_floor = p;
		while (p < inlen) {
			size_t inner = in[p] == '$' ? closed_actions_expression_span(in + p, inlen - p) : 0;
			/* A quoted fragment joined to an expression, unless the quote closes the argument. */
			size_t joined = !inner && (in[p] == '"' || in[p] == '\'') && p == trim_floor && p > s
			                    ? shell_word_end(in, inlen, p, enclosing_quote(in, s))
			                    : p;
			if (inner)
				trim_floor = p += inner;
			else if (joined > p)
				trim_floor = p = joined;
			else if (!is_text_delim((unsigned char)in[p]) || escaped_blank_at(in, s, p) ||
			         query_value_continues_past_comma(in, inlen, s, p))
				p++;
			else
				break;
		}
		size_t e = p, te = e;
		/* The comma after an argon2/scrypt parameter is a delimiter, so the
		 * token walk stops mid-hash; give a crypt-looking token one chance
		 * to claim its full span before judging the fragment. */
		if (in[s] == '$' && e < inlen && in[e] == ',') {
			size_t ce = crypt_span_end(in, inlen, s);
			if (ce > e) {
				const char *tok = redact_token_n(in + s, ce - s);
				buf_put(out, outcap, len, tok, strlen(tok));
				p = ce;
				free(pend);
				pend = NULL;
				scheme = 0;
				continue;
			}
		}
		while (te > trim_floor && strchr(".,;:)]}\"'", in[te - 1]))
			te--;

		size_t eq = s;
		while (eq < te && in[eq] != '=')
			eq++;
		if (eq < te && padded_base64_token_looks_random(in + s, te - s)) {
			char *padded_prefix_key = key_run(in + s, eq - s);
			int prefix_names_secret = padded_prefix_key && suspicious_key_name(padded_prefix_key);
			free(padded_prefix_key);
			if (!prefix_names_secret)
				eq = te;
		}

		char *key = eq < te ? key_run(in + s, eq - s) : NULL;
		if (!key && eq > s && eq + 1 == te) {
			char *decorated = tail_key_run(in + s, eq - s);
			if (decorated && suspicious_key_name(decorated))
				key = decorated;
			else
				free(decorated);
		}
		size_t ms = key ? eq + 1 : s;
		size_t kx = eq < te && !should_mask_token(in + s, eq - s)
		                ? actions_expression_span(in + eq + 1, inlen - eq - 1)
		                : 0;
		size_t vs = eq + 1;
		size_t value_end = kx ? assignment_expression_end(in, inlen, s, vs, vs + kx) : vs;
		if (kx && !whole_actions_expression(in + vs, value_end - vs)) {
			size_t we = value_end;
			char *value_key = key ? key : tail_key_run(in + s, eq - s);
			size_t hs = value_key ? vs : s;
			int hit = value_key ? keyed_mask(value_key, in + vs, we - vs)
			                    : should_mask_token(in + s, we - s);
			if (value_key != key)
				free(value_key);
			buf_put(out, outcap, len, in + s, hs - s);
			if (hit) {
				const char *tok = redact_token_n(in + hs, we - hs);
				buf_put(out, outcap, len, tok, strlen(tok));
			} else {
				buf_put(out, outcap, len, in + hs, we - hs);
			}
			p = we;
			free(key);
			free(pend);
			pend = NULL;
			scheme = 0;
			continue;
		}
		if (kx) {
			buf_put(out, outcap, len, in + s, eq + 1 - s + kx);
			p = eq + 1 + kx;
			free(key);
			free(pend);
			pend = NULL;
			scheme = 0;
			continue;
		}
		const char *kn = key ? key : pend;
		int bare = key && te == ms;
		int colon_follows = !key && e == te + 1 && in[te] == ':';
		int spaced_follows = !key && spaced_eq_follows(in, inlen, e);
		int named_whole_word = 0;
		char *named_key = colon_follows || spaced_follows
		                      ? pending_key_whole(in + s, te - s, &named_whole_word)
		                      : NULL;
		int names_value_on_line =
		    (colon_follows && value_follows_on_line(in, inlen, e)) || spaced_follows;
		int token_names_next_value = bare || (named_key && names_value_on_line &&
		                                      (named_whole_word || suspicious_key_name(named_key)));
		int separator = !key && pend && te - s == 1 && in[s] == '=';
		int property_shaped = !key && pend && te - s > 1 && (in[s] == '&' || in[s] == '!') &&
		                      yaml_node_value_follows_property(in, inlen, te);
		int property = property_shaped && pend_is_yaml_mapping_key;

		int keyed = kn && te > ms && !separator && !property;
		int hit = keyed && keyed_mask(kn, in + ms, te - ms);
		/* A parsed assignment whose value is a placeholder word stays plain
		 * prose: without this, PASSWORD=changeme re-enters the shape
		 * detectors as one token and conn_string_secret masks it. Word
		 * placeholders only — a short numeric may be a real PIN. */
		int trivial_kv = key && te > ms && is_trivial_word(in + ms, te - ms);
		if (!hit && !trivial_kv) {
			ms = s;
			/* A key that has already declined this value settles it. Falling
			 * through to the keyless floor would let entropy mask a value
			 * that GIT_COMMIT or SSH_AUTH_SOCK had just spared. */
			hit = te > s && ((keyed || token_names_next_value
			                      ? token_shape_secret(in + s, te - s)
			                      : keyless_token_has_secret_shape_or_entropy(in + s, te - s)) ||
			                 (scheme && authz_run(in + s, te - s, scheme)));
		}
		if (!hit && !key && te > s) {
			char *tail;
			size_t assignment_end = te;
			const char *fragment = memchr(in + s, '#', te - s);
			/* A URL's plain `#anchor` is not part of the last query value. */
			if (fragment && mem_find(in + s, (size_t)(fragment - (in + s)), "://") &&
			    !memchr(fragment, '=', (size_t)(in + te - fragment)))
				assignment_end = (size_t)(fragment - in);
			size_t tail_value_start = assign_split(in + s, assignment_end - s, &tail);
			if (tail) {
				hit = keyed_mask(tail, in + s + tail_value_start,
				                 assignment_end - s - tail_value_start);
				if (hit)
					ms = s + tail_value_start;
				free(tail);
			}
		}

		if (hit) {
			const char *tok = redact_token_n(in + ms, te - ms);
			buf_put(out, outcap, len, in + s, ms - s);
			buf_put(out, outcap, len, tok, strlen(tok));
			buf_put(out, outcap, len, in + te, e - te);
		} else {
			buf_put(out, outcap, len, in + s, e - s);
		}

		int authz_ctx = pend && eq_ci_n(pend, strlen(pend), "Authorization");
		int bearer = eq_ci_n(in + s, te - s, "Bearer");
		int basic = eq_ci_n(in + s, te - s, "Basic");
		scheme = !hit && (bearer || basic) ? (authz_ctx ? (basic ? 4 : 8) : 20) : 0;
		char *next_pend = NULL;
		int next_pend_is_yaml_mapping_key = 0;
		if (!hit && bare) {
			next_pend = key;
			key = NULL;
		} else if (!hit && (colon_follows || spaced_follows)) {
			/* KEY = VALUE splits into three tokens, so the key has to outlive
			 * the separator to reach the value it belongs to. */
			next_pend = named_key;
			named_key = NULL;
			if (colon_follows)
				next_pend_is_yaml_mapping_key = token_starts_yaml_mapping_key(in, s);
		} else if ((!hit && separator) || property_shaped) {
			next_pend = pend;
			next_pend_is_yaml_mapping_key = pend_is_yaml_mapping_key;
			pend = NULL;
		}
		free(pend);
		pend = next_pend;
		pend_is_yaml_mapping_key = next_pend_is_yaml_mapping_key;
		free(named_key);
		free(key);
	}

	free(pend);
	quote_scan = outer_scan;
}

static int find_private_begin(const char *in, size_t n, char *label, size_t cap, size_t *boff,
                              size_t *bend) {
	size_t from = 0;
	while (from < n) {
		size_t o = 0, e = 0;
		int lab = pem_begin_label(in + from, n - from, label, cap, &o, &e);
		if (!lab)
			return 0;
		if (lab == 2 || strstr(label, "PRIVATE KEY") != NULL) {
			*boff = from + o;
			*bend = from + e;
			return 1;
		}
		from += o + 1;
	}
	return 0;
}

#define JSON_CARRY_MAX (1024u * 1024u)
#define JSON_LINE_MAX 512u
#define PUTTY_RECOVERY_MAX 512u

enum {
	PUTTY_NONE,
	PUTTY_PUBLIC,
	PUTTY_PUBLIC_BODY,
	PUTTY_EXPECT_PRIVATE,
	PUTTY_PRIVATE,
	PUTTY_EXPECT_MAC,
};

static size_t json_object_end(const char *in, size_t n, size_t start) {
	long depth = 0;
	int string = 0, escape = 0;
	for (size_t i = start; i < n; i++) {
		if (string) {
			if (escape)
				escape = 0;
			else if (in[i] == '\\')
				escape = 1;
			else if (in[i] == '"')
				string = 0;
			continue;
		}
		if (in[i] == '"')
			string = 1;
		else if (in[i] == '{')
			depth++;
		else if (in[i] == '}' && depth > 0 && --depth == 0)
			return i + 1;
	}
	return 0;
}

static int json_string_eq(const char *s, size_t n, const char *name) {
	size_t decoded_len = 0;
	char *decoded = json_key_decode(s, n, &decoded_len);
	if (!decoded)
		return 0;
	size_t name_len = strlen(name);
	int equal = decoded_len == name_len && memcmp(decoded, name, name_len) == 0;
	free(decoded);
	return equal;
}

static int json_private_object(const char *in, size_t n) {
	long depth = 0;
	int kty = 0, private_part = 0;
	for (size_t i = 0; i < n;) {
		if (in[i] == '{') {
			depth++;
			i++;
			continue;
		}
		if (in[i] == '}') {
			depth--;
			i++;
			continue;
		}
		if (in[i] != '"') {
			i++;
			continue;
		}
		int parity = 0;
		const char *end = unescaped_quote(in + i + 1, n - i - 1, '"', &parity);
		if (!end)
			break;
		size_t e = (size_t)(end - in);
		size_t colon = e + 1;
		while (colon < n && json_whitespace((unsigned char)in[colon]))
			colon++;
		if (depth >= 1 && colon < n && in[colon] == ':') {
			if (json_string_eq(in + i + 1, e - i - 1, "kty"))
				kty = 1;
			else if (json_string_eq(in + i + 1, e - i - 1, "d") ||
			         json_string_eq(in + i + 1, e - i - 1, "k"))
				private_part = 1;
		}
		i = e + 1;
	}
	return kty && private_part;
}

static int json_candidate(const char *in, size_t n, size_t start) {
	size_t i = start + 1;
	while (i < n && json_whitespace((unsigned char)in[i]))
		i++;
	return i == n || in[i] == '"' || in[i] == '}';
}

static int pem_serialization_suffix(const char *in, size_t n) {
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)in[i];
		if (isspace(c) || c == '"' || c == '\'' || c == '`' || c == ',' || c == ';' || c == ']' ||
		    c == '}' || c == ')')
			continue;
		if (c == '\\' && i + 1 < n && (in[i + 1] == 'n' || in[i + 1] == 'r')) {
			i++;
			continue;
		}
		return 0;
	}
	return 1;
}

static int pem_block_prefix(const char *in, size_t n) {
	while (n > 0 && isspace((unsigned char)in[n - 1]))
		n--;
	if (!n)
		return 1;
	return strchr("=:[({|>\"'`", in[n - 1]) != NULL;
}

static void json_feed(ScanState *st, const char *in, size_t n, size_t *close) {
	*close = 0;
	for (size_t i = 0; i < n; i++) {
		if (st->json_string) {
			if (st->json_escape)
				st->json_escape = 0;
			else if (in[i] == '\\')
				st->json_escape = 1;
			else if (in[i] == '"')
				st->json_string = 0;
			continue;
		}
		if (in[i] == '"')
			st->json_string = 1;
		else if (in[i] == '{')
			st->json_depth++;
		else if (in[i] == '}' && st->json_depth > 0 && --st->json_depth == 0) {
			*close = i + 1;
			return;
		}
	}
}

static void json_reset(ScanState *st) {
	st->json_len = 0;
	st->json_lines = 0;
	st->json_depth = 0;
	st->json_string = 0;
	st->json_escape = 0;
}

static int json_append(ScanState *st, const char *in, size_t n) {
	if (n > JSON_CARRY_MAX - st->json_len)
		return 0;
	buf_put(&st->json_buf, &st->json_cap, &st->json_len, in, n);
	return 1;
}

static void scan_plain(const char *in, size_t inlen, char **out, size_t *outcap, size_t *len,
                       ScanState *st, int stream_json) {
	if (mask_assignment(in, inlen, out, outcap, len, st))
		return;
	size_t pos = 0, from = 0;
	while (from < inlen) {
		const char *ob = memchr(in + from, '{', inlen - from);
		if (!ob)
			break;
		size_t os = (size_t)(ob - in);
		size_t oe = json_object_end(in, inlen, os);
		if (oe && json_private_object(in + os, oe - os)) {
			mask_tokens(in + pos, os - pos, out, outcap, len, NULL);
			buf_put(out, outcap, len, PRIVKEY_TOKEN, strlen(PRIVKEY_TOKEN));
			pos = from = oe;
		} else if (!oe && stream_json && json_candidate(in, inlen, os)) {
			mask_tokens(in + pos, os - pos, out, outcap, len, NULL);
			json_reset(st);
			size_t close = 0;
			json_feed(st, in + os, inlen - os, &close);
			if (!json_append(st, in + os, inlen - os)) {
				json_reset(st);
				scan_plain(in + os, inlen - os, out, outcap, len, st, 0);
			}
			return;
		} else {
			from = os + 1;
		}
	}
	mask_tokens(in + pos, inlen - pos, out, outcap, len, pos == 0 ? st : NULL);
}

static void scan_segments(const char *in, size_t inlen, char **out, size_t *outcap, size_t *len,
                          ScanState *st, int stream_json) {
	size_t pos = 0;
	while (pos < inlen) {
		size_t boff = 0, bend = 0;
		if (!find_private_begin(in + pos, inlen - pos, st->pem_label, sizeof(st->pem_label), &boff,
		                        &bend))
			break;
		boff += pos;
		bend += pos;
		scan_plain(in + pos, boff - pos, out, outcap, len, st, 0);
		buf_put(out, outcap, len, PRIVKEY_TOKEN, strlen(PRIVKEY_TOKEN));
		const char *tail = pem_end_at(in + bend, inlen - bend, st->pem_label);
		if (tail) {
			pos = (size_t)(tail - in);
			continue;
		}
		size_t suffix = inlen - bend;
		int block = pem_block_prefix(in, boff);
		if (block && (!suffix || pem_body_line(in + bend, suffix))) {
			st->pem_open = 1;
			return;
		}
		if (block && pem_serialization_suffix(in + bend, suffix)) {
			scan_plain(in + bend, suffix, out, outcap, len, st, 0);
			st->pem_open = 1;
			return;
		}
		pos = bend;
	}
	if (pos < inlen)
		scan_plain(in + pos, inlen - pos, out, outcap, len, st, stream_json);
}

static int json_line_buffered(ScanState *st, const char *eol, size_t eollen, char **out,
                              size_t *outcap, size_t *len) {
	if (st->json_depth <= 0)
		return 0;
	st->json_lines = 1;
	if (eollen && !json_append(st, eol, eollen)) {
		scan_plain(st->json_buf, st->json_len, out, outcap, len, st, 0);
		json_reset(st);
		return 0;
	}
	return 1;
}

static size_t putty_count(const char *in, size_t n, size_t start, int *valid) {
	size_t m = 0;
	*valid = 0;
	while (start < n && (in[start] == ' ' || in[start] == '\t'))
		start++;
	size_t first = start;
	while (start < n && isdigit((unsigned char)in[start])) {
		size_t digit = (size_t)(in[start++] - '0');
		if (m > ((size_t)-1 - digit) / 10)
			return (size_t)-1;
		m = m * 10 + digit;
	}
	while (start < n && isspace((unsigned char)in[start]))
		start++;
	*valid = start == n && start > first;
	return m;
}

static int putty_public_field(const char *in, size_t n) {
	static const char *const fields[] = {
	    "Encryption:",     "Comment:",
	    "Key-Derivation:", "Argon2-Memory:",
	    "Argon2-Passes:",  "Argon2-Parallelism:",
	    "Argon2-Salt:",    NULL,
	};
	for (int i = 0; fields[i]; i++) {
		if (mem_prefix_ci(in, n, fields[i]))
			return 1;
	}
	return 0;
}

static void putty_mac(const char *in, size_t inlen, size_t w, char **out, size_t *outcap,
                      size_t *len, ScanState *st) {
	const char *c = memchr(in + w, ':', inlen - w);
	if (c) {
		size_t h = (size_t)(c - in) + 1;
		buf_put(out, outcap, len, in, h);
		buf_put(out, outcap, len, " <redacted>", strlen(" <redacted>"));
	}
	st->putty_phase = PUTTY_NONE;
	st->putty_lines = 0;
	st->putty_recovery = 0;
	st->putty_emit = 0;
	st->putty_declared = 0;
}

static void yaml_reset(ScanState *st) {
	free(st->yaml_key);
	st->yaml_key = NULL;
	st->yaml_indent = 0;
	st->yaml_block = 0;
	st->yaml_masked = 0;
}

static int yaml_value_key(const char *k) {
	return paranoid || webhook_key_name(k) || strong_secret_key_name(k) || suspicious_key_name(k);
}

static size_t yaml_key_end(const char *in, size_t n, size_t i) {
	if (i < n && (in[i] == '"' || in[i] == '\'')) {
		const char *c = memchr(in + i + 1, in[i], n - i - 1);
		return c ? (size_t)(c - in) + 1 : i;
	}
	while (i < n && (is_keychar((unsigned char)in[i]) || in[i] == '.'))
		i++;
	return i;
}

static int yaml_entry_line(const char *in, size_t n) {
	if (n && in[0] == '-' && (n == 1 || in[1] == ' ' || in[1] == '\t'))
		return 1;
	size_t i = yaml_key_end(in, n, 0);
	if (!i)
		return 0;
	i += lead_ws_n(in + i, n - i);
	return i < n && in[i] == ':' && (i + 1 == n || in[i + 1] == ' ' || in[i + 1] == '\t');
}

static char *yaml_opener(const char *in, size_t n, size_t *col, int *block,
                         int *property_may_be_value, size_t *comment_at) {
	*comment_at = n;
	while (n && (in[n - 1] == '\r' || in[n - 1] == ' ' || in[n - 1] == '\t'))
		n--;
	size_t i = lead_ws_n(in, n);
	while (i + 1 < n && in[i] == '-' && (in[i + 1] == ' ' || in[i + 1] == '\t'))
		i = i + 1 + lead_ws_n(in + i + 1, n - i - 1);
	size_t ks = i;
	int quoted = i < n && (in[i] == '"' || in[i] == '\'');
	size_t ke = yaml_key_end(in, n, i);
	if (ke == ks)
		return NULL;
	i = ke + lead_ws_n(in + ke, n - ke);
	if (i >= n || in[i] != ':')
		return NULL;
	i++;
	*block = 0;
	*property_may_be_value = 0;
	while (i < n) {
		size_t w = lead_ws_n(in + i, n - i);
		if (!w)
			return NULL;
		i += w;
		if (in[i] == '#') {
			*comment_at = i;
			break;
		}
		if (in[i] == '&' || in[i] == '!') {
			while (i < n && in[i] != ' ' && in[i] != '\t')
				i++;
			*property_may_be_value = !yaml_node_value_follows_property(in, n, i);
		} else if (!*block && (in[i] == '|' || in[i] == '>')) {
			*block = 1;
			i++;
			while (i < n && (in[i] == '-' || in[i] == '+' || isdigit((unsigned char)in[i])))
				i++;
		} else {
			return NULL;
		}
	}
	*col = ks;
	return quoted ? key_run(in + ks + 1, ke - ks - 2) : key_run(in + ks, ke - ks);
}

static int yaml_continuation(const char *in, size_t inlen, char **out, size_t *outcap, size_t *len,
                             ScanState *st) {
	size_t w = lead_ws_n(in, inlen);
	size_t e = inlen;
	while (e > w && (in[e - 1] == '\r' || in[e - 1] == ' ' || in[e - 1] == '\t'))
		e--;
	if (e == w) {
		buf_put(out, outcap, len, in, inlen);
		return 1;
	}
	if (w <= st->yaml_indent || (!st->yaml_block && yaml_entry_line(in + w, e - w))) {
		yaml_reset(st);
		return 0;
	}
	if (st->yaml_masked)
		return -1;
	if (!keyed_mask(st->yaml_key, in + w, e - w))
		return 0;
	const char *tok = redact_token_n(in + w, e - w);
	buf_put(out, outcap, len, in, w);
	buf_put(out, outcap, len, tok, strlen(tok));
	buf_put(out, outcap, len, in + e, inlen - e);
	st->yaml_masked = 1;
	return 1;
}

void scan_state_init(ScanState *st) { memset(st, 0, sizeof(*st)); }

int scan_text_line(const char *in, size_t inlen, const char *eol, size_t eollen, char **out,
                   size_t *outcap, size_t *outlen, ScanState *st) {
	size_t len = 0;
	int yaml_content = 0;
	*outlen = 0;

	if (st->json_depth > 0) {
		st->json_lines++;
		size_t close = 0;
		json_feed(st, in, inlen, &close);
		size_t take = close ? close : inlen;
		if (st->json_lines > JSON_LINE_MAX || !json_append(st, in, take)) {
			scan_plain(st->json_buf, st->json_len, out, outcap, &len, st, 0);
			json_reset(st);
			scan_segments(in, inlen, out, outcap, &len, st, 0);
			goto done;
		}
		if (!close) {
			if (eollen && !json_append(st, eol, eollen)) {
				scan_plain(st->json_buf, st->json_len, out, outcap, &len, st, 0);
				json_reset(st);
				goto done;
			}
			goto emit;
		}
		if (json_private_object(st->json_buf, st->json_len))
			buf_put(out, outcap, &len, PRIVKEY_TOKEN, strlen(PRIVKEY_TOKEN));
		else
			scan_plain(st->json_buf, st->json_len, out, outcap, &len, st, 0);
		json_reset(st);
		if (close < inlen)
			scan_segments(in + close, inlen - close, out, outcap, &len, st, 1);
		if (json_line_buffered(st, eol, eollen, out, outcap, &len))
			goto emit;
		goto done;
	}

	if (st->pem_open) {
		if (st->pem_open <= PEM_CARRY_MAX)
			st->pem_open++;
		const char *tail = pem_end_at(in, inlen, st->pem_label);
		if (tail) {
			st->pem_open = 0;
			size_t tn = (size_t)(in + inlen - tail);
			if (!tn)
				return 0;
			scan_segments(tail, tn, out, outcap, &len, st, 1);
			if (json_line_buffered(st, eol, eollen, out, outcap, &len))
				goto emit;
			goto done;
		}
		if (st->pem_open > PEM_CARRY_MAX && !pem_body_line(in, inlen))
			st->pem_open = 0;
		else
			return 0;
	}

	if (st->quote_ch) {
		st->quote_n++;
		const char *cl = unescaped_quote(in, inlen, st->quote_ch, &st->quote_backslash);
		if (cl) {
			st->quote_ch = 0;
			st->quote_backslash = 0;
			size_t after = (size_t)(cl - in) + 1;
			if (after >= inlen)
				return 0;
			scan_segments(in + after, inlen - after, out, outcap, &len, st, 1);
			if (json_line_buffered(st, eol, eollen, out, outcap, &len))
				goto emit;
			goto done;
		}
		if (st->quote_n > PEM_CARRY_MAX) {
			st->quote_ch = 0;
			st->quote_backslash = 0;
		} else {
			return 0;
		}
	}

	if (st->yaml_key) {
		int handled = yaml_continuation(in, inlen, out, outcap, &len, st);
		if (handled < 0)
			return 0;
		if (handled)
			goto done;
		yaml_content = st->yaml_key != NULL;
	}

	size_t w = lead_ws_n(in, inlen);
	int private_mac = mem_prefix_ci(in + w, inlen - w, "Private-MAC:") ||
	                  mem_prefix_ci(in + w, inlen - w, "Private-Hash:");
	int private_lines = mem_prefix_ci(in + w, inlen - w, "Private-Lines:");

	if (st->putty_phase == PUTTY_EXPECT_MAC) {
		if (private_mac) {
			putty_mac(in, inlen, w, out, outcap, &len, st);
			goto done;
		}
		if (pem_body_line(in, inlen))
			return 0;
		st->putty_phase = PUTTY_NONE;
		st->putty_lines = 0;
		st->putty_recovery = 0;
		st->putty_emit = 0;
		st->putty_declared = 0;
	}

	if (st->putty_phase != PUTTY_NONE && st->putty_phase != PUTTY_PRIVATE && private_mac) {
		putty_mac(in, inlen, w, out, outcap, &len, st);
		goto done;
	}

	if (st->putty_phase != PUTTY_NONE && st->putty_phase != PUTTY_PRIVATE && private_lines) {
		int valid = 0;
		st->putty_lines = putty_count(in, inlen, w + strlen("Private-Lines:"), &valid);
		st->putty_phase = valid && !st->putty_lines ? PUTTY_EXPECT_MAC : PUTTY_PRIVATE;
		st->putty_emit = !valid || st->putty_lines > 0;
		st->putty_recovery = 0;
		st->putty_declared = valid;
		buf_put(out, outcap, &len, in, inlen);
		goto done;
	}

	if (st->putty_phase == PUTTY_PUBLIC_BODY) {
		buf_put(out, outcap, &len, in, inlen);
		if (st->putty_lines > 0)
			st->putty_lines--;
		if (!st->putty_lines)
			st->putty_phase = PUTTY_EXPECT_PRIVATE;
		goto done;
	}

	if (st->putty_phase == PUTTY_PUBLIC || st->putty_phase == PUTTY_EXPECT_PRIVATE) {
		if (mem_prefix_ci(in + w, inlen - w, "Public-Lines:")) {
			int valid = 0;
			st->putty_lines = putty_count(in, inlen, w + strlen("Public-Lines:"), &valid);
			st->putty_phase =
			    !valid ? PUTTY_NONE : (st->putty_lines ? PUTTY_PUBLIC_BODY : PUTTY_EXPECT_PRIVATE);
			buf_put(out, outcap, &len, in, inlen);
			goto done;
		}
		if (putty_public_field(in + w, inlen - w) ||
		    (st->putty_phase == PUTTY_EXPECT_PRIVATE && pem_body_line(in, inlen))) {
			buf_put(out, outcap, &len, in, inlen);
			goto done;
		}
		st->putty_phase = PUTTY_NONE;
	}

	if (st->putty_phase == PUTTY_PRIVATE) {
		if (private_mac) {
			putty_mac(in, inlen, w, out, outcap, &len, st);
			goto done;
		}
		if (pem_body_line(in, inlen)) {
			if (st->putty_lines > 0)
				st->putty_lines--;
			if (st->putty_recovery < PUTTY_RECOVERY_MAX)
				st->putty_recovery++;
			if (st->putty_declared && !st->putty_lines)
				st->putty_phase = PUTTY_EXPECT_MAC;
			if (st->putty_emit) {
				st->putty_emit = 0;
				buf_put(out, outcap, &len, PRIVKEY_TOKEN, strlen(PRIVKEY_TOKEN));
				goto done;
			}
			return 0;
		}
		if (!st->putty_declared) {
			st->putty_phase = PUTTY_NONE;
			st->putty_lines = 0;
			st->putty_recovery = 0;
			st->putty_emit = 0;
			st->putty_declared = 0;
		} else {
			st->putty_recovery++;
			if (st->putty_recovery <= PUTTY_RECOVERY_MAX)
				return 0;
			st->putty_phase = PUTTY_NONE;
			st->putty_lines = 0;
			st->putty_emit = 0;
			st->putty_declared = 0;
		}
	}

	if (mem_prefix(in + w, inlen - w, "PuTTY-User-Key-File")) {
		buf_put(out, outcap, &len, in, w);
		buf_put(out, outcap, &len, PRIVKEY_TOKEN, strlen(PRIVKEY_TOKEN));
		st->putty_phase = PUTTY_PUBLIC;
		goto done;
	}

	if (!yaml_content) {
		size_t col = 0;
		int block = 0;
		int property_may_be_value = 0;
		size_t comment_at = inlen;
		char *key = yaml_opener(in, inlen, &col, &block, &property_may_be_value, &comment_at);
		if (key && yaml_value_key(key)) {
			yaml_reset(st);
			st->yaml_key = key;
			st->yaml_indent = col;
			st->yaml_block = block;
			if (property_may_be_value) {
				scan_segments(in, inlen, out, outcap, &len, st, 1);
			} else {
				buf_put(out, outcap, &len, in, comment_at);
				if (comment_at < inlen) {
					/* A comment ends with its line: keep its quote, PEM and JSON state
					 * from carrying into the lines after it. */
					ScanState comment;
					scan_state_init(&comment);
					scan_segments(in + comment_at, inlen - comment_at, out, outcap, &len, &comment,
					              0);
					scan_state_free(&comment);
				}
			}
			goto done;
		}
		free(key);
	}

	scan_segments(in, inlen, out, outcap, &len, st, 1);
	if (json_line_buffered(st, eol, eollen, out, outcap, &len))
		goto emit;

done:
	if (eollen)
		buf_put(out, outcap, &len, eol, eollen);
emit:
	buf_need(out, outcap, len + 1);
	(*out)[len] = '\0';
	*outlen = len;
	return len > 0;
}

int scan_text_finish(char **out, size_t *outcap, size_t *outlen, ScanState *st) {
	size_t len = 0;
	if (st->json_len) {
		if (json_private_object(st->json_buf, st->json_len))
			buf_put(out, outcap, &len, PRIVKEY_TOKEN, strlen(PRIVKEY_TOKEN));
		else
			scan_plain(st->json_buf, st->json_len, out, outcap, &len, st, 0);
	}
	json_reset(st);
	buf_need(out, outcap, len + 1);
	(*out)[len] = '\0';
	*outlen = len;
	return len > 0;
}

void scan_state_free(ScanState *st) {
	yaml_reset(st);
	free(st->json_buf);
	st->json_buf = NULL;
	st->json_cap = 0;
	json_reset(st);
}
