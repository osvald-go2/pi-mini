# Pi Agent Harness 核心架构调研报告

> 目标：理解 pi（earendil-works/pi）的核心架构与「主链路」，为自己实现一个简化版 agent 打底。
> 代码版本：仓库 clone 于 2026-06-19，`version 0.0.3`。
> 全文「文件:行号」均指向本地 clone 的 `pi-source/` 目录。

---

## 〇、一句话概括

> pi 的本质是一个 **「把对话消息转成 LLM 请求 → 流式解析回包 → 执行工具 → 把工具结果塞回对话 → 再请求」的循环**，外面包了三层：
> **统一多厂商 LLM 接口**（pi-ai）、**带状态与生命周期的 agent 循环**（pi-agent-core）、**具体工具 + 会话持久化 + CLI**（pi-coding-agent）。

主链路（main chain）就是中间那一句循环。理解它，就理解了 80% 的 agent 工程。

---

## 一、整体分层与包结构

pi 是一个 npm monorepo，4 个包，依赖方向单向自底向上：

```
┌─────────────────────────────────────────────────────────────┐
│  pi-coding-agent   (CLI / 交互模式 / 工具实现 / 会话编排)      │  应用层
│  - core/tools/{bash,read,edit,write,grep}.ts  内置工具        │
│  - core/agent-session.ts                      会话编排(3148行) │
│  - core/system-prompt.ts                      系统提示组装     │
│  - modes/interactive/*                        TUI 交互          │
├─────────────────────────────────────────────────────────────┤
│  pi-agent-core     (agent 运行时)                             │  运行时层
│  - agent-loop.ts    ★主链路核心循环 (748行)                   │
│  - agent.ts         Agent 类：状态/队列/生命周期封装           │
│  - harness/*        会话树持久化 / 上下文压缩 / 系统提示模板    │
├─────────────────────────────────────────────────────────────┤
│  pi-ai             (统一多厂商 LLM API)                       │  LLM 抽象层
│  - stream.ts        统一入口 stream()/streamSimple()          │
│  - types.ts         统一消息/事件/工具类型                     │
│  - providers/*      anthropic / openai / google / bedrock...  │
├─────────────────────────────────────────────────────────────┤
│  pi-tui            (终端 UI 库，差分渲染) — 主链路无关，可略    │
└─────────────────────────────────────────────────────────────┘
```

各包对外导出入口分别是 `packages/ai/src/base.ts`、`packages/agent/src/base.ts`，看这两个文件就知道每层暴露了什么。

**关键设计哲学**（来自官方 docs/index.md）：
> "Pi is a minimal terminal coding harness. It is designed to stay small at the core while being extended through TypeScript extensions, skills, prompt templates, themes."

即：**核心极小，靠 extension/skill/hook 扩展**。这点对你写简化版很重要——先把那个「小核心」抓住。

---

## 二、AI 抽象层（pi-ai）：统一一切厂商

这一层的价值：**让上层只面对一种消息格式、一种流式事件协议、一种工具格式**，厂商差异全部在这层抹平。

### 2.1 统一消息格式 `Message`

`packages/ai/src/types.ts:293-324`。一条消息是三种角色之一的联合：

```typescript
export type Message = UserMessage | AssistantMessage | ToolResultMessage;

export interface UserMessage {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  timestamp: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: (TextContent | ThinkingContent | ToolCall)[];  // ★ 关键：assistant 的内容是块数组
  api: Api;
  provider: Provider;
  model: string;
  usage: Usage;
  stopReason: StopReason;
  errorMessage?: string;
  timestamp: number;
  // ...responseId / responseModel / diagnostics 等省略
}

export interface ToolResultMessage<TDetails = any> {
  role: "toolResult";
  toolCallId: string;     // ★ 与发起调用的 ToolCall.id 对应
  toolName: string;
  content: (TextContent | ImageContent)[];  // 给模型看的结果（可含图片）
  details?: TDetails;     // 给 UI/日志看的结构化数据，不进 LLM
  isError: boolean;
  timestamp: number;
}
```

**Content Block**（`types.ts:244-272`）——一切内容都是带 `type` 字段的块：

