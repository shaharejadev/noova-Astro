// Post-build CSS obfuscation: replaces class names and custom property names in dist/ with
// short salted hashes and minifies the CSS. JavaScript is never touched.
//
// - Salt: env OBF_SALT (required, never printed or committed).
// - Names that JavaScript reads as strings (classList, querySelector, setProperty, ...) are kept.
// - Class attribute selectors ([class*=btn-] and friends) are rewritten to :is() lists of the
//   hashed classes, and checked against every class attribute in the built HTML.
// - The old-to-new map is written to .obfuscation/map.json (git-ignored, outside dist/).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { transform } from 'lightningcss';

const root = process.cwd();
const dist = path.join(root, 'dist');
const mapDir = path.join(root, '.obfuscation');

const fail = (message) => {
  console.error(`obfuscate-css: ${message}`);
  process.exit(1);
};

const salt = process.env.OBF_SALT;
if (!salt) fail('OBF_SALT is not set. Set it (any non-empty secret string) before building.');
if (!fs.existsSync(dist)) fail('dist/ not found. Run `astro build` first.');

// ---------------------------------------------------------------- files
const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
const files = walk(dist);
const byExt = (ext) => files.filter((f) => f.endsWith(ext));
const cssFiles = byExt('.css');
const htmlFiles = byExt('.html');
const jsFiles = byExt('.js');

const STYLE_BLOCK = /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi;
const SCRIPT_BLOCK = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const CLASS_ATTR = /(\sclass=)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const STYLE_ATTR = /(\sstyle=)(?:"([^"]*)"|'([^']*)')/gi;

const cssSources = [];
for (const f of cssFiles) cssSources.push({ name: f, code: fs.readFileSync(f, 'utf8') });
const htmlSources = htmlFiles.map((f) => ({ name: f, code: fs.readFileSync(f, 'utf8') }));
for (const h of htmlSources) {
  for (const m of h.code.matchAll(STYLE_BLOCK)) cssSources.push({ name: `${h.name} <style>`, code: m[2] });
}

// ---------------------------------------------------------------- collect names
const subSelectors = (component) => {
  const lists = [];
  if (Array.isArray(component.selectors)) lists.push(...component.selectors);
  if (Array.isArray(component.selector)) lists.push(component.selector);
  return lists;
};

