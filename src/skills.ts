/**
 * Skills（按需加载的能力）—— 对照 pi：packages/agent/src/harness/skills.ts。
 *
 * pi 的思路（教学要点）：
 *  - 一个 skill = 一份带 frontmatter 的 .md（name / description + 正文指令）。
 *  - 系统提示里只列出 name + description（省 token）；
 *  - 模型判断任务匹配时，才加载完整正文（pi 用 read 工具读文件，这里用一个 skill 工具返回正文）。
 *
 * pi-mini 简化：skills 放在 pi-mini/skills/ 下，每个 .md 一个 skill。
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./types.ts";

export interface Skill {
  name: string;
  description: string;
  content: string; // 完整指令正文
}

/** 从目录加载全部 skills；目录不存在则返回空数组（=没有 skill）。 */
export async function loadSkills(dir: string): Promise<Skill[]> {
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return [];
  }
  const skills: Skill[] = [];
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    const raw = await fs.readFile(path.join(dir, file), "utf8");
    const skill = parseSkill(raw, file);
    if (skill) skills.push(skill);
  }
  return skills;
}

/** 解析 frontmatter（--- name: / description: ---）与正文。description 必填。 */
function parseSkill(raw: string, file: string): Skill | null {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const meta: Record<string, string> = {};
  let body = raw;
  if (match) {
    body = match[2];
    for (const line of match[1].split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  const name = meta.name ?? file.replace(/\.md$/, "");
  const description = meta.description ?? "";
  if (!description) return null; // 没有 description 模型无从判断何时使用，跳过。
  return { name, description, content: body.trim() };
}

/** 把 skills 列表注入系统提示（只给 name+description）。对照 pi 的 formatSkillsForPrompt。 */
export function formatSkillsForPrompt(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const items = skills.map((s) => `  <skill name="${s.name}">${s.description}</skill>`).join("\n");
  return `

The following skills provide specialized instructions for specific tasks. When a task matches a skill, FIRST call the "skill" tool with its name to load the full instructions, then follow them exactly.
<available_skills>
${items}
</available_skills>`;
}

/** skill 工具：按需返回某个 skill 的完整正文（对照 pi：模型决定调用时才喂正文）。 */
export function createSkillTool(skills: Skill[]): Tool {
  return {
    name: "skill",
    description: "加载一个 available skill 的完整指令；当任务匹配某个 skill 时先调用它，再严格按返回的指令执行。",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "要加载的 skill 名称" } },
      required: ["name"],
    },
    async execute(args) {
      const name = args.name as string;
      const skill = skills.find((s) => s.name === name);
      if (!skill) {
        const available = skills.map((s) => s.name).join(", ") || "(none)";
        throw new Error(`Unknown skill: ${name}. Available: ${available}`);
      }
      return `# Skill: ${skill.name}\n\n${skill.content}`;
    },
  };
}
