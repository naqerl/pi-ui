import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sharedTools = process.env.ZEROSHOT_TOOLS;
const toolHome =
  process.env.PI_LUA_TOOLS ||
  (sharedTools ? join(sharedTools, "lua-tools") : join(homedir(), ".cache", "pi-ui", "lua-tools"));
const installHint = "node scripts/check-lua.mjs --install";
const archives = {
  luacheckSource: {
    url: "https://luarocks.org/luacheck-1.2.0-1.src.rock",
    sha256: "b1428283951e2a5f5f4011a0f57ce819af394421be631c910aa76c97ebad624f",
  },
  luacheckBinary: {
    url: "https://github.com/lunarmodules/luacheck/releases/download/v1.2.0/luacheck",
    sha256: "d68da17fca0697d9e2fb04201f3884abd259fa558b3a449bccaed47f1390defc",
  },
  selene: {
    url: "https://github.com/Kampfkarren/selene/releases/download/0.28.0/selene-0.28.0-linux.zip",
    sha256: "5d8706751968486d46d120316b108154693052f75af60efb3dbf4d4cf9e4d902",
  },
  luaLs: {
    url: "https://github.com/LuaLS/lua-language-server/releases/download/3.15.0/lua-language-server-3.15.0-linux-x64.tar.gz",
    sha256: "4877b874c52fb7587707898da9026cc3a6c854d9bbab115ef49ac4e6a1b88007",
  },
};

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    ...options,
  });
  if (result.error !== undefined) {
    return { status: 127, stdout: "", stderr: String(result.error) };
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function usable(command, args) {
  const result = run(command, args, { stdio: "ignore", encoding: undefined });
  return result.status === 0;
}

function pathCandidates(name) {
  const candidates = [join(toolHome, "bin", name)];
  if (sharedTools !== undefined && sharedTools !== "")
    candidates.push(join(sharedTools, "bin", name));
  candidates.push(name);
  return candidates;
}

function findTool(name, versionArgs) {
  for (const candidate of pathCandidates(name)) {
    if (candidate.includes("/") && !existsSync(candidate)) continue;
    if (usable(candidate, versionArgs)) return candidate;
  }
  return undefined;
}

function findLua() {
  return findTool("lua5.1", ["-v"]) ?? findTool("lua", ["-v"]);
}

function findLuac() {
  return findTool("luac5.1", ["-v"]) ?? findTool("luac", ["-v"]);
}

function findLuacheck() {
  return findTool("luacheck", ["--version"]);
}

function findSelene() {
  return findTool("selene", ["--version"]);
}

function findLuaLs() {
  return findTool("lua-language-server", ["--version"]);
}

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else if (entry.isFile() && entry.name.endsWith(".lua")) files.push(path);
  }
  return files.sort();
}

function printVersion(label, command, args) {
  const result = run(command, args);
  const text = `${result.stdout}${result.stderr}`.trim().split("\n")[0];
  console.log(`${label}: ${text}`);
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true });
}

function download(name, archive) {
  const directory = join(toolHome, "downloads");
  ensureDir(directory);
  const target = join(directory, name);
  if (existsSync(target) && digest(target) === archive.sha256) return target;
  rmSync(target, { force: true });
  const temporary = `${target}.tmp`;
  rmSync(temporary, { force: true });
  const result = run("curl", ["-fsSL", "--retry", "3", "-o", temporary, archive.url], {
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error(`download failed: ${archive.url}`);
  const actual = digest(temporary);
  if (actual !== archive.sha256) {
    rmSync(temporary, { force: true });
    throw new Error(
      `checksum mismatch for ${archive.url}: expected ${archive.sha256}, got ${actual}`,
    );
  }
  renameSync(temporary, target);
  return target;
}

function zipEntries(path) {
  const buffer = readFileSync(path);
  let eocd = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65557); index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new Error(`not a zip archive: ${path}`);
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50)
      throw new Error(`bad central directory: ${path}`);
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const uncompressed = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    entries.push({ name, method, compressed, uncompressed, start });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return { buffer, entries };
}

