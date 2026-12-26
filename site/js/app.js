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

  /* ── Interactive Text-Guided Edit Studio (Select -> Prompt -> Workspace) ── */
  (function initTextStudio() {
    var studio = $("txStudio");
    if (!studio) return;

    var TX_PRESETS = {
      bench: {
        key: "bench",
        label: "木质长椅",
        prompt: "把立牌换成木质长椅",
        en: "vintage wooden park bench",
        keywords: ["长椅", "木椅", "椅子", "椅", "凳", "bench", "chair", "seat", "wood"],
        files: [
          "assets/demos/meadow_text_bench_1.webp",
          "assets/demos/meadow_text_bench_2.webp",
          "assets/demos/meadow_text_bench_3.webp"
        ]
      },
      tent: {
        key: "tent",
        label: "露营帐篷",
        prompt: "把立牌换成露营帐篷",
        en: "cream canvas camping tent",
        keywords: ["帐篷", "露营", "营地", "野营", "tent", "camp", "glamping"],
        files: [
          "assets/demos/meadow_text_tent_1.webp",
          "assets/demos/meadow_text_tent_2.webp",
          "assets/demos/meadow_text_tent_3.webp"
        ]
      },
      bicycle: {
        key: "bicycle",
        label: "复古单车",
        prompt: "把立牌换成复古单车",
        en: "vintage classic bicycle",
        keywords: ["单车", "自行车", "脚踏车", "车", "bike", "bicycle", "cycle"],
        files: [
          "assets/demos/meadow_text_bicycle_1.webp",
          "assets/demos/meadow_text_bicycle_2.webp",
          "assets/demos/meadow_text_bicycle_3.webp"
        ]
      }
    };

    var composeView = $("txComposeView");
    var workspaceView = $("txWorkspaceView");
    var canvas = $("txCanvas");
    var dragBox = $("txDragBox");
    var ripple = $("txRipple");
    var selBadge = $("txSelBadge");
    var selCardText = $("txSelCardText");
    var quickSelBtn = $("txQuickSelectBtn");
    var promptInput = $("txPromptInput");
    var launchBtn = $("txLaunchBtn");
    var backBtn = $("txBackBtn");
    var barMeta = $("txBarMeta");
    var scanText = $("txScanText");

    var workFrame = $("txWorkFrame");
    var afterImgEl = $("txAfterImg");
    var workBadge = $("txWorkBadge");
    var workWipeLine = $("txWipeLine");
    var holdPeek = $("txHoldPeekBtn");
    var matchHint = $("txMatchHint");
    var thumbEls = [$("txThumb0"), $("txThumb1"), $("txThumb2")];
    var stepEls = [$("txStep1"), $("txStep2"), $("txStep3")];

    var tx = {
      phase: "compose",
      selected: false,
      preset: "bench",
      variant: 0,
      customMatched: false,
      wipe: 14,
      targetWipe: 14,
      draggingWipe: false,
      typeTimer: null,
      sweepRaf: null
    };

    function syncSteps() {
      var inWork = tx.phase === "workspace";
      stepEls[0].classList.toggle("is-done", tx.selected || inWork);
      stepEls[0].classList.toggle("is-current", !tx.selected && !inWork);

      stepEls[1].classList.toggle("is-done", inWork);
      stepEls[1].classList.toggle("is-current", tx.selected && !inWork);

      stepEls[2].classList.toggle("is-current", inWork);
      stepEls[2].classList.remove("is-done");
    }

    function setSelected(on, rxPct, ryPct) {
      tx.selected = !!on;
      studio.setAttribute("data-selected", tx.selected ? "true" : "false");
      if (tx.selected) {
        selBadge.textContent = "✓ 已贴边锁定立牌 · 3.15% 画面";
        selBadge.classList.add("hud-badge--amber");
        selCardText.textContent = "已锁定中央立牌选区，选区外保持 0 bit 不变";
        quickSelBtn.textContent = "重新选区";
        if (typeof rxPct === "number" && typeof ryPct === "number") {
          ripple.style.setProperty("--rx", rxPct.toFixed(1) + "%");
          ripple.style.setProperty("--ry", ryPct.toFixed(1) + "%");
          ripple.classList.remove("is-popping");
          void ripple.offsetWidth;
          ripple.classList.add("is-popping");
        }
      } else {
        selBadge.textContent = "未选区 · 点击或框选立牌";
        selBadge.classList.remove("hud-badge--amber");
        selCardText.textContent = "在左侧照片中点击或拖拽框选中央立牌";
        quickSelBtn.textContent = "一键选中立牌";
      }
      syncSteps();
    }

    function preloadPreset(key) {
      var p = TX_PRESETS[key];
      if (!p) return;
      p.files.forEach(function (src) {
        var im = new Image();
        im.src = src;
      });
    }

    function syncPresetChips() {
      document.querySelectorAll("[data-tx-preset]").forEach(function (btn) {
        btn.classList.toggle("is-active", btn.getAttribute("data-tx-preset") === tx.preset);
      });
      document.querySelectorAll("[data-tx-switch]").forEach(function (btn) {
        btn.classList.toggle("is-active", btn.getAttribute("data-tx-switch") === tx.preset);
      });
    }

    function typeIntoPrompt(text) {
      if (tx.typeTimer) {
        clearInterval(tx.typeTimer);
        tx.typeTimer = null;
      }
      if (prefersReduced) {
        promptInput.value = text;
        return;
      }
      promptInput.value = "";
      var i = 0;
      tx.typeTimer = setInterval(function () {
        i += 1;
        promptInput.value = text.slice(0, i);
        if (i >= text.length) {
          clearInterval(tx.typeTimer);
          tx.typeTimer = null;
        }
      }, 28);
    }

    function resolvePromptPreset(rawText) {
      var clean = String(rawText || "").trim();
      var low = clean.toLowerCase();
      if (!clean) {
        return { key: tx.preset, customNote: "" };
      }
      var keys = Object.keys(TX_PRESETS);
      for (var i = 0; i < keys.length; i++) {
        var p = TX_PRESETS[keys[i]];
        if (clean === p.prompt || clean === p.label) {
          return { key: p.key, customNote: "" };
        }
        for (var j = 0; j < p.keywords.length; j++) {
          if (low.indexOf(p.keywords[j]) !== -1) {
            return { key: p.key, customNote: "" };
          }
        }
      }
      return {
        key: tx.preset,
        customNote: "演示匹配「" + TX_PRESETS[tx.preset].label + "」实拍预设 · 桌面版支持任意文本自由生成"
      };
    }

    function setWorkWipe(pct) {
      var v = Math.max(2, Math.min(98, pct));
      tx.wipe = v;
      workFrame.style.setProperty("--wipe", v.toFixed(2) + "%");
      workWipeLine.setAttribute("aria-valuenow", String(Math.round(v)));
    }

    function animateWorkSweep(fromPct, toPct, durationMs) {
      if (tx.sweepRaf) {
        cancelAnimationFrame(tx.sweepRaf);
        tx.sweepRaf = null;
      }
      if (prefersReduced) {
        setWorkWipe(toPct);
        return;
      }
      setWorkWipe(fromPct);
      var t0 = performance.now();
      function step(now) {
        if (tx.draggingWipe) return;
        var u = Math.min(1, (now - t0) / durationMs);
        var e = easeInOutCubic(u);
        setWorkWipe(fromPct + (toPct - fromPct) * e);
        if (u < 1) {
          tx.sweepRaf = requestAnimationFrame(step);
        } else {
          tx.sweepRaf = null;
        }
      }
      tx.sweepRaf = requestAnimationFrame(step);
    }

    function renderWorkspace(variantIdx, flash) {
      var p = TX_PRESETS[tx.preset] || TX_PRESETS.bench;
      tx.variant = Math.max(0, Math.min(2, variantIdx));
      afterImgEl.src = p.files[tx.variant];
      workBadge.textContent = "文本方案 " + (tx.variant + 1) + " · " + p.label;

      for (var i = 0; i < 3; i++) {
        if (thumbEls[i]) thumbEls[i].src = p.files[i];
      }
      document.querySelectorAll("[data-tx-var]").forEach(function (card) {
        var active = parseInt(card.getAttribute("data-tx-var"), 10) === tx.variant;
        card.classList.toggle("is-active", active);
        card.setAttribute("aria-checked", active ? "true" : "false");
      });
      syncPresetChips();

      if (flash) {
        workFrame.classList.remove("is-shifting");
        void workFrame.offsetWidth;
        workFrame.classList.add("is-shifting");
      }
    }

    function enterWorkspace() {
      if (tx.phase === "rendering") return;
      var matched = resolvePromptPreset(promptInput.value);
      tx.preset = matched.key;
      preloadPreset(tx.preset);

      var runScan = function () {
        tx.phase = "rendering";
        studio.setAttribute("data-phase", "rendering");
        scanText.textContent = "PowerPaint · 正在生成「" + TX_PRESETS[tx.preset].label + "」3 套候选…";
        launchBtn.disabled = true;

        var delay = prefersReduced ? 80 : 880;
        setTimeout(function () {
          tx.phase = "workspace";
          studio.setAttribute("data-phase", "workspace");
          composeView.hidden = true;
          workspaceView.hidden = false;
          backBtn.hidden = false;
          barMeta.textContent = "提示词：" + (promptInput.value.trim() || TX_PRESETS[tx.preset].prompt);
          launchBtn.disabled = false;

          if (matched.customNote) {
            matchHint.textContent = matched.customNote;
            matchHint.hidden = false;
          } else {
            matchHint.hidden = true;
          }

          renderWorkspace(0, false);
          syncSteps();
          animateWorkSweep(88, 12, 1150);
        }, delay);
      };

      if (!tx.selected) {
        setSelected(true, 50, 49);
        setTimeout(runScan, prefersReduced ? 40 : 340);
      } else {
        runScan();
      }
    }

    function returnToCompose() {
      if (tx.sweepRaf) {
        cancelAnimationFrame(tx.sweepRaf);
        tx.sweepRaf = null;
      }
      tx.phase = "compose";
      studio.setAttribute("data-phase", "compose");
      workspaceView.hidden = true;
      composeView.hidden = false;
      backBtn.hidden = true;
      barMeta.textContent = "选区外 0 bit 改动";
      syncSteps();
    }

    /* Interactive click or drag-box selection on canvas */
    var dragOrigin = null;
    canvas.addEventListener("pointerdown", function (ev) {
      if (tx.phase !== "compose") return;
      var rect = canvas.getBoundingClientRect();
      dragOrigin = {
        x: Math.max(0, Math.min(rect.width, ev.clientX - rect.left)),
        y: Math.max(0, Math.min(rect.height, ev.clientY - rect.top)),
        rect: rect
      };
      canvas.setPointerCapture(ev.pointerId);
    });

    canvas.addEventListener("pointermove", function (ev) {
      if (!dragOrigin) return;
      var r = dragOrigin.rect;
      var cx = Math.max(0, Math.min(r.width, ev.clientX - r.left));
      var cy = Math.max(0, Math.min(r.height, ev.clientY - r.top));
      var dx = Math.abs(cx - dragOrigin.x);
      var dy = Math.abs(cy - dragOrigin.y);
      if (dx > 8 || dy > 8) {
        dragBox.classList.add("is-active");
        dragBox.style.left = Math.min(dragOrigin.x, cx) + "px";
        dragBox.style.top = Math.min(dragOrigin.y, cy) + "px";
        dragBox.style.width = dx + "px";
        dragBox.style.height = dy + "px";
      }
    });

    function finishCanvasSelect(ev) {
      if (!dragOrigin) return;
      var r = dragOrigin.rect;
      var cx = Math.max(0, Math.min(r.width, ev.clientX - r.left));
      var cy = Math.max(0, Math.min(r.height, ev.clientY - r.top));
      var midX = ((dragOrigin.x + cx) / 2 / Math.max(1, r.width)) * 100;
      var midY = ((dragOrigin.y + cy) / 2 / Math.max(1, r.height)) * 100;
      dragBox.classList.remove("is-active");
      dragOrigin = null;
      try { canvas.releasePointerCapture(ev.pointerId); } catch (_) {}
      setSelected(true, midX, midY);
      preloadPreset(tx.preset);
    }
    canvas.addEventListener("pointerup", finishCanvasSelect);
    canvas.addEventListener("pointercancel", function () {
      dragBox.classList.remove("is-active");
      dragOrigin = null;
    });
    canvas.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        setSelected(true, 50, 49);
      }
    });

    quickSelBtn.addEventListener("click", function () {
      if (tx.selected) {
        setSelected(false);
      } else {
        setSelected(true, 50, 49);
        preloadPreset(tx.preset);
      }
    });

    document.querySelectorAll("[data-tx-preset]").forEach(function (chip) {
      chip.addEventListener("click", function () {
        var k = chip.getAttribute("data-tx-preset");
        if (!TX_PRESETS[k]) return;
        tx.preset = k;
        syncPresetChips();
        typeIntoPrompt(TX_PRESETS[k].prompt);
        preloadPreset(k);
      });
    });

    promptInput.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        enterWorkspace();
      }
    });

    launchBtn.addEventListener("click", enterWorkspace);
    backBtn.addEventListener("click", returnToCompose);

    /* Workspace before/after wipe drag + keyboard + hold-to-peek */
    function updateWorkWipeFromX(clientX) {
      var rect = workFrame.getBoundingClientRect();
      if (rect.width <= 0) return;
      setWorkWipe(((clientX - rect.left) / rect.width) * 100);
    }

    workFrame.addEventListener("pointerdown", function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest("button")) return;
      if (tx.sweepRaf) { cancelAnimationFrame(tx.sweepRaf); tx.sweepRaf = null; }
      tx.draggingWipe = true;
      workFrame.classList.add("is-dragging");
      workFrame.setPointerCapture(ev.pointerId);
      updateWorkWipeFromX(ev.clientX);
    });
    workFrame.addEventListener("pointermove", function (ev) {
      if (!tx.draggingWipe) return;
      updateWorkWipeFromX(ev.clientX);
    });
    function endWorkDrag(ev) {
      if (!tx.draggingWipe) return;
      tx.draggingWipe = false;
      workFrame.classList.remove("is-dragging");
      try { workFrame.releasePointerCapture(ev.pointerId); } catch (_) {}
    }
    workFrame.addEventListener("pointerup", endWorkDrag);
    workFrame.addEventListener("pointercancel", endWorkDrag);

    workWipeLine.addEventListener("keydown", function (ev) {
      if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
        ev.preventDefault();
        if (tx.sweepRaf) { cancelAnimationFrame(tx.sweepRaf); tx.sweepRaf = null; }
        var step = ev.shiftKey ? 10 : 4;
        setWorkWipe(tx.wipe + (ev.key === "ArrowRight" ? step : -step));
      }
    });

    function startTxPeek(ev) {
      ev.stopPropagation();
      holdPeek.classList.add("is-pressed");
      workFrame.classList.add("is-peeking");
    }
    function endTxPeek() {
      holdPeek.classList.remove("is-pressed");
      workFrame.classList.remove("is-peeking");
    }
    holdPeek.addEventListener("pointerdown", startTxPeek);
    holdPeek.addEventListener("pointerup", endTxPeek);
    holdPeek.addEventListener("pointerleave", endTxPeek);
    holdPeek.addEventListener("pointercancel", endTxPeek);

    /* 3-variant switcher + 1/2/3 keyboard support inside workspace */
    document.querySelectorAll("[data-tx-var]").forEach(function (card) {
      card.addEventListener("click", function () {
        var idx = parseInt(card.getAttribute("data-tx-var"), 10);
        renderWorkspace(idx, true);
      });
    });

    document.querySelectorAll("[data-tx-switch]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var k = btn.getAttribute("data-tx-switch");
        if (!TX_PRESETS[k]) return;
        tx.preset = k;
        promptInput.value = TX_PRESETS[k].prompt;
        barMeta.textContent = "提示词：" + TX_PRESETS[k].prompt;
        matchHint.hidden = true;
        renderWorkspace(0, true);
        animateWorkSweep(86, 12, 900);
      });
    });

    studio.addEventListener("keydown", function (ev) {
      if (tx.phase !== "workspace") return;
      if (ev.target && ev.target.matches && ev.target.matches("input,textarea")) return;
      if (ev.key === "1" || ev.key === "2" || ev.key === "3") {
        renderWorkspace(parseInt(ev.key, 10) - 1, true);
      } else if (ev.key === "Escape") {
        returnToCompose();
      }
    });

    syncSteps();
    syncPresetChips();
  })();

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
