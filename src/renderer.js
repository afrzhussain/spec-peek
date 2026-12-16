// The only file that knows which renderer is used. Swap it here.
// Check the export names against the version you install: the Kong spec
// renderer has shipped as @kong/spec-renderer-dev and @kong/spec-renderer.
import { registerKongSpecRenderer } from '@kong/spec-renderer/web-component';

let registered = false;

// Mounts a fresh <kong-spec-renderer> in `container` and returns it.
// replaceChildren() removes any previous renderer instance, freeing its shadow
// DOM and parsed document (the viewer keeps only one rendered view alive).
export function renderSpec(container, specText) {
  // The custom element only needs to be registered once per page.
  if (!registered) {
    registerKongSpecRenderer();
    registered = true;
  }
  const el = document.createElement('kong-spec-renderer');
  el.setAttribute('spec', specText);
  container.replaceChildren(el);
  return el;
}
