# Progressive Office rendering

## Graphics profiles

The selector beside the FPS counter persists Auto, Normal or Light locally. Web
and Desktop share the same renderer. Agent execution, session state, seating and
walking simulation remain independent of graphics quality.

- **Auto** starts with a WebGL renderer hint. Integrated, mobile and software
  renderers generally start on Light. An explicit high-end match such as
  Apple M3 Max starts on Normal. When the renderer is unknown, Auto uses display
  density and hardware concurrency. Three consecutive foreground samples below
  30 FPS after warm-up and outside asset loading switch Auto to Light for the
  remainder of the application session. Either manual selection overrides Auto.
- **Normal** starts at 1080 pixels and targets 60 FPS. After observing at least
  97 FPS in a foreground window it uses 100 FPS as a stretch target. The display
  refresh rate and browser timing still bound the number of presented frames.
- **Light** targets 30 FPS with a fixed ceiling of 720 pixels on the short edge,
  921,600 total pixels and native DPR up to 1. It disables directional shadows,
  live fixture beams and screen spill lights and allows up to four road cars.
  Both profiles load the same daily vehicle models for parking and moving traffic.
  The original bodies and tyres simplify by projected size. The procedural cars
  appear only while loading, when an asset is unavailable or in procedural mode.
  Baked lighting remains available on detailed floors.

In Building view, below 18 CSS pixels per metre, two merged surfaces show the
room layout, stairs, desks, chairs and lights through the facade. At 22 px/m or
when opening a floor, the original interior returns. The gap prevents flicker.
Light also tints distant facade glass and fades the tint over 240 ms when the
detailed interior returns. Normal preserves the original glass. In Light, distant trees
share a 128 × 128 leaf texture and instanced canopies and trunks. Normal keeps
the original trunks, branches and materials. At building scale it draws every
third leaf card in large, disconnected canopies and widens each remaining card
within the original bounds. Foreground specimens and smaller or continuous
canopies stay detailed. Zooming in restores the original geometry. Unselected avatars below 27 CSS pixels use one animated
draw each and recover their detailed rigs at 32 pixels or on selection.
Detailed interiors stay mounted for instant access, so memory savings can be
smaller than reductions in rendering work.

## Normal resolution policy

| Physical short-edge ceiling | Live fixture beams | Shadow map | Maximum traffic cars |
| --- | --- | --- | --- |
| 720 pixels, lowest trial | 6 | 1024 | 10 |
| 900 pixels | 6 | 1024 | 10 |
| 1080 pixels, initial tier | 6 | 1024 | 10 |
| 1440 pixels | 6 | 1024 | 10 |
| 2160 pixels | 6 | 1024 | 10 |

The video-style names are approximate: a resizable Office is not necessarily
16:9. The canvas keeps its aspect ratio, uses at most native DPR or 2, and
never exceeds 3840 × 2160 total pixels. A standard-density small display will
not be supersampled to claim 4K. DOM text and controls keep their native
resolution. Higher quality is a ceiling, not a promise that every device can
reach it.

The controller leaves the frame loop uncapped. Three stable slow foreground windows permit an adjacent resolution
trial. The lower resolution survives only when three warmed candidate windows
save both at least 10% and 2 ms per frame. Ineffective or unstable trials restore
the confirmed resolution and wait 60 foreground windows before retrying.
Lights, shadow settings, geometry detail and traffic remain fixed across these
pixel-only trials. The old 480-pixel fallback has been removed.

Six windows near the active target can start a sharper-resolution trial. A periodic trial
also checks whether sharpness can be restored when a CPU-bound scene remains
below 60 FPS. An expensive restoration rolls back and waits 60 foreground
windows. Camera, composition, size, visibility and context changes invalidate
unproven comparisons. The sampler warms up for three seconds and settles briefly
after each change. Hidden time does not count; a remounted Office resumes its
settled session tier. Background CPU/GPU load can still affect comparisons;
these trials are a conservative adaptation heuristic, not causal profiling.

