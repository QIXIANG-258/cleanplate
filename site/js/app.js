/* ==========================================================================
 * cleanplate.qxtime.dev — Kinetic Optical Darkroom Controller
 *   - Left vertical 3-stop optical vernier scale (click, drag, arrow keys)
 *   - Always-on default auto-choreographed before/after wipe loop
 *   - Smooth 60fps damped pointer wipe + hold-to-peek original
 *   - Accordion-width 3-mode hover cards + 4-tool SVG visualizer + PS layers
 * ========================================================================== */
(function () {
  "use strict";

  var SCENES = {
    meadow:  { id: "meadow",  dotX: "50%", dotY: "48%" },
    lane:    { id: "lane",    dotX: "28%", dotY: "70%" },
    viaduct: { id: "viaduct", dotX: "48%", dotY: "61%" }
  };

  var ENGINE_ORDER = ["lama", "hybrid", "pure"];
  var ENGINE_NAMES = { lama: "LaMa 极速", hybrid: "混合精修", pure: "纯扩散" };
  var ENGINE_IDX = { lama: "0", hybrid: "1", pure: "2" };

  var state = {
    scene: "meadow",
    engine: "lama",
    autoPlay: true,
    dragging: false,
    curWipe: 90,
    targetWipe: 90,
    psLayer: "clean"
  };

  var $ = function (id) { return document.getElementById(id); };
  var stageShell = $("stage");
  var wipeFrame = $("wipeFrame");
  var wipeLine = $("wipeLine");
  var origImg = $("origImg");
  var maskImg = $("maskImg");
  var afterImg = $("afterImg");
  var aiPulseDot = $("aiPulseDot");
  var phaseText = $("phaseText");
  var holdPeekBtn = $("holdPeekBtn");
  var modeScale = $("modeScale");
  var scaleTrack = $("scaleTrack");
  var themeToggle = $("themeToggle");

  var prefersReduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (prefersReduced) state.autoPlay = false;

  /* ── Smooth 60fps damped curtain loop ── */
  function setWipeImmediate(pct) {
    var v = Math.max(2, Math.min(98, pct));
    state.curWipe = v;
    state.targetWipe = v;
    wipeFrame.style.setProperty("--wipe", v.toFixed(2) + "%");
    wipeLine.setAttribute("aria-valuenow", String(Math.round(v)));
  }

  var rafStarted = false;
  function startRenderLoop() {
    if (rafStarted) return;
    rafStarted = true;
    var lastTs = performance.now();
    function tick(ts) {
      var dt = Math.min(0.05, (ts - lastTs) / 1000);
      lastTs = ts;
      if (state.autoPlay && !state.dragging) {
        updateAutoChoreography(ts);
      }
      var diff = state.targetWipe - state.curWipe;
      if (Math.abs(diff) > 0.04) {
        var factor = 1 - Math.exp(-14 * dt);
        state.curWipe += diff * factor;
        wipeFrame.style.setProperty("--wipe", state.curWipe.toFixed(2) + "%");
        wipeLine.setAttribute("aria-valuenow", String(Math.round(state.curWipe)));
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  /* ── Auto-Choreographed 4-Phase Visual Loop (6.4s cycle) ── */
  var cycleOrigin = performance.now();
  var lastAutoPhase = "";

  function resetCycle() {
    cycleOrigin = performance.now();
    lastAutoPhase = "";
  }

  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  function updateAutoChoreography(now) {
    var elapsed = ((now - cycleOrigin) % 6400) / 1000;
    var modeName = ENGINE_NAMES[state.engine] || "LaMa 极速";

    if (elapsed < 1.0) {
      state.targetWipe = 92;
      if (lastAutoPhase !== "orig") {
        lastAutoPhase = "orig";
        wipeFrame.classList.remove("is-pulsing");
        wipeFrame.setAttribute("data-mask", "off");
        phaseText.textContent = "原始画面";
      }
    } else if (elapsed < 2.3) {
      state.targetWipe = 92;
      if (lastAutoPhase !== "sam") {
        lastAutoPhase = "sam";
        wipeFrame.classList.add("is-pulsing");
        wipeFrame.setAttribute("data-mask", "on");
        phaseText.textContent = "智能识别选区";
      }
    } else if (elapsed < 4.2) {
      var u = easeInOutCubic((elapsed - 2.3) / 1.9);
      state.targetWipe = 92 - 82 * u;
      if (lastAutoPhase !== "wipe") {
        lastAutoPhase = "wipe";
        wipeFrame.classList.remove("is-pulsing");
        wipeFrame.setAttribute("data-mask", "on");
        phaseText.textContent = "正在抹除 · " + modeName;
      }
    } else if (elapsed < 5.7) {
      state.targetWipe = 10;
      if (lastAutoPhase !== "clean") {
        lastAutoPhase = "clean";
        wipeFrame.setAttribute("data-mask", "off");
        phaseText.textContent = "修复完成 · " + modeName;
      }
    } else {
      var back = easeInOutCubic((elapsed - 5.7) / 0.7);
      state.targetWipe = 10 + 82 * back;
      if (lastAutoPhase !== "reset") {
        lastAutoPhase = "reset";
        wipeFrame.setAttribute("data-mask", "off");
      }
    }
  }

  function pauseAuto() {
    state.autoPlay = false;
    wipeFrame.classList.remove("is-pulsing");
    wipeFrame.setAttribute("data-mask", "off");
    phaseText.textContent = "修复对比 · " + (ENGINE_NAMES[state.engine] || "LaMa 极速");
  }

  function resumeAuto() {
    if (prefersReduced) return;
    state.autoPlay = true;
    resetCycle();
  }

  function renderStage(restartLoop, flashMode) {
    var sc = SCENES[state.scene];
    if (!sc) return;

    origImg.src = "assets/demos/" + sc.id + "_orig.webp";
    maskImg.src = "assets/demos/" + sc.id + "_mask.png";
    afterImg.src = "assets/demos/" + sc.id + "_" + state.engine + ".webp";
    aiPulseDot.style.setProperty("--dot-x", sc.dotX);
    aiPulseDot.style.setProperty("--dot-y", sc.dotY);

    document.querySelectorAll(".noun-word").forEach(function (word) {
      word.classList.toggle("is-active", word.dataset.nounScene === state.scene);
    });

    modeScale.setAttribute("data-idx", ENGINE_IDX[state.engine] || "0");
    document.querySelectorAll(".scale-stop").forEach(function (btn) {
      btn.setAttribute("aria-checked", btn.dataset.engine === state.engine ? "true" : "false");
    });

    if (flashMode && stageShell) {
      stageShell.classList.remove("is-shifting");
      void stageShell.offsetWidth;
      stageShell.classList.add("is-shifting");
    }

    if (restartLoop) {
      resumeAuto();
    } else if (!state.autoPlay) {
      phaseText.textContent = "修复对比 · " + (ENGINE_NAMES[state.engine] || "LaMa 极速");
    }
  }

  function selectEngineByIndex(idx) {
    var clamped = Math.max(0, Math.min(2, idx));
    var next = ENGINE_ORDER[clamped];
    if (next === state.engine) return;
    state.engine = next;
    renderStage(false, true);
  }

  /* ── Left Vertical Optical Scale: Click, Vertical/Horizontal Drag, & Arrow Keys ── */
  document.querySelectorAll(".scale-stop").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var idx = parseInt(btn.dataset.idx, 10);
      selectEngineByIndex(idx);
    });
    btn.addEventListener("keydown", function (ev) {
      var cur = ENGINE_ORDER.indexOf(state.engine);
      if (ev.key === "ArrowDown" || ev.key === "ArrowRight") {
        ev.preventDefault();
        var n1 = (cur + 1) % 3;
        selectEngineByIndex(n1);
        var b1 = modeScale.querySelector('.scale-stop[data-idx="' + n1 + '"]');
        if (b1) b1.focus();
      } else if (ev.key === "ArrowUp" || ev.key === "ArrowLeft") {
        ev.preventDefault();
        var n2 = (cur + 2) % 3;
        selectEngineByIndex(n2);
        var b2 = modeScale.querySelector('.scale-stop[data-idx="' + n2 + '"]');
        if (b2) b2.focus();
      }
    });
  });

  if (scaleTrack) {
    var scaleDragging = false;
    function pickFromScalePointer(ev) {
      var rect = scaleTrack.getBoundingClientRect();
      var isHorizontal = rect.width > rect.height;
      var ratio = isHorizontal
        ? (ev.clientX - rect.left) / Math.max(1, rect.width)
        : (ev.clientY - rect.top) / Math.max(1, rect.height);
      var idx = ratio < 0.33 ? 0 : (ratio < 0.67 ? 1 : 2);
      selectEngineByIndex(idx);
    }
    scaleTrack.addEventListener("pointerdown", function (ev) {
      scaleDragging = true;
      scaleTrack.setPointerCapture(ev.pointerId);
      pickFromScalePointer(ev);
    });
    scaleTrack.addEventListener("pointermove", function (ev) {
      if (!scaleDragging) return;
      pickFromScalePointer(ev);
    });
    function endScaleDrag(ev) {
      if (!scaleDragging) return;
      scaleDragging = false;
      try { scaleTrack.releasePointerCapture(ev.pointerId); } catch (_) {}
    }
    scaleTrack.addEventListener("pointerup", endScaleDrag);
    scaleTrack.addEventListener("pointercancel", endScaleDrag);
  }

  /* ── Interactive Photo Drag + Keyboard Wipe + Hold-to-Peek ── */
  function updateTargetFromX(clientX) {
    var rect = wipeFrame.getBoundingClientRect();
    if (rect.width <= 0) return;
    var pct = ((clientX - rect.left) / rect.width) * 100;
    state.targetWipe = Math.max(2, Math.min(98, pct));
  }

  wipeFrame.addEventListener("pointerdown", function (ev) {
    if (ev.target && ev.target.closest && ev.target.closest("button")) return;
    if (state.autoPlay) pauseAuto();
    state.dragging = true;
    wipeFrame.classList.add("is-dragging");
    wipeFrame.setPointerCapture(ev.pointerId);
    updateTargetFromX(ev.clientX);
  });

  wipeFrame.addEventListener("pointermove", function (ev) {
    if (!state.dragging) return;
    updateTargetFromX(ev.clientX);
  });

  function stopDrag(ev) {
    if (!state.dragging) return;
    state.dragging = false;
    wipeFrame.classList.remove("is-dragging");
    try { wipeFrame.releasePointerCapture(ev.pointerId); } catch (_) {}
  }
  wipeFrame.addEventListener("pointerup", stopDrag);
  wipeFrame.addEventListener("pointercancel", stopDrag);

  wipeLine.addEventListener("keydown", function (ev) {
    if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
      ev.preventDefault();
      if (state.autoPlay) pauseAuto();
      var step = ev.shiftKey ? 10 : 4;
      state.targetWipe = Math.max(2, Math.min(98, state.targetWipe + (ev.key === "ArrowRight" ? step : -step)));
    }
  });

  function startPeek(ev) {
    ev.stopPropagation();
    holdPeekBtn.classList.add("is-pressed");
    wipeFrame.classList.add("is-peeking");
  }
  function endPeek() {
    holdPeekBtn.classList.remove("is-pressed");
    wipeFrame.classList.remove("is-peeking");
  }
  holdPeekBtn.addEventListener("pointerdown", startPeek);
  holdPeekBtn.addEventListener("pointerup", endPeek);
  holdPeekBtn.addEventListener("pointerleave", endPeek);
  holdPeekBtn.addEventListener("pointercancel", endPeek);

  /* H1 Noun Scene Switch */
  document.querySelectorAll(".noun-word").forEach(function (word) {
    word.addEventListener("click", function () {
      state.scene = word.dataset.nounScene;
      renderStage(true, false);
    });
  });

  /* ── Accordion Hover / Focus Cards ── */
  var accCards = document.querySelectorAll(".acc-card");
  function expandAcc(target) {
    accCards.forEach(function (c) {
      c.classList.toggle("is-expanded", c === target);
    });
  }
  accCards.forEach(function (card) {
    card.addEventListener("mouseenter", function () { expandAcc(card); });
    card.addEventListener("focus", function () { expandAcc(card); });
    card.addEventListener("click", function () { expandAcc(card); });
  });

  document.querySelectorAll("[data-jump-scene]").forEach(function (btn) {
    btn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      state.scene = btn.getAttribute("data-jump-scene");
      state.engine = btn.getAttribute("data-jump-engine");
      renderStage(true, true);
      var sec = $("stageSection") || stageShell;
      if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });

  /* ── 4-Tool Animated Selection Visualizer ── */
  var selStage = $("selStage");
  document.querySelectorAll("[data-sel-tool]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var tool = btn.getAttribute("data-sel-tool");
      selStage.setAttribute("data-tool", tool);
      document.querySelectorAll("[data-sel-tool]").forEach(function (b) {
        b.setAttribute("aria-pressed", b === btn ? "true" : "false");
      });
    });
  });

  /* ── Photoshop Layer Simulator with Optical Sweep ── */
  var psPhotoBox = $("psPhotoBox");
  var layerCleanBtn = $("layerCleanBtn");
  var layerOrigBtn = $("layerOrigBtn");

  function setPsLayer(mode) {
    if (state.psLayer === mode) return;
    state.psLayer = mode;
    var isClean = mode === "clean";
    psPhotoBox.setAttribute("data-layer", mode);
    psPhotoBox.classList.remove("is-sweeping");
    void psPhotoBox.offsetWidth;
    psPhotoBox.classList.add("is-sweeping");

    layerCleanBtn.classList.toggle("is-active", isClean);
    layerCleanBtn.setAttribute("aria-pressed", isClean ? "true" : "false");
    layerCleanBtn.querySelector(".ps-eye").textContent = isClean ? "◉" : "○";

    layerOrigBtn.classList.toggle("is-active", !isClean);
    layerOrigBtn.setAttribute("aria-pressed", !isClean ? "true" : "false");
    layerOrigBtn.querySelector(".ps-eye").textContent = !isClean ? "◉" : "○";
  }

  layerCleanBtn.addEventListener("click", function () { setPsLayer("clean"); });
  layerOrigBtn.addEventListener("click", function () { setPsLayer("orig"); });

  /* ── Theme Toggle ── */
  function syncThemeBtn() {
    var isLight = document.documentElement.getAttribute("data-theme") === "light";
    themeToggle.textContent = isLight ? "暗房" : "浅色";
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", isLight ? "#F6F4EF" : "#09090B");
  }

  themeToggle.addEventListener("click", function () {
    var next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    try { localStorage.setItem("qx_cleanplate_theme", next); } catch (_) {}
    syncThemeBtn();
  });

  /* ── Scroll Choreography ── */
  var reveals = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window && !prefersReduced) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add("in-view");
          io.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12 });
    reveals.forEach(function (el) { io.observe(el); });
  } else {
    reveals.forEach(function (el) { el.classList.add("in-view"); });
  }

  /* ── Quiet daily-deduped visit ping ── */
  (function pingVisit() {
    try {
      if (location.hostname === "127.0.0.1" || location.hostname === "localhost") return;
      var today = new Date().toISOString().slice(0, 10);
      var key = "qx_visit_cleanplate";
      if (localStorage.getItem(key) === today) return;
      localStorage.setItem(key, today);
      fetch("https://universe.qxtime.dev/api/visits?site=cleanplate", {
        method: "POST",
        mode: "cors",
        keepalive: true
      }).catch(function () {});
    } catch (_) {}
  })();

  /* ── Boot ── */
  syncThemeBtn();
  setWipeImmediate(prefersReduced ? 46 : 90);
  renderStage(true, false);
  startRenderLoop();
})();
