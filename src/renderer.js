// The only file that knows which renderer is used. Swap it here.
// Check the export names against the version you install: the Kong spec
// renderer has shipped as @kong/spec-renderer-dev and @kong/spec-renderer.
import { registerKongSpecRenderer } from '@kong/spec-renderer/web-component';

let registered = false;
let watchingTopbar = false;

// Expose the sticky viewer bar's height as a CSS variable so the renderer's
// own sticky narrow-screen header can sit directly below it instead of
// covering our header when the page scrolls. The bar can wrap on narrow
// widths, so track its size with ResizeObserver.
function syncTopbarHeight() {
  const bar = document.querySelector('.bar');
  if (!bar) return;
  const apply = () => {
    const height = bar.getBoundingClientRect().height;
    document.documentElement.style.setProperty('--specpeek-topbar-height', `${height}px`);
  };
  apply();
  if (watchingTopbar) return;
  watchingTopbar = true;
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(apply).observe(bar);
  }
  window.addEventListener('resize', apply);
}

// The renderer's narrow-screen header is sticky at top: 0 inside its shadow
// DOM. Inject a rule to offset it below our sticky header bar (the renderer
// has no prop/CSS hook for this).
function offsetRendererHeader(el) {
  let attempts = 0;
  const inject = () => {
    if (!el.isConnected) return;
    const root = el.shadowRoot;
    if (!root) {
      if (attempts++ < 100) setTimeout(inject, 20);
      return;
    }
    if (root.querySelector('style[data-specpeek-layout]')) return;
    const style = document.createElement('style');
    style.setAttribute('data-specpeek-layout', '');
    style.textContent = `
      .spec-renderer-small-screen-header {
        top: var(--specpeek-topbar-height, 0px) !important;
      }
    `;
    root.appendChild(style);
  };
  inject();
}

// Mounts a fresh <kong-spec-renderer> in `container` and returns it.
// replaceChildren() removes any previous renderer instance, freeing its shadow
// DOM and parsed document (the viewer keeps only one rendered view alive).
// Optional `attrs` are applied before mounting (e.g. navigation-type="hash").
export function renderSpec(container, specText, attrs = {}) {
  // The custom element only needs to be registered once per page.
  if (!registered) {
    registerKongSpecRenderer();
    registered = true;
  }
  syncTopbarHeight();
  const el = document.createElement('kong-spec-renderer');
  el.setAttribute('spec', specText);
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) el.setAttribute(name, String(value));
  }
  container.replaceChildren(el);
  offsetRendererHeader(el);
  return el;
}
