import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import type { BotInput } from "../src/server/bot-body.js";
import { BotChatManager, type BotChatManagerOptions } from "../src/server/bot-chat.js";
import {
  BOT_TOOL_CATALOG,
  botAllowedTools,
  botChatPaths,
  botWorkspace,
  DEFAULT_BOTS,
  JOB_HUNTER_PROMPT,
  JOB_HUNTER_TOOLS,
  LEGACY_JOB_HUNTER_PROMPT,
  LEGACY_JOB_HUNTER_TOOLS,
  STORYTELLER_PROMPT,
  STORYTELLER_TOOLS,
} from "../src/server/bot-defaults.js";
import {
  assertBotToolAllowed,
  BotError,
  BotPathNotAllowedError,
  BotToolNotAllowedError,
  DuplicateBotIdError,
} from "../src/server/bot-error.js";
import { BotToolAllowance, type BotToolGuardOptions } from "../src/server/bot-guard.js";
import { BOT_BASH_TIMEOUT_MS, botBashTool, botTools } from "../src/server/bot-tools.js";
import { BotStore, STORE_VERSION } from "../src/server/bots.js";
import type { MemoryStore } from "../src/server/memory/store.js";
import type { TaskBridge } from "../src/server/task-tools.js";

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pi-ui-bots-"));
}

function input(id: string, overrides: Partial<BotInput> = {}): BotInput {
  return {
    id: overrides.id ?? id,
    name: overrides.name ?? id,
    systemPrompt: overrides.systemPrompt ?? `Prompt for ${id}`,
    tools: overrides.tools ?? ["task_list"],
    ...(overrides.model === undefined ? {} : { model: overrides.model }),
  };
}

function stubTool(name: string): ToolRegistration {
  return { name } as unknown as ToolRegistration;
}

const BROWSER_STUB = [stubTool("browser__navigate"), stubTool("tracer__query")];

function hunterGuard(workspace?: string): BotToolAllowance {
  const options: BotToolGuardOptions = {
    mcpTools: BROWSER_STUB,
    ...(workspace === undefined ? {} : { workspace }),
  };
  return new BotToolAllowance({ id: "job-hunter", tools: [...JOB_HUNTER_TOOLS] }, options);
}