```typescript
interface TextContent     { type: "text";     text: string; textSignature?: string; }
interface ThinkingContent { type: "thinking"; thinking: string; thinkingSignature?: string; redacted?: boolean; }
interface ImageContent    { type: "image";    data: string; mimeType: string; }  // data 是 base64
interface ToolCall        { type: "toolCall"; id: string; name: string; arguments: Record<string, any>; }
```

> **设计要点**：assistant 消息天然是「多块混合」的——可以同时含 thinking、text、若干 toolCall。工具结果是**独立的一条 `toolResult` 消息**，不塞回 assistant 消息里。这种「调用 → 结果分两条消息」的结构和 Anthropic/OpenAI 的 API 形态一致，转换最省事。

`StopReason`（`types.ts:291`）：`"stop" | "length" | "toolUse" | "error" | "aborted"`。其中 `"toolUse"` 表示「模型想调工具，需要你执行后继续」——这是循环继续的信号。

`Usage`（`types.ts:274-289`）：含 `input/output/cacheRead/cacheWrite/totalTokens` 和对应 `cost`，成本由 `models.ts` 的 `calculateCost()` 按模型单价算出。

### 2.2 流式事件协议 `AssistantMessageEvent`

调用 LLM 返回的不是一个 Promise，而是一个**可异步迭代的事件流**。事件类型（`types.ts:368-381`）：

```typescript
export type AssistantMessageEvent =
  | { type: "start"; partial: AssistantMessage }
  | { type: "text_start" | "text_delta" | "text_end"; contentIndex; delta?/content?; partial }
  | { type: "thinking_start" | "thinking_delta" | "thinking_end"; ... }
  | { type: "toolcall_start" | "toolcall_delta" | "toolcall_end"; ...; toolCall? }
  | { type: "done";  reason: "stop"|"length"|"toolUse"; message: AssistantMessage }
  | { type: "error"; reason: "aborted"|"error";        error:   AssistantMessage };
```

**协议合约**（很重要，自己实现时要遵守）：
1. 第一个事件必为 `start`；
2. 中间是各种 `*_delta`（每个事件都带一个**累积到当前的 `partial` 完整消息**，方便上层直接替换渲染）；
3. 必须以 `done` 或 `error` 终止；
4. **错误不抛异常**，而是编码进流：以 `error` 事件 + `stopReason: "error"/"aborted"` 的 AssistantMessage 结束。

承载这个协议的是一个通用小工具 `EventStream<T, R>`（`packages/ai/src/utils/event-stream.ts`，全文仅 67 行，**强烈建议照抄**）：

```typescript
export class EventStream<T, R = T> implements AsyncIterable<T> {
  // push(event) 推事件；满足 isComplete(event) 时解析 finalResult
  // [Symbol.asyncIterator] 支持 for await...of
  // result(): Promise<R> 拿最终结果
}
```

它同时支持两种消费方式：`for await (const ev of stream)` 实时拿增量，或 `await stream.result()` 只拿最终结果。一份数据，两种用法——这是整个 pi 流式设计的基石。

### 2.3 统一入口 `stream()` / `streamSimple()`

`packages/ai/src/stream.ts`（仅 70 行）：

```typescript
export function streamSimple(model, context, options?): AssistantMessageEventStream {
  const provider = resolveApiProvider(model.api);   // 按 model.api 找到注册的 provider
  return provider.streamSimple(model, context, withEnvApiKey(model, options));
}
```

输入是三件套：
- `model: Model<TApi>` —— 模型元数据（id、api、定价、上下文窗口、是否支持 reasoning 等，`types.ts:579-609`）；
- `context: Context` —— `{ systemPrompt?, messages: Message[], tools?: Tool[] }`（`types.ts:355-359`）；
- `options` —— apiKey、signal、reasoning level 等。

`stream`（完整版）暴露 provider 专有选项；`streamSimple` 是简化版，自动处理 thinking level 映射等。**上层 agent loop 用的是 `streamSimple`。**

### 2.4 Provider 抽象

一个 provider 只需实现（`api-registry.ts:23-27`）：

