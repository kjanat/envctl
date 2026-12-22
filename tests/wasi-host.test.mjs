// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEditor } from "../distribution/wasi/host-edit.mjs";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "envctl-wasi-host-"));
	const path = join(dir, ".env");
	writeFileSync(path, "DEBUG=0\n", { mode: 0o600 });
	const editor = createEditor(dir);
	return {
		dir,
		path,
		editor,
		cleanup: () => {
			editor.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test("host consumes an opaque handle and preserves mode when replacing", { skip: process.platform === "win32" }, t => {
	const { dir, path, editor, cleanup } = fixture();
	t.after(cleanup);
	chmodSync(path, 0o640);
	const original = statSync(path);
	const { handle, size } = editor.open(".env");
	const snapshot = Buffer.alloc(size);
	editor.read(handle, snapshot);
	assert.equal(String(snapshot), "DEBUG=0\n");
	editor.replace(handle, Buffer.from("DEBUG=1\n"));
	assert.equal(String(readFileSync(path)), "DEBUG=1\n");
	const updated = statSync(path);
	assert.notEqual(updated.ino, original.ino);
	assert.equal(updated.mode, original.mode);
	assert.equal(updated.uid, original.uid);
	assert.equal(updated.gid, original.gid);
	assert.deepEqual(readdirSync(dir), [".env"]);
	assert.throws(() => editor.replace(handle, snapshot), /invalid or already used/);
});

test("host refuses stale handles and cleans up the temporary file", { skip: process.platform === "win32" }, t => {
	const { dir, path, editor, cleanup } = fixture();
	t.after(cleanup);
	const { handle } = editor.open(".env");
	renameSync(path, join(dir, "original"));
	writeFileSync(path, "DEBUG=someone-else\n");
	assert.throws(() => editor.replace(handle, Buffer.from("DEBUG=1\n")), /file changed/);
	assert.equal(String(readFileSync(path)), "DEBUG=someone-else\n");
	assert.deepEqual(readdirSync(dir).sort(), [".env", "original"]);
});

test(
	"the edit host rejects symlinks and paths outside its working directory",
	{ skip: process.platform === "win32" },
	t => {
		const { dir, path, editor, cleanup } = fixture();
		t.after(cleanup);
		symlinkSync(path, join(dir, "link"));
		assert.throws(() => editor.open("link"), { code: "ELOOP" });
		assert.throws(() => editor.open("../unrelated-file"), /outside the working directory/);
	},
);

test("host rejects conflicting filesystem and WASI path resolution", { skip: process.platform === "win32" }, t => {
	const { dir, editor, cleanup } = fixture();
	t.after(cleanup);
	mkdirSync(join(dir, "a"));
	mkdirSync(join(dir, "b", "child"), { recursive: true });
	symlinkSync("../b/child", join(dir, "a", "link"));
	const a = join(dir, "a", ".env");
	const b = join(dir, "b", ".env");
	writeFileSync(a, "DEBUG=a\n");
	writeFileSync(b, "DEBUG=b\n");

	assert.throws(() => editor.open("a/link/../.env"), /ambiguous edit path/);
	assert.equal(String(readFileSync(a)), "DEBUG=a\n");
	assert.equal(String(readFileSync(b)), "DEBUG=b\n");

	// Unambiguous parent segments remain supported.
	const { handle } = editor.open("a/../.env");
	editor.replace(handle, Buffer.from("DEBUG=updated\n"));
	assert.equal(String(readFileSync(join(dir, ".env"))), "DEBUG=updated\n");
});

test("snapshot close failure cannot turn a committed edit into a refusal", { skip: process.platform === "win32" }, t => {
	const { path, editor, cleanup } = fixture();
	t.after(cleanup);
	const { handle } = editor.open(".env");
	const close = fs.closeSync;
	let count = 0;
	t.mock.method(fs, "closeSync", (/** @type {number} */ fd) => {
		close(fd);
		if (++count === 2) throw new Error("simulated snapshot close error");
	});
	const warning = t.mock.method(console, "error", () => {});
	syncBuiltinESMExports();
	try {
		editor.replace(handle, Buffer.from("DEBUG=1\n"));
		assert.equal(warning.mock.callCount(), 1);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
	assert.equal(readFileSync(path, "utf8"), "DEBUG=1\n");
});
