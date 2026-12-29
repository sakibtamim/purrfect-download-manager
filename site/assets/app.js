// Purrfect Download Manager (PDM) — Static Site Interactivity
// Pure ES module, zero dependencies, accessible by default.

const THEME_KEY = "pdm-site-theme";

function getSystemTheme() {
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function getEffectiveTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === "light" || explicit === "dark") return explicit;
  return getSystemTheme();
}

function applyTheme(theme, persist = false) {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute("content", theme);

  const toggle = document.querySelector("[data-theme-toggle]");
  if (toggle) {
    const next = theme === "dark" ? "light" : "dark";
    toggle.setAttribute("aria-label", `Switch to ${next} mode`);
    toggle.setAttribute("aria-pressed", String(theme === "light"));
    const label = toggle.querySelector(".theme-label");
    if (label) label.textContent = theme === "dark" ? "Light" : "Dark";
  }

  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(THEME_KEY);
  } catch {
    saved = null;
  }
  applyTheme(saved === "light" || saved === "dark" ? saved : getSystemTheme(), false);

  const toggle = document.querySelector("[data-theme-toggle]");
  if (toggle) {
    toggle.addEventListener("click", () => {
      const next = getEffectiveTheme() === "dark" ? "light" : "dark";
      const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!prefersReduced && typeof document.startViewTransition === "function") {
        document.startViewTransition(() => applyTheme(next, true));
      } else {
        applyTheme(next, true);
      }
    });
  }

  window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    try {
      const stored = localStorage.getItem(THEME_KEY);
      if (stored !== "light" && stored !== "dark") {
        applyTheme(getSystemTheme(), false);
      }
    } catch {
      applyTheme(getSystemTheme(), false);
    }
  });
}

function initMobileMenu() {
  const button = document.querySelector("[data-menu-toggle]");
  const drawer = document.querySelector("[data-mobile-drawer]");
  if (!button || !drawer) return;

  function setOpen(open) {
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", open ? "Close navigation menu" : "Open navigation menu");
    drawer.classList.toggle("is-open", open);
    drawer.hidden = !open;
    document.body.style.overflow = open ? "hidden" : "";
    if (open) {
      const firstLink = drawer.querySelector("a");
      if (firstLink) firstLink.focus();
    }
  }

  button.addEventListener("click", () => {
    const isOpen = button.getAttribute("aria-expanded") === "true";
    setOpen(!isOpen);
  });

  drawer.addEventListener("click", (event) => {
    if (event.target === drawer || event.target.closest("a")) {
      setOpen(false);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && button.getAttribute("aria-expanded") === "true") {
      setOpen(false);
      button.focus();
    }
  });

  window.addEventListener("resize", () => {
    if (window.innerWidth > 1020 && button.getAttribute("aria-expanded") === "true") {
      setOpen(false);
    }
  });
}

function initTabs() {
  const groups = document.querySelectorAll("[data-tabs]");
  groups.forEach((group) => {
    const tabs = Array.from(group.querySelectorAll('[role="tab"]'));
    const panels = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls")));

    function activate(index, focusTab = false) {
      tabs.forEach((tab, i) => {
        const active = i === index;
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
        const panel = panels[i];
        if (panel) panel.hidden = !active;
      });
      if (focusTab && tabs[index]) tabs[index].focus();
    }

    tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => activate(index, false));
      tab.addEventListener("keydown", (event) => {
        let target = -1;
        if (event.key === "ArrowRight") target = (index + 1) % tabs.length;
        if (event.key === "ArrowLeft") target = (index - 1 + tabs.length) % tabs.length;
        if (event.key === "Home") target = 0;
        if (event.key === "End") target = tabs.length - 1;
        if (target >= 0) {
          event.preventDefault();
          activate(target, true);
        }
      });
    });

    const initial = Math.max(
      0,
      tabs.findIndex((t) => t.getAttribute("aria-selected") === "true")
    );
    activate(initial, false);
  });
}