```typescript
export interface ApiProvider<TApi, TOptions> {
  api: TApi;
  stream: StreamFunction<TApi, TOptions>;
  streamSimple: StreamFunction<TApi, SimpleStreamOptions>;
}
// StreamFunction = (model, context, options?) => AssistantMessageEventStream
```

注册方式（如 `providers/anthropic.ts`）：

```typescript
export function register() {
  registerApiProvider({ api: "anthropic-messages", stream: streamAnthropic, streamSimple: streamSimpleAnthropic });
}
```

provider 内部做三件事（以 `anthropic.ts` 为例，1251 行）：
1. **构造请求** `buildParams()`：把统一 `Message[]` → Anthropic SDK 的 `MessageParam[]`（`convertMessages`），把统一 `Tool[]` → Anthropic `tools`（`convertTools`），处理 system / thinking / cache_control；
2. **解析 SSE 流**：`iterateSseMessages` 逐行解析 SSE，把 Anthropic 的 `content_block_start/delta/stop`、`message_delta` 等事件 **翻译成统一的 `AssistantMessageEvent`** 推进 stream；工具参数 JSON 用 `parseStreamingJson()` 增量解析；
3. **映射 stop reason / usage**：`mapStopReason()` 把 `end_turn→stop`、`tool_use→toolUse`、`max_tokens→length` 等。

> **对你的启示**：写简化版时，provider 抽象可以先只做 1 个（直接对接 Anthropic 或 OpenAI 的 SDK），但**一定要保留「provider 内部把厂商事件翻译成你自己的统一事件」这个边界**，否则上层会被厂商细节污染。

### 2.5 工具定义 `Tool`

`types.ts:349-353`，用 **TypeBox**（`@sinclair/typebox`，JSON-Schema 兼容）描述参数：

```typescript
export interface Tool<TParameters extends TSchema = TSchema> {
  name: string;
  description: string;
  parameters: TParameters;   // TypeBox schema，等价于 JSON Schema
}
```

请求时 `parameters` 转成各厂商的 `input_schema` / `function.parameters`。LLM 回包里的 tool call 经 `validateToolArguments()`（`utils/validation.ts:292`）按 schema 校验+类型强制转换（`Value.Convert`），失败则抛出带详细路径的错误。

---

## 三、Agent 运行时核心：主链路心脏 `agent-loop.ts`

**这是整篇报告最重要的部分。** `packages/agent/src/agent-loop.ts`（748 行）就是「主链路」本身。

### 3.1 核心数据结构（`packages/agent/src/types.ts`）

```typescript
// AgentMessage = LLM 消息 + 应用自定义消息（通过 declaration merging 扩展）
export type AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages];

// 传给循环的上下文快照
export interface AgentContext {
  systemPrompt: string;
  messages: AgentMessage[];
  tools?: AgentTool<any>[];
}

// 工具：在 ai 的 Tool 基础上加了 execute（带 onUpdate 流式回调）
export interface AgentTool<TParameters, TDetails> extends Tool<TParameters> {
  label: string;
  prepareArguments?: (args: unknown) => Static<TParameters>;  // 校验前的兼容修整
  execute: (toolCallId, params, signal?, onUpdate?) => Promise<AgentToolResult<TDetails>>;
  executionMode?: "sequential" | "parallel";
}

export interface AgentToolResult<T> {
  content: (TextContent | ImageContent)[];  // 给模型
  details: T;                                // 给 UI/日志
  terminate?: boolean;                       // 提示：本批工具后停止
}
```

### 3.2 控制流：双层循环（runLoop，`agent-loop.ts:155-269`）