function extractZip(path, destination) {
  const { buffer, entries } = zipEntries(path);
  ensureDir(destination);
  for (const entry of entries) {
    const target = join(destination, entry.name);
    if (entry.name.endsWith("/")) {
      ensureDir(target);
      continue;
    }
    ensureDir(dirname(target));
    const data = buffer.subarray(entry.start, entry.start + entry.compressed);
    const content = entry.method === 0 ? data : inflateRawSync(data);
    if (content.length !== entry.uncompressed) throw new Error(`bad zip entry: ${entry.name}`);
    writeFileSync(target, content);
  }
}

function install() {
  ensureDir(join(toolHome, "bin"));
  const luacheckSource = download("luacheck-1.2.0-1.src.rock", archives.luacheckSource);
  const sourceRoot = join(toolHome, "src", "luacheck-1.2.0");
  if (!existsSync(join(sourceRoot, "luacheck", "src", "luacheck"))) {
    const temporary = join(toolHome, "src", ".luacheck-1.2.0.tmp");
    rmSync(temporary, { recursive: true, force: true });
    extractZip(luacheckSource, temporary);
    rmSync(sourceRoot, { recursive: true, force: true });
    ensureDir(dirname(sourceRoot));
    renameSync(temporary, sourceRoot);
  }
  const luacheckBinary = download("luacheck", archives.luacheckBinary);
  const luacheckTarget = join(toolHome, "bin", "luacheck");
  if (!usable(luacheckTarget, ["--version"])) {
    rmSync(luacheckTarget, { force: true });
    writeFileSync(luacheckTarget, readFileSync(luacheckBinary));
    chmodSync(luacheckTarget, 0o755);
  }
  const seleneArchive = download("selene-0.28.0-linux.zip", archives.selene);
  const seleneTarget = join(toolHome, "bin", "selene");
  if (!usable(seleneTarget, ["--version"])) {
    const temporary = join(toolHome, "downloads", ".selene.tmp");
    rmSync(temporary, { recursive: true, force: true });
    extractZip(seleneArchive, temporary);
    rmSync(seleneTarget, { force: true });
    writeFileSync(seleneTarget, readFileSync(join(temporary, "selene")));
    chmodSync(seleneTarget, 0o755);
    rmSync(temporary, { recursive: true, force: true });
  }
  const luaLsArchive = download("lua-language-server-3.15.0-linux-x64.tar.gz", archives.luaLs);
  const luaLsRoot = join(toolHome, "lua-language-server-3.15.0");
  const luaLsTarget = join(toolHome, "bin", "lua-language-server");
  if (!usable(luaLsTarget, ["--version"])) {
    const temporary = join(toolHome, ".lua-language-server.tmp");
    rmSync(temporary, { recursive: true, force: true });
    ensureDir(temporary);
    const result = run("tar", ["-xzf", luaLsArchive, "-C", temporary], { stdio: "inherit" });
    if (result.status !== 0) throw new Error(`could not extract ${luaLsArchive}`);
    rmSync(luaLsRoot, { recursive: true, force: true });
    renameSync(temporary, luaLsRoot);
    rmSync(luaLsTarget, { force: true });
    writeFileSync(
      luaLsTarget,
      `#!/bin/sh\nexec "${join(luaLsRoot, "bin", "lua-language-server")}" "$@"\n`,
    );
    chmodSync(luaLsTarget, 0o755);
  }
  console.log(`check-lua: tools installed in ${toolHome}`);
}

