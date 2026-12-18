// @ts-check
import assert from "node:assert/strict";
import {
	chmodSync,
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
