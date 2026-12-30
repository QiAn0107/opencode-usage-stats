"use strict";

// 对照 contract.json（Desktop 2.7.0 / contract 1.23）校验 mock 宿主收到的每个 ui 节点：
// props 名、枚举值、颜色 token、canvas shapes、rich segments、tooltip children 数量。

const spec = require("./contract-2.7.0.json");

const enums = new Map();
for (const e of spec.enums) {
  const vals = new Set((e.values || []).map(function (v) { return typeof v === "string" ? v : v.value; }));
  enums.set(e.name, vals);
}
const types = new Map(spec.types.map(function (t) { return [t.name, t]; }));
const tokens = new Set(spec.tokens.map(function (t) { return t.name; }));

const NODE_PROPS = {
  box: "UiBoxProps",
  row: "UiBoxProps",
  col: "UiBoxProps",
  frame: "UiFrameProps",
  spacer: "UiSpacerProps",
  divider: "UiDividerProps",
  text: "UiTextProps",
  rich: "UiTextProps",
  icon: "UiIconProps",
  canvas: "UiCanvasProps",
  button: "UiButtonProps",
  loader: "UiLoaderProps",
  tooltip: "UiTooltipProps",
  badge: "UiBadgeProps",
  segmented: "UiSegmentedProps",
};

const problems = [];
const warnings = new Set();

function fail(msg) {
  problems.push(msg);
}

function fieldsOf(typeName, out, depth) {
  out = out || {};
  if ((depth || 0) > 8) return out;
  const t = types.get(typeName);
  if (!t) return out;
  for (const ext of t.extends || []) fieldsOf(ext, out, (depth || 0) + 1);
  for (const f of t.fields || []) out[f.name] = f.type;
  return out;
}

function isHexLike(v) {
  return typeof v === "string" && /^#[0-9a-fA-F]{3,8}$/.test(v);
}
function isColorValue(v) {
  if (v && typeof v === "object" && typeof v.hex === "string" && isHexLike(v.hex)) return true;
  if (typeof v === "string") return tokens.has(v) || isHexLike(v);
  return false;
}
function isUiSize(v) {
  return typeof v === "number" || v === "full" || (typeof v === "string" && /^\d+(\.\d+)?%$/.test(v));
}

