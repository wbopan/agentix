// Swarm web view telemetry: how long a key press takes to reach the screen, frames that run
// long, and how long each message from Swift takes to render. Sent to Swift in batches
// ({action: "telemetry"}), which forwards them to the runner's telemetry store.
"use strict";

(function () {
  const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.swarm;
  if (!handler) return; // the standalone preview has nowhere to send them

  const DOM_SAMPLE_INTERVAL_MS = 5000;
  let queue = [];
  const inputLags = [];
  const frames = { long: 0, worst: 0 };
  let watchUntil = 0;
  let watching = false;
  let lastFrame = 0;
  let visSeq = 0;
  let lastDomSampleAt = 0;

  function context() {
    const st = window.SwarmChat && window.SwarmChat.getState ? window.SwarmChat.getState() : {};
    return { screen: st.screen, items: st.itemCount, working: st.working, session: st.sessionId || undefined };
  }

  function record(kind, ms, data) {
    const e = Object.assign({ kind, src: "web", t: Date.now() / 1000, ms: Math.round(ms * 10) / 10 }, data || {});
    if (window.SwarmTrace) window.SwarmTrace.log(kind, Object.assign({ ms: e.ms }, data || {}));
    queue.push(e);
    if (queue.length >= 50) flush();
  }

  function flush() {
    if (!queue.length) return;
    handler.postMessage({ action: "telemetry", events: queue });
    queue = [];
  }

  function percentile(sorted, p) {
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  }

  // Every 30 s: one summary of key-to-screen times and long frames, then send what is queued.
  setInterval(() => {
    if (inputLags.length) {
      const sorted = inputLags.splice(0).sort((a, b) => a - b);
      record("input_summary", percentile(sorted, 0.5), Object.assign({
        n: sorted.length, p95: Math.round(percentile(sorted, 0.95)), max: Math.round(sorted[sorted.length - 1]),
      }, context()));
    }
    if (frames.long) {
      record("long_frames", frames.worst, Object.assign({ n: frames.long }, context()));
      frames.long = 0;
      frames.worst = 0;
    }
    flush();
  }, 30000);
  document.addEventListener("visibilitychange", () => {
    visSeq += 1;
    if (document.hidden) {
      watching = false;
      lastFrame = 0;
      flush();
    }
  });

  // Frames are watched only for a few seconds after typing or rendering, not all the time.
  function watchFrames(seconds) {
    if (document.hidden) return;
    watchUntil = Math.max(watchUntil, performance.now() + seconds * 1000);
    if (watching) return;
    watching = true;
    lastFrame = 0;
    const seq = visSeq;
    const step = (t) => {
      if (document.hidden || seq !== visSeq) {
        watching = false;
        lastFrame = 0;
        return;
      }
      if (lastFrame) {
        const gap = t - lastFrame;
        // Over 5 s is the app coming back from the background, not a slow frame.
        if (gap > 50 && gap < 5000) {
          frames.long += 1;
          frames.worst = Math.max(frames.worst, gap);
          if (gap > 250) record("long_frame", gap, context());
        }
      }
      lastFrame = t;
      if (t < watchUntil && !document.hidden) requestAnimationFrame(step);
      else watching = false;
    };
    requestAnimationFrame(step);
  }

  // Key press to the frame that shows it: from the event's own time stamp to the next paint.
  function onInputEvent(e) {
    if (document.hidden) return;
    const start = e.timeStamp;
    const seq = visSeq;
    watchFrames(2);
    requestAnimationFrame(() => {
      setTimeout(() => {
        if (document.hidden || seq !== visSeq) return;
        const now = performance.now();
        const lag = now - start;
        inputLags.push(lag);
        if (lag > 150) {
          const extra = {
            type: e.type,
            key: e.key && e.key.length > 1 ? e.key : undefined,
          };
          // Throttle expensive DOM reflow/query inspection so slow typing does not compound itself.
          if (now - lastDomSampleAt >= DOM_SAMPLE_INTERVAL_MS) {
            lastDomSampleAt = now;
            const anims = document.getAnimations ? document.getAnimations() : [];
            extra.height = document.documentElement.scrollHeight;
            extra.nodes = document.getElementsByTagName("*").length;
            extra.animations = anims.filter((a) => a.playState === "running").length;
            extra.shimmer = document.querySelectorAll(".shimmer").length;
          }
          record("input_lag", lag, Object.assign(extra, context()));
        }
      }, 0);
    });
  }
  document.addEventListener("keydown", onInputEvent, true);
  document.addEventListener("beforeinput", (e) => { if (e.inputType && e.inputType.startsWith("insertComposition")) onInputEvent(e); }, true);

  // The measuring probe of a Debug build started with `-perf YES` (`Perf.swift`): every message's
  // synchronous time by type, and every frame, sent to Swift every 5 s.
  let probe = null;
  function startProbe() {
    if (probe) return;
    probe = {};
    let last = 0;
    const frame = (t) => {
      if (last && !document.hidden) {
        const gap = t - last;
        probe.frames = (probe.frames || 0) + 1;
        if (gap > 34 && gap < 5000) probe.frames_over_34ms = (probe.frames_over_34ms || 0) + 1;
        if (gap > 100 && gap < 5000) probe.frames_over_100ms = (probe.frames_over_100ms || 0) + 1;
        if (gap < 5000) probe.frame_max = Math.max(probe.frame_max || 0, gap);
      }
      last = document.hidden ? 0 : t;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    setInterval(() => {
      handler.postMessage({ action: "perf", stats: probe });
      probe = {};
    }, 5000);
  }

  // Rendering of what Swift sends: the synchronous part, and until the next frame.
  function wrap() {
    const chat = window.SwarmChat;
    if (!chat || chat.__timed) return;
    const receive = chat.receive;
    chat.receive = function (msg) {
      if (msg && msg.type === "init" && msg.perf) startProbe();
      const start = performance.now();
      const hiddenAtStart = document.hidden;
      const seq = visSeq;
      const result = receive.apply(this, arguments);
      const type = msg && msg.type;
      if (probe) {
        const took = performance.now() - start;
        probe["receive." + type] = (probe["receive." + type] || 0) + 1;
        probe["receive." + type + "_ms"] = (probe["receive." + type + "_ms"] || 0) + took;
        probe.receive_max = Math.max(probe.receive_max || 0, took);
      }
      if (!hiddenAtStart && (type === "setSession" || type === "patch" || type === "setHome")) {
        const sync = performance.now() - start;
        const upserts = (msg.upsert && msg.upsert.length) || (msg.items && msg.items.length) || 0;
        watchFrames(1);
        requestAnimationFrame(() => setTimeout(() => {
          if (document.hidden || seq !== visSeq) return;
          const total = performance.now() - start;
          if (total < 10000 && (type !== "patch" || total > 50)) {
            record("render", total, Object.assign({ type, sync_ms: Math.round(sync), upserts }, context()));
          }
        }, 0));
      }
      return result;
    };
    chat.__timed = true;
  }
  if (window.SwarmChat) wrap();
  else document.addEventListener("DOMContentLoaded", wrap);
  window.addEventListener("load", wrap);
})();
