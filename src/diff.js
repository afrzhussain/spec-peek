// Spec diffing + filtering for the viewer.
// Compares the PR's base and head specs semantically (operations and schemas,
// ignoring YAML key order/formatting) and builds a filtered spec containing
// only added/updated items plus everything they reference via $ref.
import { parse, stringify } from 'yaml';

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
// Non-path top-level fields copied into the filtered spec. `paths` and
// `components`/`definitions` are rebuilt separately from the diff.
const TOP_LEVEL_KEYS = [
  'openapi',
  'swagger',
  'info',
  'host',
  'basePath',
  'schemes',
  'servers',
  'tags',
  'security',
  'externalDocs',
];

// Deep copy via JSON so YAML-parsed values can be safely mutated/filtered
// without touching the parsed head spec.
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// Stable serialization with sorted object keys, so two structurally equal
// values compare equal regardless of YAML key order.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const same = (a, b) => canonical(a) === canonical(b);

// JSON.parse is faster for .json specs; anything else (or invalid JSON) goes
// through the YAML parser, which handles both YAML and JSON.
export function parseSpec(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // fall through to the YAML parser
    }
  }
  return parse(text);
}

// OAS3 stores schemas under components.schemas; Swagger 2 under definitions.
function schemaMap(spec) {
  return spec?.components?.schemas || spec?.definitions || {};
}

// `key` uniquely identifies an operation for the viewer's pending/decoration maps.
function operationEntry(kind, method, path, op) {
  return {
    kind,
    type: 'operation',
    method,
    path,
    summary: op?.summary || '',
    operationId: op?.operationId || '',
    title: op?.summary || op?.operationId || path,
    key: `op:${method}:${path}`,
  };
}

/**
 * Semantic diff of two parsed specs. Compares operations (path + HTTP method)
 * and component schemas; returns added / updated / removed entries.
 */
export function diffSpecs(base, head) {
  const basePaths = base?.paths || {};
  const headPaths = head?.paths || {};
  const operations = [];

  const paths = [...new Set([...Object.keys(headPaths), ...Object.keys(basePaths)])];
  for (const path of paths) {
    const baseItem = basePaths[path];
    const headItem = headPaths[path];
    const baseMethods = new Set(HTTP_METHODS.filter((m) => baseItem?.[m]));
    const headMethods = new Set(HTTP_METHODS.filter((m) => headItem?.[m]));

    // Path-level fields (parameters, summary, description, servers) live next
    // to the method keys. If any changed, every method on this path is marked
    // updated, not just methods whose own definition changed.
    let sharedChanged = false;
    if (baseItem && headItem) {
      const strip = (item) => {
        const copy = { ...item };
        for (const m of HTTP_METHODS) delete copy[m];
        return copy;
      };
      sharedChanged = !same(strip(baseItem), strip(headItem));
    }

    const methods = HTTP_METHODS.filter((m) => baseMethods.has(m) || headMethods.has(m));
    for (const method of methods) {
      if (!baseMethods.has(method)) {
        operations.push(operationEntry('added', method, path, headItem[method]));
      } else if (!headMethods.has(method)) {
        operations.push(operationEntry('removed', method, path, baseItem[method]));
      } else if (sharedChanged || !same(baseItem[method], headItem[method])) {
        operations.push(operationEntry('updated', method, path, headItem[method]));
      }
    }
  }

  // Compare schemas by name; any structural change counts as "updated".
  const baseSchemas = schemaMap(base);
  const headSchemas = schemaMap(head);
  const schemas = [];
  const schemaNames = [...new Set([...Object.keys(headSchemas), ...Object.keys(baseSchemas)])];
  for (const name of schemaNames) {
    const inBase = Object.prototype.hasOwnProperty.call(baseSchemas, name);
    const inHead = Object.prototype.hasOwnProperty.call(headSchemas, name);
    let kind = null;
    if (!inBase) kind = 'added';
    else if (!inHead) kind = 'removed';
    else if (!same(baseSchemas[name], headSchemas[name])) kind = 'updated';
    if (kind) {
      schemas.push({
        kind,
        type: 'schema',
        name,
        title: name,
        key: `schema:${name}`,
      });
    }
  }

  // For a brand-new file base is null (baseIsEmpty), so basePaths/baseSchemas
  // are empty and every head item above is already marked "added".

  const counts = {
    added: 0,
    updated: 0,
    removed: 0,
    operations: operations.length,
    schemas: schemas.length,
  };
  for (const item of [...operations, ...schemas]) counts[item.kind] += 1;

  return {
    operations,
    schemas,
    counts,
    hasChanges: operations.length + schemas.length > 0,
  };
}

// JSON Pointer escaping: ~1 = "/", ~0 = "~" (must decode ~1 before ~0).
function decodePointerPart(part) {
  return part.replace(/~1/g, '/').replace(/~0/g, '~');
}