let toastTimer = null;
function showToast(message) {
  let toast = document.querySelector(".toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.className = "toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.add("is-visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.classList.remove("is-visible");
  }, 2200);
}

function initCopyButtons() {
  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const targetId = btn.getAttribute("data-copy");
      const source = targetId ? document.getElementById(targetId) : null;
      const text = source ? source.textContent.trim() : btn.getAttribute("data-copy-text") || "";
      if (!text) return;

      try {
        await navigator.clipboard.writeText(text);
        const original = btn.textContent;
        btn.textContent = "Copied";
        showToast("Copied to clipboard");
        window.setTimeout(() => {
          btn.textContent = original;
        }, 1600);
      } catch {
        showToast("Select and copy manually");
      }
    });
  });
}

function initReveal() {
  const nodes = document.querySelectorAll(".reveal");
  if (!nodes.length) return;

  const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (prefersReduced || !("IntersectionObserver" in window)) {
    nodes.forEach((n) => n.classList.add("is-visible"));
    return;
  }

  const foldLimit = window.innerHeight * 1.08;
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.01, rootMargin: "0px 0px 60px 0px" }
  );

  nodes.forEach((node, idx) => {
    const siblings = node.parentElement ? Array.from(node.parentElement.children).filter((c) => c.classList.contains("reveal")) : [];
    const sibIdx = siblings.indexOf(node);
    if (sibIdx > 0) {
      node.style.setProperty("--reveal-delay", `${Math.min(sibIdx * 75, 300)}ms`);
    } else if (idx > 0 && node.closest(".idm-showcase")) {
      node.style.setProperty("--reveal-delay", "0ms");
    }
    if (node.getBoundingClientRect().top < foldLimit) {
      node.classList.add("is-visible");
    } else {
      observer.observe(node);
    }
  });
}

function prefersCalmMotion() {
  return (
    window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
    !window.matchMedia("(hover: hover) and (pointer: fine)").matches
  );
}

function init3DTilt() {
  if (prefersCalmMotion()) return;

  const targets = document.querySelectorAll(".hero-shot-glow, .real-shot-frame, .cheetah-card, .card--interactive, .cta-banner");
  targets.forEach((el) => {
    el.classList.add("is-3d-tilt");
    const maxTilt = el.classList.contains("hero-shot-glow") ? 6.5 : el.classList.contains("cheetah-card") ? 3.5 : 4.5;
    let rafId = null;
    let targetX = 0;
    let targetY = 0;
    let curX = 0;
    let curY = 0;

    function tick() {
      curX += (targetX - curX) * 0.16;
      curY += (targetY - curY) * 0.16;
      el.style.setProperty("--tilt-rx", `${curX.toFixed(2)}deg`);
      el.style.setProperty("--tilt-ry", `${curY.toFixed(2)}deg`);
      if (Math.abs(targetX - curX) > 0.04 || Math.abs(targetY - curY) > 0.04) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = null;
      }
    }

    el.addEventListener("pointermove", (event) => {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const px = (event.clientX - rect.left) / rect.width;
      const py = (event.clientY - rect.top) / rect.height;
      targetX = (0.5 - py) * maxTilt * 2;
      targetY = (px - 0.5) * maxTilt * 2;
      el.style.setProperty("--glare-x", `${(px * 100).toFixed(1)}%`);
      el.style.setProperty("--glare-y", `${(py * 100).toFixed(1)}%`);
      el.style.setProperty("--glare-opacity", "1");
      el.classList.add("is-tilting");
      if (!rafId) rafId = window.requestAnimationFrame(tick);
    });

    el.addEventListener("pointerleave", () => {
      targetX = 0;
      targetY = 0;
      el.style.setProperty("--glare-opacity", "0");
      el.classList.remove("is-tilting");
      if (!rafId) rafId = window.requestAnimationFrame(tick);
    });
  });
}

