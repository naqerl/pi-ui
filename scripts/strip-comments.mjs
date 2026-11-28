#!/usr/bin/env node
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join, extname, relative } from "node:path";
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
  const out = ts.createPrinter({ removeComments: true }).printFile(source);
  return { text, out };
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
function commentLines(text) {
  return text.split("\n").filter((line) => /^\s*(\/\/|\/\*)/.test(line)).length;
}
let changed = 0;
let remaining = 0;
let scanned = 0;
for (const file of walk(ROOT)) {
  const ext = extname(file);
  const isScript = TS_EXT.has(ext);
  if (!isScript && ext !== ".css") continue;
  scanned++;
  const original = readFileSync(file, "utf8");
  if (commentLines(original) === 0) continue;
  const next = isScript ? stripScript(file).out : stripCss(original);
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
