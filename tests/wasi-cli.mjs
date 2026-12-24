// @ts-check
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../distribution/wasi/envctl.mjs", import.meta.url));

test(
	"the real Wasm CLI preserves permissions, text and atomic replacement",
	{ skip: process.platform === "win32" },
	t => {
		const cwd = mkdtempSync(join(tmpdir(), "envctl-wasi-cli-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const dotEnv = join(cwd, ".env");
		const before = "# comment\nDEBUG=0\nLABEL=stay\n";
		const after = before.replace("DEBUG=0", "DEBUG=1");
		/** @param {...string} args */
		const run = (...args) =>
			execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", runner, ...args], {
				cwd,
				encoding: "utf8",
			});
		const old = process.umask(0o022);
		try {
			for (const mode of [0o600, 0o640, 0o644, 0o660]) {
				writeFileSync(dotEnv, before);
				chmodSync(dotEnv, mode);
				const original = statSync(dotEnv);
				run("set", "--dry-run", "DEBUG", "1");
				assert.equal(readFileSync(dotEnv, "utf8"), before);
				assert.equal(statSync(dotEnv).ino, original.ino);
				run("set", "DEBUG", "1");
				assert.equal(run("get", "DEBUG").trim(), "1");
				assert.equal(readFileSync(dotEnv, "utf8"), after);
				assert.equal(statSync(dotEnv).mode & 0o777, mode);
				assert.notEqual(statSync(dotEnv).ino, original.ino);
				run("disable", "DEBUG");
				assert.match(readFileSync(dotEnv, "utf8"), /^#\s*DEBUG=1$/m);
				run("enable", "DEBUG");
				assert.equal(run("get", "DEBUG").trim(), "1");
				run("delete", "DEBUG");
				assert.equal(readFileSync(dotEnv, "utf8"), "# comment\nLABEL=stay\n");
				assert.equal(statSync(dotEnv).mode & 0o777, mode);
				assert.deepEqual(readdirSync(cwd), [".env"]);
			}
		} finally {
			process.umask(old);
		}
	},
);

test("the Windows Wasm CLI preserves ACLs and recovers from a blocked replacement", {
	skip: process.platform !== "win32",
	timeout: 60_000,
}, () => {
	const script = fileURLToPath(new URL("./wasi-windows.ps1", import.meta.url));
	execFileSync(
		"powershell.exe",
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"RemoteSigned",
			"-File",
			script,
			process.execPath,
			runner,
		],
		{ stdio: "inherit" },
	);
});

test("WASI preserves a leading BOM in a filename", t => {
	const cwd = mkdtempSync(join(tmpdir(), "envctl-wasi-bom-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const name = "\uFEFF.env";
	writeFileSync(join(cwd, name), "DEBUG=bom\n");
	writeFileSync(join(cwd, ".env"), "DEBUG=plain\n");
	/** @param {...string} args */
	const run = (...args) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", runner, ...args], {
		cwd,
		encoding: "utf8",
	});
	assert.equal(run("get", name, "DEBUG").trim(), "bom");
	assert.match(run("set", "--dry-run", name, "DEBUG", "edited"), /DEBUG=edited/);
	assert.equal(readFileSync(join(cwd, name), "utf8"), "DEBUG=bom\n");
	run("set", name, "DEBUG", "edited");
	assert.equal(run("get", name, "DEBUG").trim(), "edited");
	assert.equal(readFileSync(join(cwd, ".env"), "utf8"), "DEBUG=plain\n");
});

test("WASI previews and edits both reject ambiguous paths", { skip: process.platform === "win32" }, t => {
	const cwd = mkdtempSync(join(tmpdir(), "envctl-wasi-ambiguous-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	mkdirSync(join(cwd, "a"));
	mkdirSync(join(cwd, "b", "child"), { recursive: true });
	symlinkSync("../b/child", join(cwd, "a", "link"));
	const a = join(cwd, "a", ".env");
	const b = join(cwd, "b", ".env");
	writeFileSync(a, "DEBUG=a\n");
	writeFileSync(b, "DEBUG=b\n");
	for (const flags of [[], ["--dry-run"]]) {
		const result = spawnSync(process.execPath, [
			"--disable-warning=ExperimentalWarning", runner, "set", ...flags, "a/link/../.env", "DEBUG", "edited",
		], { cwd, encoding: "utf8" });
		assert.equal(result.status, 2, result.stderr);
		assert.match(result.stderr, /ambiguous edit path/);
		assert.equal(readFileSync(a, "utf8"), "DEBUG=a\n");
		assert.equal(readFileSync(b, "utf8"), "DEBUG=b\n");
	}
});

test("Windows helper refuses replacement derived from a stale guest snapshot", { skip: process.platform !== "win32" }, t => {
	const cwd = mkdtempSync(join(tmpdir(), "envctl-wasi-stale-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const target = join(cwd, ".env");
	writeFileSync(target, "DEBUG=new\n");
	const stat = statSync(target, { bigint: true });
	// Even when the metadata matches, the bytes must be the guest's snapshot.
	const digest = createHash("sha256").update("DEBUG=old\n").digest();
	/** @param {bigint} ns */
	const ticks = ns => String(ns / 100n + 621355968000000000n);
	const helper = fileURLToPath(new URL("../distribution/wasi/replace-windows.ps1", import.meta.url));
	const result = spawnSync("powershell.exe", [
		"-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", helper,
		target, String(stat.size), ticks(stat.mtimeNs), ticks(stat.birthtimeNs),
	], { input: Buffer.concat([digest, Buffer.from("DEBUG=edited\n")]), encoding: "utf8" });
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /File changed before replacement/);
	assert.equal(readFileSync(target, "utf8"), "DEBUG=new\n");
	assert.deepEqual(readdirSync(cwd), [".env"]);
});
