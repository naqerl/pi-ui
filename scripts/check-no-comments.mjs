import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const kindle = join(root, "kindle");

function collect(directory, files = []) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      collect(path, files);
    } else if (entry.name.endsWith(".lua")) {
      files.push(path);
    }
  }
  return files;
}

function longBracketEnd(text, start) {
  const match = /^\[(=*)\[/.exec(text.slice(start));
  if (match === null) return -1;
  const close = `]${match[1]}]`;
  const end = text.indexOf(close, start + match[0].length);
  return end === -1 ? text.length : end + close.length;
}

function luaComments(text) {
  const indexes = [];
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (character === "'" || character === '"') {
      const quote = character;
      index += 1;
      while (index < text.length) {
        if (text[index] === "\\") {
          index += 2;
          continue;
        }
        if (text[index] === quote) {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (character === "[") {
      const end = longBracketEnd(text, index);
      if (end !== -1) {
        index = end;
        continue;
      }
    }
    if (character === "-" && text[index + 1] === "-") {
      indexes.push(index);
      const end = longBracketEnd(text, index + 2);
      if (end !== -1) {
        index = end;
        continue;
      }
      const newline = text.indexOf("\n", index);
      index = newline === -1 ? text.length : newline + 1;
      continue;
    }
    index += 1;
  }
  return indexes;
}

function lineNumber(text, index) {
  let line = 1;
  for (let offset = 0; offset < index; offset += 1) {
    if (text[offset] === "\n") line += 1;
  }
  return line;
}

const problems = [];
for (const file of collect(kindle)) {
  const text = readFileSync(file, "utf8");
  for (const index of luaComments(text)) {
    const end = text.indexOf("\n", index);
    const excerpt = text.slice(index, end === -1 ? text.length : end).trim();
    problems.push(`${relative(root, file)}:${lineNumber(text, index)}: ${excerpt}`);
  }
}

if (problems.length > 0) {
  console.error("Comments are not allowed in the Kindle plugin:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}

console.log("No comments found in kindle/.");