A small top-left FPS badge updates once per measurement window without rerendering
the scene. It reports unfiltered rendered throughput, including hitches; the
quality controller uses the lower of raw and filtered throughput. A single slow
window cannot retain lower quality, while recurring stalls cannot be hidden by
trimming their longest frame. Hidden/resumed and unmounted canvases clear the readout until fresh
frames are measured. Desktop uses this same renderer and policy; normal Desktop
launches have no separate quality cap or software-WebGL switch.

Lower resolution reduces the size of the drawing buffer and fragment workload.
It does not reduce decoded mesh/texture allocations, model download sizes,
draw-call counts by itself, or the separate avatar portrait renderers. CPU-heavy
scenes can still be slow after a large pixel reduction. Actual renderer resource counts and browser
measurements must remain separate from whole Desktop memory claims.

## Hidden character poses and graphics recovery

Characters on hidden floors continue their movement simulation and retain body,
seat, door and lift ownership. Their invisible rigs skip facial, skeletal,
clothing and hair pose work. Visibility includes every ancestor; this does not
cull an offscreen character that could still cast a visible shadow. Revealing a
rig forces a current pose on its first frame at every detail tier, drops pending
hidden pose time, and refreshes clip, hand and forearm blends from current state.
Hidden character groups also stop recursive raycasts before testing their model
meshes. The final hit-visibility filter remains in place for independently
registered hover volumes; visible hit ordering and identity are preserved.

A lost WebGL context pauses the Office frame loop and displays recovery controls
while sessions and the prompt composer remain available. Browser restoration
retains the same canvas, scene and characters, then requires healthy frames
before removing the overlay. An explicit restart creates a new scene attempt
without remounting the composer or discarding its draft and attachments. A
failed lazy engine import also gets a fresh attempt only when Retry is selected.
FPS sampling forgets the interrupted interval instead of interpreting it as a
slow foreground frame.

Source-avatar body and hair clones explicitly release their instance materials
and skeleton bone textures when replaced or removed. Fitted outfit skeletons
are owned too; linings and native footwear can share a body's instance skeleton,
so cleanup deduplicates it. Shared asset geometry, ordinary material maps and
cached garment corrections stay available to other characters. Fresh, uncached
waist-backing geometry and its final morph derivative are registered against
their particular clone and released only while attached to it. Never-rendered
intermediates are not mistaken for the final GPU allocation. Cleanup permits a second release after
StrictMode has rendered the same resources again and recreated their GPU state.

In a mixed twenty-avatar mount/removal fixture, material-only cleanup retained
584 additional bone textures per full cycle. Explicit skeleton cleanup returned
the empty renderer to the same 59-texture baseline for three cycles, including
a cleanup/render/cleanup replay. These are resource counts in that fixture,
not bytes, a universal empty-scene budget or a measured application FPS gain.
Repeated wardrobe geometry allocations are checked separately from textures.

Within each owned source-avatar clone, meshes now share a skeleton only when
their ordered live bone objects and every finite inverse-bind matrix match
exactly. Fitted pieces reuse their compatible rebound skeleton. Different
characters retain independent bones and pose state; geometry, materials, morph
controls and each mesh's bind frame remain unchanged. Redundant privately owned
bone textures are disposed without releasing textures retained by another mesh.
This reduces pose-resource duplication; it does not merge avatar draw calls or
by itself establish a useful FPS improvement.

Compatible opaque surfaces from a fitted outfit also share a draw mesh when
their material values, palette role, bind frame and morph layout agree. Each
avatar still has its own pose and appearance. Repeated sets share immutable
merged geometry buffers. Fixed furniture clones reuse world transforms when
their placement is stable, and the renderer skips its transform traversal for
hidden floor and campus roots. The surrounding district is batched per building
so offscreen geometry can leave the draw list at any camera zoom.

The Building view and F1 cutaway share one mounted front-arrival context. It
reuses the existing paving, entrance walk, forecourt lamps and benches at their
original positions; F2 and F3 hide it. This gives the front outdoor approach a
visible surface without drawing the full neighborhood or duplicating fixture
and seat registration. It does not add context for every side/rear outdoor
outing, and static avatar placement screenshots do not establish seating or
floor-support physics.

