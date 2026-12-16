import { parse, stringify } from 'yaml';

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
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

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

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

function schemaMap(spec) {
  return spec?.components?.schemas || spec?.definitions || {};
}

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
  const baseIsEmpty = !base;
  const basePaths = base?.paths || {};
  const headPaths = head?.paths || {};
  const operations = [];

  const paths = [...new Set([...Object.keys(headPaths), ...Object.keys(basePaths)])];
  for (const path of paths) {
    const baseItem = basePaths[path];
    const headItem = headPaths[path];
    const baseMethods = new Set(HTTP_METHODS.filter((m) => baseItem?.[m]));
    const headMethods = new Set(HTTP_METHODS.filter((m) => headItem?.[m]));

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

  // A brand-new file has no base spec: everything is "added".
  if (baseIsEmpty) {
    // basePaths/baseSchemas are empty so the logic above already marks
    // everything in head as added.
  }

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

function decodePointerPart(part) {
  return part.replace(/~1/g, '/').replace(/~0/g, '~');
}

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

  const selectedMethods = new Map();
  for (const entry of diff.operations) {
    if (entry.kind === 'removed') continue;
    if (!selectedMethods.has(entry.path)) selectedMethods.set(entry.path, new Set());
    selectedMethods.get(entry.path).add(entry.method);
  }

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

  const selected = new Map(); // section -> Map(name -> cloned item)
  const queue = [];
  const sectionOf = (name) => {
    if (!selected.has(name)) selected.set(name, new Map());
    return selected.get(name);
  };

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

export function specToText(spec) {
  return stringify(spec, { lineWidth: 0 });
}
