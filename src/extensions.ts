/**
 * 扩展机制 —— 对照 pi：packages/coding-agent/src/core/extensions/{loader,runner,types}.ts。
 *
 * 教学要点（pi 的核心思想，pi-mini 取其最小核）：
 *  - 一个扩展 = 一个 default export 的工厂函数 (pi) => void。
 *  - 工厂只做「注册」：注册工具 pi.registerTool，或挂生命周期钩子 pi.on(...)。
 *  - 钩子让扩展在 agent 主循环的关键环节「无缝接入」：分发器逐个 await 钩子，
 *    扩展才能真正「阻断 / 改写」流程，而内核 loop 里不写任何具体扩展的代码。
 *
 * pi-mini 的最小化取舍（与 pi 的差异，详见教学文档）：
 *  - 一个 .ts 文件 = 一个扩展（pi 用 package.json 的 "pi": { extensions } 声明入口）。
 *  - pi 对象只暴露「注册」方法、不暴露 sendMessage/setModel 这类「驱动」方法，
 *    于是天然没有 pi 那种「加载期误用驱动 API」的时序问题（pi 用抛错桩解决）。
 *  - 只埋两个最有代表性的钩子：tool_call（决策型，可 block）与 tool_result（管线型，可改写）。
 */

import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Tool } from "./types.ts";

// ===================== 钩子的事件与返回值 =====================

/** tool_call：工具执行前。处理器可原地改写 e.args，或返回 block 拦截。 */
export interface ToolCallEvent {
  name: string;
  args: Record<string, unknown>;
}
export type ToolCallResult = { block?: boolean; reason?: string } | void;
export type ToolCallHandler = (e: ToolCallEvent) => ToolCallResult | Promise<ToolCallResult>;

/** tool_result：工具执行后。处理器可返回 content 改写回喂模型的结果。 */
export interface ToolResultEvent {
  name: string;
  content: string;
  isError: boolean;
}
export type ToolResultResult = { content?: string } | void;
export type ToolResultHandler = (e: ToolResultEvent) => ToolResultResult | Promise<ToolResultResult>;

// ===================== 扩展能用的 pi 对象 =====================
// 一个「纯写入器」：扩展工厂只能往里登记工具与钩子，不能反向驱动 agent。

export interface ExtensionAPI {
  registerTool(tool: Tool): void;
  on(event: "tool_call", handler: ToolCallHandler): void;
  on(event: "tool_result", handler: ToolResultHandler): void;
}

// ===================== 钩子分发器 =====================
// 对照 pi runner.ts：不同钩子有不同的「合并语义」，所以分别实现。

export class Hooks {
  toolCallHandlers: ToolCallHandler[] = [];
  toolResultHandlers: ToolResultHandler[] = [];

  /**
   * 决策型：逐个 await，首个返回 block 的胜出并短路（对照 pi 的 emitToolCall）。
   * 注意 e.args 可被处理器原地改写，后续工具会用改写后的参数。
   */
  async emitToolCall(e: ToolCallEvent): Promise<{ block: boolean; reason?: string }> {
    for (const h of this.toolCallHandlers) {
      const r = await h(e);
      if (r && r.block) return { block: true, reason: r.reason };
    }
    return { block: false };
  }

  /**
   * 管线型：逐个 await，每个处理器看到前一个改写后的 content，链式叠加
   * （对照 pi 的 emitToolResult 字段级累积覆盖）。
   */
  async emitToolResult(e: ToolResultEvent): Promise<ToolResultEvent> {
    let cur = e;
    for (const h of this.toolResultHandlers) {
      const r = await h(cur);
      if (r && typeof r.content === "string") cur = { ...cur, content: r.content };
    }
    return cur;
  }
}

// ===================== 发现 + 加载 + 绑定 =====================

export interface LoadedExtensions {
  tools: Tool[];
  hooks: Hooks;
  names: string[];
}

/**
 * 扫描目录加载全部扩展。对照 pi 的 loader：发现 → 动态 import → 执行工厂注册。
 * 目录不存在则返回空（= 没有扩展）。单个扩展加载失败会被隔离，不影响其它扩展。
 */
export async function loadExtensions(dir: string): Promise<LoadedExtensions> {
  const hooks = new Hooks();
  const tools: Tool[] = [];
  const names: string[] = [];

  // pi 对象：扩展工厂往里登记工具与钩子（只写不驱动）。
  const pi: ExtensionAPI = {
    registerTool(tool) {
      tools.push(tool);
    },
    on(event, handler) {
      if (event === "tool_call") hooks.toolCallHandlers.push(handler as ToolCallHandler);
      else if (event === "tool_result") hooks.toolResultHandlers.push(handler as ToolResultHandler);
    },
  };

  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return { tools, hooks, names };
  }

  for (const file of files.sort()) {
    if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
    try {
      // 动态 import 一个 .ts 文件（tsx 负责即时编译），取 default 当工厂函数。
      const mod = await import(pathToFileURL(path.join(dir, file)).href);
      const factory = mod.default;
      if (typeof factory !== "function") continue; // 不是合法扩展，跳过
      await factory(pi); // 执行注册
      names.push(file.replace(/\.ts$/, ""));
    } catch (err) {
      // 出错隔离：打日志、继续加载其它扩展（对照 pi 的 errors continue）。
      console.error(`[extensions] 加载 ${file} 失败：`, err);
    }
  }

  return { tools, hooks, names };
}