function splitTop(txt, sep) {
  const parts = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (let i = 0; i < txt.length; i++) {
    const ch = txt[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    if (ch === ")" || ch === "}" || ch === "]") depth--;
    if (ch === sep && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur.trim());
  return parts;
}

function stripParens(t) {
  let s = t.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let balanced = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") depth--;
      if (depth === 0 && i < s.length - 1) { balanced = false; break; }
    }
    if (!balanced) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function checkSingle(rawType, value, where) {
  let t = stripParens(rawType);
  if (t.endsWith("?")) t = t.slice(0, -1).trim();
  if (t === "nil") return value === null || value === undefined;
  if (t === "unknown" || t === "any" || t === "UiNode" || t === "ImageId" || t === "buffer") return true;
  if (t === "number" || t === "integer") return typeof value === "number" && isFinite(value);
  if (t === "boolean") return typeof value === "boolean";
  if (t === "string") return typeof value === "string";
  if (t === "IconName") return typeof value === "string";
  if (t === "UiHandler" || t.includes("->")) return typeof value === "function";
  if (t === "Color" || t === "HexColor" || t === "SemanticToken") return isColorValue(value);
  if (t === "UiSize") return isUiSize(value);
  if (t === "UiPoint") {
    if (!value || typeof value !== "object") return false;
    return (value.x === undefined || typeof value.x === "number") && (value.y === undefined || typeof value.y === "number");
  }
  if (enums.has(t)) return enums.get(t).has(value);
  if (t.startsWith('"') && t.endsWith('"')) return value === t.slice(1, -1);
  if (/^#[0-9a-fA-F]{3,8}$/.test(t)) return value === t;
  if (t.startsWith("{") && t.endsWith("}")) {
    const inner = t.slice(1, -1).trim();
    if (!Array.isArray(value)) return false;
    if (inner === "number") return value.every(function (n) { return typeof n === "number"; });
    if (inner === "Color") return value.every(isColorValue);
    if (inner.startsWith("{")) return value.every(function (n) { return Array.isArray(n); });
    return true;
  }
  const rec = types.get(t);
  if (rec) {
    if (rec.kind === "record") {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const fields = fieldsOf(t);
      for (const k of Object.keys(value)) {
        if (value[k] === undefined) continue;
        if (!(k in fields)) { fail(where + ": unknown field '" + k + "' on " + t); continue; }
        const sub = splitTop(fields[k], "|");
        if (!sub.some(function (st) { return checkSingle(st, value[k], where + "." + k); })) {
          fail(where + "." + k + ": bad value " + JSON.stringify(value[k]) + " for " + fields[k]);
        }
      }
      return true;
    }
    if (rec.kind === "alias") return checkSingle(rec.type, value, where);
    if (rec.kind === "opaque") return true;
    if (rec.kind === "tokens") return isColorValue(value);
    return true;
  }
  // 未知类型（可能是带字面量的 union 结构），宽容处理
  return true;
}

function checkValue(fieldType, value, where) {
  if (value === undefined) {
    warnings.add(where);
    return;
  }
  const branches = splitTop(fieldType, "|");
  for (const b of branches) {
    if (checkSingle(b, value, where)) return;
  }
  fail(where + ": bad value " + JSON.stringify(value) + " for type " + fieldType);
}

function checkProps(nodeName, props) {
  if (!props) return;
  const typeName = NODE_PROPS[nodeName];
  let fields = null;
  if (typeName) fields = fieldsOf(typeName);
  else if (nodeName === "iconButton") fields = fieldsOf("UiIconButtonProps");
  else fields = fieldsOf("UiLayoutProps");
  for (const key of Object.keys(props)) {
    const value = props[key];
    if (key === "children") continue;
    if (!(key in fields)) {
      fail(nodeName + ": unknown prop '" + key + "'");
      continue;
    }
    if (key === "aspect" && value !== undefined && !(typeof value === "number" && value > 0)) {
      fail(nodeName + ".aspect must be a positive number, got " + value);
      continue;
    }
    checkValue(fields[key], value, nodeName + "." + key);
  }
}

function checkCanvas(props) {
  if (!Array.isArray(props.viewBox)) fail("canvas.viewBox must be an array");
  else if (!props.viewBox.every(function (n) { return typeof n === "number"; })) fail("canvas.viewBox must be numbers");
  if (props.shapes === undefined) return;
  if (!Array.isArray(props.shapes)) { fail("canvas.shapes must be an array"); return; }
  const kinds = ["line", "polyline", "polygon", "rect", "circle", "arc", "path"];
  const allowed = new Set([
    "kind", "from", "to", "points", "closed", "rect", "radius", "center", "startAngle", "endAngle",
    "d", "fill", "fillRule", "gradient", "color", "width", "stroke", "strokeWidth", "cap", "join",
    "miterLimit", "dash", "dashOffset",
  ]);
  props.shapes.forEach(function (op, i) {
    const w = "shapes[" + i + "]";
    if (!op || typeof op !== "object") { fail(w + " not an object"); return; }
    if (!kinds.includes(op.kind)) fail(w + ".kind invalid: " + JSON.stringify(op.kind));
    for (const k of Object.keys(op)) {
      if (!allowed.has(k)) fail(w + ": unknown op key '" + k + "'");
    }
    for (const k of ["from", "to", "center"]) {
      if (k in op && !(Array.isArray(op[k]) && op[k].length === 2 && op[k].every(function (n) { return typeof n === "number"; }))) {
        fail(w + "." + k + " must be [number, number]");
      }
    }
    for (const k of ["fill", "color", "stroke"]) {
      if (k in op && op[k] !== undefined && !isColorValue(op[k])) fail(w + "." + k + " invalid color " + JSON.stringify(op[k]));
    }
    for (const k of ["width", "strokeWidth", "miterLimit", "startAngle", "endAngle", "dashOffset"]) {
      if (k in op && op[k] !== undefined && typeof op[k] !== "number") fail(w + "." + k + " must be number");
    }
    if ("d" in op && typeof op.d !== "string") fail(w + ".d must be string");
    if ("dash" in op && !(Array.isArray(op.dash) && op.dash.every(function (n) { return typeof n === "number"; }))) fail(w + ".dash must be number[]");
    if ("cap" in op && !["butt", "round", "square"].includes(op.cap)) fail(w + ".cap invalid: " + op.cap);
    if ("join" in op && !["miter", "round", "bevel"].includes(op.join)) fail(w + ".join invalid: " + op.join);
    if ("fillRule" in op && !["nonzero", "evenodd"].includes(op.fillRule)) fail(w + ".fillRule invalid: " + op.fillRule);
    if ("radius" in op && op.radius !== undefined) {
      const ok = typeof op.radius === "number" || (Array.isArray(op.radius) && op.radius.every(function (n) { return typeof n === "number"; }));
      if (!ok) fail(w + ".radius invalid");
    }
  });
}

const RICH_ALLOWED = new Set(["text", "color", "bold", "weight", "italic", "mono", "size", "underline", "strike", "href"]);
function checkRich(items) {
  if (!Array.isArray(items)) { fail("rich: items must be an array"); return; }
  items.forEach(function (it, i) {
    if (it === null || it === undefined || it === false) return;
    if (typeof it === "string" || typeof it === "number") return;
    const w = "rich[" + i + "]";
    for (const k of Object.keys(it)) {
      if (!RICH_ALLOWED.has(k)) fail(w + ": unknown segment key '" + k + "'");
    }
    if ("text" in it && typeof it.text !== "string" && typeof it.text !== "number") fail(w + ".text invalid");
    if ("color" in it && it.color !== undefined && !isColorValue(it.color)) fail(w + ".color invalid " + JSON.stringify(it.color));
    if ("weight" in it && !enums.get("FontWeight").has(it.weight)) fail(w + ".weight invalid " + it.weight);
    if ("size" in it && typeof it.size !== "number") fail(w + ".size invalid");
  });
}

function checkNode(t, props, children) {
  if (!props) return;
  checkProps(t, props);
  if (t === "canvas") checkCanvas(props);
  if (t === "rich") checkRich(children);
  if (t === "tooltip") {
    if (!Array.isArray(children) || children.length !== 2) {
      fail("tooltip must have exactly 2 children (trigger, content), got " + (Array.isArray(children) ? children.length : typeof children));
    }
  }
  if (t === "text") {
    const c = props && props.__content;
    void c;
  }
}

module.exports = {
  checkNode: checkNode,
  checkRich: checkRich,
  problems: problems,
  warnings: warnings,
  report: function () {
    return { problems: problems.slice(), warnings: Array.from(warnings).slice(0, 60), warningCount: warnings.size };
  },
};
