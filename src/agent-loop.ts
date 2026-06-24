/**
 * agent 主链路核心 —— 对照 pi 原版：packages/agent/src/agent-loop.ts。
 *
 * 教学要点：一个 coding agent 的「魔法」其实非常简单——
 *   把用户输入丢给 LLM -> 流式拿回 assistant 消息 ->
 *   若它要调工具，就执行工具、把结果回灌进消息列表 -> 再问一轮 ->
 *   直到它不再要工具为止。
 * 「有工具 -> 执行 -> 再问一轮」这条自循环，就是 agent 自主性的全部来源。
 *
 * 这里教学简化为单层循环（pi 原版还有子 agent / 嵌套等）。
 */

import { config } from "./config.ts";
import { streamDeepSeek, toWireMessages } from "./provider.ts";
import { validateArgs } from "./tools.ts";
import { Hooks } from "./extensions.ts";
import type {
  AgentContext,
  TeachEvent,
  ToolCall,
  Usage,
} from "./types.ts";

/** 每个关键环节都会 emit 一个教学事件，供 server 经 SSE 推给前端。 */
export type Emit = (e: TeachEvent) => void;

export async function runAgentLoop(
  userInput: string,
  context: AgentContext,
  emit: Emit,
  signal?: AbortSignal,
  // 扩展注册的钩子；默认空，于是「没有扩展」时主链路行为完全不变。
  hooks: Hooks = new Hooks(),
): Promise<void> {
  const startTime = Date.now(); // 用于统计整条主链路的总耗时。

  // 1. 用户输入入列：一条 user 消息进入对话历史。
  context.messages.push({ role: "user", content: userInput, timestamp: Date.now() });
  emit({ phase: "user_input", text: userInput });

  let turn = 0;
  // 跨轮累计的 token 用量（pi 在 agent 层做同样的聚合）。
  const usage: Usage = { input: 0, output: 0, total: 0, cacheHit: 0, cacheMiss: 0 };

  // 2. 主循环：每一轮 = 一次「问 LLM + 可能执行工具」。
  while (true) {
    turn++;

    // a. 组装请求快照：把这一轮真正发给 LLM 的上下文暴露给前端。
    emit({
      phase: "build_request",
      systemPrompt: context.systemPrompt,
      messages: context.messages.slice(),
      // 同步暴露「翻译成 DeepSeek 后真正发出的消息」（含 system/user/assistant/tool 各类型）。
      requestMessages: toWireMessages(context),
      tools: context.tools.map((t) => ({ name: t.name, description: t.description })),
      turn,
    });

    // b. 开始调用 LLM。
    emit({ phase: "llm_start", model: config.model, turn });

    // c. 流式消费增量事件：文本 / 工具调用 片段都转发给前端。
    //    顺便测一下耗时：调用总时长，以及首个 token 到达的延迟（ttft）。
    const llmStart = Date.now();
    let firstTokenAt: number | null = null;
    const stream = streamDeepSeek(context, signal);
    for await (const ev of stream) {
      if (ev.type === "text_delta" || ev.type === "toolcall_delta") {
        if (firstTokenAt === null) firstTokenAt = Date.now();
      }
      if (ev.type === "text_delta") emit({ phase: "text_delta", delta: ev.delta });
      else if (ev.type === "toolcall_delta") emit({ phase: "toolcall_delta", delta: ev.delta });
    }

    // d. 拿到这一轮完整的 assistant 消息，入列并累加用量。
    const message = await stream.result();
    context.messages.push(message);
    usage.input += message.usage.input;
    usage.output += message.usage.output;
    usage.total += message.usage.total;
    usage.cacheHit += message.usage.cacheHit;
    usage.cacheMiss += message.usage.cacheMiss;
    emit({
      phase: "llm_done",
      message,
      durationMs: Date.now() - llmStart,
      ttftMs: (firstTokenAt ?? Date.now()) - llmStart,
    });

    // e. 出错 / 被中断：直接终止整条链路。
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      emit({ phase: "error", message: message.errorMessage ?? "unknown" });
      return;
    }

    // f. 从 assistant 内容里筛出工具调用块（类型收窄为 ToolCall[]）。
    //    有没有工具调用，决定循环要不要继续转。
    const toolCalls = message.content.filter((c): c is ToolCall => c.type === "toolCall");
    emit({
      phase: "loop_decision",
      hasToolCalls: toolCalls.length > 0,
      turn,
    });

    // g. 没有工具调用：模型给出最终回答，循环结束。
    if (toolCalls.length === 0) break;

    // h. 有工具调用：按顺序执行每个工具，结果回灌进消息列表，再进入下一轮。
    for (const tc of toolCalls) {
      emit({ phase: "tool_start", toolCallId: tc.id, name: tc.name, args: tc.arguments });
      const toolStart = Date.now(); // 该工具的执行耗时。

      let content: string;
      let isError = false;

      // 钩子①·执行前 tool_call（决策型）：扩展可原地改参数，或直接 block 掉。
      const decision = await hooks.emitToolCall({ name: tc.name, args: tc.arguments });
      if (decision.block) {
        emit({ phase: "hook_fired", hook: "tool_call", tool: tc.name, action: "block", detail: decision.reason ?? "" });
        content = decision.reason ?? "blocked by extension"; // 拦截结果当错误回喂模型
        isError = true;
      } else {
        try {
          const tool = context.tools.find((t) => t.name === tc.name);
          if (!tool) throw new Error(`Unknown tool: ${tc.name}`);
          // 执行前校验参数（对照 pi 的 validateToolArguments）。
          validateArgs(tool, tc.arguments);
          emit({ phase: "tool_approved", toolCallId: tc.id, name: tc.name });
          // ctx：工具拿到沙箱目录 / 中断信号 / onUpdate（流式回报中间进度，subagent 靠它把子进度回灌父对话）。
          content = await tool.execute(tc.arguments, {
            cwd: config.workspaceDir,
            signal,
            onUpdate: (partial) => emit({ phase: "tool_update", toolCallId: tc.id, name: tc.name, partial }),
          });
        } catch (err) {
          // 任何失败都转成「错误结果」回给模型，让它有机会自我纠错。
          content = err instanceof Error ? err.message : String(err);
          isError = true;
        }
      }

      // 钩子②·执行后 tool_result（管线型）：扩展可改写结果（截断 / 脱敏 / 格式化）。
      const after = await hooks.emitToolResult({ name: tc.name, content, isError });
      if (after.content !== content) {
        emit({ phase: "hook_fired", hook: "tool_result", tool: tc.name, action: "mutate", detail: "结果被扩展改写" });
        content = after.content;
      }

      // 工具结果作为独立的 toolResult 消息入列，用 toolCallId 关联发起的调用。
      context.messages.push({
        role: "toolResult",
        toolCallId: tc.id,
        toolName: tc.name,
        content,
        isError,
        timestamp: Date.now(),
      });
      emit({
        phase: "tool_result",
        toolCallId: tc.id,
        name: tc.name,
        content,
        isError,
        durationMs: Date.now() - toolStart,
      });
    }
    // 工具结果已回灌 -> while 顶部再问一轮，这就是 agent 自主循环的全部魔法。
  }

  // 3. 收尾：报告总轮数、累计用量与总耗时。
  emit({ phase: "agent_done", turns: turn, usage, durationMs: Date.now() - startTime });
}
