/**
 * 系统提示组装 —— 对照 pi：packages/coding-agent/src/core/system-prompt.ts 的 buildSystemPrompt。
 *
 * 教学要点：工具清单不是写死的，而是根据传入的 tools 动态生成。
 * 这样「加一个工具」就会自动出现在系统提示里，模型才知道它的存在。
 */

import type { Tool } from "./types.ts";
import { formatSkillsForPrompt, type Skill } from "./skills.ts";

/** 把工具数组、工作目录、可用 skills 拼成一段系统提示字符串。 */
export function buildSystemPrompt(tools: Tool[], cwd: string, skills: Skill[] = []): string {
  // 工具清单：逐个渲染成 "- <name>: <description>"（对照 pi 的 tool 列表注入）。
  const toolList = tools.map((t) => `- ${t.name}: ${t.description}`).join("\n");

  // 当前日期：用 new Date() 现取，截到 YYYY-MM-DD。
  const today = new Date().toISOString().slice(0, 10);

  return `You are a coding assistant running inside pi-mini. You help the user by reading files, running commands, and writing files.

Available tools:
${toolList}

Guidelines:
- Keep answers concise and to the point.
- Show file paths clearly when you mention them.
- All paths are relative to the working directory (a sandbox); never escape it.
- Prefer using tools to act over describing what you would do.
- Create or overwrite files with write; inspect and modify existing files using read together with bash.${formatSkillsForPrompt(skills)}

Current working directory: ${cwd} (this is the sandbox you are confined to)
Current date: ${today}`;
}