const classesInCss = new Set();
const dashedInCss = new Set();
const collectSelector = (selector) => {
  for (const c of selector) {
    if (c.type === 'class') classesInCss.add(c.name);
    for (const inner of subSelectors(c)) collectSelector(inner);
  }
};
// @supports conditions carry raw strings, e.g. anchor(--menu-button bottom). The visitor API does not
// expose them, so they are handled as text (conditions never contain "{").
const SUPPORTS_PRELUDE = /@supports[^{]*\{/g;
const DASHED = /--[A-Za-z0-9_-]+/g;
for (const { code } of cssSources) {
  for (const prelude of code.matchAll(SUPPORTS_PRELUDE)) {
    for (const name of prelude[0].matchAll(DASHED)) dashedInCss.add(name[0]);
  }
}
for (const { name, code } of cssSources) {
  try {
    transform({
      filename: name,
      code: Buffer.from(code),
      visitor: {
        Selector(selector) {
          collectSelector(selector);
        },
        DashedIdent(ident) {
          dashedInCss.add(ident);
        },
      },
    });
  } catch (error) {
    fail(`cannot parse ${name}: ${error.message}`);
  }
}

const classAttrValues = (code) => {
  const out = [];
  for (const m of code.matchAll(CLASS_ATTR)) out.push(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
};
const classAttrStrings = new Set(); // distinct original class attribute values in HTML
const classesInHtml = new Set();
for (const { code } of htmlSources) {
  for (const value of classAttrValues(code)) {
    classAttrStrings.add(value);
    for (const token of value.split(/\s+/).filter(Boolean)) classesInHtml.add(token);
  }
}

// Names that JavaScript reads as strings stay as they are (JS is never modified).
const stringLiterals = (code) => {
  const out = [];
  for (const m of code.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) {
    out.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return out;
};
const jsStrings = [];
for (const f of jsFiles) jsStrings.push(...stringLiterals(fs.readFileSync(f, 'utf8')));
for (const h of htmlSources) {
  for (const m of h.code.matchAll(SCRIPT_BLOCK)) {
    if (/\bsrc=/.test(m[1])) continue;
    if (/type=["']?(application\/ld\+json|speculationrules|importmap)/i.test(m[1])) continue;
    jsStrings.push(...stringLiterals(m[2]));
  }
}
const jsTokens = new Set();
for (const s of jsStrings) {
  for (const token of s.split(/[\s.#,>+~[\]()="'*^$|]+/).filter(Boolean)) jsTokens.add(token);
}

const allClasses = new Set([...classesInCss, ...classesInHtml]);
const protectedClasses = new Set([...allClasses].filter((c) => jsTokens.has(c)));
const protectedVars = new Set([...dashedInCss].filter((v) => jsTokens.has(v)));

// ---------------------------------------------------------------- hashing
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const ALPHABET = `${LETTERS}0123456789`;
const makeHash = (kind, name, length) => {
  const digest = crypto.createHash('sha256').update(`${salt}\0${kind}\0${name}`).digest();
  let out = LETTERS[digest[0] % LETTERS.length];
  for (let i = 1; i < length; i++) out += ALPHABET[digest[i] % ALPHABET.length];
  return out;
};
const buildMap = (kind, names, protectedNames, prefix) => {
  const taken = new Set([...protectedNames].map((n) => n.slice(prefix.length)));
  const map = new Map();
  for (const name of [...names].filter((n) => !protectedNames.has(n)).sort()) {
    let length = 5;
    let hash = makeHash(kind, name, length);
    while (taken.has(hash)) hash = makeHash(kind, name, ++length);
    taken.add(hash);
    map.set(name, prefix + hash);
  }
  return map;
};
const classMap = buildMap('class', allClasses, protectedClasses, '');
const varMap = buildMap('var', dashedInCss, protectedVars, '--');
const mapClass = (name) => classMap.get(name) ?? name;
const mapVar = (name) => varMap.get(name) ?? name;

// ---------------------------------------------------------------- class attribute selectors
// Returns a predicate over a single class name for [class^=], [class*=], [class$=], [class~=].
const attributePredicate = ({ operator, value }) => {
  if (/^\s*$/.test(value)) fail(`unsupported empty class attribute selector value`);
  const lead = /^\s/.test(value);
  const trail = /\s$/.test(value);
  const v = value.trim();
  switch (operator) {
    case 'prefix':
      return { test: (c) => c.startsWith(value), match: (attr) => attr.startsWith(value) };
    case 'suffix':
      return { test: (c) => c.endsWith(value), match: (attr) => attr.endsWith(value) };
    case 'includes':
      return { test: (c) => c === value, match: (attr) => attr.split(/\s+/).includes(value) };
    case 'substring': {
      const test = lead && trail ? (c) => c === v : lead ? (c) => c.startsWith(v) : trail ? (c) => c.endsWith(v) : (c) => c.includes(v);
      return { test, match: (attr) => attr.includes(value) };
    }
    default:
      return fail(`unsupported class attribute selector operator: ${operator}`);
  }
};

// Each group is a list of alternatives (a comma list) that are class attribute selectors. The
// framework writes "starts with" as [class^=x],[class*=" x"] and "ends with" as
// [class$=x],[class*="x "], so equivalence is checked per group, not per selector.
const attributeGroups = [];
const isClassAttribute = (c) => c.type === 'attribute' && c.name === 'class' && c.operation;
const expandAttribute = (component) => {
  const predicate = attributePredicate(component.operation);
  const matches = new Set([...allClasses].filter((c) => predicate.test(c)));
  const replacement = {
    type: 'pseudo-class',
    kind: 'is',
    selectors: [...matches].sort().map((c) => [{ type: 'class', name: mapClass(c) }]),
  };
  return { predicate, matches, replacement };
};

const rewriteList = (list) => {
  const group = [];
  const out = list.map((selector) => {
    if (selector.length === 1 && isClassAttribute(selector[0])) {
      const { predicate, matches, replacement } = expandAttribute(selector[0]);
      group.push({ predicate, matches });
      return [replacement];
    }
    return rewriteSelector(selector);
  });
  if (group.length) attributeGroups.push(group);
  return out;
};

function rewriteSelector(selector) {
  return selector.map((component) => {
    if (component.type === 'class') return { ...component, name: mapClass(component.name) };
    if (isClassAttribute(component)) {
      const { predicate, matches, replacement } = expandAttribute(component);
      attributeGroups.push([{ predicate, matches }]);
      return replacement;
    }
    const next = { ...component };
    if (Array.isArray(component.selectors)) next.selectors = rewriteList(component.selectors);
    if (Array.isArray(component.selector)) next.selector = rewriteSelector(component.selector);
    return next;
  });
}

// ---------------------------------------------------------------- transform CSS
const obfuscateCss = (name, code) => {
  const result = transform({
    filename: name,
    code: Buffer.from(code),
    minify: true,
    visitor: {
      Selector: rewriteSelector,
      DashedIdent: mapVar,
    },
  });
  return result.code.toString().replace(SUPPORTS_PRELUDE, (prelude) => prelude.replace(DASHED, mapVar));
};

// ---------------------------------------------------------------- transform HTML
const obfuscateClassValue = (value) =>
  value
    .split(/\s+/)
    .filter(Boolean)
    .map(mapClass)
    .join(' ');
const obfuscateStyleValue = (value) => value.replace(/--[A-Za-z0-9_-]+/g, (name) => mapVar(name));
const obfuscateHtml = (name, code) => {
  let out = code.replace(STYLE_BLOCK, (_, open, css, close) => `${open}${obfuscateCss(`${name} <style>`, css)}${close}`);
  out = out.replace(CLASS_ATTR, (_, head, dq, sq, bare) => {
    const value = obfuscateClassValue(dq ?? sq ?? bare ?? '');
    return `${head}"${value}"`;
  });
  out = out.replace(STYLE_ATTR, (_, head, dq, sq) => `${head}"${obfuscateStyleValue(dq ?? sq ?? '')}"`);
  return out;
};

// ---------------------------------------------------------------- verify attribute-selector rewrite
// Every class attribute in the built HTML must match the rewritten :is() list exactly when the
// original attribute selector matched it.
const verifyAttributeGroups = () => {
  for (const group of attributeGroups) {
    for (const attr of classAttrStrings) {
      const classes = attr.split(/\s+/).filter(Boolean);
      const original = group.some(({ predicate }) => predicate.match(attr));
      const rewritten = group.some(({ matches }) => classes.some((c) => matches.has(c)));
      if (original !== rewritten) {
        fail(`class attribute selector would change behavior for class="${attr}"`);
      }
    }
  }
};

// ---------------------------------------------------------------- write
const cssOut = cssFiles.map((f) => [f, obfuscateCss(f, fs.readFileSync(f, 'utf8'))]);
const htmlOut = htmlSources.map((h) => [h.name, obfuscateHtml(h.name, h.code)]);
verifyAttributeGroups();
for (const [f, out] of [...cssOut, ...htmlOut]) fs.writeFileSync(f, out);

// ---------------------------------------------------------------- audit the output
const keptClasses = new Set([...protectedClasses]);
const hashedClasses = new Set(classMap.values());
const hashedVars = new Set(varMap.values());
const keptVars = new Set([...protectedVars]);
const audit = [];
for (const f of cssFiles) {
  transform({
    filename: f,
    code: fs.readFileSync(f),
    visitor: {
      Selector(selector) {
        const walkSel = (s) => {
          for (const c of s) {
            if (c.type === 'class' && !hashedClasses.has(c.name) && !keptClasses.has(c.name)) audit.push(`class .${c.name} in ${f}`);
            for (const inner of subSelectors(c)) walkSel(inner);
          }
        };
        walkSel(selector);
      },
      DashedIdent(ident) {
        if (!hashedVars.has(ident) && !keptVars.has(ident)) audit.push(`custom property ${ident} in ${f}`);
      },
    },
  });
}
for (const f of htmlFiles) {
  for (const value of classAttrValues(fs.readFileSync(f, 'utf8'))) {
    for (const token of value.split(/\s+/).filter(Boolean)) {
      if (!hashedClasses.has(token) && !keptClasses.has(token)) audit.push(`class "${token}" in ${f}`);
    }
  }
}
if (audit.length) fail(`readable names left in output:\n  ${[...new Set(audit)].join('\n  ')}`);

fs.mkdirSync(mapDir, { recursive: true });
fs.writeFileSync(
  path.join(mapDir, 'map.json'),
  JSON.stringify(
    {
      classes: Object.fromEntries(classMap),
      properties: Object.fromEntries(varMap),
      keptByJavaScript: { classes: [...protectedClasses].sort(), properties: [...protectedVars].sort() },
    },
    null,
    2,
  ),
  { mode: 0o600 },
);

console.log(
  `obfuscate-css: ${classMap.size} classes and ${varMap.size} custom properties hashed; ` +
    `${protectedClasses.size} classes and ${protectedVars.size} properties kept (read by JavaScript): ` +
    `${[...protectedClasses, ...protectedVars].sort().join(', ') || 'none'}`,
);
