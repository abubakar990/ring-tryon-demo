# Virtual Ring Try-On Demo

Browser-based proof-of-concept: real-time webcam hand tracking (MediaPipe Hands)
with a ring image overlaid on the ring finger.

## Run

Any static server works — no build step:

```
npx serve .
# or
python -m http.server 8000
```

Then open the printed URL in Chrome/Edge/Safari and allow camera access.
Opening `index.html` directly via `file://` also works in Chrome (the camera
permission prompt still appears), but a local server is more reliable.
An internet connection is required — MediaPipe loads from cdn.jsdelivr.net.

## How it works

- `getUserMedia` streams the front camera into a hidden `<video>`.
- Rendering and detection are decoupled: the canvas redraws the video + ring
  at full display rate, while MediaPipe Hands (`modelComplexity: 0`, one hand)
  processes a downscaled copy of the frame (`DETECT_WIDTH`, default 320px) as
  fast as it can. The FPS counter shows both rates ("60 fps · det 25").
- Everything is composited onto a single `<canvas>`, mirrored via CSS
  `scaleX(-1)`.
- Ring pose comes from landmarks **13** (ring-finger MCP) and **14** (PIP):
  - position: 40% of the way from MCP to PIP (rings sit near the knuckle)
  - scale: `distance(13, 14) * 0.75` → ring image width
  - rotation: `atan2` of the 13→14 vector, +90° so the band lies across the finger
  - exponential smoothing (factor 0.45) reduces landmark jitter
- Upload any transparent PNG via the control bar to swap the ring. Author ring
  images "finger pointing up" in a *worn* view: front band crossing the image
  horizontally, gem/head at the top, tightly cropped (band spanning the full
  image width) — a straight-on product photo of a full circular band will look
  pasted on top of the finger instead of around it.

## Tuning knobs (top of `app.js`)

| Constant | Meaning |
|---|---|
| `RING_SCALE` | ring width relative to MCP→PIP distance (finger flat to camera) |
| `KNUCKLE_SCALE` | ring width relative to the 9→17 knuckle span (takes over when the finger is foreshortened); the larger estimate wins |
| `RING_POSITION_T` | 0 = on knuckle, 1 = on middle joint |
| `SMOOTHING` | 0..1, lower = smoother but laggier |
| `FLIP_HYSTERESIS` | z-delta before the ring flips front/back with finger tilt |

## Known limitations (PoC)

- 2D overlay only — no occlusion (ring draws over fingers that cross it) and
  no perspective tilt of the band.
- Single hand, single ring finger.
- First load downloads ~5 MB of model/wasm assets from the CDN.
