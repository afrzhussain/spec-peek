// The only file that knows which renderer is used. Swap it here.
// Check the export names against the version you install: the Kong spec
// renderer has shipped as @kong/spec-renderer-dev and @kong/spec-renderer.
import { registerKongSpecRenderer } from '@kong/spec-renderer/web-component';

let registered = false;

export function renderSpec(container, specText) {
  if (!registered) {
    registerKongSpecRenderer();
    registered = true;
  }
  const el = document.createElement('kong-spec-renderer');
  el.setAttribute('spec', specText);
  container.replaceChildren(el);
  return el;
}