```
runAgentLoop(prompts, context, config)
  └─ emit agent_start / turn_start / (prompt 的 message_start/end)
  └─ runLoop():
       外层 while(true)：  ← 用于「agent 本来要停了，但 followUp 队列里还有消息」
         内层 while(hasMoreToolCalls || pendingMessages.length > 0):
           1. 注入 pendingMessages（steering 消息）到 context
           2. message = streamAssistantResponse(...)        ← 调 LLM，流式拿完整 assistant 消息
           3. if stopReason ∈ {error, aborted}: emit turn_end+agent_end, return
           4. toolCalls = message.content.filter(type==="toolCall")
           5. if toolCalls 非空:
                executeToolCalls(...) → toolResults[]         ← 执行工具
                把每个 toolResult push 进 context 和 newMessages
                hasMoreToolCalls = !terminate                 ← 有工具结果就还要再问一轮
           6. emit turn_end(message, toolResults)
           7. prepareNextTurn?()    ← 可换 model / thinkingLevel / context
           8. if shouldStopAfterTurn?(): emit agent_end, return
           9. pendingMessages = getSteeringMessages?()        ← 取实时插入的消息
         内层结束（没有更多工具调用，没有 steering）
         followUp = getFollowUpMessages?()
         if followUp 非空: pendingMessages = followUp; continue 外层
         else break
  └─ emit agent_end(newMessages)
```

**理解关键**：
- **「有工具调用 → 执行 → 再问一轮」就是 agent 自主循环的全部魔法**（步骤 4-5）。模型 `stopReason==="toolUse"` 时 content 里有 toolCall，执行完把结果塞回去再 `stream` 一次，直到模型不再要求工具（`stopReason==="stop"`）。
- 一个 **turn** = 一次 assistant 响应 + 它触发的工具执行。
- **steering / followUp 双队列**是 pi 的特色：
  - `steering`：agent 干活中途，用户插话 → 在**下一次 LLM 调用前**注入（不打断当前工具执行）；
  - `followUp`：agent 本来要停了 → 取出排队消息，继续干。
  - 简化版可以先**完全不做这两个队列**，只留单层循环。

### 3.3 调 LLM：`streamAssistantResponse`（`agent-loop.ts:275-368`）

这是 `AgentMessage[]` → `Message[]` 的唯一转换点：

```typescript
let messages = context.messages;
if (config.transformContext) messages = await config.transformContext(messages, signal); // 可裁剪上下文
const llmMessages = await config.convertToLlm(messages);   // ★ AgentMessage[] → Message[]，过滤掉 UI-only 消息
const llmContext = { systemPrompt: context.systemPrompt, messages: llmMessages, tools: context.tools };
const response = streamFn(config.model, llmContext, { ...config, apiKey, signal });

for await (const event of response) {
  switch (event.type) {
    case "start": context.messages.push(event.partial); emit message_start; break;
    case "*_delta" / "*_start" / "*_end":
        context.messages[last] = event.partial;   // 就地替换为最新累积版本
        emit message_update; break;
    case "done" / "error":
        const finalMessage = await response.result();
        context.messages[last] = finalMessage;
        emit message_end; return finalMessage;
  }
}
```

`convertToLlm` 默认实现（`agent.ts:31-35`）就是「只保留 user/assistant/toolResult 三种角色」。应用层（coding-agent）可以扩展自定义消息类型（如压缩摘要、UI 通知），并在这里决定哪些进 LLM、哪些过滤掉。

### 3.4 执行工具：`executeToolCalls`（`agent-loop.ts:373-516`）

支持 **sequential / parallel** 两种模式（默认 parallel）。每个工具调用走三段式：

```
prepareToolCall    (agent-loop.ts:562)
  ├─ 找到 tool（找不到 → 立即 error 结果）
  ├─ prepareArguments?() 修整参数
  ├─ validateToolArguments() 按 schema 校验
  └─ config.beforeToolCall?()  ← ★权限钩子：返回 {block:true} 就拦截，产出 error 结果
executePreparedToolCall  (agent-loop.ts:628)
  └─ tool.execute(id, args, signal, onUpdate)   ← onUpdate 推 tool_execution_update（流式工具进度）
       异常被捕获 → 转成 error 结果（不让单个工具崩掉整个循环）
finalizeExecutedToolCall (agent-loop.ts:671)
  └─ config.afterToolCall?()  ← ★后置钩子：可改写 content/details/isError/terminate
→ createToolResultMessage()：组装成 ToolResultMessage（带 toolCallId 关联）
```

**parallel 模式细节**（`agent-loop.ts:451-516`）：先**顺序** prepare（保证 beforeToolCall 审批顺序确定），再 `Promise.all` **并发** execute，最后**按 assistant 里的原始顺序**产出 toolResult 消息。这样兼顾并发性能与结果顺序稳定。

