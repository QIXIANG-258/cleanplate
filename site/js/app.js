/* ==========================================================================
 * cleanplate.qxtime.dev — Kinetic Optical Darkroom Controller
 *   - Auto-choreographed Hero loop: click pulse -> mask bloom ->
 *     optical beam sweep -> clean plate reveal (zero developer jargon)
 *   - Smooth 60fps damped pointer wipe + hold-to-peek original
 *   - Accordion-width 3-mode hover cards
 *   - Live 4-tool SVG selection visualizer + PS optical-sweep layer switcher
 * ========================================================================== */
(function () {
  "use strict";

  var SCENES = {
    meadow:  { id: "meadow",  dotX: "50%", dotY: "48%" },
    lane:    { id: "lane",    dotX: "28%", dotY: "70%" },
    viaduct: { id: "viaduct", dotX: "48%", dotY: "61%" }
  };

  var ENGINE_NAMES = { lama: "LaMa 极速", hybrid: "混合精修", pure: "纯扩散" };
  var ENGINE_IDX = { lama: "0", hybrid: "1", pure: "2" };

  var state = {
    scene: "meadow",
    engine: "lama",
    userMaskOn: false,
    autoPlay: true,
    dragging: false,
    curWipe: 90,
    targetWipe: 90,
    psLayer: "clean"
  };

  var $ = function (id) { return document.getElementById(id); };
  var wipeFrame = $("wipeFrame");
  var wipeLine = $("wipeLine");
  var origImg = $("origImg");
  var maskImg = $("maskImg");
  var afterImg = $("afterImg");
  var aiPulseDot = $("aiPulseDot");
  var phaseText = $("phaseText");
  var holdPeekBtn = $("holdPeekBtn");
  var maskToggleBtn = $("maskToggleBtn");
  var autoPlayBtn = $("autoPlayBtn");
  var engineTrack = $("engineTrack");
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
        wipeFrame.setAttribute("data-mask", state.userMaskOn ? "on" : "off");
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
        wipeFrame.setAttribute("data-mask", state.userMaskOn ? "on" : "off");
        phaseText.textContent = "修复完成 · " + modeName;
      }
    } else {
      var back = easeInOutCubic((elapsed - 5.7) / 0.7);
      state.targetWipe = 10 + 82 * back;
      if (lastAutoPhase !== "reset") {
        lastAutoPhase = "reset";
        wipeFrame.setAttribute("data-mask", state.userMaskOn ? "on" : "off");
      }
    }
  }

  function setAutoPlay(flag) {
    state.autoPlay = !!flag;
    autoPlayBtn.setAttribute("aria-pressed", state.autoPlay ? "true" : "false");
    if (state.autoPlay) {
      resetCycle();
    } else {
      wipeFrame.classList.remove("is-pulsing");
      wipeFrame.setAttribute("data-mask", state.userMaskOn ? "on" : "off");
      updateStaticPhaseText();
    }
  }

  function updateStaticPhaseText() {
    phaseText.textContent = "修复对比 · " + (ENGINE_NAMES[state.engine] || "LaMa 极速");
  }

  function renderStage(restartLoop) {
    var sc = SCENES[state.scene];
    if (!sc) return;

    origImg.src = "assets/demos/" + sc.id + "_orig.webp";
    maskImg.src = "assets/demos/" + sc.id + "_mask.png";
    afterImg.src = "assets/demos/" + sc.id + "_" + state.engine + ".webp";
    aiPulseDot.style.setProperty("--dot-x", sc.dotX);
    aiPulseDot.style.setProperty("--dot-y", sc.dotY);

    document.querySelectorAll(".thumb-pick").forEach(function (btn) {
      btn.setAttribute("aria-pressed", btn.dataset.scene === state.scene ? "true" : "false");
    });
    document.querySelectorAll(".noun-word").forEach(function (word) {
      word.classList.toggle("is-active", word.dataset.nounScene === state.scene);
    });
    document.querySelectorAll(".seg-opt").forEach(function (btn) {
      btn.setAttribute("aria-pressed", btn.dataset.engine === state.engine ? "true" : "false");
    });
    engineTrack.setAttribute("data-idx", ENGINE_IDX[state.engine] || "0");

    updateStaticPhaseText();
    if (restartLoop && state.autoPlay) {
      resetCycle();
    }
  }

  /* ── Interactive Drag + Keyboard Wipe + Hold-to-Peek ── */
  function updateTargetFromX(clientX) {
    var rect = wipeFrame.getBoundingClientRect();
    if (rect.width <= 0) return;
    var pct = ((clientX - rect.left) / rect.width) * 100;
    state.targetWipe = Math.max(2, Math.min(98, pct));
  }

  wipeFrame.addEventListener("pointerdown", function (ev) {
    if (ev.target && ev.target.closest && ev.target.closest("button")) return;
    if (state.autoPlay) setAutoPlay(false);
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
      if (state.autoPlay) setAutoPlay(false);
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

  /* Scene / Noun / Engine / Dock Toggles */
  document.querySelectorAll(".thumb-pick").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.scene = btn.dataset.scene;
      renderStage(true);
    });
  });

  document.querySelectorAll(".noun-word").forEach(function (word) {
    word.addEventListener("click", function () {
      state.scene = word.dataset.nounScene;
      renderStage(true);
    });
  });

  document.querySelectorAll(".seg-opt").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.engine = btn.dataset.engine;
      renderStage(false);
    });
  });

  maskToggleBtn.addEventListener("click", function () {
    state.userMaskOn = !state.userMaskOn;
    maskToggleBtn.setAttribute("aria-pressed", state.userMaskOn ? "true" : "false");
    wipeFrame.setAttribute("data-mask", state.userMaskOn ? "on" : "off");
  });

  autoPlayBtn.addEventListener("click", function () {
    setAutoPlay(!state.autoPlay);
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
      renderStage(true);
      var st = $("stage");
      if (st) st.scrollIntoView({ behavior: "smooth", block: "center" });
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
  autoPlayBtn.setAttribute("aria-pressed", state.autoPlay ? "true" : "false");
  renderStage(true);
  startRenderLoop();
})();
