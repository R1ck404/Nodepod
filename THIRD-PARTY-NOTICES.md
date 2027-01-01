# Third-party notices

## Node.js

These files follow code of Node.js 22:

| File | What it is | Follows |
| --- | --- | --- |
| `src/polyfills/assert.ts` | the functions of `assert` | `lib/assert.js` |
| `src/polyfills/buffer.ts` | `Buffer` and the rest of the module | `lib/buffer.js` |
| `src/polyfills/diagnostics_channel.ts` | the channels | `lib/diagnostics_channel.js` |
| `src/polyfills/events.ts` | the methods of `EventEmitter` | `lib/events.js` |
| `src/polyfills/http-client.ts` | `http.ClientRequest` | `lib/_http_client.js` |
| `src/polyfills/http-incoming.ts` | `http.IncomingMessage` | `lib/_http_incoming.js` |
| `src/polyfills/http-response.ts` | `http.ServerResponse` | `lib/_http_server.js` |
| `src/polyfills/http.ts` | the options of `http.Server` | `lib/_http_server.js` |
| `src/polyfills/inspect.ts` | `util.inspect` and `util.format` | `lib/internal/util/inspect.js` |
| `src/polyfills/legacy-url.ts` | `url.parse`, `url.resolve` and `url.format` | `lib/url.js` |
| `src/polyfills/outgoing-message.ts` | `http.OutgoingMessage` | `lib/_http_outgoing.js` |
| `src/polyfills/path.ts` | POSIX paths | `lib/path.js` |
| `src/polyfills/readline.ts` | the classes of `readline` and `readline/promises` | `lib/readline.js` and `lib/readline/promises.js` |
| `src/polyfills/timers.ts` | the functions of `timers/promises` | `lib/timers/promises.js` |
| `src/polyfills/zlib.ts` | the streams and functions of `zlib` | `lib/zlib.js` |
| `src/helpers/array-diff.ts` | `util.diff`, also for `assert` | `lib/internal/assert/myers_diff.js` |
| `src/helpers/assertion-error.ts` | `assert.AssertionError` | `lib/internal/assert/assertion_error.js` and `myers_diff.js` |
| `src/helpers/buffer-encodings.ts` | the encodings of `Buffer` | `src/string_bytes.cc` |
| `src/helpers/buffer-numbers.ts` | the numbers of a `Buffer` | `lib/internal/buffer.js` |
| `src/helpers/call-tracker.ts` | `assert.CallTracker` | `lib/internal/assert/calltracker.js` |
| `src/helpers/deep-equal.ts` | deep equality of `assert` and `util` | `lib/internal/util/comparisons.js` |
| `src/helpers/env-file.ts` | `util.parseEnv` | `src/node_dotenv.cc` |
| `src/helpers/event-waiting.ts` | `events.once`, `events.on` | `lib/events.js` |
| `src/helpers/file-arguments.ts` | the arguments of `fs` for open files | `lib/fs.js` and `lib/internal/fs/utils.js` |
| `src/helpers/file-handle.ts` | the `FileHandle` of `fs.promises` | `lib/internal/fs/promises.js` |
| `src/helpers/file-streams.ts` | `fs.ReadStream` and `fs.WriteStream` | `lib/internal/fs/streams.js` |
| `src/helpers/file-url.ts` | `url.fileURLToPath` and `url.pathToFileURL` | `lib/internal/url.js` |
| `src/helpers/histogram.ts` | the histograms of `perf_hooks` | `lib/internal/histogram.js` |
| `src/helpers/mime-type.ts` | `util.MIMEType` and `util.MIMEParams` | `lib/internal/mime.js` |
| `src/helpers/path-parts.ts` | what both kinds of paths share | `lib/path.js` |
| `src/helpers/path-win32.ts` | Windows paths | `lib/path.js` |
| `src/helpers/readline-interface.ts` | the line editor of `readline` | `lib/internal/readline/interface.js` |
| `src/helpers/readline-keys.ts` | the keys a terminal sends | `utils.js` and `emitKeypressEvents.js` in `lib/internal/readline` |
| `src/helpers/server-identity.ts` | `tls.checkServerIdentity` | `lib/tls.js` |
| `src/helpers/stream-checks.ts` | what kind of stream something is | `lib/internal/streams/utils.js` |
| `src/helpers/stream-compose.ts` | `stream.compose`, `Duplex.from` and `Readable.from` | `compose.js`, `duplexify.js` and `from.js` in `lib/internal/streams` |
| `src/helpers/stream-finished.ts` | `stream.finished` | `lib/internal/streams/end-of-stream.js` |
| `src/helpers/stream-operators.ts` | `map`, `filter` and the others of a stream | `lib/internal/streams/operators.js` |
| `src/helpers/stream-pipeline.ts` | `stream.pipeline` | `lib/internal/streams/pipeline.js` |
| `src/helpers/stream-web.ts` | `toWeb` and `fromWeb` | `lib/internal/webstreams/adapters.js` |
| `src/helpers/terminal-colors.ts` | how many colours the terminal has | `lib/internal/tty.js` |
| `src/helpers/terminal-cursor.ts` | the cursor functions of `readline` and `tty` | `callbacks.js` and `promises.js` in `lib/internal/readline` |
| `src/helpers/terminal-streams.ts` | the streams of `tty` and of a process | `lib/tty.js` and `lib/internal/bootstrap/switches/is_main_thread.js` |

Node.js comes under this licence:

> Copyright Node.js contributors. All rights reserved.
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to
> deal in the Software without restriction, including without limitation the
> rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
> sell copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in
> all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
> FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
> IN THE SOFTWARE.
>
> This license applies to parts of Node.js originating from the
> https://github.com/joyent/node repository:
>
> Copyright Joyent, Inc. and other Node contributors. All rights reserved.
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to
> deal in the Software without restriction, including without limitation the
> rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
> sell copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in
> all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
> FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
> IN THE SOFTWARE.
