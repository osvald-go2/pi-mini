/**
 * DeepSeek（OpenAI 兼容）provider —— 厂商「翻译层」。
 *
 * 对照 pi 原版：packages/ai/src/providers/openai-completions.ts。
 * 职责：把统一格式（AgentContext）翻译成厂商 HTTP 请求；
 *       再把厂商返回的 SSE 流翻译回统一事件流（AssistantMessageEvent）。
 */

import { config } from "./config.ts";
import { AssistantMessageEventStream } from "./event-stream.ts";
import type {
  AgentContext,
  AssistantMessage,
  StopReason,
  TextContent,
  ToolCall,
  WireMessage,
} from "./types.ts";

// ===================== OpenAI 兼容请求体的局部类型 =====================
// 消息形态复用 types.ts 的 WireMessage（线上消息类型）。

interface OpenAIRequestBody {
  model: string;
  stream: true;
  max_tokens: number;
  messages: WireMessage[];
  tools?: { type: "function"; function: { name: string; description: string; parameters: unknown } }[];
}

// ===================== 厂商 SSE chunk 的局部类型 =====================

interface DeltaToolCall {
  index: number;
  id?: string;
  type?: "function";
  function?: { name?: string; arguments?: string };
}

interface ChunkDelta {
  content?: string;
  tool_calls?: DeltaToolCall[];
}

interface ChunkChoice {
  delta?: ChunkDelta;
  finish_reason?: string | null;
}

interface StreamChunk {
  choices?: ChunkChoice[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_cache_hit_tokens?: number; // DeepSeek 自动 prompt 缓存命中数
    prompt_cache_miss_tokens?: number;
  };
}

// ===================== 翻译：统一消息 -> DeepSeek 线上消息 =====================
// 对照 pi：providers/openai-completions.ts 里的 messagesToOpenAI。
// 导出给 agent-loop 用，便于在前端展示「翻译成厂商格式后的各类型消息」。

export function toWireMessages(context: AgentContext): WireMessage[] {
  const out: WireMessage[] = [];
  // system prompt 作为首条 system 消息（pi 同样把它前置）。
  if (context.systemPrompt) {
    out.push({ role: "system", content: context.systemPrompt });
  }
  for (const msg of context.messages) {
    if (msg.role === "user") {
      out.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      // 把所有 text 块拼成字符串，所有 toolCall 块映射成 OpenAI tool_calls。
      const text = msg.content
        .filter((b): b is TextContent => b.type === "text")
        .map((b) => b.text)
        .join("");
      const toolCalls = msg.content
        .filter((b): b is ToolCall => b.type === "toolCall")
        .map((b) => ({
          id: b.id,
          type: "function" as const,
          function: { name: b.name, arguments: JSON.stringify(b.arguments) },
        }));
      const am: WireMessage = { role: "assistant", content: text };
      if (toolCalls.length > 0) am.tool_calls = toolCalls;
      out.push(am);
    } else {
      // toolResult -> role:"tool"，用 tool_call_id 关联发起的调用。
      out.push({ role: "tool", tool_call_id: msg.toolCallId, content: msg.content });
    }
  }
  return out;
}

// 把厂商 finish_reason 映射成统一 StopReason。
function mapStopReason(finish: string): StopReason {
  if (finish === "tool_calls") return "toolUse";
  if (finish === "length") return "length";
  return "stop";
}

/**
 * 发起一次流式补全。即发即回：同步 new 一个事件流并 return，
 * 真正的网络与解析放进自执行 async 函数里异步推送事件。
 */