The 2026-11-12 lifetime audit recovered 228 raw camera samples spanning 119.828
minutes from a frozen v0.4.282 bundle. Canvas, renderer and scene identity were
stable at every observation, including a controlled context restoration. A
302.708-second collection gap leaves that interval unobserved; 31 unique
post-restoration WebGL warnings were retained separately from page errors.
This older bundle is not proof for subsequent movement or resource changes.

A separate frozen v0.4.284 bundle containing the clone cleanup produced 78 raw
resource samples spanning 45.007 minutes. All 339 observed retired bone textures
received disposal, with no observed missing disposal or page/console errors.
Its 251.51-second collection gap leaves transient entrants and retirements
unknown. These are bounded mocked-roster observations under shared machine
load, not a whole-memory, leak-free or application-FPS claim.

GPU cache counts can warm up again after restoration; they are not byte-level
memory measurements. The pinned Three.js version can report stale-context
deletion warnings when surviving meshes release pre-restoration listeners.
These cleanup warnings require separate observation from JavaScript errors,
missing geometry or stopped frames; successful rendering alone does not prove
the absence of a memory leak.

## Building measurement on 2026-12-29

These are WebGL submissions per frame from Chromium with SwiftShader, using
the same noon camera (zoom 8.96), 1366 × 768 viewport, 1268 × 632 drawing
buffer, DPR 1, one mock agent plus two staff, traffic seed 20261030 and
automatic camera off. The initial and Normal captures below include the
directional shadow refresh. Light has no directional shadow pass.

| Settled sample | Draw calls | Triangles |
| --- | ---: | ---: |
| 0.4.389 (f8a6966) | 2,849 | 10,744,218 |
| Normal | 1,069 | 1,938,284 |
| Light | 571 | 850,619 |

Main-pass samples without a shadow refresh were about 2,128 draws and 5.89M
triangles on the original build and 717 draws and 1.17M triangles on Normal.
Counts can vary with movement, avatar assets and traffic. SwiftShader is a
software renderer. These measurements establish workload reductions only.
FPS on integrated graphics and Apple Silicon, crowded scenes, night lighting
and close-up views still require physical-device testing.

### Hardware checks

For a live profile test, serve the QA build and run each graphics setting on
the target laptop. The example uses 24 mock agents. Repeat at the display's
actual DPR, also with one agent, and compare with the visible foreground
counter on the shipped application. Keep automatic camera off. Check both
the median and slowest windows, renderer identity, visibility and resolution.
Inspect each report for software rendering and errors before using its FPS.

```sh
for profile in light normal auto; do
  node tooling/bench/office-frame-cost.mjs --url http://127.0.0.1:5400 \
    --graphics "$profile" --views campus --times day,night --office-load 24 \
    --dpr 1 --windows 3 --seconds 10 --output "output/office/$profile.json"
done
```

Using `--graphics` alone preserves the live drawing-buffer policy. The
original `--ratios` experiment pins Normal, as does the resolution controller
test in `office-adaptive.mjs`. A 100 FPS presentation check requires a
high-refresh display with its high-refresh mode enabled.

## Reproducible browser comparison

See the [0.4.320 frame-cost measurements](office-frame-cost.md) for matched
Building, single-floor, All Floors, crowd and drawing-buffer comparisons.

Freeze the current source into a QA-enabled, minified production-React bundle
before editing. The existing dirty source, rather than an older Git commit or
an earlier `dist`, is the comparison baseline. Serve separate before/after
bundles using Vite preview and fresh nonpersistent browser contexts with the
mock host. No real Extalia profile or provider is used.

`tooling/bench/office-adaptive.mjs` records the first observed canvas, a fixed
campus camera, frame windows, browser long tasks, JavaScript heap, drawing-buffer
dimensions and renderer resource counts. It also checks the highest pinned tier.
Use `PLAYWRIGHT_MODULE` when Playwright is installed outside this repository.
Example with a QA bundle served on loopback port 5400:

