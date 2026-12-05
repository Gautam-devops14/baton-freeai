// ANIMATION_WEB: the model plans and writes index.html, styles.css and the scene script(s) to fit the request.
// Baton only supplies recorder.js, a ready-made utility (0 tokens) for in-browser WebM export:
// canvas.captureStream + MediaRecorder, no backend.
//
// Scripts are classic deferred scripts (not modules) so the downloaded project also works when
// index.html is opened straight from disk (file://), where module scripts are blocked.

export const ANIMATION_TEMPLATE_FILES = ["recorder.js"] as const;
export type AnimationTemplateFile = (typeof ANIMATION_TEMPLATE_FILES)[number];

/** How the model's files plug into recorder.js. Shown in every ANIMATION_WEB html/js task. */
export const ANIMATION_CONTRACT =
  "Animation project notes: recorder.js is a ready-made utility Baton provides (do not write or rewrite it). index.html should " +
  "load the scene script(s) and then recorder.js, all as classic scripts (<script src=\"...\" defer>, never type=\"module\", so the " +
  "page also works when opened from disk), and give the viewer playback controls that suit the animation. For video export, add a " +
  "button with id=\"exportVideo\" (recorder.js wires its click itself, so do not add a listener) and optionally an element with " +
  "id=\"recStatus\" for progress text; recorder.js records the canvas with id=\"stage\" (or the first <canvas>) and downloads a WebM. " +
  "The scene script should expose window.baton = { play(), pause(), restart(), setSpeed(x), isPlaying(), durationMs } so export " +
  "restarts the animation and records exactly one full run (durationMs = length of one run, 5000-60000). Drive the animation from a " +
  "timeline t in ms that advances by frame delta times speed inside one requestAnimationFrame loop, catch errors per frame, and draw " +
  "on the canvas programmatically (images drawn on it need crossOrigin=\"anonymous\" so recording still works).";

/** Canvas / physics rules added to the system prompt of ANIMATION_WEB html/js tasks. */
export const ANIMATION_CANVAS_RULES =
  "Canvas animation rules: (1) Coordinates: place every orbit and moving object relative to the canvas center, e.g. " +
  "x = canvas.width / 2 + Math.cos(angle) * r, y = canvas.height / 2 + Math.sin(angle) * r, with r scaled to the canvas " +
  "(e.g. r = Math.min(canvas.width, canvas.height) * 0.35) and recomputed from the current canvas size every frame; never use raw " +
  "un-centered or real-world coordinates that put objects off-screen. (2) Visual pacing: motion must be clearly visible. Use " +
  "angle = omega * tSeconds with omega = (2 * Math.PI) / periodSeconds and pick periods so every moving object completes at least " +
  "1-2 visible revolutions (or crossings) within durationMs. Never use real physical constants or scales (e.g. G = 6.674e-11, " +
  "distances in meters) that make objects look stationary; use screen-scale values.";

