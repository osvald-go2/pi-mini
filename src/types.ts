/**
 * pi-mini 的统一类型定义 —— 整个系统的「契约层」。
 *
 * 对照 pi 原版：packages/ai/src/types.ts。
 * 为教学做了简化：
 *  - content block 只保留 text / toolCall（去掉 thinking / image）。
 *  - ToolResultMessage.content 用纯字符串（pi 用 content block 数组）。
 *  - 工具参数 schema 直接用 JSON Schema（pi 用 TypeBox），省掉一层转换。
 */

// ===================== 1. Content Block =====================
// 一切「内容」都是带 type 字段的块。

export interface TextContent {
  type: "text";
  text: string;
}

export interface ToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** assistant 消息的内容：文本块与工具调用块的混合。 */
export type AssistantContent = TextContent | ToolCall;

// ===================== 2. 统一消息格式 =====================
// 一条消息是三种角色之一。注意：工具「调用」在 assistant 消息里，
// 工具「结果」是独立的一条 toolResult 消息，用 toolCallId 关联。

export interface UserMessage {
  role: "user";
  content: string;
  timestamp: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContent[];
  model: string;
  usage: Usage;
  stopReason: StopReason;
  errorMessage?: string;
  timestamp: number;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string; // 对应发起调用的 ToolCall.id
  toolName: string;
  content: string; // 给模型看的结果文本
  isError: boolean;
  timestamp: number;
}

export type Message = UserMessage | AssistantMessage | ToolResultMessage;

/** "toolUse" 表示模型想调工具、需要执行后继续 —— 这是循环要不要继续转的信号。 */
export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export interface Usage {
  input: number; // = cacheHit + cacheMiss
  output: number;
  total: number;
  /** 命中 prompt 缓存的 token（DeepSeek: prompt_cache_hit_tokens），更便宜。 */
  cacheHit: number;
  /** 未命中、按全价计的 prompt token（DeepSeek: prompt_cache_miss_tokens）。 */
  cacheMiss: number;
}

/**
 * 翻译成 DeepSeek（OpenAI 兼容）后的「线上消息」形态 —— 真正发给厂商的消息类型。
 * 注意它和上面的统一 Message 不同：system 是独立 role，工具结果用 role:"tool"。
 * provider.ts 负责把统一 Message 翻译成 WireMessage。
 * 教学点：同一段对话，在「统一层」和「厂商线上层」各有不同的消息类型。
 */
export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

// ===================== 3. 流式事件协议 =====================
// 调 LLM 返回的不是 Promise，而是一串事件。每个增量事件都带一份
// 「累积到当前的完整消息 partial」，上层可直接拿去替换渲染。
// 对照 pi：packages/ai/src/types.ts 的 AssistantMessageEvent。

export type AssistantMessageEvent =
  | { type: "start"; partial: AssistantMessage }
  | { type: "text_delta"; delta: string; partial: AssistantMessage }
  | { type: "toolcall_delta"; delta: string; partial: AssistantMessage }
  | { type: "done"; reason: "stop" | "length" | "toolUse"; message: AssistantMessage }
  | { type: "error"; reason: "aborted" | "error"; error: AssistantMessage };

// ===================== 4. 工具定义 =====================
// 对照 pi：Tool（ai 层）+ AgentTool（agent 层，带 execute）合并成一个。

export interface JSONSchema {
  type: "object";
  properties: Record<string, { type: string; description?: string; items?: unknown }>;
  required?: string[];
}

/**
 * 工具执行时拿到的运行时上下文。对照 pi：execute(id, params, signal, onUpdate, ctx)。
 * 教学要点：把它独立出来，工具才能「中断」「流式回报进度」「读沙箱根目录」——
 * 其中 onUpdate 是 subagent 把子进度无缝刷回父对话的物理基础。
 * 内置工具（bash/read/write）用不到 ctx，实现时可少接这个形参（TS 允许函数少接参数）。
 */
export interface ToolCtx {
  /** 工具的工作目录（沙箱根）。 */
  cwd: string;
  /** 中断信号：客户端断开 / 上层取消时触发，工具应尽快收手。 */
  signal?: AbortSignal;
  /** 流式回报中间进度（同一个工具结果被高频刷新）。subagent 用它把子进度回灌父对话。 */
  onUpdate?: (partial: string) => void;
}

export interface Tool {
  name: string;
  description: string;
  /** 直接就是发给 DeepSeek 的 JSON Schema，无需再转换。 */
  parameters: JSONSchema;
  /** 执行工具，返回给模型看的纯文本结果。失败请 throw（循环会捕获并转成 error 结果）。 */
  execute: (args: Record<string, unknown>, ctx: ToolCtx) => Promise<string>;
}

// ===================== 5. Agent 上下文 =====================

export interface AgentContext {
  systemPrompt: string;
  messages: Message[];
  tools: Tool[];
}

// ===================== 6. 教学事件 =====================
// 驱动前端「流程可视化」的事件。agent-loop 在每个关键环节 emit 一个，
// server 通过 SSE 推给浏览器。这是 pi-mini 为教学新增的一层（pi 用更
// 通用的 AgentEvent）。

export type TeachEvent =
  | { phase: "user_input"; text: string }
  // 启动时报告本次加载了哪些扩展（来自 extensions/ 目录）。
  | { phase: "extensions_loaded"; names: string[] }
  | {
      phase: "build_request";
      systemPrompt: string;
      messages: Message[]; // 统一格式的对话历史
      requestMessages: WireMessage[]; // 翻译成 DeepSeek 后真正发出的消息（各类型）
      tools: { name: string; description: string }[];
      turn: number;
    }
  | { phase: "llm_start"; model: string; turn: number }
  | { phase: "text_delta"; delta: string }
  | { phase: "toolcall_delta"; delta: string }
  // durationMs：本次 LLM 调用总耗时；ttftMs：首个 token 到达耗时（time-to-first-token）。
  | { phase: "llm_done"; message: AssistantMessage; durationMs: number; ttftMs: number }
  | { phase: "tool_start"; toolCallId: string; name: string; args: Record<string, unknown> }
  | { phase: "tool_approved"; toolCallId: string; name: string }
  // 某个钩子在主循环里「无缝接入」并改变了流程：block（拦截工具）或 mutate（改写结果）。
  | { phase: "hook_fired"; hook: "tool_call" | "tool_result"; tool: string; action: "block" | "mutate"; detail: string }
  // 工具执行过程中通过 ctx.onUpdate 回报的中间进度（subagent 的子进度就走这里）。
  | { phase: "tool_update"; toolCallId: string; name: string; partial: string }
  // durationMs：该工具的执行耗时。
  | { phase: "tool_result"; toolCallId: string; name: string; content: string; isError: boolean; durationMs: number }
  | { phase: "loop_decision"; hasToolCalls: boolean; turn: number }
  // durationMs：整条主链路的总耗时。
  | { phase: "agent_done"; turns: number; usage: Usage; durationMs: number }
  | { phase: "error"; message: string };