test("a fresh store seeds the Job hunter with the shell and file allowance", async () => {
  const dir = await scratch();
  try {
    const file = join(dir, "bots.json");
    const store = new BotStore(file);
    await store.load();
    const hunter = store.get("job-hunter");
    assert.ok(hunter !== undefined);
    assert.equal(hunter.name, "Job hunter");
    assert.deepEqual(hunter.tools, [...JOB_HUNTER_TOOLS]);
    assert.deepEqual(hunter.tools, ["read", "bash", "write", "edit"]);
    assert.equal(hunter.systemPrompt, JOB_HUNTER_PROMPT);
    const storyteller = store.get("storyteller");
    assert.ok(storyteller !== undefined);
    assert.equal(storyteller.name, "Storyteller");
    assert.equal(storyteller.systemPrompt, STORYTELLER_PROMPT);
    assert.deepEqual(storyteller.tools, [...STORYTELLER_TOOLS]);
    assert.equal(storyteller.model, undefined);
    assert.equal(store.list().length, DEFAULT_BOTS.length);
    const written = JSON.parse(await readFile(file, "utf8")) as {
      version: number;
      bots: { id: string; tools: string[] }[];
    };
    assert.equal(written.version, STORE_VERSION);
    assert.deepEqual(
      written.bots.map((bot) => bot.id),
      ["job-hunter", "storyteller"],
    );
    assert.deepEqual(written.bots[0]?.tools, ["read", "bash", "write", "edit"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the job-finder prompt keeps five hard rules and names no ledger tool", () => {
  const rules = JOB_HUNTER_PROMPT.split("\n").filter((line) => /^\d\. /.test(line));
  assert.equal(rules.length, 5);
  assert.equal((JOB_HUNTER_PROMPT.match(/propose_task|task_list|task_view/g) ?? []).length, 0);
  assert.match(JOB_HUNTER_PROMPT, /Only report a role a tool call returned/);
  assert.match(JOB_HUNTER_PROMPT, /Never apply, submit a form, log in/);
  assert.match(JOB_HUNTER_PROMPT, /stack and the level/);
  assert.match(JOB_HUNTER_PROMPT, /payroll eligibility/);
  assert.match(JOB_HUNTER_PROMPT, /name it and say what went unchecked/);
  assert.match(JOB_HUNTER_PROMPT, /never write to the operator's repository/);
  assert.ok(JOB_HUNTER_PROMPT.length > 2_000 && JOB_HUNTER_PROMPT.length < 10_000);
});

test("the catalog offers the shell and file tools and the seed's allowance is exactly four", () => {
  assert.deepEqual([...JOB_HUNTER_TOOLS], ["read", "bash", "write", "edit"]);
  for (const name of ["read", "bash", "write", "edit"]) {
    assert.ok(
      (BOT_TOOL_CATALOG as readonly string[]).includes(name),
      `the catalog is missing ${name}`,
    );
  }
  assert.equal(new Set(BOT_TOOL_CATALOG).size, BOT_TOOL_CATALOG.length);
});

test("the allowance adds the browser server's installed tools and nothing else", () => {
  const allowed = botAllowedTools({ tools: [...JOB_HUNTER_TOOLS] }, BROWSER_STUB);
  assert.deepEqual(allowed, ["read", "bash", "write", "edit", "browser__navigate"]);
  assert.ok(!allowed.includes("tracer__query"));
});

test("PI_BOT_BROWSER_MCP renames the server whose tools are granted", () => {
  const previous = process.env.PI_BOT_BROWSER_MCP;
  process.env.PI_BOT_BROWSER_MCP = "playwright";
  try {
    const allowed = botAllowedTools({ tools: [...JOB_HUNTER_TOOLS] }, [
      stubTool("playwright__snapshot"),
      stubTool("browser__navigate"),
    ]);
    assert.deepEqual(allowed, ["read", "bash", "write", "edit", "playwright__snapshot"]);
  } finally {
    if (previous === undefined) delete process.env.PI_BOT_BROWSER_MCP;
    else process.env.PI_BOT_BROWSER_MCP = previous;
  }
});

test("the composed bot registry is the catalog plus the browser server's tools", () => {
  const names = botTools({
    tasks: {} as TaskBridge,
    workspace: "/data/pi-ui/bots/job-hunter/workspace",
    mcpTools: BROWSER_STUB,
    memory: { store: {} as MemoryStore },
  }).map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes("browser__navigate"));
  assert.ok(!names.includes("tracer__query"));
  assert.deepEqual(
    names.filter((name) => name !== "browser__navigate").sort(),
    [...BOT_TOOL_CATALOG].sort(),
  );
});

test("the guard refuses ledger tools and other servers by name and allows the browser tool", () => {
  const allowance = hunterGuard();
  allowance.assert("browser__navigate");
  allowance.assert("bash");
  for (const name of ["propose_task", "task_done", "tracer__query"]) {
    assert.throws(
      () => allowance.assert(name),
      (error: unknown) => {
        assert.ok(error instanceof BotToolNotAllowedError);
        assert.equal(error.code, "tool-not-allowed");
        assert.equal(error.toolName, name);
        assert.match(error.message, /read, bash, write, edit/);
        return true;
      },
    );
  }
  const blocked = allowance.beforeTool({ name: "propose_task", arguments: {} });
  assert.ok(blocked !== undefined);
  assert.match(blocked.block, /not allowed to call propose_task/);
  assert.equal(
    allowance.beforeTool({
      name: "browser__navigate",
      arguments: { url: "https://example.test" },
    }),
    undefined,
  );
});

test("the workspace is the bot's own directory and is the prepared shell cwd", async () => {
  const workspace = botWorkspace("/data/pi-ui", "job-hunter");
  assert.equal(workspace, "/data/pi-ui/bots/job-hunter/workspace");
  const paths = botChatPaths("/data/pi-ui", "job-hunter");
  assert.equal(paths.workspace, workspace);
  assert.ok(paths.databasePath.startsWith(paths.dir));

  const calls: { cwd?: string; timeout?: number }[] = [];
  const api = {
    env: {
      cwd: "/repo",
      exec: async (_command: string, options: { cwd?: string; timeout?: number }) => {
        calls.push({ cwd: options.cwd, timeout: options.timeout });
        return { ok: true, value: { exitCode: 0 } };
      },
    },
    output() {},
    retainedOutput: () => ({ text: "", truncated: false }),
    diagnostic() {},
  } as unknown as ToolExecutionApi;
  const tool = botBashTool(workspace, BOT_BASH_TIMEOUT_MS);
  await tool.execute({ command: "pwd", timeout: 600 }, api, {} as never);
  await tool.execute({ command: "pwd" }, api, {} as never);
  assert.deepEqual(calls, [
    { cwd: workspace, timeout: BOT_BASH_TIMEOUT_MS / 1000 },
    { cwd: workspace, timeout: BOT_BASH_TIMEOUT_MS / 1000 },
  ]);
});

test("a path outside the workspace is refused by name for read and write", () => {
  const workspace = botWorkspace("/data/pi-ui", "job-hunter");
  const allowance = hunterGuard(workspace);
  for (const toolName of ["write", "read", "edit"]) {
    for (const path of ["/tmp/x", "../../x"]) {
      const refusal = allowance.checkPath(toolName, path);
      assert.ok(refusal instanceof BotPathNotAllowedError);
      assert.equal(refusal.code, "path-not-allowed");
      assert.equal(refusal.status, 403);
      assert.ok(refusal.message.includes(workspace));
      const blocked = allowance.beforeTool({
        name: toolName,
        arguments: { path, content: "" },
      });
      assert.ok(blocked !== undefined);
      assert.ok(blocked.block.includes(workspace));
    }
    for (const path of ["x.md", "notes/x.md"]) {
      assert.equal(allowance.checkPath(toolName, path), undefined);
      assert.equal(allowance.beforeTool({ name: toolName, arguments: { path } }), undefined);
    }
  }
  assert.equal(allowance.checkPath("bash", "/tmp/x"), undefined);
});

test("a duplicate id is a named error and leaves the first definition alone", async () => {
  const dir = await scratch();
  try {
    const store = new BotStore(join(dir, "bots.json"), { seed: [] });
    await store.load();
    const created = await store.create(input("duplicate"));
    await assert.rejects(store.create(input("duplicate", { name: "Second" })), (error: unknown) => {
      assert.ok(error instanceof DuplicateBotIdError);
      assert.equal(error.name, "DuplicateBotIdError");
      assert.equal(error.status, 409);
      assert.equal(error.botId, "duplicate");
      return true;
    });
    assert.deepEqual(store.list(), [created]);

    const race = await Promise.allSettled([
      store.create(input("race")),
      store.create(input("race")),
    ]);
    assert.equal(race.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(store.list().filter((bot) => bot.id === "race").length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an interrupted write leaves the previous document and no temporary file", async () => {
  const dir = await scratch();
  try {
    const file = join(dir, "bots.json");
    let fail = false;
    const store = new BotStore(file, {
      seed: [],
      beforeRename: () => {
        if (fail) throw new Error("rename interrupted");
      },
    });
    await store.load();
    await store.create(input("keeper"));
    fail = true;
    await assert.rejects(store.create(input("lost")), /rename interrupted/);
    assert.deepEqual(
      store.list().map((bot) => bot.id),
      ["keeper"],
    );
    const written = JSON.parse(await readFile(file, "utf8")) as {
      bots: { id: string }[];
    };
    assert.deepEqual(
      written.bots.map((bot) => bot.id),
      ["keeper"],
    );
    assert.deepEqual(await readdir(dir), ["bots.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a restart reloads the same definitions from disk", async () => {
  const dir = await scratch();
  try {
    const file = join(dir, "bots.json");
    const first = new BotStore(file, { seed: [] });
    await first.load();
    const created = await first.create(
      input("hunter", {
        name: "Hunter",
        systemPrompt: "Find the next small repair.",
        tools: ["propose_task", "task_view"],
      }),
    );
    const second = new BotStore(file, { seed: [] });
    await second.load();
    assert.deepEqual(second.get("hunter"), created);
    assert.deepEqual(second.list(), [created]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the id is write-once and a PATCH updates the mutable fields", async () => {
  const dir = await scratch();
  try {
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const store = new BotStore(join(dir, "bots.json"), {
      seed: [],
      now: () => new Date(clock),
    });
    await store.load();
    const created = await store.create(input("hunter"));
    clock += 1_000;
    const updated = await store.update("hunter", {
      id: "hunter",
      name: "Job hunter",
      systemPrompt: "Only propose tasks.",
      tools: ["propose_task"],
      model: "anthropic/example",
    });
    assert.equal(updated.id, "hunter");
    assert.equal(updated.createdAt, created.createdAt);
    assert.notEqual(updated.updatedAt, created.updatedAt);
    assert.equal(updated.name, "Job hunter");
    assert.deepEqual(updated.tools, ["propose_task"]);
    assert.equal(updated.model, "anthropic/example");
    await assert.rejects(store.update("hunter", { id: "renamed" }), (error: unknown) => {
      assert.ok(error instanceof BotError);
      assert.equal(error.code, "id-immutable");
      return true;
    });
    assert.equal(store.get("hunter")?.id, "hunter");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a definition may not list a tool outside the catalog", async () => {
  const dir = await scratch();
  try {
    const store = new BotStore(join(dir, "bots.json"), { seed: [] });
    await store.load();
    await assert.rejects(
      store.create(input("shell", { tools: ["not_a_tool"] })),
      (error: unknown) => {
        assert.ok(error instanceof BotError);
        assert.equal(error.name, "BotError");
        assert.equal(error.code, "unknown-tool");
        return true;
      },
    );
    const pinned = await store.create(input("browser", { tools: ["browser__navigate"] }));
    assert.deepEqual(pinned.tools, ["browser__navigate"]);
    assert.deepEqual(
      store.list().map((bot) => bot.id),
      ["browser"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a tool outside the bot's allowance is refused by name", () => {
  const hunter = { id: "job-hunter", tools: [...JOB_HUNTER_TOOLS] };
  assert.doesNotThrow(() => assertBotToolAllowed(hunter, "bash"));
  assert.throws(
    () => assertBotToolAllowed(hunter, "task_done"),
    (error: unknown) => {
      assert.ok(error instanceof BotToolNotAllowedError);
      assert.equal(error.name, "BotToolNotAllowedError");
      assert.equal(error.status, 403);
      assert.equal(error.code, "tool-not-allowed");
      assert.equal(error.toolName, "task_done");
      assert.deepEqual(error.allowed, [...JOB_HUNTER_TOOLS]);
      assert.match(error.message, /not allowed to call task_done/);
      return true;
    },
  );
});

test("a restarted manager restores each bot's newest message", async () => {
  const dir = await scratch();
  try {
    const store = new BotStore(join(dir, "bots.json"), { seed: [] });
    await store.load();
    const hunter = await store.create(input("job-hunter", { name: "Job hunter" }));
    await mkdir(join(dir, "bots"), { recursive: true });
    await writeFile(
      join(dir, "bots", "summaries.json"),
      JSON.stringify({
        version: 1,
        bots: [
          { id: hunter.id, lastMessage: "Saved answer" },
          { id: "deleted-bot", lastMessage: "orphan" },
        ],
      }),
    );
    const manager = new BotChatManager({
      dataDir: dir,
      cwd: dir,
      bots: store,
      tasks: {} as TaskBridge,
      models: {} as BotChatManagerOptions["models"],
    });
    await manager.hydrate();
    assert.deepEqual(manager.briefs(), [
      { id: "job-hunter", name: "Job hunter", lastMessage: "Saved answer", working: false },
    ]);
    await manager.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("every bot keeps its conversation and pointer in its own directory", () => {
  const hunter = botChatPaths("/data/pi-ui", "job-hunter");
  const reviewer = botChatPaths("/data/pi-ui", "reviewer");
  assert.equal(hunter.identity, "bot:job-hunter");
  assert.equal(reviewer.identity, "bot:reviewer");
  assert.notEqual(hunter.dir, reviewer.dir);
  assert.notEqual(hunter.databasePath, reviewer.databasePath);
  assert.notEqual(hunter.currentPath, reviewer.currentPath);
  assert.notEqual(hunter.workspace, reviewer.workspace);
  assert.ok(hunter.databasePath.startsWith(hunter.dir));
  assert.ok(hunter.currentPath.startsWith(hunter.dir));
});

test("a legacy triage definition is replaced on load and every other bot is kept", async () => {
  const dir = await scratch();
  try {
    const file = join(dir, "bots.json");
    const createdAt = "2025-05-01T00:00:00.000Z";
    const untouched = {
      id: "reviewer",
      name: "Reviewer",
      systemPrompt: "Review the diff.",
      tools: ["task_list"],
      createdAt,
      updatedAt: createdAt,
    };
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: "job-hunter",
            name: "Job hunter",
            systemPrompt: LEGACY_JOB_HUNTER_PROMPT,
            tools: [...LEGACY_JOB_HUNTER_TOOLS],
            createdAt,
            updatedAt: createdAt,
          },
          untouched,
        ],
      }),
    );
    const store = new BotStore(file, { now: () => new Date("2026-02-02T00:00:00.000Z") });
    await store.load();
    const hunter = store.get("job-hunter");
    assert.ok(hunter !== undefined);
    assert.equal(hunter.systemPrompt, JOB_HUNTER_PROMPT);
    assert.deepEqual(hunter.tools, [...JOB_HUNTER_TOOLS]);
    assert.equal(hunter.createdAt, createdAt);
    assert.equal(hunter.updatedAt, "2026-02-02T00:00:00.000Z");
    assert.deepEqual(store.get("reviewer"), untouched);

    const written = JSON.parse(await readFile(file, "utf8")) as {
      version: number;
      bots: { id: string; systemPrompt: string; tools: string[] }[];
    };
    assert.equal(written.version, STORE_VERSION);
    assert.equal(
      written.bots.find((bot) => bot.id === "job-hunter")?.systemPrompt,
      JOB_HUNTER_PROMPT,
    );
    assert.deepEqual(written.bots.find((bot) => bot.id === "job-hunter")?.tools, [
      "read",
      "bash",
      "write",
      "edit",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a previous-version file gains the Storyteller and keeps an edited Job hunter", async () => {
  const dir = await scratch();
  try {
    const file = join(dir, "bots.json");
    const edited = {
      id: "job-hunter",
      name: "Job hunter",
      systemPrompt: "My own opening line, kept exactly.",
      tools: ["task_list"],
      createdAt: "2025-05-01T00:00:00.000Z",
      updatedAt: "2025-05-01T00:00:00.000Z",
    };
    await writeFile(file, `${JSON.stringify({ version: 1, bots: [edited] }, null, 2)}\n`);
    const store = new BotStore(file, { now: () => new Date("2026-02-02T00:00:00.000Z") });
    await store.load();
    assert.deepEqual(store.get("job-hunter"), edited);
    assert.equal(store.get("storyteller")?.name, "Storyteller");
    assert.deepEqual(store.get("storyteller")?.tools, [...STORYTELLER_TOOLS]);
    const written = JSON.parse(await readFile(file, "utf8")) as {
      version: number;
      bots: { id: string; systemPrompt: string; tools: string[] }[];
    };
    assert.equal(written.version, STORE_VERSION);
    assert.deepEqual(
      written.bots.map((bot) => bot.id),
      ["job-hunter", "storyteller"],
    );
    assert.equal(written.bots[0]?.systemPrompt, "My own opening line, kept exactly.");
    assert.deepEqual(written.bots[0]?.tools, ["task_list"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a current-version file with the Storyteller deleted stays deleted", async () => {
  const dir = await scratch();
  try {
    const file = join(dir, "bots.json");
    const document = `${JSON.stringify(
      {
        version: STORE_VERSION,
        bots: [
          {
            id: "job-hunter",
            name: "Job hunter",
            systemPrompt: "My own opening line, kept exactly.",
            tools: ["task_list"],
            createdAt: "2025-05-01T00:00:00.000Z",
            updatedAt: "2025-05-01T00:00:00.000Z",
          },
        ],
      },
      null,
      2,
    )}\n`;
    await writeFile(file, document);
    const store = new BotStore(file, { now: () => new Date("2026-02-02T00:00:00.000Z") });
    await store.load();
    assert.equal(store.get("storyteller"), undefined);
    assert.deepEqual(
      store.list().map((bot) => bot.id),
      ["job-hunter"],
    );
    assert.equal(await readFile(file, "utf8"), document);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