export const ANIMATION_RECORDER_JS = `// recorder.js - export the canvas animation as a WebM video, entirely in the browser.
// Uses HTMLCanvasElement.captureStream + MediaRecorder; no server, no upload.
(function () {
  "use strict";

  var MIME_CANDIDATES = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
  var MAX_MS = 120000;
  var busy = false;

  function findCanvas() {
    return document.getElementById("stage") || document.querySelector("canvas");
  }

  /** The first WebM type this browser can record, or "" if none. */
  function pickMime() {
    if (typeof MediaRecorder === "undefined") return "";
    for (var i = 0; i < MIME_CANDIDATES.length; i++) {
      if (typeof MediaRecorder.isTypeSupported !== "function" || MediaRecorder.isTypeSupported(MIME_CANDIDATES[i])) return MIME_CANDIDATES[i];
    }
    return "";
  }

  /** A human-readable reason recording can't work here, or "" when it can. */
  function supportProblem(canvas) {
    if (!canvas) return "No <canvas> found to record.";
    if (typeof canvas.captureStream !== "function") return "This browser can't capture a canvas (captureStream is not supported). Try Chrome, Edge or Firefox.";
    if (typeof MediaRecorder === "undefined") return "This browser can't record video (MediaRecorder is not supported). Try Chrome, Edge or Firefox.";
    if (!pickMime()) return "This browser can't record WebM video.";
    return "";
  }

  /**
   * Record the canvas for durationMs and resolve with a WebM Blob.
   * opts: { canvas, durationMs, fps (default 60), onTick(secondsLeft) }
   */
  function record(opts) {
    opts = opts || {};
    var canvas = opts.canvas || findCanvas();
    var problem = supportProblem(canvas);
    if (problem) return Promise.reject(new Error(problem));
    if (busy) return Promise.reject(new Error("A recording is already in progress."));
    var durationMs = Math.max(500, Math.min(MAX_MS, Number(opts.durationMs) || 10000));
    var mime = pickMime();
    var stream, recorder, timer, ticker;
    var chunks = [];
    busy = true;

    function cleanup() {
      clearTimeout(timer);
      clearInterval(ticker);
      if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
      if (recorder) { recorder.ondataavailable = null; recorder.onstop = null; recorder.onerror = null; }
      busy = false;
    }

    return new Promise(function (resolve, reject) {
      try {
        stream = canvas.captureStream(opts.fps || 60);
        recorder = new MediaRecorder(stream, { mimeType: mime });
      } catch (err) {
        cleanup();
        reject(new Error("Could not start recording: " + (err && err.message ? err.message : err)));
        return;
      }
      recorder.ondataavailable = function (e) { if (e.data && e.data.size > 0) chunks.push(e.data); };
      recorder.onerror = function (e) {
        cleanup();
        reject(new Error("Recording failed: " + ((e && e.error && e.error.message) || "unknown error")));
      };
      recorder.onstop = function () {
        var blob = new Blob(chunks, { type: "video/webm" });
        cleanup();
        if (!blob.size) reject(new Error("The recording is empty (if the animation draws external images, they must allow CORS)."));
        else resolve(blob);
      };
      var started = Date.now();
      if (opts.onTick) {
        opts.onTick(Math.ceil(durationMs / 1000));
        ticker = setInterval(function () { opts.onTick(Math.max(0, Math.ceil((durationMs - (Date.now() - started)) / 1000))); }, 250);
      }
      recorder.start(250); // collect a chunk every 250 ms
      timer = setTimeout(function () { if (recorder.state !== "inactive") recorder.stop(); }, durationMs);
    });
  }

  /** Save a Blob as a file via a temporary object URL, released afterwards. */
  function download(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename || "animation.webm";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    return url;
  }

  function slug() {
    var t = (document.title || "animation").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return (t || "animation").slice(0, 50);
  }

  /** Restart the animation, record one full run, and download it. */
  function exportVideo() {
    var btn = document.getElementById("exportVideo");
    var status = document.getElementById("recStatus");
    var say = function (msg) { if (status) status.textContent = msg; };
    if (busy) { say("Already recording..."); return Promise.resolve(null); }
    var anim = window.baton;
    var canvas = findCanvas();
    var problem = supportProblem(canvas);
    if (problem) { say(problem); return Promise.resolve(null); }
    var durationMs = (anim && Number(anim.durationMs)) || Number(canvas.getAttribute("data-duration")) || 10000;
    if (anim && typeof anim.restart === "function") anim.restart();
    if (anim && typeof anim.play === "function") anim.play();
    if (btn) btn.disabled = true;
    return record({
      canvas: canvas,
      durationMs: durationMs,
      onTick: function (s) { say("Recording... " + s + "s"); }
    }).then(function (blob) {
      download(blob, slug() + ".webm");
      say("Saved " + slug() + ".webm (" + Math.round(blob.size / 1024) + " KB)");
      return blob;
    }, function (err) {
      say(err.message);
      return null;
    }).then(function (result) {
      if (btn) btn.disabled = false;
      return result;
    });
  }

  function wire() {
    var btn = document.getElementById("exportVideo");
    if (btn && !btn.dataset.recorderWired) {
      btn.dataset.recorderWired = "1";
      btn.addEventListener("click", exportVideo);
    }
  }

  window.BatonRecorder = { record: record, download: download, exportVideo: exportVideo, supportProblem: supportProblem, pickMime: pickMime, isBusy: function () { return busy; } };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
`;
