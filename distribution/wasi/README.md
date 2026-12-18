# envctl WASI host interface

Build the module with `make wasm WASI_CC=/path/to/wasi-sdk/bin/clang`.
The command uses standard WASI Preview 1 for arguments, streams and ordinary
reads. Mutating commands also import three functions from `envctl:edit`:

| Import                                       | Contract                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------ |
| `open(pathPtr, pathLen, sizePtr) -> i32`     | Snapshot the file, write its length (a little-endian u32), return a positive handle. |
| `read(handle, bytesPtr, bytesLen) -> i32`    | Copy the exact snapshot into guest memory.                                           |
| `replace(handle, bytesPtr, bytesLen) -> i32` | Consume the handle and atomically replace the file with the supplied bytes.          |

Pointers and lengths are wasm32, paths are UTF-8 bytes, and negative results
indicate failure. A host should dispose of remaining handles when the run
ends. The guest never sees owner, group, file mode or inode data. A Python
host can implement the same imports independently of the Node wrapper.

The Node host creates a private sibling temporary file and checks that it can
preserve mode and ownership before rename. It rejects symlink write targets
and makes a best-effort check for an intervening edit before replacement.
That check is not an atomic compare-and-swap. Run only trusted modules in
trusted working directories; Node's WASI implementation is not a security
sandbox. ACLs, extended attributes and Windows writes are not supported by
this host contract.