**批量终止**：只有当一批工具**全部** `terminate===true` 时才提前结束循环（`shouldTerminateToolBatch`, `agent-loop.ts:544`）。

### 3.5 事件系统：UI 与逻辑解耦的关键

整条链路通过 `emit(event)` 对外广播事件（`AgentEvent`, `types.ts:408-423`）：

```
agent_start
  turn_start
    message_start / message_update(流式) / message_end   ← user/assistant/toolResult 都发
    tool_execution_start / tool_execution_update / tool_execution_end
  turn_end(message, toolResults)
  ...（多个 turn）
agent_end(messages)
```

UI 只订阅事件、不碰循环逻辑。这是「逻辑与渲染分离」的标准做法，自己写时务必照搬这个思路。

### 3.6 `Agent` 类：给循环加状态（`agent.ts`，557 行）

`runAgentLoop` 是纯函数式的（无状态）；`Agent` 类在外面包了状态管理：

- **持有 transcript**：`state.messages`、`state.tools`、`state.model`、`state.systemPrompt`；
- **生命周期**：`prompt()` / `continue()` 启动一次 run，`runWithLifecycle` 管理 `AbortController` 和 `isStreaming` 状态，保证同时只有一个 run（`activeRun`）；
- **队列**：`steer()` / `followUp()` 入队，`PendingMessageQueue` 支持 `all` / `one-at-a-time` 两种 drain 模式；
- **把自己的状态/钩子打包成 `AgentLoopConfig`** 喂给 `runAgentLoop`（`createLoopConfig`, `agent.ts:422`）；
- **`processEvents`**：消费循环事件，更新内部 state（如 message_end 时把消息 push 进 transcript），再转发给所有订阅者。

`AgentLoopConfig`（`types.ts:135-277`）是循环的全部「可插拔点」，值得通读。核心可选钩子：
| 钩子 | 作用 |
|---|---|
| `convertToLlm` (必填) | AgentMessage[] → Message[] |
| `transformContext` | LLM 调用前裁剪/注入上下文（上下文窗口管理） |
| `beforeToolCall` | 工具执行前审批/拦截（权限系统挂这里） |
| `afterToolCall` | 工具结果改写 |
| `shouldStopAfterTurn` | 每 turn 后是否优雅停止（如上下文将满） |
| `prepareNextTurn` | 下一轮换 model / thinking level / context |
| `getSteeringMessages` / `getFollowUpMessages` | 取队列消息 |
| `getApiKey` | 动态解析 API key（应对 OAuth token 过期） |

---

## 四、Harness 层：会话持久化 / 上下文压缩 / 系统提示

`packages/agent/src/harness/`。`AgentHarness`（`agent-harness.ts`, 1064 行）在 `Agent` 之上再封装，负责**跨多次 run 的持久化与上下文治理**。简化版可暂不实现，但思路值得知道。

### 4.1 会话树（Session Tree）+ JSONL 持久化

会话不是线性数组，而是一棵**树**（支持分支/fork/回到历史某点重开）。

- **存储**：`SessionStorage` 接口（`harness/types.ts:440-454`），主实现 `JsonlSessionStorage`：**第 1 行是 session header，之后每行一个 `SessionTreeEntry`**（append-only JSONL，崩溃安全、易 diff）。
- **节点类型** `SessionTreeEntry`：`message`（user/assistant/toolResult）、`compaction`（压缩摘要）、`branch_summary`（分支摘要）、`model_change` / `thinking_level_change`（配置变更）、`leaf`（当前活跃分支指针）等。
- **恢复会话**：从 leaf 沿 `parentId` 回溯到 root，`buildSessionContext()`（`session.ts`）重建出 `{ messages, thinkingLevel, model, activeToolNames }`。若路径上有 compaction，则从 `firstKeptEntryId` 之后开始 + 一条摘要消息。

详见 docs/session-format.md。

### 4.2 上下文压缩（Compaction）

防止上下文超出窗口（`harness/compaction/compaction.ts`）：

