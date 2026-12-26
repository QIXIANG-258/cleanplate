/* ==========================================================================
 * cleanplate.qxtime.dev — Optical Darkroom Interactive Controller
 *   - Real RTX 4060 3-scene x 3-engine interactive wipe comparator
 *   - Toggleable SAM 2.1 amber contour mask overlay
 *   - Non-destructive Photoshop layer stack preview toggle
 *   - Darkroom / Clean-sheet light theme toggle
 * ========================================================================== */
(function () {
  "use strict";

  var ENGINE_LABELS = {
    lama: "LAMA 极速",
    hybrid: "混合精修",
    pure: "POWERPAINT 纯扩散"
  };

  /* Fallback metadata (immediately synced with assets/demos/demos.json on load) */
  var DEMO_DATA = {
    gpu: "NVIDIA GeForce RTX 4060 Laptop GPU",
    scenes: {
      meadow: {
        id: "meadow",
        title: "绿野花海 · 去除立牌",
        distractor: "中央残旧告示牌与支架",
        width: 1280,
        height: 631,
        mask_pct: 3.15,
        timings_s: { lama: 3.87, hybrid: 7.39, pure: 5.54 },
        outside_diff_px: { lama: 0, hybrid: 0, pure: 0 }
      },
      lane: {
        id: "lane",
        title: "林荫小道 · 清除水泥杆堆与停泊车",
        distractor: "左侧成堆水泥电杆 + 远处红车",
        width: 1280,
        height: 811,
        mask_pct: 5.67,
        timings_s: { lama: 0.61, hybrid: 7.68, pure: 3.59 },
        outside_diff_px: { lama: 0, hybrid: 0, pure: 0 }
      },
      viaduct: {
        id: "viaduct",
        title: "山城高架 · 清空桥面行驶车辆",
        distractor: "桥面两辆行驶出租车（保留蓝柱路灯）",
        width: 1280,
        height: 854,
        mask_pct: 0.27,
        timings_s: { lama: 0.21, hybrid: 2.60, pure: 2.61 },
        outside_diff_px: { lama: 0, hybrid: 0, pure: 0 }
      }
    }
  };

  var state = {
    scene: "meadow",
    engine: "lama",
    showMask: false,
    wipePct: 46,
    psLayer: "clean"
  };

  var $ = function (id) { return document.getElementById(id); };
  var wipeFrame = $("wipeFrame");
  var wipeLine = $("wipeLine");
  var origImg = $("origImg");
  var maskImg = $("maskImg");
  var afterImg = $("afterImg");
  var afterTag = $("afterTag");
  var maskToggleBtn = $("maskToggleBtn");
  var metaDistractor = $("metaDistractor");
  var metaTiming = $("metaTiming");
  var metaMaskPct = $("metaMaskPct");
  var metaOutside = $("metaOutside");
  var metaGpu = $("metaGpu");
  var themeToggle = $("themeToggle");
  var toastEl = $("toast");

  var toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.remove("show");
    }, 2400);
  }

  /* ── Sync real GPU timings from assets/demos/demos.json ── */
  function hydrateDemoJson() {
    fetch("assets/demos/demos.json")
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data || !Array.isArray(data.scenes)) return;
        if (data.gpu) DEMO_DATA.gpu = data.gpu;
        data.scenes.forEach(function (sc) {
          DEMO_DATA.scenes[sc.id] = sc;
        });
        syncTimingTables();
        renderComparator();
      })
      .catch(function () {});
  }

  function syncTimingTables() {
    document.querySelectorAll("[data-t]").forEach(function (cell) {
      var parts = String(cell.getAttribute("data-t") || "").split(":");
      var sc = DEMO_DATA.scenes[parts[0]];
      if (sc && sc.timings_s && typeof sc.timings_s[parts[1]] === "number") {
        cell.textContent = sc.timings_s[parts[1]].toFixed(2) + " s";
      }
    });
  }

  /* ── Comparator Rendering ── */
  function renderComparator() {
    var sc = DEMO_DATA.scenes[state.scene];
    if (!sc) return;

    origImg.src = "assets/demos/" + sc.id + "_orig.webp";
    maskImg.src = "assets/demos/" + sc.id + "_mask.png";
    afterImg.src = "assets/demos/" + sc.id + "_" + state.engine + ".webp";

    afterTag.textContent = "CLEANPLATE · " + (ENGINE_LABELS[state.engine] || state.engine);
    metaDistractor.textContent = sc.distractor;
    var t = sc.timings_s ? sc.timings_s[state.engine] : null;
    metaTiming.textContent = typeof t === "number" ? (t.toFixed(2) + " s") : "—";
    metaMaskPct.textContent = (sc.mask_pct || 0).toFixed(2) + "%";
    var diff = sc.outside_diff_px ? sc.outside_diff_px[state.engine] : 0;
    metaOutside.textContent = diff + " px (0 bit)";
    metaGpu.textContent = DEMO_DATA.gpu.replace(/^NVIDIA GeForce /, "") + " 实机推理 · 无后期修饰";

    document.querySelectorAll(".scene-tab").forEach(function (btn) {
      btn.setAttribute("aria-pressed", btn.dataset.scene === state.scene ? "true" : "false");
    });
    document.querySelectorAll(".engine-btn").forEach(function (btn) {
      btn.setAttribute("aria-pressed", btn.dataset.engine === state.engine ? "true" : "false");
    });
    document.querySelectorAll(".engine-card").forEach(function (card) {
      card.classList.toggle("is-active", card.dataset.engineCard === state.engine);
    });
  }

  function setWipePct(pct) {
    var clamped = Math.max(2, Math.min(98, pct));
    state.wipePct = clamped;
    wipeFrame.style.setProperty("--wipe", clamped.toFixed(2) + "%");
    wipeLine.setAttribute("aria-valuenow", String(Math.round(clamped)));
  }

  function bindWipeDrag() {
    var dragging = false;
    function updateX(clientX) {
      var rect = wipeFrame.getBoundingClientRect();
      if (rect.width <= 0) return;
      setWipePct(((clientX - rect.left) / rect.width) * 100);
    }

    wipeFrame.addEventListener("pointerdown", function (ev) {
      dragging = true;
      wipeFrame.setPointerCapture(ev.pointerId);
      updateX(ev.clientX);
    });
    wipeFrame.addEventListener("pointermove", function (ev) {
      if (!dragging) return;
      updateX(ev.clientX);
    });
    function stop(ev) {
      if (!dragging) return;
      dragging = false;
      try { wipeFrame.releasePointerCapture(ev.pointerId); } catch (_) {}
    }
    wipeFrame.addEventListener("pointerup", stop);
    wipeFrame.addEventListener("pointercancel", stop);

    wipeLine.addEventListener("keydown", function (ev) {
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        setWipePct(state.wipePct - (ev.shiftKey ? 10 : 3));
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        setWipePct(state.wipePct + (ev.shiftKey ? 10 : 3));
      }
    });
  }

  /* ── Scene / Engine / Mask Events ── */
  document.querySelectorAll(".scene-tab").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.scene = btn.dataset.scene;
      renderComparator();
    });
  });

  document.querySelectorAll(".engine-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.engine = btn.dataset.engine;
      renderComparator();
    });
  });

  document.querySelectorAll("[data-pick-engine]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.engine = btn.getAttribute("data-pick-engine");
      renderComparator();
      var el = $("comparator");
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  });

  maskToggleBtn.addEventListener("click", function () {
    state.showMask = !state.showMask;
    maskToggleBtn.setAttribute("aria-pressed", state.showMask ? "true" : "false");
    wipeFrame.setAttribute("data-mask", state.showMask ? "on" : "off");
  });

  /* ── Photoshop Non-Destructive Layer Stack Preview ── */
  var psPreviewImg = $("psPreviewImg");
  var psLayerStatus = $("psLayerStatus");
  var layerCleanBtn = $("layerCleanBtn");
  var layerOrigBtn = $("layerOrigBtn");

  function setPsLayer(mode) {
    state.psLayer = mode;
    var isClean = mode === "clean";
    psPreviewImg.src = isClean ? "assets/demos/viaduct_lama.webp" : "assets/demos/viaduct_orig.webp";
    psLayerStatus.textContent = isClean
      ? "显示图层：CleanPlate（已去除 2 辆桥面车辆 · 原图层留底）"
      : "显示图层：背景 / 原图层（100% 未改动原始像素）";
    layerCleanBtn.classList.toggle("is-active", isClean);
    layerCleanBtn.setAttribute("aria-pressed", isClean ? "true" : "false");
    layerCleanBtn.querySelector(".layer-eye").textContent = isClean ? "◉" : "○";
    layerOrigBtn.classList.toggle("is-active", !isClean);
    layerOrigBtn.setAttribute("aria-pressed", !isClean ? "true" : "false");
    layerOrigBtn.querySelector(".layer-eye").textContent = !isClean ? "◉" : "○";
  }

  layerCleanBtn.addEventListener("click", function () { setPsLayer("clean"); });
  layerOrigBtn.addEventListener("click", function () { setPsLayer("orig"); });

  /* ── Copy Install Snippet ── */
  $("copyInstallBtn").addEventListener("click", function () {
    var cmd = [
      "git clone https://github.com/QIXIANG-258/cleanplate.git",
      "cd cleanplate",
      "scripts\\setup.bat",
      "启动.bat"
    ].join("\n");
    if (navigator.clipboard) {
      navigator.clipboard.writeText(cmd).then(function () {
        showToast("已复制本地安装与启动命令");
      }).catch(function () {
        showToast("请手动选中复制");
      });
    }
  });

  /* ── Darkroom / Clean-Sheet Light Toggle ── */
  function syncThemeBtn() {
    var isLight = document.documentElement.getAttribute("data-theme") === "light";
    themeToggle.textContent = isLight ? "暗房模式" : "浅色审片";
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", isLight ? "#F7F6F3" : "#0B0B0D");
  }

  themeToggle.addEventListener("click", function () {
    var next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    try { localStorage.setItem("qx_cleanplate_theme", next); } catch (_) {}
    syncThemeBtn();
  });

  /* ── Quiet daily-deduped visit ping to universe.qxtime.dev ── */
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
  setWipePct(46);
  bindWipeDrag();
  syncThemeBtn();
  renderComparator();
  hydrateDemoJson();
})();
