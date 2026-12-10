# Changelog

## 0.1.1 — 2026-12-10

A stability release. Long renders with video could grow the system's video decoder service without bound (about 6 MB per frame) until macOS ran out of memory. That is fixed, and MetalReel now guards itself so a render can never take the Mac down with it.

### Fixed
- **Decoder memory leak on long renders.** The frame loop runs on the main thread without a run loop, so its autorelease pool was never drained. Core Image objects built from decoded video frames kept every decoder surface alive, and `VTDecoderXPCService` allocated a new one per frame (6.4 GB after ~1,000 frames of 1080p). Each frame now runs in its own autorelease pool. A 46,000-frame render now stays flat: decoder 169–294 MB, renderer 273–405 MB. Measurements: [`bench/results/memory`](bench/results/memory/README.md).
- **Crash when a video reader reopens** (seeks, loops): the prefetch thread now owns, cancels and releases its `AVAssetReader`.
- The CLI exited with code 0 when the renderer was killed by a signal; it now exits 1 with a message.
- A hybrid render whose Chrome side died could finish with a short video; `draw` now checks the frame count.
- Audio mix failures fail the render instead of silently shipping a video without audio or with audio cut short.
- A late WebKit page-load callback could trigger the next fallback snapshot too early.

### Added
- **Memory guard.** Once a second the renderer checks its own memory, the decoder service it uses, and system swap growth. Past a limit (defaults 8 GB / 6 GB / 8 GB) it stops with exit code 3 and removes its partial output. Flags: `--max-memory`, `--max-decoder-memory`, `--max-swap-growth`, `--no-memory-guard` (and `METALREEL_*` environment variables). The DONE line prints peak memory.
- **`--background`**: utility QoS, nice 10 and low-priority GPU work, about 5 % slower, so other apps stay responsive. The default render priority is now user-initiated instead of user-interactive, with no measurable cost.
- No idle system sleep during a render; when the Mac is critically hot the render pauses instead of aborting.
- `examples/` `MemorySoak` composition and `scripts/memtest.mjs` for measuring memory over long renders.

### Changed
- **Atomic output.** Renders write to hidden `.name.partial.*` files and rename over the output only on success; a failed or interrupted render leaves an existing file untouched.
- SIGINT/SIGTERM/SIGHUP stop cleanly (exit 130) and remove temp files; the CLI forwards signals and stops Chrome and `extract.mjs` with the renderer, and the other way round.
- Hybrid tab count defaults to what memory and cores allow (at most 12) and is printed.
- Painter caches (images, gradients, texts, Chrome PNGs, sprites) and the WebKit fallback memo and disk cache are bounded by bytes; video readers idle for 150 frames are closed.
- Audio clips are built frame by frame (memory O(clips), not O(frames)).
- Polling loops (`usleep`) in the encoder, audio mix and JS idle wait were replaced by notifications and timed waits.
- The bundle is built into a temp directory and renamed into place.

Known remaining items are tracked in [ROADMAP.md](ROADMAP.md) and the issues labelled `stability`.

## 0.1.0

First public release.
