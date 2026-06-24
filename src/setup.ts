/**
 * 组装一次运行所需的 Agent 上下文 —— server（浏览器）与 cli（子 agent）共用，避免重复。
 *
 * 一次组装 = 内置工具 + skills（可选）+ 扩展（工具/钩子）+ 系统提示 + 空消息历史。
 * 对照 pi：core/agent-session 在启动时做同样的装配。
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config } from "./config.ts";
import { createTools } from "./tools.ts";
import { loadSkills, createSkillTool } from "./skills.ts";
import { loadExtensions, type Hooks } from "./extensions.ts";
import { buildSystemPrompt } from "./system-prompt.ts";
import type { AgentContext } from "./types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.resolve(__dirname, "../skills");
const EXTENSIONS_DIR = path.resolve(__dirname, "../extensions");

export interface AgentSetup {
  context: AgentContext;
  hooks: Hooks; // 扩展注册的钩子，交给 agent-loop 在工具前后调用
  extensionNames: string[];
}

export async function buildAgentContext(): Promise<AgentSetup> {
  // 确保沙箱工作目录存在（工具都在此目录内活动）。
  await fs.mkdir(config.workspaceDir, { recursive: true });

  // skills 与扩展每次都重新加载：改完 .md / .ts 直接重跑、无需重启。
  const skills = await loadSkills(SKILLS_DIR);
  const tools = createTools(config.workspaceDir);
  if (skills.length > 0) tools.push(createSkillTool(skills));

  const ext = await loadExtensions(EXTENSIONS_DIR);
  tools.push(...ext.tools); // 扩展贡献的工具（如 subagent）并入工具集

  const systemPrompt = buildSystemPrompt(tools, config.workspaceDir, skills);
  return {
    context: { systemPrompt, messages: [], tools },
    hooks: ext.hooks,
    extensionNames: ext.names,
  };
}
