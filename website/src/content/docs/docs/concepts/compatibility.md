---
title: Compatibility and browser requirements
description: Understand Nodepod's browser, Node.js, cross-origin isolation, and package compatibility requirements.
sidebar:
  order: 2
---

## Baseline

Nodepod targets current evergreen browsers with WebAssembly, Web Workers, modules, and modern browser storage. The package build toolchain requires Node.js 20 or newer. The documentation site uses Node.js 22.12 or newer.

## Shared memory

Cross-origin isolation enables `SharedArrayBuffer`, synchronous child-process APIs, lean worker filesystem snapshots, and threaded WASI modules. Configure these response headers on the host page. `require-corp` is stricter; `credentialless` is often easier when third-party assets do not send CORP headers. Nodepod's preview responses use `credentialless`.

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

You can use `Cross-Origin-Embedder-Policy: credentialless` instead when that
better fits the host's third-party assets.

Without isolation, set `enableSharedArrayBuffer: false` or let feature detection choose the reduced path. `execSync()` and `spawnSync()` only run simple commands such as `echo` and `cat` and throw for others, lean worker snapshots fall back to full snapshots, and threaded packages such as native-style bundler toolchains may refuse to load.

## Child processes

Programs started with `child_process` run in workers of their own, or in the shell. Input, output, exit codes, signals, time limits, `detached`, and messages between a process and its fork work as in Node.js.

A browser cannot start native programs (`spawn` gives `ENOEXEC`), run a child as another user, pass sockets to a child, or connect more pipes to it than stdin, stdout, stderr, and the message channel.

## Package compatibility

Pure JavaScript packages and packages with compatible WebAssembly builds work best. Native `.node` add-ons, kernel interfaces, arbitrary binaries, and assumptions about a full operating system are not supported merely because an npm package installs.

Test the exact packages and browser versions your product promises. Nodepod emulates useful Node.js surfaces; it is not a complete operating system or a bit-for-bit Node.js replacement.
