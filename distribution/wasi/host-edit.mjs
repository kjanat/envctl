// @ts-check
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const modeMask = 0o7777n;
const inputLimit = 64 * 1024 * 1024;

/** @param {import("node:fs").BigIntStats} a @param {import("node:fs").BigIntStats} b */
function sameFile(a, b) {
	return a.dev === b.dev && a.ino === b.ino;
}

/** @param {import("node:fs").BigIntStats} a @param {import("node:fs").BigIntStats} b */
function sameSnapshot(a, b) {
	return sameFile(a, b) && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid
		&& a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** @param {bigint} ns */
function windowsTicks(ns) {
	return String(ns / 100n + 621355968000000000n);
}

/** @param {string} target @param {import("node:fs").BigIntStats} stat @param {Uint8Array} snapshot @param {Uint8Array} bytes */
function replaceWindows(target, stat, snapshot, bytes) {
	const systemRoot = process.env.SystemRoot;
	if (!systemRoot || !isAbsolute(systemRoot)) throw new Error("Windows SystemRoot is unavailable");
	const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const helper = fileURLToPath(new URL("./replace-windows.ps1", import.meta.url));
	const result = spawnSync(
		powershell,
		[
			"-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", helper,
			target, String(stat.size), windowsTicks(stat.mtimeNs), windowsTicks(stat.birthtimeNs),
		],
		// Send the snapshot digest over stdin, not in the process's arguments.
		{ input: Buffer.concat([createHash("sha256").update(snapshot).digest(), bytes]), encoding: "utf8", windowsHide: true },
	);
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(result.stderr.trim() || "Windows file replacement failed");
	if (result.stderr) process.stderr.write(result.stderr);
}

/** @param {string} directory */
export function createEditor(directory) {
	const root = realpathSync.native(directory);
	let next = 1;
	/** @type {Map<number, {path: string, dir: string, parent: import("node:fs").BigIntStats, fd: number, stat: import("node:fs").BigIntStats, bytes: Buffer}>} */
	const edits = new Map();

	/** @param {number} handle */
	function get(handle) {
		const edit = edits.get(handle);
		if (!edit) throw new Error("invalid or already used edit handle");
		return edit;
	}

	/** @param {string} path */
	function open(path) {
		const name = basename(path);
		if (
			!name || name === "." || name === ".." || path.endsWith(sep)
			|| (windows && (path.endsWith("/") || name.includes(":") || /[. ]$/.test(name)))
		) throw new Error("edit path must name a file");
		const prefix = root.endsWith(sep) ? root : root + sep;
		const abs = isAbsolute(path) ? path : prefix + path;
		const dir = realpathSync.native(dirname(abs));
		// Node WASI can collapse ".." before resolving a symlink. Refuse an
		// edit if the two interpretations could name different directories.
		if (dir !== realpathSync.native(dirname(resolve(root, path)))) {
			throw new Error("ambiguous edit path: symlink and parent segments resolve differently");
		}
		const rel = relative(root, dir);
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			throw new Error("edit path is outside the working directory");
		}
		const target = join(dir, name);
		const parent = lstatSync(dir, { bigint: true });
		const before = windows ? lstatSync(target, { bigint: true }) : undefined;
		if (before && !before.isFile()) throw new Error("not a supported regular file");
		const flags = windows ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
		const fd = openSync(target, flags);
		try {
			const stat = fstatSync(fd, { bigint: true });
			if (!stat.isFile() || stat.size > BigInt(inputLimit)) throw new Error("not a supported regular file");
			if (before && !sameSnapshot(before, stat)) throw new Error("file changed while opening");
			const bytes = Buffer.alloc(Number(stat.size));
			for (let n = 0; n < bytes.length;) {
				const read = readSync(fd, bytes, n, bytes.length - n, n);
				if (!read) throw new Error("file changed while reading");
				n += read;
			}
			if (!sameSnapshot(stat, fstatSync(fd, { bigint: true }))) throw new Error("file changed while reading");
			const handle = next++;
			edits.set(handle, { path: target, dir, parent, fd, stat, bytes });
			return { handle, size: bytes.length };
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	}

	/** @param {number} handle @param {Uint8Array} output */
	function read(handle, output) {
		const { bytes } = get(handle);
		if (output.length !== bytes.length) throw new Error("edit buffer size mismatch");
		output.set(bytes);
	}

	/** @param {number} handle @param {Uint8Array} bytes */
	function replace(handle, bytes) {
		const edit = get(handle);
		edits.delete(handle);
		const temp = join(edit.dir, `.envctl-${randomBytes(16).toString("hex")}`);
		let created = false;
		let committed = false;
		try {
			if (!sameFile(edit.parent, lstatSync(edit.dir, { bigint: true }))) throw new Error("parent directory changed");
			if (windows) {
				if (!sameSnapshot(edit.stat, lstatSync(edit.path, { bigint: true }))) {
					throw new Error("file changed before replacement");
				}
				replaceWindows(edit.path, edit.stat, edit.bytes, bytes);
				committed = true;
				return;
			}
			const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
			created = true;
			try {
				const staged = fstatSync(fd, { bigint: true });
				if (staged.uid !== edit.stat.uid || staged.gid !== edit.stat.gid) {
					throw new Error("could not preserve original ownership");
				}
				writeFileSync(fd, bytes);
				const mode = edit.stat.mode & modeMask;
				fchmodSync(fd, Number(mode));
				const actual = fstatSync(fd, { bigint: true });
				if ((actual.mode & modeMask) !== mode || actual.uid !== edit.stat.uid || actual.gid !== edit.stat.gid) {
					throw new Error("could not preserve original mode and ownership");
				}
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			if (
				!sameFile(edit.parent, lstatSync(edit.dir, { bigint: true }))
				|| !sameSnapshot(edit.stat, lstatSync(edit.path, { bigint: true }))
			) {
				throw new Error("file changed before replacement");
			}
			renameSync(temp, edit.path);
			created = false;
			committed = true;
		} finally {
			try {
				if (created) unlinkSync(temp);
			} finally {
				try {
					closeSync(edit.fd);
				} catch (error) {
					if (!committed) throw error;
					console.error("envctl host: replacement succeeded; could not close snapshot:", error);
				}
			}
		}
	}

	function close() {
		for (const { fd } of edits.values()) closeSync(fd);
		edits.clear();
	}

	return { open, read, replace, close };
}