function initMagneticButtons() {
  if (prefersCalmMotion()) return;
  document.querySelectorAll(".btn--primary").forEach((btn) => {
    btn.addEventListener("pointermove", (event) => {
      const rect = btn.getBoundingClientRect();
      const dx = (event.clientX - (rect.left + rect.width / 2)) * 0.16;
      const dy = (event.clientY - (rect.top + rect.height / 2)) * 0.22;
      btn.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(1.02)`;
    });
    btn.addEventListener("pointerleave", () => {
      btn.style.transform = "";
    });
  });
}

function initScrollParallax() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const heroShot = document.querySelector(".hero-shot-wrap");
  const heroCopy = document.querySelector(".hero-copy");
  if (!heroShot && !heroCopy) return;

  let ticking = false;
  function update() {
    ticking = false;
    const y = Math.min(window.scrollY, 720);
    const p = y / 720;
    if (heroShot) {
      heroShot.style.transform = `perspective(1200px) translate3d(0, ${(p * -24).toFixed(1)}px, 0) rotateX(${(p * 4.5).toFixed(2)}deg)`;
    }
    if (heroCopy) {
      heroCopy.style.transform = `translate3d(0, ${(p * 14).toFixed(1)}px, 0)`;
    }
  }
  window.addEventListener(
    "scroll",
    () => {
      if (!ticking) {
        ticking = true;
        window.requestAnimationFrame(update);
      }
    },
    { passive: true }
  );
  update();
}

function initStatCounters() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const items = document.querySelectorAll(".stat-value");
  if (!items.length || !("IntersectionObserver" in window)) return;

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const el = entry.target;
        observer.unobserve(el);
        const orig = el.textContent.trim();
        const match = orig.match(/^(\d+)(\+?\s*.*)$/);
        if (!match) return;
        const end = parseInt(match[1], 10);
        const suffix = match[2];
        const start = performance.now();
        const dur = 760;
        function step(now) {
          const t = Math.min(1, (now - start) / dur);
          const eased = 1 - Math.pow(1 - t, 3);
          el.textContent = `${Math.round(end * eased)}${suffix}`;
          if (t < 1) {
            window.requestAnimationFrame(step);
          } else {
            el.textContent = orig;
          }
        }
        window.requestAnimationFrame(step);
      });
    },
    { threshold: 0.35 }
  );
  items.forEach((el) => observer.observe(el));
}

function initDocsFilterAndSpy() {
  const input = document.querySelector("[data-docs-filter]");
  const tocLinks = Array.from(document.querySelectorAll(".docs-toc a[href^='#']"));
  const sections = Array.from(document.querySelectorAll(".docs-section[id]"));

  if (input && sections.length) {
    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      sections.forEach((sec) => {
        const match = !q || sec.textContent.toLowerCase().includes(q);
        sec.hidden = !match;
        const link = tocLinks.find((a) => a.getAttribute("href") === `#${sec.id}`);
        if (link && link.parentElement) link.parentElement.hidden = !match;
      });
    });
  }

  if (tocLinks.length && sections.length && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const id = entry.target.id;
          tocLinks.forEach((a) => {
            a.classList.toggle("is-active", a.getAttribute("href") === `#${id}`);
          });
        });
      },
      { rootMargin: "-20% 0px -65% 0px" }
    );
    sections.forEach((sec) => observer.observe(sec));
  }
}

function initScrollSprint() {
  const header = document.querySelector(".site-header");
  if (!header) return;

  const track = document.createElement("div");
  track.className = "scroll-sprint-track";
  track.setAttribute("aria-hidden", "true");
  track.innerHTML = `<div class="scroll-sprint-fill"><span class="scroll-sprint-spark"></span></div>`;
  header.appendChild(track);

  let tick = false;
  function update() {
    tick = false;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const pct = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
    track.style.setProperty("--scroll-pct", pct.toFixed(4));
    track.classList.toggle("is-scrolling", window.scrollY > 40);
  }

  window.addEventListener(
    "scroll",
    () => {
      if (!tick) {
        tick = true;
        window.requestAnimationFrame(update);
      }
    },
    { passive: true }
  );
  update();
}

