// Applies the theme before first paint and wires any [data-theme-choice] buttons.
// Storage can be unavailable in private browsing, so a choice may last only for the page.
(() => {
  const key = "privatecay.theme";
  // Keep in step with --bg in style.css and the Marine Equipment Library's copy of this file.
  const chrome = { light: "#f6f6f7", dark: "#0f0f11" };
  const root = document.documentElement;
  const system = matchMedia("(prefers-color-scheme: dark)");
  let choice = "system";

  function load() {
    let saved = null;
    try { saved = localStorage.getItem(key); } catch {}
    choice = saved === "light" || saved === "dark" ? saved : "system";
  }

  function apply() {
    const theme = choice === "system" ? (system.matches ? "dark" : "light") : choice;
    root.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", chrome[theme]);
    for (const button of document.querySelectorAll("[data-theme-choice]")) {
      button.setAttribute("aria-pressed", String(button.dataset.themeChoice === choice));
    }
  }

  load();
  apply();
  system.addEventListener("change", apply);
  document.addEventListener("DOMContentLoaded", apply);
  addEventListener("pageshow", event => { if (event.persisted) { load(); apply(); } });
  addEventListener("storage", event => { if (event.key === key) { load(); apply(); } });
  document.addEventListener("click", event => {
    const button = event.target instanceof Element && event.target.closest("[data-theme-choice]");
    if (!button) return;
    choice = button.dataset.themeChoice;
    try {
      if (choice === "system") localStorage.removeItem(key);
      else localStorage.setItem(key, choice);
    } catch {}
    apply();
  });
})();
