/* First-paint theme sync (external script to stay 100% strict CSP compliant). */
(function () {
  try {
    var root = document.documentElement;
    var theme = localStorage.getItem("qx_cleanplate_theme");
    if (theme === "light" || theme === "dark") {
      root.setAttribute("data-theme", theme);
    } else {
      root.setAttribute("data-theme", "dark");
    }
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute("content", root.getAttribute("data-theme") === "light" ? "#F6F4EF" : "#09090B");
    }
  } catch (_) {}
})();
