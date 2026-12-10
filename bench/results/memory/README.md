# Memory during long renders

`node scripts/memtest.mjs MemorySoak --label after` renders the `MemorySoak` example (1920×1080, 24 fps, 46,000 frames ≈ 32 minutes: one long talking-head source played continuously with `<OffthreadVideo>`, a looping picture-in-picture that seeks back every 5 s, a text overlay) and samples every second the phys_footprint ("Memory" in Activity Monitor, read with `footprint -p`) of the `metalreel` process and of the `VTDecoderXPCService` instance it uses (VideoToolbox decodes out of process; its frames are IOSurfaces, so they do not show up in RSS). Raw samples are in the `.csv` / `.json` files next to this README. Machine: Apple M5 Max, 36 GB, macOS 27.0.

![memory](../../../docs/img/memory.svg)

## Before vs after

| | frames rendered | VTDecoderXPCService | metalreel |
|---|---|---|---|
| before (`c54de6c`) | ~230 | 1,343 MB | 326 MB |
| | ~560 | 3,658 MB | 413 MB |
| | ~1,020 | 6,375 MB | 517 MB |
| | ~1,520 | 9,316 MB (stopped here) | 623 MB |
| after | ~1,060 | 217 MB | 375 MB |
| | ~10,000 | 245 MB | 380 MB |
| | ~20,000 | 259 MB | 327 MB |
| | ~30,000 | 227 MB | 320 MB |
| | ~40,000 | 256 MB | 391 MB |
| | 46,000 (done) | 259 MB | 345 MB |

The whole 46,000-frame render took 180.6 s (254.7 fps). Before, the decoder grew by about 6 MB per rendered frame (about two 1080×1920 NV12 frames: the main video and the picture-in-picture) and never gave it back; the test stopped the render at 9 GB. After, both processes stay flat for the whole render (decoder 169–294 MB, metalreel 273–405 MB, 34–42 threads). System swap (shared with everything else running on the Mac, so only indicative) went from 9.7 GB to 14.3 GB during the 6-second "before" run and did not grow during the 3-minute "after" run (10.5 GB at start, 11.0 GB peak, 9.7 GB at the end).

## Finding the cause (one change at a time, frames 0–2399)

| build | decoder memory | result |
|---|---|---|
| `c54de6c` (baseline) | 6,494 MB after ~4 s | stopped at 6 GB |
| autorelease pool around the whole frame (fetch JS → paint → encode) | 249 MB peak | flat, 279 fps |
| pool around `painter.frame(ops)` only | 251 MB peak | flat, 281 fps |
| pool around `enc.append(…)` only | 6,368 MB after ~4 s | stopped at 6 GB |
| pool around `CIImage(cvPixelBuffer:)` only | 6,327 MB after ~4 s | stopped at 6 GB |

The frame loop runs on the main thread with no run loop, so the main autorelease pool is never drained. Building the Core Image graph for a frame (transform, crop, clamp, composite, filter outputs) autoreleases intermediate `CIImage`s that reference the decoded `CVPixelBuffer`; each frame's decoder surface stays alive until exit, and VTDecoderXPCService allocates a new one for every frame. Wrapping the creation of the video `CIImage` alone is not enough: the whole graph must be built inside the per-frame pool.

## Reader reopen crash (found by the soak test)

`MemorySoak` with `--props '{"pip":true,"pipLoop":3}'` (a seek every 3 frames, i.e. a new `AVAssetReader` + prefetch thread each time): the baseline and the pool-only build were killed by SIGSEGV within the first 600 frames (`stress-head`, `stress-poolonly`; crash in `-[AVAssetReaderOutput copyNextSampleBuffer]` on a prefetch thread). The old reader was cancelled and released on the main thread while its prefetch thread could still be inside `copyNextSampleBuffer`, and an output does not keep its reader alive. With the prefetch thread owning, cancelling and releasing its reader, 20,000 frames with ~6,700 reopens completed (`stress-after`: 41.1 fps, decoder ≤ 273 MB, metalreel ≤ 359 MB, ≤ 40 threads).

## After the stability changes (0.1.1)

`after-hardening`: the full 46,000-frame `MemorySoak` again with the memory guard, the byte-bounded caches, atomic output and the new QoS default in place. 291.5 fps; metalreel 305–355 MB and the decoder 204–271 MB over 157 samples, 35–40 threads, no swap growth. The DONE line reports `peak memory: metalreel 359 MB, decoder 256 MB, swap +0 MB`.
