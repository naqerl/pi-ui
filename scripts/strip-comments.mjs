#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import ts from "typescript";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
const ROOT = arg("root", process.cwd());
const CHECK = argv.includes("--check");
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "data",
  ".e2e",
  "coverage",
  "work",
  ".expo",
]);
const TS_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const HASH_EXT = new Set([".yml", ".yaml", ".sh", ".bash", ".toml", ".grit"]);
const HASH_NAMES = new Set(["Dockerfile", "Containerfile"]);
function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), out);
    } else out.push(join(dir, entry.name));
  }
  return out;
}
function scriptKind(ext) {
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}
function stripScript(file) {
  const text = readFileSync(file, "utf8");
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(extname(file)),
  );
  return ts.createPrinter({ removeComments: true }).printFile(source);
}
function stripCss(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      for (; j < text.length && text[j] !== ch; j++) if (text[j] === "\\") j++;
      out += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    out += ch;
  }
  return out;
}
function stripMarker(text, marker) {
  const out = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith(marker)) continue;
    let quotes = 0;
    let cut = -1;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") quotes++;
      if (quotes % 2 === 0 && line.startsWith(marker, i) && i > 0 && /\s/.test(line[i - 1])) {
        cut = i;
        break;
      }
    }
    out.push(cut === -1 ? line : line.slice(0, cut).trimEnd());
  }
  return out.join("\n");
}
function commentLines(text) {
  return text.split("\n").filter((line) => /^\s*(\/\/|\/\*|#|--)/.test(line)).length;
}
let changed = 0;
let remaining = 0;
let scanned = 0;
for (const file of walk(ROOT)) {
  const ext = extname(file);
  const base = file.slice(file.lastIndexOf("/") + 1);
  const isScript = TS_EXT.has(ext);
  const isHash = HASH_EXT.has(ext) || HASH_NAMES.has(base);
  const isLua = ext === ".lua";
  if (!isScript && ext !== ".css" && !isHash && !isLua) continue;
  scanned++;
  const original = readFileSync(file, "utf8");
  if (commentLines(original) === 0) continue;
  let next;
  if (isScript) next = stripScript(file);
  else if (ext === ".css") next = stripCss(original);
  else next = stripMarker(original, isLua ? "--" : "#");
  if (CHECK) {
    const left = commentLines(next);
    if (left > 0) {
      remaining += left;
      console.log(`${relative(ROOT, file)}: ${left} comment line(s)`);
    }
    continue;
  }
  if (next !== original) {
    writeFileSync(file, next);
    changed++;
  }
}
if (CHECK) {
  console.log(
    remaining === 0 ? "ok: no comment lines" : `fail: ${remaining} comment line(s) remain`,
  );
  process.exit(remaining === 0 ? 0 : 1);
}
console.log(`rewrote ${changed} of ${scanned} code file(s)`);
