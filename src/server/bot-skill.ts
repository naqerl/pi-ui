import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The shipped skills root: `skills/` beside the source in dev and `/app/skills`
 * in the image, because both sit two directories above this module. The env
 * override is for tests and for an operator who mounts a different tree.
 */
export function botSkillsDir(): string {
  const configured = process.env.PI_BOT_SKILLS_DIR?.trim();
  return configured === undefined || configured.length === 0
    ? resolve(here, "../../skills")
    : resolve(configured);
}

/** Drop the SKILL.md front matter so the model sees the method, not the manifest. */
function skillBody(raw: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(raw);
  return (match === null ? raw : raw.slice(match[0].length)).trim();
}

/**
 * Read one bot skill at session open. A missing file is not fatal: the bot's
 * framing prompt still carries its own rules, and one log line names the gap.
 */
export async function loadBotSkill(id: string): Promise<string | undefined> {
  try {
    const path = resolve(botSkillsDir(), id, "SKILL.md");
    const body = skillBody(await readFile(path, "utf8"));
    if (body.length > 0) return body;
    console.warn(`[bots] skill ${id} is empty at ${path}; using the framing prompt alone`);
    return undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[bots] skill ${id} could not be read; using the framing prompt alone: ${reason}`);
    return undefined;
  }
}