const CHEETAH_MODES = {
  cruise: { label: "1x Single", rate: "12 MB/s", conns: "1 split", mood: "Single stream baseline" },
  pounce: { label: "8x Balanced", rate: "64 MB/s", conns: "8 splits", mood: "Balanced parallel segments" },
  cheetah: { label: "32x Max Split", rate: "186 MB/s", conns: "32 splits", mood: "Max parallel split (aria2c)" },
};

function spawnPawBurst(x, y, count = 4) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (let i = 0; i < count; i++) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("paw-burst");
    svg.innerHTML =
      '<ellipse cx="12" cy="15.5" rx="4.6" ry="3.8"/><circle cx="6.8" cy="10.2" r="2"/><circle cx="10.3" cy="7.5" r="2"/><circle cx="14.2" cy="7.5" r="2"/><circle cx="17.5" cy="10.2" r="2"/>';
    const dx = (Math.random() - 0.5) * 90;
    const dy = -26 - Math.random() * 44;
    const rot = (Math.random() - 0.5) * 55;
    svg.style.left = `${x}px`;
    svg.style.top = `${y}px`;
    svg.style.setProperty("--paw-dx", `${dx.toFixed(1)}px`);
    svg.style.setProperty("--paw-dy", `${dy.toFixed(1)}px`);
    svg.style.setProperty("--paw-rot", `${rot.toFixed(1)}deg`);
    document.body.appendChild(svg);
    window.setTimeout(() => svg.remove(), 820);
  }
}

function initCheetahTrack() {
  const card = document.querySelector("[data-cheetah-card]");
  if (card) {
    const buttons = Array.from(card.querySelectorAll("[data-speed-btn]"));
    const rateEl = card.querySelector("[data-cheetah-rate]");
    const moodEl = card.querySelector("[data-cheetah-mood]");

    function setSpeed(mode, event) {
      const spec = CHEETAH_MODES[mode];
      if (!spec) return;
      card.dataset.speed = mode;
      buttons.forEach((btn) => {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-speed-btn") === mode));
      });
      if (rateEl) rateEl.textContent = `${spec.rate} · ${spec.conns}`;
      if (moodEl) moodEl.textContent = spec.mood;

      // Restart CSS sprint animation cleanly so gear shifts feel immediate
      const runner = card.querySelector(".cheetah-runner");
      const progress = card.querySelector(".lane-progress");
      [runner, progress].forEach((el) => {
        if (!el) return;
        el.style.animation = "none";
        void el.offsetWidth;
        el.style.animation = "";
      });

      if (event && typeof event.clientX === "number" && event.clientX > 0) {
        spawnPawBurst(event.clientX, event.clientY, mode === "cheetah" ? 6 : 3);
      }
    }

    buttons.forEach((btn) => {
      btn.addEventListener("click", (event) => {
        setSpeed(btn.getAttribute("data-speed-btn"), event);
      });
    });
  }

  // Playful paw-print burst on primary CTA clicks
  document.querySelectorAll(".btn--primary").forEach((btn) => {
    btn.addEventListener("click", (event) => {
      if (event.clientX > 0 && event.clientY > 0) {
        spawnPawBurst(event.clientX, event.clientY, 5);
      }
    });
  });
}

document.addEventListener("DOMContentLoaded", () => {
  initTheme();
  initMobileMenu();
  initTabs();
  initCopyButtons();
  initReveal();
  initDocsFilterAndSpy();
  initScrollSprint();
  initCheetahTrack();
  init3DTilt();
  initMagneticButtons();
  initScrollParallax();
  initStatCounters();
});