```sh
node tooling/bench/office-adaptive.mjs --url http://127.0.0.1:5400 \
  --label current --cpu 4 --dpr 2 --seconds 8 --initial-ceiling 1080 \
  --output output/playwright/office-adaptive-after.json
```

CPU throttling is a browser simulation on the available machine. It does not
simulate a weaker GPU, memory bandwidth, limited physical RAM, thermal
throttling or a physical low-end computer. JavaScript heap is not total process
or GPU memory. Geometry and texture counts are counts, not allocated bytes.
First-observed canvas timing includes asynchronous initialization and is not a
certified cold-start metric. The optional `--initial-ceiling` check refuses an
initial short edge above that ceiling (with one pixel of rounding tolerance).
The sizing source is the canvas's full-size container, not its temporary
300 × 150 intrinsic box; an in-root layout reconciliation also applies the
budget before rendering. Display-density changes are followed even when the
CSS dimensions do not change.

## Historical 480p-start comparison

The records below precede the 1080p startup and retry policy. They are evidence
for the earlier allocation change, not a performance measurement of the current policy.
Their artifacts do not record the selected floor or automatic-camera state.
They therefore do not establish Building-view throughput: an automatic camera
can follow a character into a floor view even when fixed coordinates were set.
The current frame-cost driver explicitly selects and verifies each view.

The [before record](office-adaptive-before.json) and [after record](office-adaptive-after.json)
use Chrome 157 on macOS with a 1366 × 900 CSS viewport, native DPR 2, fourfold
CPU slowdown and three eight-second windows. The Office area is 1268 × 764.5
CSS pixels. The initial-resolution acceptance check passes after the container
measurement fix.

| Observation | Before | After |
| --- | ---: | ---: |
| First observed drawing buffer | 1585 × 955 | 796 × 479 |
| First observed pixels | 1,513,675 | 381,284 |
| Settled lowest-tier pixels | 474,545 | 381,284 |
| Median measured FPS | 7.0 | 7.3 |
| Worst-window FPS | 6.8 | 7.0 |
| Pinned highest-tier pixels | 1,513,675 | 3,877,544 |
| Page errors / failed HTTP responses | 0 / 0 | 0 / 0 |

The initial buffer contains about 75% fewer pixels and the settled buffer about
20% fewer. This does **not** establish a useful FPS or whole-app memory gain:
the deliberately CPU-throttled scene remains slow, GPU times stay near 9 ms,
and render submission stays near 100 ms. Resource counts and unforced-GC heap
readings differ between runs; these observations do not isolate mesh, texture
or CPU savings. A single pair of runs is not a statistical performance claim.
The higher pinned tier is a deliberate sharper-display ceiling, checked only
after the automatic measurements; it stays within native DPR and the pixel cap.
Additional physical-device and geometry/CPU optimization work remains necessary.

Visual QA covers light and dark themes plus a 390 × 844 viewport without
horizontal overflow or page errors. Native DPR resynchronizes to 2, 0.75 and 1
after resize events. CDP density-only overrides did not emit resize or media
change events in this browser, so this check dispatched resize explicitly;
it does not certify a physical monitor transition. The implementation also
re-arms a resolution media query to follow ordinary browser density events.

## Public GLB optimization backlog

Read-only inventory of the runtime public-model manifest found five regular
GLB files above both 5,000,000 bytes and 5 MiB. Paths below are relative to
`apps/web/public-assets/`; local-only assets and duplicated build outputs are
excluded. No GLB files were changed for progressive rendering.

| Public asset | Exact bytes | MiB | Embedded image bytes, approximate |
| --- | ---: | ---: | ---: |
| `avatars/outfits/male/outfit-black-business-suit.glb` | 20,397,732 | 19.45 | 52 KB |
| `avatars/outfits/male/outfit-sweatshirt-jacket-workwear.glb` | 10,857,156 | 10.35 | 299 KB |
| `avatars/wardrobe/female/top/source-flame-hoodie.glb` | 10,013,416 | 9.55 | 69 KB |
| `avatars/outfits/male/outfit-victorian-bartender.glb` | 7,741,352 | 7.38 | 181 KB |
| `avatars/outfits/female/reception-uniform.glb` | 5,989,688 | 5.71 | 294 KB |