- **触发**：`shouldCompact(contextTokens, contextWindow, settings)` —— `contextTokens > contextWindow - reserveTokens`（默认 reserve 16384，保留最近 20000 tokens）；
- **流程**：`prepareCompaction()` 用 `findCutPoint()` 在**合法消息边界**（不能切在工具调用和它的结果之间）选切点 → `generateSummary()` 调 LLM 把旧消息总结成结构化 markdown（Goal / Progress / Key Decisions / Next Steps / Critical Context + 读过/改过的文件列表）→ `appendCompaction()` 存成一个 compaction 节点；
- **增量更新**：已有摘要时用 `UPDATE_SUMMARIZATION_PROMPT` 在旧摘要上增量更新，而非重头总结。
- Token 估算是粗略启发式：`chars/4`，图片按固定值。

详见 docs/compaction.md。

### 4.3 系统提示组装（coding-agent 层最实在）

`packages/coding-agent/src/core/system-prompt.ts` 的 `buildSystemPrompt()` 给出了**真实可抄的系统提示模板**（`system-prompt.ts:130-147`）：

```
You are an expert coding assistant operating inside pi, a coding agent harness.
You help users by reading files, executing commands, editing code, and writing new files.

Available tools:
- read: Read file contents
- bash: Execute bash commands (ls, grep, find, etc.)
- edit: Edit files with targeted replacements
- write: Create or overwrite files

In addition to the tools above, you may have access to other custom tools depending on the project.

Guidelines:
- <按激活的工具动态拼接，如「Use read to examine files instead of cat or sed.」>
- Be concise in your responses
- Show file paths clearly when working with files

<project_context>  ← 注入 CLAUDE.md / AGENTS.md 等项目上下文
...
</project_context>

<available_skills> ... </available_skills>   ← skills 列表

Current date: 2026-06-19
Current working directory: /path/to/cwd
```

要点：
- **工具说明随激活工具集动态生成**：每个工具自带 `promptSnippet`（进 Available tools 列表）和 `promptGuidelines`（进 Guidelines）。
- **末尾固定追加日期 + cwd**，这是给模型的环境锚点。
- 项目上下文文件（CLAUDE.md 等）和 skills 用 XML 包裹注入。

### 4.4 Skills 机制（按需能力）

skill = 一个目录下的 `SKILL.md`（frontmatter: name/description/disable-model-invocation + 正文指令）。加载后**只把 name+description 注入系统提示**，模型决定调用时才把完整正文喂进去（节省 token）。本质是「延迟加载的提示词片段」。简化版可跳过。

---

## 五、工具系统（coding-agent）

### 5.1 两种工具类型：`ToolDefinition` vs `AgentTool`

- **`AgentTool`**（pi-agent-core，见 §3.1）：循环真正调用的执行体，只关心 `name/description/parameters/execute`。
- **`ToolDefinition`**（`coding-agent/src/core/extensions/types.ts:435-482`）：在 AgentTool 基础上**增加 UI 渲染**（`renderCall` / `renderResult`）、`promptSnippet`、`promptGuidelines` 等。
- 两者用 `wrapToolDefinition()`（`tool-definition-wrapper.ts`）转换——执行时动态注入 `ExtensionContext`。

> 简化版只需要 `AgentTool` 那一层，渲染相关字段全部不要。

### 5.2 内置工具实现样例（参数都用 TypeBox）

```typescript
// bash.ts:24
const bashSchema = Type.Object({
  command: Type.String({ description: "Bash command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds" })),
});
// execute: spawn 子进程，OutputAccumulator 累积输出（支持流式 onUpdate + 超长落临时文件 + 截断）
// 返回 { content: [{type:"text", text: outputText}], details: { truncation, fullOutputPath } }

// read.ts:20  —— offset/limit 行范围；图片自动转 ImageContent；超长截断
// edit.ts:33  —— edits: [{oldText, newText}]，每条对「原始文件」精确匹配替换（非增量），返回 unified diff
// write.ts    —— 经 withFileMutationQueue 串行化同文件写，先 mkdir -p 再写
```

工具返回值的核心约定再强调一次：
- `content` = 给模型看的（文本/图片）；
- `details` = 给 UI / 日志的结构化数据，**不进 LLM**。
这个分离让「模型上下文」和「界面展示」互不污染。

