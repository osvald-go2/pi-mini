/**
 * subagent 扩展 —— 对照 pi 生态里的 nicobailon/pi-subagents。
 * 把一个独立子任务委派给「一个全新的 pi-mini 子进程」执行，把它的最终结论带回来。
 *
 * 教学要点（pi 的真实做法，pi-mini 取最小核）：
 *  1. 子 agent = spawn 一个完整子进程（不是进程内再 new 一个 loop）—— 隔离彻底、可中断。
 *  2. 父子靠 stdout JSON 通信：子进程把每个 TeachEvent 按行打出来，父进程逐行解析。
 *  3. 无缝回灌：子进程的进度通过 ctx.onUpdate 实时刷新「同一个工具结果」，
 *     在父对话里表现为一块活的进度面板，而不是把子消息逐条插进父历史。
 *  4. 防递归：子进程带环境变量自我禁用 —— 加载到本扩展时直接 return，
 *     于是子 agent 没有 subagent 工具、无法再起孙子（pi 用深度计数支持有限层嵌套）。
 */

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "../src/extensions.ts";
import type { ToolCtx } from "../src/types.ts";

const CHILD_FLAG = "PI_MINI_SUBAGENT"; // 子进程标记：值为 "child" 时本扩展自我禁用
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.ts");

export default function registerSubagent(pi: ExtensionAPI): void {
  // 防递归①：自己就是被某个 subagent 起来的子进程 —— 不注册 subagent 工具。
  if (process.env[CHILD_FLAG] === "child") return;

  pi.registerTool({
    name: "subagent",
    description:
      "把一个可独立完成的子任务（如调研、审查某个文件）委派给一个全新的子 agent 执行，返回它的最终结论。子 agent 有自己独立的对话，看不到当前对话历史，所以任务描述要完整、自包含。",
    parameters: {
      type: "object",
      properties: { task: { type: "string", description: "交给子 agent 的完整、自包含的任务描述" } },
      required: ["task"],
    },
    execute: (args, ctx) => runSubagent(args.task as string, ctx),
  });
}

/** spawn 一个子进程跑 cli.ts，读其 stdout JSON 进度，返回子 agent 的最终回答。 */
function runSubagent(task: string, ctx: ToolCtx): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, task], {
      env: { ...process.env, [CHILD_FLAG]: "child" }, // 让子进程里的本扩展自我禁用
      signal: ctx.signal, // 父被中断时一并杀掉子进程
    });

    let finalText = ""; // 子 agent 的最终回答：取最近一条 assistant 文本
    let turns = 0;
    let buf = "";

    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      // 按行切分：每行是子进程的一个 TeachEvent JSON。
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let e: { phase?: string; message?: { content?: { type: string; text?: string }[] } };
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (e.phase === "llm_done") {
          turns++;
          const text = (e.message?.content ?? [])
            .filter((c) => c.type === "text")
            .map((c) => c.text ?? "")
            .join("");
          if (text) finalText = text;
          ctx.onUpdate?.(`子 agent 第 ${turns} 轮…`); // 无缝回灌：进度刷回父对话
        }
      }
    });

    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));

    child.on("error", (err) => resolve(`子 agent 启动失败：${err.message}`));
    child.on("close", (code) => {
      if (finalText) resolve(`【子 agent 结论】\n${finalText}`);
      else resolve(`子 agent 未产出结论（exit ${code}）${stderr ? `\n${stderr.slice(0, 500)}` : ""}`);
    });
  });
}
