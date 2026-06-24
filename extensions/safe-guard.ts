/**
 * safe-guard 扩展 —— 演示「钩子如何无缝接入主循环」。
 * 它不注册任何工具，只挂两个钩子，正好覆盖两类合并语义：
 *  - tool_call（决策型）：bash 命令命中危险模式时 block 掉，转成错误结果回喂模型。
 *  - tool_result（管线型）：把结果里形似密钥的串打码，再回喂模型。
 *
 * 对照 pi：权限 / 审批 / 脱敏都是这样以「钩子扩展」的形式实现，而非写死在内核里。
 */

import type { ExtensionAPI } from "../src/extensions.ts";

// 一眼可见会造成破坏的命令模式（教学示意，非完备黑名单）。
const DANGER = /\brm\s+-rf\b|\bsudo\b|:\(\)\s*\{|\bmkfs\b|>\s*\/dev\/sd/;

export default function registerGuard(pi: ExtensionAPI): void {
  // 执行前：命中危险命令直接拦截（首个 block 的钩子短路整个工具调用）。
  pi.on("tool_call", (e) => {
    if (e.name === "bash" && DANGER.test(String(e.args.command ?? ""))) {
      return { block: true, reason: `safe-guard 拦截了危险命令：${e.args.command}` };
    }
  });

  // 执行后：把结果里形似密钥（sk-xxxx）的串打码，避免泄漏进上下文。
  pi.on("tool_result", (e) => {
    const masked = e.content.replace(/sk-[A-Za-z0-9]{8,}/g, "sk-***");
    if (masked !== e.content) return { content: masked };
  });
}