### 5.3 工具权限/审批：三层

1. **配置层**：`noTools` / `tools`（白名单）/ `excludeTools`（黑名单），在构造时过滤；
2. **注册层**：`isAllowedTool(name)` 在刷新工具注册表时再过滤；
3. **执行层**：循环的 `beforeToolCall`（拦截/审批，返回 `{block:true}`）和 `afterToolCall`（改写结果）钩子——交互模式的「危险操作确认」就挂在 `beforeToolCall`。

> 注意：pi **核心默认不带沙箱**（README 明说），以当前用户权限运行；隔离靠容器化（Docker / Gondolin micro-VM）。这是它「核心极小」哲学的体现，也是你写简化版时要自己权衡的安全点。

### 5.4 扩展机制 & SDK（了解即可）

- **extensions**：用 jiti 运行时加载 TS 模块，通过 `api.registerTool()` / `api.on(event, handler)` 注册工具和事件钩子，捆绑了 pi-agent-core/pi-ai/typebox 等虚拟模块依赖。
- **SDK**：`core/sdk.ts` 的 `createAgentSession(options)` 是对外编程式入口，内部把 `Agent` + 工具注册 + 会话管理 + 扩展运行器全部组装好。`AgentSession.prompt()` / `steer()` / `compact()` 等是高层 API。

---

## 六、端到端主链路时序（一次 `pi "帮我修复 bug"`）

```
用户输入
  → CLI 解析 / 加载 model、auth、tools、CLAUDE.md、skills
  → buildSystemPrompt() 组装系统提示
  → AgentSession.prompt(text)
      → Agent.prompt() → runAgentLoop([userMessage], context, config)
          ┌─ 循环开始 ───────────────────────────────────────┐
          │ streamAssistantResponse:                          │
          │   convertToLlm(messages) → Message[]              │
          │   streamSimple(model, {systemPrompt, messages,    │
          │                        tools})                    │
          │     → provider 构造厂商请求 → SSE → 翻译成统一事件 │
          │   for await event: 累积 partial，emit message_*   │
          │   → 得到 AssistantMessage（含 thinking/text/      │
          │      toolCall 块）                                 │
          │ 若有 toolCall:                                     │
          │   executeToolCalls (prepare→execute→finalize)     │
          │     beforeToolCall 审批 → tool.execute → after    │
          │   → ToolResultMessage[] 塞回 context              │
          │ emit turn_end                                     │
          │ 还有工具结果 → 回到循环顶部再问一轮 ───────────────┘
          停止条件：模型 stopReason="stop"（不再要工具）
                    或 shouldStopAfterTurn / 全部 terminate
      → emit agent_end
  → 全程事件驱动 TUI 渲染；消息 append 进 JSONL 会话文件
  → （上下文将满时）compaction 压缩历史
```

---

## 七、自己写简化版的建议（落地路线）

### 7.1 最小可行内核（MVP，约 300-500 行）

抓住这 5 个东西，其余全砍：

1. **统一消息类型**：`UserMessage / AssistantMessage / ToolResultMessage` + 4 种 content block（text/thinking/toolCall/image，图片可先不要）。直接抄 §2.1。
2. **`EventStream<T,R>`**：照抄 `event-stream.ts`（67 行），这是流式的地基。
3. **一个 provider**：选 Anthropic 或 OpenAI，用官方 SDK 拿 SSE，**把厂商事件翻译成你自己的 `AssistantMessageEvent`**。先只支持 text + toolCall，thinking 可选。
4. **agent loop**：照 §3.2 的双层循环砍成**单层**即可：
   ```
   while (true) {
     msg = await streamAssistant(context)      // 调 LLM
     append msg to context
     toolCalls = msg.content.filter(toolCall)
     if (toolCalls.length === 0) break          // 模型不再要工具，结束
     for (tc of toolCalls) {
       result = await runTool(tc)               // 校验参数 → execute → 包成 toolResult
       append toolResult to context
     }
   }
   ```