export function streamDeepSeek(context: AgentContext, signal?: AbortSignal): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();

  // 累积中的完整消息：每个增量事件都带它，上层可直接替换渲染。
  const partial: AssistantMessage = {
    role: "assistant",
    content: [],
    model: config.model,
    usage: { input: 0, output: 0, total: 0, cacheHit: 0, cacheMiss: 0 },
    stopReason: "stop",
    timestamp: Date.now(),
  };

  void (async () => {
    try {
      const body: OpenAIRequestBody = {
        model: config.model,
        stream: true,
        max_tokens: 2048,
        messages: toWireMessages(context),
      };
      if (context.tools.length > 0) {
        body.tools = context.tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }));
      }

      const res = await fetch(config.baseUrl + "/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
      });

      // 先广播 start，让上层知道一条 assistant 消息开始累积。
      stream.push({ type: "start", partial });

      if (!res.ok || !res.body) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`HTTP ${res.status}: ${errText}`);
      }

      // 当前正在累积的 text 块引用；遇到新文本时若不存在则创建。
      let currentText: TextContent | null = null;
      // 按 index 维护 toolCall 块，及其 arguments 片段字符串缓冲。
      const toolBlocks = new Map<number, ToolCall>();
      const argBuffers = new Map<number, string>();

      // ===================== SSE 解析：按行切分，缓冲不完整行 =====================
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? ""; // 最后一段可能不完整，留待下次

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const data = line.slice(line.indexOf(":") + 1).trim();
          if (data === "[DONE]") continue;

          const chunk = JSON.parse(data) as StreamChunk;
          const choice = chunk.choices?.[0];
          const delta = choice?.delta;

          // 文本增量：追加到当前 text 块，并 emit text_delta。
          if (delta?.content) {
            if (!currentText) {
              currentText = { type: "text", text: "" };
              partial.content.push(currentText);
            }
            currentText.text += delta.content;
            stream.push({ type: "text_delta", delta: delta.content, partial });
          }

          // 工具调用增量：首次见到某 index 时建块，之后只累积 arguments 片段。
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              let block = toolBlocks.get(tc.index);
              if (!block) {
                block = { type: "toolCall", id: tc.id ?? "", name: tc.function?.name ?? "", arguments: {} };
                toolBlocks.set(tc.index, block);
                argBuffers.set(tc.index, "");
                partial.content.push(block);
              }
              const piece = tc.function?.arguments;
              if (piece) {
                argBuffers.set(tc.index, (argBuffers.get(tc.index) ?? "") + piece);
                stream.push({ type: "toolcall_delta", delta: piece, partial });
              }
            }
          }

          // usage：末尾 chunk 携带，写回 partial.usage。
          if (chunk.usage) {
            const hit = chunk.usage.prompt_cache_hit_tokens ?? 0;
            partial.usage = {
              input: chunk.usage.prompt_tokens,
              output: chunk.usage.completion_tokens,
              total: chunk.usage.total_tokens,
              cacheHit: hit,
              cacheMiss: chunk.usage.prompt_cache_miss_tokens ?? chunk.usage.prompt_tokens - hit,
            };
          }

          // finish_reason：决定 stopReason，并把缓冲的 arguments JSON.parse 回填。
          if (choice?.finish_reason) {
            partial.stopReason = mapStopReason(choice.finish_reason);
            for (const [index, block] of toolBlocks) {
              const raw = argBuffers.get(index) ?? "";
              try {
                block.arguments = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
              } catch {
                block.arguments = {};
              }
            }
          }
        }
      }

      // 正常结束：done 的 reason 只能是 stop/length/toolUse。
      const reason: "stop" | "length" | "toolUse" =
        partial.stopReason === "length" ? "length" : partial.stopReason === "toolUse" ? "toolUse" : "stop";
      stream.push({ type: "done", reason, message: partial });
    } catch (err) {
      // 出错（含 abort、HTTP 非 2xx）：转成统一 error 事件。
      const reason: "aborted" | "error" = signal?.aborted ? "aborted" : "error";
      partial.stopReason = reason;
      partial.errorMessage = err instanceof Error ? err.message : String(err);
      stream.push({ type: "error", reason, error: partial });
    }
  })();

  return stream;
}
