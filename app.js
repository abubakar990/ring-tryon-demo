/* Virtual Ring Try-On — MediaPipe Hands + canvas overlay */
(function () {
  'use strict';

  var MEDIAPIPE_HANDS_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/';

  // Two independent estimates of ring width; the larger wins. The MCP->PIP
  // segment foreshortens when the finger tilts toward/away from the camera,
  // but the knuckle span across the hand (middle MCP -> pinky MCP) stays
  // stable in that pose, so it takes over when fingers are tilted.
  var RING_SCALE = 0.68;     // × distance(13, 14)
  var KNUCKLE_SCALE = 0.6;   // × distance(9, 17)

  // Ring sits closer to the base of the finger than the true midpoint:
  // 0 = on MCP (knuckle), 1 = on PIP. Rings are worn just above the knuckle.
  var RING_POSITION_T = 0.4;

  // Exponential smoothing factor for ring pose (0 = frozen, 1 = raw/jittery).
  // Applied per *rendered* frame (~60fps), so it is lower than it would be if
  // applied per detection result.
  var SMOOTHING = 0.3;

  // Width of the downscaled frame fed to MediaPipe. The model works at ~224px
  // internally, so full-res frames only waste WASM/GPU time. Raise if far-away
  // hands stop being detected.
  var DETECT_WIDTH = 320;

  var video = document.getElementById('video');
  var canvas = document.getElementById('output');
  var ctx = canvas.getContext('2d', { alpha: false });

  // Reused offscreen canvas for the downscaled detection frame
  var detectCanvas = document.createElement('canvas');
  var detectCtx = detectCanvas.getContext('2d', { alpha: false });
  var overlay = document.getElementById('overlay');
  var overlayText = document.getElementById('overlay-text');
  var statusEl = document.getElementById('status');
  var fpsEl = document.getElementById('fps');
  var landmarksToggle = document.getElementById('show-landmarks');

  var switchBtn = document.getElementById('switch-camera');

  var hands = null;
  var handsReady = false;      // model downloaded and initialized
  var ringImage = null;        // currently active ring image (Image or canvas)
  var sending = false;         // guards re-entrant hands.send()
  var running = false;
  var cameraStartTimer = null; // shows troubleshooting help if camera hangs
  var currentStream = null;
  var usingRearCamera = false;
  var switching = false;       // guards double-taps on the switch button

  // Vertical flip of the ring when the fingertip tilts toward the camera
  // (the band's visible bow must reverse), with hysteresis on the landmark
  // z-delta so it doesn't flicker at the boundary. Disabled by default:
  // flipping a worn-view asset upside down reads as a broken bracelet in the
  // poses that trigger it, which looks worse than the un-flipped bow.
  var FLIP_ENABLED = false;
  var ringFlipped = false;
  var FLIP_HYSTERESIS = 0.012;

  // Smoothed ring pose, persisted between frames (no per-frame allocation)
  var pose = { x: 0, y: 0, angle: 0, width: 0, active: false };

  // Rolling-average FPS meters: one for rendered frames, one for detections
  var FPS_WINDOW = 30;
  function makeFpsMeter() {
    return { times: new Array(FPS_WINDOW), idx: 0, count: 0, last: 0 };
  }
  function tickFps(m, now) {
    if (m.last > 0) {
      m.times[m.idx] = now - m.last;
      m.idx = (m.idx + 1) % FPS_WINDOW;
      if (m.count < FPS_WINDOW) m.count++;
    }
    m.last = now;
  }
  function fpsValue(m) {
    if (m.count === 0) return 0;
    var sum = 0;
    for (var i = 0; i < m.count; i++) sum += m.times[i];
    return Math.round(1000 / (sum / m.count));
  }
  var renderFps = makeFpsMeter();
  var detectFps = makeFpsMeter();
  var lastFpsUpdate = 0;

  // Latest detection result; rendering runs at display rate and reads this
  var latestHand = null;

  function showOverlay(html, spinning) {
    overlayText.innerHTML = html;
    overlay.classList.toggle('spinning', !!spinning);
    overlay.classList.remove('hidden');
  }

  function hideOverlay() {
    overlay.classList.add('hidden');
  }

  function setStatus(text, detected) {
    if (statusEl.textContent !== text) statusEl.textContent = text;
    statusEl.className = 'status ' + (detected ? 'detected' : 'waiting');
  }

  /* ---------- Compatibility checks ---------- */

  function checkCompatibility() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showOverlay(
        '<strong>Camera not supported.</strong><br>' +
        'This browser does not support <code>getUserMedia</code>. ' +
        'Please use a recent version of Chrome, Edge, Firefox, or Safari, ' +
        'served over HTTPS or localhost.'
      );
      return false;
    }
    var testCanvas = document.createElement('canvas');
    var gl = testCanvas.getContext('webgl2') || testCanvas.getContext('webgl');
    if (!gl) {
      showOverlay(
        '<strong>WebGL not available.</strong><br>' +
        'Hand tracking requires WebGL. Enable hardware acceleration in your ' +
        'browser settings or try a different browser.'
      );
      return false;
    }
    if (typeof Hands === 'undefined') {
      showOverlay(
        '<strong>Failed to load MediaPipe from CDN.</strong><br>' +
        'Check your network connection (cdn.jsdelivr.net must be reachable) ' +
        'and reload the page.'
      );
      return false;
    }
    return true;
  }

  /* ---------- Default ring (fallback if assets/default-ring.png is missing) ---------- */

  function drawFallbackRing() {
    // "Worn view" ring matching assets/default-ring.png: front band arc,
    // back-band stubs that vanish behind the finger, gem on top.
    var DEG = Math.PI / 180;
    var c = document.createElement('canvas');
    c.width = 512;
    c.height = 460;
    var g = c.getContext('2d');
    g.lineCap = 'round';

    function bandArc(startDeg, sweepDeg, width, color, cy) {
      g.lineWidth = width;
      g.strokeStyle = color;
      g.beginPath();
      g.ellipse(256, cy || 230, 230, 72, 0, startDeg * DEG, (startDeg + sweepDeg) * DEG);
      g.stroke();
    }

    // Back-band stubs (upper sides, "behind" the finger)
    bandArc(163, 60, 30, '#8a641a');
    bandArc(-42, 60, 30, '#8a641a');
    // Front band: lower arc crossing the finger
    bandArc(15, 150, 48, '#966e1c');
    bandArc(15, 150, 36, '#d6b038');
    bandArc(55, 70, 9, 'rgba(255, 236, 165, 0.86)', 224);
    // Gem
    g.fillStyle = 'rgba(185, 222, 255, 0.95)';
    g.strokeStyle = '#ffffff';
    g.lineWidth = 4;
    g.beginPath();
    g.moveTo(256, 112);
    g.lineTo(300, 158);
    g.lineTo(256, 204);
    g.lineTo(212, 158);
    g.closePath();
    g.fill();
    g.stroke();
    return c;
  }

  // Query strings bust stale tunnel/browser caches when the assets change
  var RING_URLS = {
    stylized: 'assets/demo-ring-stylized.png?v=1',
    classic: 'assets/default-ring.png?v=3'
  };

  function loadRingFromUrl(url) {
    var img = new Image();
    img.onload = function () { ringImage = img; };
    img.onerror = function () {
      // PNG missing (or blocked on file://) — use the programmatic fallback
      ringImage = drawFallbackRing();
    };
    img.src = url;
  }

  var ringSelect = document.getElementById('ring-select');
  ringSelect.addEventListener('change', function () {
    loadRingFromUrl(RING_URLS[ringSelect.value] || RING_URLS.classic);
  });

  function loadDefaultRing() {
    loadRingFromUrl(RING_URLS[ringSelect.value] || RING_URLS.demo);
  }

  /* ---------- MediaPipe results ---------- */

  var loggedFirstFrame = false;
  var loggedFirstHand = false;

  function onResults(results) {
    if (!loggedFirstFrame) {
      loggedFirstFrame = true;
      console.log('[ring-tryon] first frame processed');
    }
    tickFps(detectFps, performance.now());

    latestHand = results.multiHandLandmarks && results.multiHandLandmarks.length > 0
      ? results.multiHandLandmarks[0]
      : null;

    if (latestHand) {
      if (!loggedFirstHand) {
        loggedFirstHand = true;
        console.log('[ring-tryon] hand detected');
      }
      setStatus('Hand detected', true);
    } else {
      pose.active = false;
      setStatus('Show your hand to the camera', false);
    }
  }

  /* ---------- Rendering (runs every animation frame) ---------- */

  function renderFrame() {
    var w = canvas.width;
    var h = canvas.height;
    ctx.drawImage(video, 0, 0, w, h);

    var hand = latestHand;
    if (hand) {
      if (landmarksToggle.checked && typeof drawConnectors !== 'undefined') {
        drawConnectors(ctx, hand, HAND_CONNECTIONS, { color: 'rgba(0,255,140,0.5)', lineWidth: 2 });
        drawLandmarks(ctx, hand, { color: 'rgba(255,80,80,0.8)', lineWidth: 1, radius: 3 });
      }

      // Landmark 13 = ring finger MCP, 14 = ring finger PIP
      var mcp = hand[13];
      var pip = hand[14];

      var x = (mcp.x + (pip.x - mcp.x) * RING_POSITION_T) * w;
      var y = (mcp.y + (pip.y - mcp.y) * RING_POSITION_T) * h;
      var dx = (pip.x - mcp.x) * w;
      var dy = (pip.y - mcp.y) * h;
      var segLen = Math.sqrt(dx * dx + dy * dy);
      // Band's long axis is horizontal in the ring image; rotate so it is
      // perpendicular to the finger direction.
      var angle = Math.atan2(dy, dx) + Math.PI / 2;

      // Foreshortening-resistant width: see RING_SCALE / KNUCKLE_SCALE above
      var spanX = (hand[17].x - hand[9].x) * w;
      var spanY = (hand[17].y - hand[9].y) * h;
      var span = Math.sqrt(spanX * spanX + spanY * spanY);
      var width = Math.max(segLen * RING_SCALE, span * KNUCKLE_SCALE);

      // Landmark z decreases toward the camera. If the fingertip tilts toward
      // the camera we view the ring from the tip side, so its bow reverses.
      if (FLIP_ENABLED) {
        var dz = pip.z - mcp.z;
        if (!ringFlipped && dz < -FLIP_HYSTERESIS) ringFlipped = true;
        else if (ringFlipped && dz > FLIP_HYSTERESIS) ringFlipped = false;
      } else {
        ringFlipped = false;
      }

      if (!pose.active) {
        pose.x = x;
        pose.y = y;
        pose.angle = angle;
        pose.width = width;
        pose.active = true;
      } else {
        pose.x += (x - pose.x) * SMOOTHING;
        pose.y += (y - pose.y) * SMOOTHING;
        pose.width += (width - pose.width) * SMOOTHING;
        // Shortest-path angle interpolation to avoid spins at the wrap point
        var da = angle - pose.angle;
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        pose.angle += da * SMOOTHING;
      }

      if (ringImage) {
        var imgW = ringImage.width || 1;
        var imgH = ringImage.height || 1;
        var drawW = pose.width;
        var drawH = drawW * (imgH / imgW);
        ctx.save();
        ctx.translate(pose.x, pose.y);
        ctx.rotate(pose.angle);
        if (ringFlipped) ctx.scale(1, -1);
        ctx.drawImage(ringImage, -drawW / 2, -drawH / 2, drawW, drawH);
        ctx.restore();
      }
    }

    var now = performance.now();
    tickFps(renderFps, now);
    if (now - lastFpsUpdate > 250) {
      fpsEl.textContent = fpsValue(renderFps) + ' fps · det ' + fpsValue(detectFps);
      lastFpsUpdate = now;
    }
  }

  /* ---------- Frame loop (requestAnimationFrame) ---------- */

  function loop() {
    if (!running) return;
    if (video.readyState >= 2) {
      renderFrame();
      if (!handsReady) {
        setStatus('Loading hand tracking…', false);
      }
      // Detection runs as fast as it can, decoupled from the display rate
      if (handsReady && !sending) {
        sending = true;
        detectCtx.drawImage(video, 0, 0, detectCanvas.width, detectCanvas.height);
        hands.send({ image: detectCanvas })
          .catch(function (err) {
            console.error('hands.send failed:', err);
          })
          .then(function () {
            sending = false;
          });
      }
    }
    requestAnimationFrame(loop);
  }

  /* ---------- Startup ---------- */

  function attachStream(stream) {
    if (cameraStartTimer) {
      clearTimeout(cameraStartTimer);
      cameraStartTimer = null;
    }
    currentStream = stream;
    video.srcObject = stream;
    video.onloadedmetadata = function () {
      // Canvas matches the video's native resolution; CSS handles display scaling
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      detectCanvas.width = DETECT_WIDTH;
      detectCanvas.height = Math.round(DETECT_WIDTH * video.videoHeight / video.videoWidth) || DETECT_WIDTH;
      console.log('[ring-tryon] camera started ' + video.videoWidth + 'x' + video.videoHeight);
      video.play();
      hideOverlay();

      // Rear cameras are not mirrors — display them unflipped
      var track = stream.getVideoTracks()[0];
      var settings = track && track.getSettings ? track.getSettings() : {};
      var label = (track && track.label ? track.label : '').toLowerCase();
      usingRearCamera = settings.facingMode === 'environment' ||
        /\b(back|rear|environment)\b/.test(label);
      canvas.classList.toggle('unmirrored', usingRearCamera);

      if (!running) {
        running = true;
        requestAnimationFrame(loop);
      }
    };
  }

  function stopStream() {
    if (currentStream) {
      currentStream.getTracks().forEach(function (t) { t.stop(); });
      currentStream = null;
    }
  }

  function cameraError(err) {
    if (cameraStartTimer) {
      clearTimeout(cameraStartTimer);
      cameraStartTimer = null;
    }
    var name = err && err.name;
    console.error('[ring-tryon] camera error:', name, err);
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      showOverlay(
        '<strong>Camera access denied.</strong><br>' +
        'This demo needs your camera. Tap the camera/lock icon in the ' +
        'address bar (or open your browser’s site settings), allow camera ' +
        'access, then reload the page.<br><br>' +
        'If you opened this link inside another app (WhatsApp, Instagram, ' +
        'Facebook), its built-in browser may block the camera — use ' +
        '&#8942; / share &rarr; <em>Open in Chrome</em> or <em>Safari</em> instead.'
      );
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      showOverlay(
        '<strong>No camera found.</strong><br>' +
        'Connect a camera and reload the page.'
      );
    } else if (name === 'NotReadableError' || name === 'TrackStartError') {
      showOverlay(
        '<strong>The camera is busy.</strong><br>' +
        'Another app is using the camera. Close other camera apps ' +
        '(or browser tabs using it) and reload the page.'
      );
    } else {
      showOverlay(
        '<strong>Could not start the camera' + (name ? ' (' + name + ')' : '') + '.</strong><br>' +
        (err && err.message ? err.message : String(err)) + '<br><br>' +
        'If this link was opened inside another app, open it in ' +
        'Chrome or Safari directly and try again.'
      );
    }
  }

  function startCamera() {
    showOverlay('Requesting camera access&hellip;<br><small>Allow camera when your browser asks.</small>', true);
    // If nothing happens for 10s (prompt dismissed, webview stalling), show help
    cameraStartTimer = setTimeout(function () {
      showOverlay(
        '<strong>Still waiting for the camera&hellip;</strong><br>' +
        'If no permission prompt appeared: reload the page, check that the ' +
        'browser has camera permission in your phone settings, and make sure ' +
        'this page is open in Chrome or Safari itself &mdash; in-app browsers ' +
        '(WhatsApp, Instagram, Facebook) often block the camera.',
        true
      );
    }, 10000);
    navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: 'user',
        width: { ideal: 1280 },
        height: { ideal: 720 }
      },
      audio: false
    }).then(attachStream).catch(cameraError);
  }

  /* ---------- Camera switching ---------- */

  function requestVideo(videoConstraints) {
    return navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
  }

  switchBtn.addEventListener('click', function () {
    if (switching || !currentStream) return;
    switching = true;

    var currentTrack = currentStream.getVideoTracks()[0];
    var currentId = currentTrack && currentTrack.getSettings ? currentTrack.getSettings().deviceId : null;
    var wantFacing = usingRearCamera ? 'user' : 'environment';
    stopStream();

    // Phones: toggle front/back by facingMode. Desktops usually have no
    // 'environment' camera, so fall back to cycling through video devices.
    requestVideo({
      facingMode: { exact: wantFacing },
      width: { ideal: 1280 },
      height: { ideal: 720 }
    }).catch(function () {
      return navigator.mediaDevices.enumerateDevices().then(function (devices) {
        var cams = devices.filter(function (d) { return d.kind === 'videoinput'; });
        if (cams.length < 2) {
          setStatus('Only one camera available', false);
          throw new Error('single-camera');
        }
        var idx = 0;
        for (var i = 0; i < cams.length; i++) {
          if (cams[i].deviceId === currentId) { idx = i; break; }
        }
        var next = cams[(idx + 1) % cams.length];
        return requestVideo({
          deviceId: { exact: next.deviceId },
          width: { ideal: 1280 },
          height: { ideal: 720 }
        });
      });
    }).catch(function () {
      // Last resort: reopen the default front camera so the demo keeps running
      return requestVideo({ facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } });
    }).then(function (stream) {
      if (stream) attachStream(stream);
    }).catch(cameraError).then(function () {
      switching = false;
    });
  });

  function init() {
    if (!checkCompatibility()) return;

    loadDefaultRing();

    hands = new Hands({
      locateFile: function (file) {
        return MEDIAPIPE_HANDS_BASE + file;
      }
    });
    hands.setOptions({
      maxNumHands: 1,
      modelComplexity: 0,
      minDetectionConfidence: 0.7,
      minTrackingConfidence: 0.5
    });
    hands.onResults(onResults);

    // Camera and model load in parallel: the camera prompt appears
    // immediately instead of waiting behind the ~5 MB model download.
    startCamera();
    hands.initialize().then(function () {
      handsReady = true;
      console.log('[ring-tryon] MediaPipe initialized');
    }).catch(function (err) {
      console.error('MediaPipe init failed:', err);
      showOverlay(
        '<strong>Failed to initialize hand tracking.</strong><br>' +
        'The MediaPipe model could not be loaded from the CDN. Check your ' +
        'network connection and reload the page.'
      );
    });
  }

  init();
})();