function checkFixtures(tools) {
  const expectations = [
    { name: "maybe_function", luacheck: true, selene: true, luaLs: false },
    { name: "undefined_global", luacheck: false, selene: false, luaLs: false },
    { name: "clean", luacheck: true, selene: true, luaLs: true },
  ];
  const rows = [];
  let failed = false;
  for (const expectation of expectations) {
    const directory = join(root, "kindle", "test", "fixtures", expectation.name);
    const results = {
      luacheck:
        run(tools.luacheck, ["--config", join(root, ".luacheckrc"), directory]).status === 0,
      selene: run(tools.selene, ["--config", join(root, "selene.toml"), directory]).status === 0,
      luaLs:
        run(tools.luaLs, [
          `--check=${directory}`,
          `--configpath=${join(root, "kindle", "lua-language-server.json")}`,
          "--checklevel=Error",
          `--logpath=${join(toolHome, "logs", `fixture-${expectation.name}`)}`,
        ]).status === 0,
    };
    for (const tool of ["luacheck", "selene", "luaLs"]) {
      if (results[tool] !== expectation[tool]) {
        failed = true;
        console.error(`check-lua: unexpected ${tool} outcome for fixture ${expectation.name}`);
      }
    }
    rows.push({
      fixture: expectation.name,
      luacheck: results.luacheck ? "pass" : "fail",
      selene: results.selene ? "pass" : "fail",
      luaLs: results.luaLs ? "pass" : "fail",
    });
  }
  console.log("fixture           luacheck selene lua-language-server");
  for (const row of rows) {
    console.log(
      `${row.fixture.padEnd(17)} ${row.luacheck.padEnd(8)} ${row.selene.padEnd(6)} ${row.luaLs}`,
    );
  }
  return !failed;
}

function apt(args) {
  if (process.getuid?.() === 0) return run("apt-get", args, { stdio: "inherit" });
  return run("sudo", ["-n", "apt-get", ...args], { stdio: "inherit" });
}

function bootstrapCi() {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  if (findLua() === undefined || findLuac() === undefined) {
    if (apt(["update"]).status !== 0 || apt(["install", "-y", "lua5.1", "unzip"]).status !== 0) {
      console.error("check-lua: could not install lua5.1 on GitHub Actions");
      process.exit(1);
    }
  }
  try {
    install();
  } catch (error) {
    console.error(
      `check-lua: install failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

const argumentsList = process.argv.slice(2);
if (argumentsList.includes("--install")) {
  try {
    install();
  } catch (error) {
    console.error(
      `check-lua: install failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
  process.exit(0);
}
bootstrapCi();

const lua = findLua();
const luac = findLuac();
const luacheck = findLuacheck();
const selene = findSelene();
const luaLs = findLuaLs();
if (lua === undefined || luac === undefined) {
  console.error("check-lua: lua5.1 and luac5.1 are required on PATH (apt-get install -y lua5.1)");
  process.exit(1);
}
if (luacheck === undefined || selene === undefined || luaLs === undefined) {
  console.error(`check-lua: missing Lua analyzer; install with ${installHint}`);
  process.exit(1);
}

printVersion("luac", luac, ["-v"]);
printVersion("luacheck", luacheck, ["--version"]);
printVersion("selene", selene, ["--version"]);
printVersion("lua-language-server", luaLs, ["--version"]);

const allFiles = walk(join(root, "kindle"));
const sourceFiles = [
  ...walk(join(root, "kindle", "pi.koplugin")),
  ...walk(join(root, "kindle", "test")),
].filter((path) => !path.includes(`${join("kindle", "test", "fixtures")}`));
console.log("check-lua: luac files");
for (const file of allFiles) console.log(`  ${file.slice(root.length + 1)}`);
console.log("check-lua: analyzer files");
for (const file of sourceFiles) console.log(`  ${file.slice(root.length + 1)}`);

let ok = true;
for (const file of allFiles) {
  const result = run(luac, ["-p", file], { stdio: "inherit" });
  if (result.status !== 0) ok = false;
}
if (
  run(luacheck, ["--config", join(root, ".luacheckrc"), ...sourceFiles], { stdio: "inherit" })
    .status !== 0
)
  ok = false;
if (
  run(selene, ["--config", join(root, "selene.toml"), ...sourceFiles], { stdio: "inherit" })
    .status !== 0
)
  ok = false;
if (
  run(
    luaLs,
    [
      `--check=${join(root, "kindle", "pi.koplugin")}`,
      `--configpath=${join(root, "kindle", "lua-language-server.json")}`,
      "--checklevel=Error",
      `--logpath=${join(toolHome, "logs", "plugin")}`,
    ],
    { stdio: "inherit" },
  ).status !== 0
)
  ok = false;
if (run(lua, ["kindle/test/harness.lua"], { stdio: "inherit" }).status !== 0) ok = false;
if (!checkFixtures({ luacheck, selene, luaLs })) ok = false;
process.exit(ok ? 0 : 1);
