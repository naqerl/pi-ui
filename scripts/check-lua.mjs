import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error !== undefined) {
    console.error(`check-lua: could not run ${command}: ${String(result.error)}`);
    return false;
  }
  return result.status === 0;
}

function usable(command, args) {
  const result = spawnSync(command, args, { stdio: "ignore" });
  return result.error === undefined && result.status === 0;
}

function toolPath(name) {
  const tools = process.env.ZEROSHOT_TOOLS;
  if (tools === undefined || tools === "") return undefined;
  const path = join(tools, "bin", name);
  return existsSync(path) ? path : undefined;
}

function find(names, args) {
  for (const name of names) {
    if (name.startsWith("/")) {
      if (existsSync(name) && usable(name, args)) return name;
      continue;
    }
    if (usable(name, args)) return name;
  }
  return undefined;
}

function findLua() {
  return find([toolPath("lua5.1"), "lua5.1", toolPath("lua"), "lua"].filter(Boolean), ["-v"]);
}

function findLuacheck() {
  return find([toolPath("luacheck"), "luacheck"].filter(Boolean), ["--version"]);
}

function onCi() {
  return process.env.CI === "true" || process.env.CI === "1";
}

function apt(args) {
  if (process.getuid?.() === 0) return run("apt-get", args);
  return run("sudo", ["apt-get", ...args]);
}

function installOnCi() {
  if (!onCi()) return false;
  return apt(["update"]) && apt(["install", "-y", "lua5.1", "lua-check"]);
}

let lua = findLua();
let luacheck = findLuacheck();
if (lua === undefined || luacheck === undefined) {
  if (installOnCi()) {
    lua = findLua();
    luacheck = findLuacheck();
  }
}
if (lua === undefined || luacheck === undefined) {
  console.error("check-lua: lua5.1 and luacheck are required in PATH");
  process.exit(1);
}

if (!run(luacheck, ["kindle"])) process.exit(1);
if (!run(lua, ["kindle/test/harness.lua"])) process.exit(1);