// Look up a component section in either OAS3 or Swagger 2 layout.
function componentSource(spec, section) {
  if (!spec) return {};
  if (spec.components?.[section]) return spec.components[section];
  if (section === 'schemas') return spec.definitions || {};
  if (section === 'securitySchemes') return spec.securityDefinitions || {};
  if (['parameters', 'responses', 'headers'].includes(section)) return spec[section] || {};
  return {};
}

/**
 * Build a smaller spec containing only added/updated operations and schemas
 * (plus any component items they reference, so the renderer can resolve $refs).
 * Removed entries only exist in the base spec and are listed in the summary.
 */
export function buildFilteredSpec(head, diff) {
  if (!head) return null;

  const out = {};
  for (const key of TOP_LEVEL_KEYS) {
    if (head[key] !== undefined) out[key] = clone(head[key]);
  }

  // path -> Set(methods) that should be kept in the filtered spec.
  const selectedMethods = new Map();
  for (const entry of diff.operations) {
    if (entry.kind === 'removed') continue;
    if (!selectedMethods.has(entry.path)) selectedMethods.set(entry.path, new Set());
    selectedMethods.get(entry.path).add(entry.method);
  }

  // Keep only selected methods, but preserve path-level fields (parameters,
  // summary, servers, etc.) the renderer needs.
  out.paths = {};
  for (const [path, item] of Object.entries(head.paths || {})) {
    const methods = selectedMethods.get(path);
    if (!methods || !item) continue;
    const next = {};
    for (const [key, value] of Object.entries(item)) {
      if (!HTTP_METHODS.includes(key)) next[key] = clone(value);
    }
    for (const method of HTTP_METHODS) {
      if (methods.has(method) && item[method]) next[method] = clone(item[method]);
    }
    out.paths[path] = next;
  }

  // Transitive closure of referenced components: `selected` maps
  // section -> Map(name -> cloned item); `queue` holds clones still to scan.
  const selected = new Map();
  const queue = [];
  const sectionOf = (name) => {
    if (!selected.has(name)) selected.set(name, new Map());
    return selected.get(name);
  };

  // Add a component to the filtered spec if it exists in head; ignores
  // missing names and already-included ones (also prevents $ref cycles).
  const includeComponent = (section, rawName) => {
    const name = decodePointerPart(rawName);
    const map = sectionOf(section);
    if (map.has(name)) return;
    const source = componentSource(head, section);
    if (!Object.prototype.hasOwnProperty.call(source, name)) return;
    const value = clone(source[name]);
    map.set(name, value);
    queue.push(value);
  };

  // Walk a value and include every locally referenced component. External or
  // relative-file $refs are intentionally ignored.
  const scan = (value) => {
    if (Array.isArray(value)) {
      for (const v of value) scan(v);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === '$ref' && typeof child === 'string') {
        const oas = child.match(/^#\/components\/([^/]+)\/([^/]+)/);
        if (oas) {
          includeComponent(oas[1], oas[2]);
          continue;
        }
        const v2 = child.match(/^#\/(definitions|parameters|responses|securityDefinitions)\/([^/]+)/);
        if (v2) {
          const section = v2[1] === 'definitions' ? 'schemas' : v2[1] === 'securityDefinitions' ? 'securitySchemes' : v2[1];
          includeComponent(section, v2[2]);
          continue;
        }
      } else if (key === 'security' && Array.isArray(child)) {
        // Security requirements reference schemes by name, not via $ref.
        const schemeSection = head.components?.securitySchemes ? 'securitySchemes' : 'securityDefinitions';
        for (const requirement of child) {
          if (requirement && typeof requirement === 'object') {
            for (const schemeName of Object.keys(requirement)) includeComponent(schemeSection, schemeName);
          }
        }
        scan(child);
      } else {
        scan(child);
      }
    }
  };

  // Seed with changed schemas, then scan the filtered paths and every included
  // component to pull in schemas / parameters / responses referenced by $ref.
  for (const entry of diff.schemas) {
    if (entry.kind === 'removed') continue;
    includeComponent('schemas', entry.name);
  }
  scan(out.paths);
  while (queue.length) scan(queue.shift());

  // Write collected components back in the same layout as the head spec.
  const isSwagger2 = Boolean(head.swagger);
  if (!isSwagger2) {
    const components = {};
    for (const [section, map] of selected) {
      if (!map.size) continue;
      components[section] = Object.fromEntries(map);
    }
    if (Object.keys(components).length) out.components = components;
  } else {
    for (const [section, map] of selected) {
      if (!map.size) continue;
      if (section === 'schemas') out.definitions = Object.fromEntries(map);
      else if (section === 'securitySchemes') out.securityDefinitions = Object.fromEntries(map);
      else out[section] = Object.fromEntries(map);
    }
  }

  return out;
}

// Serialize back to YAML for the renderer. lineWidth: 0 disables line wrapping
// so long $refs/descriptions aren't broken across lines.
export function specToText(spec) {
  return stringify(spec, { lineWidth: 0 });
}
