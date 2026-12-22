# envctl WASI host interface

Build the module with `make wasm WASI_CC=/path/to/wasi-sdk/bin/clang`.
The command uses standard WASI Preview 1 for arguments, streams and ordinary
reads. Mutating commands (including dry runs) also import three functions from `envctl:edit`:

- `open(pathPtr, pathLen, sizePtr) -> i32` snapshots the file, writes its
  byte length as a little-endian u32 and returns a positive handle.
- `read(handle, bytesPtr, bytesLen) -> i32` copies the exact snapshot into
  guest memory. Returns zero on success.
- `replace(handle, bytesPtr, bytesLen) -> i32` consumes the handle and
  atomically replaces the file with the supplied bytes. Returns zero on success.

Pointers and lengths are wasm32, paths are UTF-8 bytes, and negative results
indicate failure. A host should dispose of remaining handles when the run
ends. The guest never sees owner, group, file mode or inode data. A Python
host can implement the same imports independently of the Node wrapper.

The Node host creates a private sibling temporary file and checks that it can
preserve mode and ownership before rename. It rejects symlink write targets
and ambiguous paths where symlinks and parent segments resolve differently
under WASI and the host. It makes a best-effort check for an intervening edit
before replacement.
That check is not an atomic compare-and-swap. Run only trusted modules in
trusted working directories; Node's WASI implementation is not a security
sandbox. On POSIX, the Node host preserves mode and ownership, but not ACLs or
extended attributes. On Windows, the host uses Windows PowerShell to stage
bytes in a private file and replace the original without ignoring ACL merge
errors. The Windows helper checks the original snapshot's content digest,
length and write/creation timestamps before staging and again before replacing.
If replacement fails after it starts, the helper reports and keeps
the recovery paths rather than unlinking them.
