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

  /* ── Hands-Free 6-Beat Optical Motion Reel (Orig -> Trace -> Type -> Click -> R2L Scan -> Result) ── */
  (function initTextCinema() {
    var cinema = $("txCinema");
    var frame = $("txCinemaFrame");
    if (!cinema || !frame) return;

    var REELS = [
      { prompt: "把立牌换成露营帐篷", label: "露营帐篷", src: "assets/demos/meadow_text_tent_1.webp" },
      { prompt: "把立牌换成木质长椅", label: "木质长椅", src: "assets/demos/meadow_text_bench_1.webp" },
      { prompt: "把立牌换成复古单车", label: "复古单车", src: "assets/demos/meadow_text_bicycle_1.webp" }
    ];

    var selWrap = $("txcSelWrap");
    var maskImgEl = $("txcMaskImg");
    var tracePath = $("txcTracePath");
    var afterWrap = $("txcAfterWrap");
    var afterImgEl = $("txcAfterImg");
    var resetVeil = $("txcResetVeil");
    var beam = $("txcBeam");
    var phaseTextEl = $("txcPhaseText");
    var promptCard = $("txcPromptCard");
    var typedEl = $("txcTypedText");
    var caretEl = $("txcCaret");
    var genBtn = $("txcGenBtn");
    var genBtnText = $("txcGenBtnText");
    var clickRing = $("txcClickRing");
    var cursorEl = $("txcCursor");
    var progressBar = $("txcProgressBar");
    var reelDots = document.querySelectorAll("#txcReelDots .txc-dot");

    var pathLen = tracePath ? tracePath.getTotalLength() : 780;
    if (tracePath) {
      tracePath.style.strokeDasharray = String(pathLen);
      tracePath.style.strokeDashoffset = String(pathLen);
    }

    var CYCLE_MS = 11200;
    var reelIdx = 0;
    var cycleStart = performance.now();
    var inView = true;
    var lastClickedCycle = -1;
    var cycleCount = 0;

    function lerp(a, b, t) {
      return a + (b - a) * t;
    }

    function clamp01(v) {
      return v < 0 ? 0 : (v > 1 ? 1 : v);
    }

    // Map SVG viewBox (1280x631, preserveAspectRatio="xMidYMid slice") -> pixel coords inside frame
    function svgToFramePx(sx, sy) {
      var fw = frame.clientWidth || 1280;
      var fh = frame.clientHeight || 631;
      var scale = Math.max(fw / 1280, fh / 631);
      var ox = (fw - 1280 * scale) / 2;
      var oy = (fh - 631 * scale) / 2;
      return { x: ox + sx * scale, y: oy + sy * scale };
    }

    function getElPointInFrame(el, rx, ry, fallbackX, fallbackY) {
      var fr = frame.getBoundingClientRect();
      var er = el ? el.getBoundingClientRect() : null;
      if (!er || fr.width <= 0 || er.width <= 0) {
        return { x: (frame.clientWidth || 1000) * fallbackX, y: (frame.clientHeight || 500) * fallbackY };
      }
      return {
        x: (er.left - fr.left) + er.width * rx,
        y: (er.top - fr.top) + er.height * ry
      };
    }

    var promptFieldEl = promptCard ? promptCard.querySelector(".txc-prompt-field") : null;

    function setCursorPx(x, y, visible, pressing) {
      cursorEl.style.transform = "translate3d(" + x.toFixed(1) + "px, " + y.toFixed(1) + "px, 0)";
      cursorEl.classList.toggle("is-visible", !!visible);
      cursorEl.classList.toggle("is-pressing", !!pressing);
    }

    function setReel(idx) {
      reelIdx = idx % REELS.length;
      afterImgEl.src = REELS[reelIdx].src;
      reelDots.forEach(function (d, i) {
        d.classList.toggle("is-active", i === reelIdx);
      });
      // Gently preload next reel
      var nextIm = new Image();
      nextIm.src = REELS[(reelIdx + 1) % REELS.length].src;
    }

    function renderAt(ms) {
      var reel = REELS[reelIdx];
      var fw = frame.clientWidth || 1280;
      var fh = frame.clientHeight || 631;
      progressBar.style.width = ((ms / CYCLE_MS) * 100).toFixed(2) + "%";

      // Defaults reset per frame
      var traceDraw = 0;       // 0..1 of outline drawn
      var showMask = false;
      var cardOpen = false;
      var typedChars = 0;
      var caretOn = false;
      var btnHover = false;
      var btnClicked = false;
      var btnBusy = false;
      var btnLabel = "生成替换物件";
      var scanRightPct = 100;  // 100 = hidden (orig only), 0 = fully revealed (after only)
      var beamOpacity = 0;
      var veilOpacity = 0;
      var curVis = false;
      var curPress = false;
      var curPos = { x: fw * 0.72, y: fh * 0.74 };

      var startPt = svgToFramePx(554, 236);
      var restAfterTrace = svgToFramePx(585, 295);
      var fieldRest = getElPointInFrame(promptFieldEl, 0.34, 0.56, 0.44, 0.78);
      var btnPt = getElPointInFrame(genBtn, 0.52, 0.52, 0.62, 0.85);

      if (ms < 950) {
        // Beat 1: Original photo + cursor glides toward billboard top-left
        phaseTextEl.textContent = "原始画面";
        var u1 = easeInOutCubic(clamp01((ms - 250) / 700));
        curVis = ms > 220;
        curPos = {
          x: lerp(fw * 0.72, startPt.x, u1),
          y: lerp(fh * 0.72, startPt.y, u1)
        };
      } else if (ms < 2950) {
        // Beat 2: Cursor traces billboard outline along exact SVG path -> mask locks in
        phaseTextEl.textContent = "勾画目标选区";
        var u2 = clamp01((ms - 950) / 1650);
        traceDraw = easeInOutCubic(u2);
        var ptSvg = tracePath.getPointAtLength(pathLen * traceDraw);
        curPos = svgToFramePx(ptSvg.x, ptSvg.y);
        curVis = true;
        curPress = u2 < 0.98;
        if (ms >= 2550) {
          showMask = true;
          phaseTextEl.textContent = "已锁定立牌选区";
        }
      } else if (ms < 5150) {
        // Beat 3: Floating prompt card opens -> typewriter types "把立牌换成露营帐篷"
        phaseTextEl.textContent = "输入替换描述";
        traceDraw = 1;
        showMask = true;
        cardOpen = true;
        caretOn = true;
        var uMove = easeInOutCubic(clamp01((ms - 2950) / 550));
        curVis = true;
        curPos = {
          x: lerp(restAfterTrace.x, fieldRest.x, uMove),
          y: lerp(restAfterTrace.y, fieldRest.y, uMove)
        };
        var uType = clamp01((ms - 3350) / 1500);
        typedChars = Math.round(reel.prompt.length * uType);
      } else if (ms < 6550) {
        // Beat 4: Cursor glides down-right to button -> clicks -> "正在生成替换物件…" -> card fades back to canvas
        traceDraw = 1;
        showMask = true;
        typedChars = reel.prompt.length;
        var uGlide = easeInOutCubic(clamp01((ms - 5150) / 620));
        curPos = {
          x: lerp(fieldRest.x, btnPt.x, uGlide),
          y: lerp(fieldRest.y, btnPt.y, uGlide)
        };
        if (ms < 6220) {
          cardOpen = true;
          curVis = true;
          btnHover = ms >= 5650;
          if (ms >= 5780) {
            btnClicked = ms < 5960;
            curPress = ms < 5940;
            btnBusy = true;
            btnLabel = "正在生成替换物件…";
            phaseTextEl.textContent = "正在生成替换物件…";
            if (lastClickedCycle !== cycleCount) {
              lastClickedCycle = cycleCount;
              clickRing.classList.remove("is-pop");
              void clickRing.offsetWidth;
              clickRing.classList.add("is-pop");
            }
          } else {
            phaseTextEl.textContent = "点击生成替换物件";
          }
        } else {
          // Card cleanly dissolves back to full canvas
          cardOpen = false;
          curVis = false;
          phaseTextEl.textContent = "转回画布 · 准备渲染";
        }
      } else if (ms < 8750) {
        // Beat 5: Glowing optical scan beam sweeps Right (100%) -> Left (0%), replacing billboard with tent!
        phaseTextEl.textContent = "正在替换 · " + reel.label;
        traceDraw = 1;
        showMask = true;
        var uScan = easeInOutCubic(clamp01((ms - 6550) / 2100));
        scanRightPct = 100 - 100 * uScan;
        // Soft fade-in at right edge and fade-out at left edge
        var edgeFade = Math.min(1, uScan * 9, (1 - uScan) * 9);
        beamOpacity = clamp01(edgeFade);
      } else if (ms < 10650) {
        // Beat 6: Clean finished result hold
        phaseTextEl.textContent = "替换完成 · " + reel.label + " · 选区外 0 bit 改动";
        scanRightPct = 0;
        beamOpacity = 0;
      } else {
        // Seamless darkroom fade reset for next reel
        phaseTextEl.textContent = "替换完成 · " + reel.label;
        scanRightPct = 0;
        var uFade = clamp01((ms - 10650) / 550);
        veilOpacity = uFade < 0.5 ? uFade * 1.4 : (1 - uFade) * 1.4;
      }

      // Apply DOM states (zero layout thrash)
      if (tracePath) {
        tracePath.style.strokeDashoffset = String((pathLen * (1 - traceDraw)).toFixed(1));
        tracePath.style.opacity = traceDraw > 0.01 ? "1" : "0";
      }
      maskImgEl.classList.toggle("is-visible", showMask);
      selWrap.style.clipPath = "inset(0 " + (100 - scanRightPct).toFixed(2) + "% 0 0)";
      afterWrap.style.clipPath = "inset(0 0 0 " + scanRightPct.toFixed(2) + "%)";

      beam.style.left = scanRightPct.toFixed(2) + "%";
      beam.style.opacity = beamOpacity.toFixed(3);
      resetVeil.style.opacity = veilOpacity.toFixed(3);

      promptCard.classList.toggle("is-open", cardOpen);
      typedEl.textContent = reel.prompt.slice(0, typedChars);
      caretEl.classList.toggle("is-off", !caretOn);
      genBtn.classList.toggle("is-hover", btnHover);
      genBtn.classList.toggle("is-clicked", btnClicked);
      genBtn.classList.toggle("is-busy", btnBusy);
      genBtnText.textContent = btnLabel;

      setCursorPx(curPos.x, curPos.y, curVis, curPress);
    }

    // Reduced motion: cleanly display finished tent state without animation loop
    if (prefersReduced) {
      setReel(0);
      renderAt(9600);
      return;
    }

    // Expose tiny test hook only for visual beat capture (read-only seek, zero UI clutter)
    window.__seekTextCinema = function (ms, idx) {
      if (typeof idx === "number") setReel(idx);
      inView = false;
      cycleCount += 1;
      lastClickedCycle = -1;
      renderAt(ms);
    };

    // Start from Beat 1 cleanly whenever #textEdit enters viewport
    if ("IntersectionObserver" in window) {
      var cinIo = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          var nowIn = entry.isIntersecting;
          if (nowIn && !inView) {
            cycleStart = performance.now();
          }
          inView = nowIn;
        });
      }, { threshold: 0.2 });
      cinIo.observe(cinema);
    }

    setReel(0);
    function tickCinema(now) {
      if (inView) {
        var elapsed = now - cycleStart;
        if (elapsed >= CYCLE_MS) {
          cycleStart = now;
          cycleCount += 1;
          setReel(reelIdx + 1);
          elapsed = 0;
        }
        renderAt(elapsed);
      }
      requestAnimationFrame(tickCinema);
    }
    requestAnimationFrame(tickCinema);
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

  /* ── Theme Toggle (Sun / Moon) ── */
  function syncThemeBtn() {
    var isLight = document.documentElement.getAttribute("data-theme") === "light";
    var label = isLight ? "切换到暗房模式" : "切换到浅色模式";
    themeToggle.setAttribute("aria-label", label);
    themeToggle.setAttribute("title", label);
    themeToggle.setAttribute("aria-pressed", isLight ? "true" : "false");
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