5. **2-3 个工具**：`bash`、`read`、`write`（或 `edit`）。工具 = `{name, description, parameters(JSONSchema/Zod), execute(args)=>{content, details}}`。参数校验用 Zod 或 TypeBox。

> 这 5 件 + 一段系统提示（抄 §4.3），就能跑通「让模型读文件/跑命令/改代码」的完整 agent。

### 7.2 第二阶段（让它好用）

- **事件系统**：把循环里的关键点 `emit` 出来（message_start/update/end、tool_execution_*），UI 只订阅事件 → 实现逻辑与渲染分离。
- **`AbortSignal`**：贯穿 stream 和 tool.execute，支持 Ctrl-C 中断。
- **`beforeToolCall` 审批钩子**：危险操作（写文件、跑命令）执行前让用户确认。
- **会话持久化**：append-only JSONL，每行一条消息；重启能 resume。先做线性，不做树。
- **错误编码进流**：工具异常不崩循环（转 error toolResult）；LLM 错误转 error 事件。

### 7.3 第三阶段（进阶，可选）

- 上下文压缩（compaction）：超窗口时用 LLM 总结旧消息。抄 §4.2 思路。
- steering / followUp 队列：干活中途插话。
- 会话树 / 分支 / fork。
- skills、extensions、多 provider、parallel 工具执行、reasoning level。

### 7.4 关键取舍清单

| 一定要抄 | 可以简化 | 可以先砍 |
|---|---|---|
| 统一消息格式（含 toolCall/toolResult 分两条消息） | provider 只做 1 个 | 会话树（先线性） |
| EventStream + 流式事件协议 | 工具校验用 Zod 代替 TypeBox | compaction |
| 「有工具→执行→再问」核心循环 | 单层循环代替双层 | steering/followUp 队列 |
| 工具 content/details 分离 | 系统提示写死模板 | skills / extensions |
| 错误编码进流、不抛异常 | 渲染先用 console.log | parallel 工具执行 |
| beforeToolCall 审批钩子 | 持久化先用内存 | reasoning/thinking |

### 7.5 阅读原码的推荐顺序

1. `packages/ai/src/types.ts`（消息/事件类型）→ `utils/event-stream.ts`（流）→ `stream.ts`（入口）
2. `packages/agent/src/types.ts`（AgentMessage/Config）→ **`agent-loop.ts`（精读，主链路）** → `agent.ts`（状态封装）
3. `packages/ai/src/providers/faux.ts`（最简 provider，看接口契约）→ `providers/anthropic.ts`（真实 provider）
4. `packages/coding-agent/src/core/tools/{read,bash,edit}.ts`（工具）→ `core/system-prompt.ts`（提示）
5. 进阶：`harness/agent-harness.ts`、`harness/compaction/compaction.ts`、`harness/session/jsonl-storage.ts`

---

## 附：核心文件速查表

| 关注点 | 文件 | 行数 |
|---|---|---|
| ★ 主链路循环 | `packages/agent/src/agent-loop.ts` | 748 |
| Agent 状态封装 | `packages/agent/src/agent.ts` | 557 |
| Agent 核心类型/钩子 | `packages/agent/src/types.ts` | 423 |
| 统一消息/事件/工具类型 | `packages/ai/src/types.ts` | 616 |
| EventStream（流地基） | `packages/ai/src/utils/event-stream.ts` | 67 |
| 统一 LLM 入口 | `packages/ai/src/stream.ts` | 70 |
| 工具参数校验 | `packages/ai/src/utils/validation.ts` | - |
| Anthropic provider 样例 | `packages/ai/src/providers/anthropic.ts` | 1251 |
| 假 provider（看契约） | `packages/ai/src/providers/faux.ts` | 499 |
| 系统提示组装（真实模板） | `packages/coding-agent/src/core/system-prompt.ts` | 173 |
| bash / read / edit 工具 | `packages/coding-agent/src/core/tools/*.ts` | - |
| 会话编排（最大文件） | `packages/coding-agent/src/core/agent-session.ts` | 3148 |
| 上下文压缩 | `packages/agent/src/harness/compaction/compaction.ts` | - |
| 官方文档 | `packages/coding-agent/docs/*.md` | - |
```
