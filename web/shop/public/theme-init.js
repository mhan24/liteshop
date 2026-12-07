// 首屏同步恢复主题，避免深色用户看到一次白屏闪烁。
// 以外部脚本加载（而非内联），这样 CSP 可以保持 script-src 'self'。
(function () {
  var theme;
  try {
    theme = localStorage.getItem("liteshop-theme");
  } catch (e) {}
  if (theme !== "light" && theme !== "dark") {
    theme = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  var root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark");
  root.style.colorScheme = theme;
})();
