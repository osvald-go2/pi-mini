/**
 * 无头命令行入口 —— 子 agent 跑的就是它。
 *
 * 用法：node --import tsx src/cli.ts "<task>"
 * 它跑一遍完整的 agent 主链路，把每个 TeachEvent 按行打成 JSON 写到 stdout，
 * 父进程（subagent 工具）逐行读取以了解子 agent 的进度与最终结论。
 *
 * 对照 pi：子 agent = spawn 一个 `pi --mode json -p` 子进程，靠 stdout JSON 通信。
 * 注意它和 server 共用 buildAgentContext —— subagent 扩展会因环境变量在子进程里自我禁用，
 * 所以子 agent 没有 subagent 工具，无法再起孙子（这就是最小化的递归防护）。
 */

import { buildAgentContext } from "./setup.ts";
import { runAgentLoop } from "./agent-loop.ts";
import type { TeachEvent } from "./types.ts";

const task = process.argv[2] ?? "";
if (!task.trim()) {
  console.error("usage: cli.ts <task>");
  process.exit(1);
}

// 每个 TeachEvent 打成一行 JSON 到 stdout，父进程按 \n 切行解析。
const emit = (e: TeachEvent): void => {
  process.stdout.write(`${JSON.stringify(e)}\n`);
};

// 与 server 行为对齐：任何异常都作为一条 error 事件打到 stdout，让父进程能拿到原因。
try {
  const { context, hooks } = await buildAgentContext();
  await runAgentLoop(task, context, emit, undefined, hooks);
} catch (err) {
  emit({ phase: "error", message: String(err) });
  process.exit(1);
}