These files primarily contain geometry and attributes; recompressing their
small embedded images alone cannot remove most of their bytes. Start a later
optimization pass with a dry run of `tooling/compact-garment-buffers.py`, which
can remove duplicate, unused and padded buffer data without simplifying meshes.
Evaluate geometry reduction separately where lossless compaction is insufficient.
Compare silhouettes, normals, UVs, materials, morphs, skinning, seated/walking
poses and all affected avatar combinations before accepting a smaller export.
Update manifest sizes/hashes and run public-model validation for every accepted
asset change. A smaller GLB download does not alone prove lower decoded memory
or fewer triangles; record those separately.

## Visibility and residency in 0.4.391

Compare with the previous PR #202 head `fb2b2ef`. Keep the same browser, machine,
window size, power setting, graphics preference, traffic seed and mock population.
The renderer retains the Normal lighting, texture ceiling, avatar selection and
pixel budget. Check all of the following before judging a performance increase.

- **Interior visibility.** Orthographic room and object bounds are rejected only
  outside the camera or fully behind one active opaque wall or floor surface.
  Glass, gaps, missing or partial batches and changed geometry must fail open.
  Hidden server indicators can rest. Navigation, seating and traffic continue.
- **Shadows.** The directional pass checks possible receivers along the light
  ray. The first pan from a cropped shadow map refreshes the complete map.
  Instanced models and chairs keep a shadow-only suffix until the colour draw.
  Check shadows at the edge of the view, especially through glass and on stairs.
- **Detail.** Near chairs and vehicles retain their authored geometry. Test zoom
  in both directions. Distant tree crowns use lit billboards and the opaque
  outer skyline keeps the three camera-facing surfaces of each box. Verify
  window alignment and silhouettes during a full orbit at noon and at night.
- **Streaming.** Cold floors release their merged buffers and desk-chair draws.
  The decorative neighbourhood also unmounts after eight seconds outside the
  building view. Return to the same floor and verify its first visible frame.
  The simulation, shared asset caches and collision sources stay resident.
  Shared screens promote from 128 × 64 previews through a 256-pixel tier to
  authored resolution. Only stable opaque previews can use BC1 on supported
  devices. Live content rebinds the canvas. Byte counters include mip levels
  and exclude driver overhead, source canvases and other materials.

### Matched camera route

Serve a development-mode build of each revision on a separate loopback port.
Use the **same current** driver against both builds. The route visits the
building, floor 1, building at night, floor 3, the entrance and a zoomed-out
view. Each step records the actual zoom, since the controls clamp wide views.
Use the complete route for visual checks and a repeated view for thermal tests.
This example runs live budgets with no artificial frame-rate overrides.

```sh
for profile in light normal; do
  for revision in before after; do
    port=5448
    if [ "$revision" = after ]; then port=5449; fi
    node tooling/bench/office-frame-cost.mjs --url "http://127.0.0.1:$port" \
      --poses campus,desk,night,high,entrance,far --graphics "$profile" \
      --office-load 6 --cpu 1 --windows 3 --seconds 10 --dpr 1 \
      --shots "output/office/$revision-$profile" \
      --output "output/office/$revision-$profile.json"
  done
done
```

Repeat at native display DPR and with 24 agents. Read `renderedFps` alongside
the slowest window, frame interval tails, actual buffer, camera, population,
draw calls and triangles. The local throughput check uses the slowest window
and the profile target of 30 or 60. It is unavailable for software or unknown
renderers, runs with errors, short trials, CPU throttling and uncapped runs.
Check the GPU identity and confirm in the packaged app before reporting device
acceptance. On high-refresh displays also record headroom above 60 FPS.
