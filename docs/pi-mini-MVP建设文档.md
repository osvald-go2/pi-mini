# pi-mini · MVP 建设详细文档

> 一个用于教学的「最小 coding agent」，复刻 [pi](https://github.com/earendil-works/pi) 的主链路核心。
> 本文档逐文件对照 pi 原版，记录**做了什么、为什么这么做、和 pi 的差异、怎么验证的**，方便对照学习。
>
> 配套阅读：`pi-核心架构调研报告.md`（pi 全貌）、`pi-学习指南.html`（从头到尾的教程）。本项目就是那份教程「第 13 站 · 动手」的落地实现。

---

## 0. 成果速览

| 项 | 结果 |
|---|---|
| 核心后端 | **1057 行 TypeScript**（9 个文件） |
| 教学前端 | 1459 行（HTML/JS/CSS 各一） |
| **运行时依赖** | **0 个**（只用 Node 内置模块 + 全局 fetch） |
| 开发依赖 | 仅 `tsx` / `typescript` / `@types/node` |
| 模型 | DeepSeek `deepseek-chat`（OpenAI 兼容 API） |
| 类型检查 | `tsc --noEmit` 0 错误 |
| 真实端到端 | ✅ 多轮工具循环跑通，文件真实创建 |
| 教学可视化 | ✅ 浏览器逐环节展示真实流程 |

一句话：**把 pi 的「消息 → LLM 流式 → 工具 → 回灌 → 再循环」主链路，用最小代码完整实现，并把每个环节实时画给你看。**

---

## 1. 如何启动

```bash
cd pi-mini
npm install
npm start          # http://localhost:5173
```

浏览器打开后输入任务（或点示例 chip）→「运行」。换 key/模型/端口用环境变量 `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` / `PORT`。

---

## 2. 整体架构

pi-mini 把 pi 的 4 个包压缩成 9 个源文件，但**分层关系一一对应**：

```
┌──────────────────────────────────────────────────────────────┐
│  前端 public/*          浏览器教学可视化（对应 pi 的 TUI）       │
│      ↑ SSE (TeachEvent)                                        │
│  server.ts              HTTP + SSE 服务（对应 pi 的 CLI 入口）   │
├──────────────────────────────────────────────────────────────┤
│  agent-loop.ts  ★主链路   对应 pi/packages/agent/agent-loop.ts  │
│  tools.ts / system-prompt.ts / skills.ts  对应 coding-agent+harness │
├──────────────────────────────────────────────────────────────┤
│  provider.ts            DeepSeek 翻译层  对应 pi/packages/ai    │
│  event-stream.ts        流地基（几乎照抄 pi 的 event-stream）   │
│  types.ts / config.ts   统一类型 / 配置                        │
└──────────────────────────────────────────────────────────────┘
```

**数据流（一次运行）**：

```
浏览器输入任务
  → POST /api/run               (server.ts)
  → runAgentLoop(task, ...)     (agent-loop.ts)
       └ 循环：streamDeepSeek(context)        (provider.ts)
                 → fetch DeepSeek，SSE 流式
                 → 翻译成统一 AssistantMessageEvent
              拿到 assistant 消息，若含 toolCall：
                 → tool.execute(args)         (tools.ts)
                 → 结果作为 toolResult 回灌
              每个关键环节 emit 一个 TeachEvent
  → server 把 TeachEvent 经 SSE 推回浏览器
  → app.js 渲染成流程卡片        (public/app.js)
```

---

## 3. 逐文件详解（对照 pi 原版）

### 3.1 `src/types.ts` — 契约层（151 行）

**对照 pi**：`packages/ai/src/types.ts`。

整个系统流动的数据结构。三种消息角色 + 内容块 + 流式事件 + 工具定义 + 教学事件 + `WireMessage`（线上消息，见 5.6②）。`Usage` 含缓存明细 `cacheHit`/`cacheMiss`（见 5.6②）。

关键设计（和 pi 一致）：
- **工具调用与结果分两条消息**：`ToolCall` 块在 `AssistantMessage.content` 里；`ToolResultMessage` 是独立一条，用 `toolCallId` 关联。这与 OpenAI/Anthropic 的 API 形态一致，转换最省事。
- **`StopReason` 里的 `"toolUse"`** 是「循环要不要继续转」的信号。
- **流式事件 `AssistantMessageEvent`**：每个增量事件都带一份累积到当前的 `partial` 完整消息。

**为教学做的简化（与 pi 的差异）**：

| pi 原版 | pi-mini | 原因 |
|---|---|---|
| content block 有 text/thinking/image/toolCall | 只保留 text / toolCall | MVP 不展示思考/图片 |
| `ToolResultMessage.content` 是 block 数组 | 纯字符串 | 够用、更直观 |
| 工具参数用 TypeBox | 直接用 JSON Schema | 省掉一层转换（JSON Schema 本就是发给模型的格式） |
| 通用 `AgentEvent` | 教学专用 `TeachEvent` | 直接对应前端可视化的每个环节 |

### 3.2 `src/event-stream.ts` — 流的地基（78 行）

**对照 pi**：`packages/ai/src/utils/event-stream.ts`（几乎原样照抄）。

`EventStream<T,R>` 一份数据支持两种消费：`for await` 拿增量，或 `.result()` 等最终结果。`AssistantMessageEventStream` 是它的特化（以 `done`/`error` 为终止）。

这是流式设计的基石，pi 怎么写我们就怎么抄——这种通用小工具没有重新发明的必要。

### 3.3 `src/config.ts` — 配置（17 行）

集中配置，全部可被环境变量覆盖。`workspaceDir` 是工具的沙箱根目录。

> 注意：`apiKey` 默认值内置仅为本地教学方便，真实使用应走环境变量。

### 3.4 `src/provider.ts` — DeepSeek 翻译层（252 行，最复杂）

**对照 pi**：`packages/ai/src/providers/openai-completions.ts`。

provider 的职责是**双向翻译**，把厂商差异挡在这一层之内：

**① 出向：统一格式 → OpenAI 请求体**（`toOpenAIMessages`）
- systemPrompt → 首条 `{role:"system"}`
- user → `{role:"user", content}`
- assistant → `{role:"assistant", content:<文本>, tool_calls?:[...]}`
- toolResult → `{role:"tool", tool_call_id, content}`
- tools → `[{type:"function", function:{name, description, parameters}}]`

**② 入向：厂商 SSE → 统一事件**
- `fetch` 流式响应，`getReader()` + `TextDecoder` 按行解析 `data:` 行
- 文本：累积进当前 `TextContent` 块，emit `text_delta`
- 工具调用：按 `index` 累积（首块带 id/name，后续块累积 `arguments` 片段），emit `toolcall_delta`
- `finish_reason` 出现时映射 `StopReason`（`tool_calls→toolUse`），并 `JSON.parse` 工具参数缓冲
- `usage` 写回；最后 emit `done`（或异常时 `error`）

**关键工程点（和 pi 一致）**：
- **即发即回**：同步 `new` 一个流并 `return`，真正的网络/解析放进 async 自执行函数里。
- **错误编码进流**：异常（含 abort、HTTP 非 2xx）转成 `error` 事件，不抛出——上层永远只处理事件。

> 这一层是真实跑通过的：实测确认 DeepSeek 的工具调用增量 chunk 结构后才实现，见第 5 节真实数据。

### 3.5 `src/tools.ts` — 工具集（154 行）

**对照 pi**：`packages/coding-agent/src/core/tools/{bash,read,write}.ts`。

`createTools(cwd)` 返回 bash/read/write 三个工具。每个工具 = 一份 JSON Schema（参数契约）+ 一个 `execute`（真正干活）。

- **bash**：`node:child_process` 在沙箱 cwd 下执行，超时 30s，输出截断 4000 字符。命令非零退出**不抛异常**（这是模型应看到的正常结果，附 `exit code`）。
- **read**：读文件，支持 `offset/limit` 分页，整体上限 400 行 / 8000 字符。
- **write**：自动 `mkdir -p` 后写文件。
- **`safePath(cwd, p)`**：沙箱边界，解析后的路径必须仍在 cwd 内，防 `../../` 越权。
- **`validateArgs(tool, args)`**：对照 pi 的 `validateToolArguments`，执行前校验必填参数——这就是循环里「校验」环节。

**与 pi 的差异**：去掉了 pi 的 permission 框架、diff 渲染、流式 onUpdate、文件互斥队列等周边，只留核心。

### 3.6 `src/system-prompt.ts` — 系统提示（33 行）

**对照 pi**：`packages/coding-agent/src/core/system-prompt.ts` 的 `buildSystemPrompt`。

教学要点：**工具清单随传入的 tools 动态生成**（加一个工具就自动出现在提示里）。结构沿用 pi：角色说明 + Available tools + Guidelines + `<available_skills>`（见 5.6③）+ 工作目录 + 日期。

### 3.7 `src/agent-loop.ts` — ★ 主链路核心（149 行）

**对照 pi**：`packages/agent/src/agent-loop.ts`（教学简化为单层循环）。

整个项目的心脏。`runAgentLoop(userInput, context, emit, signal)`：

```
1. push user 消息；emit user_input
2. while (true):                                    ← 主循环
     a. emit build_request（暴露这一轮发给模型的上下文）
     b. emit llm_start
     c. stream = streamDeepSeek(context)            ← 调 LLM
        for await ev: emit text_delta / toolcall_delta
     d. message = await stream.result(); push 进 context；累加 usage；emit llm_done
     e. 若 stopReason error/aborted: emit error; return
     f. toolCalls = message.content.filter(toolCall)
        emit loop_decision(hasToolCalls)
     g. 若无 toolCall: break                         ← 模型不再要工具，结束
     h. 对每个 toolCall（三段式）:
          emit tool_start
          找 tool → validateArgs → emit tool_approved → execute  （try/catch→error 结果）
          push toolResult 进 context；emit tool_result
     （回到 while 顶部，带着工具结果再问一轮）
3. emit agent_done（总轮数 + 累计 usage）
```

**教学核心**：`h` 执行完回到 `while` 顶部再问一轮——**「有工具 → 执行 → 回灌 → 再问」这条自循环，就是 agent 自主性的全部来源**。

**与 pi 的差异**：pi 是双层循环（支持 steering 中途插话 / followUp 停下继续 / 子 agent 等），pi-mini 砍成单层。pi 用通用 `AgentEvent`，pi-mini 用教学专用 `TeachEvent` 在每个环节 emit。

### 3.8 `src/server.ts` — HTTP + SSE 服务（133 行）

**对照 pi**：pi 的 CLI/TUI 入口。pi 用终端 REPL 驱动循环，pi-mini 换成浏览器：

- 静态服务 `public/`（含目录遍历防护）
- `POST /api/run`：读 `{task}` → 加载 skills（见 5.6③）→ 建 SSE 连接 → `emit = (e) => res.write("data: "+JSON+"\n\n")` → 组装 context → `runAgentLoop` → 每个 TeachEvent 实时推给浏览器
- 客户端断开时 `AbortController.abort()` 中断 LLM 与循环

### 3.9 `public/*` — 教学前端（1459 行）

**对照 pi**：`packages/tui`（这里换成网页）。

- **index.html**：头部 + 任务输入 + 示例 chip + 两栏（左流程时间线、右 Context 面板 + 图例）
- **app.js**：`fetch` 读 SSE 的 `ReadableStream`，按 `data:` 行解析 JSON，按 `phase` 分发渲染。把 13 种 TeachEvent 渲染成带**序号图标 + 真实数据 + 教学批注**的卡片，`text_delta/toolcall_delta` 实时拼接体现流式，右栏同步 messages 数组增长与 token。
- **style.css**：indigo/teal 配色，卡片左侧用不同颜色竖条区分 phase，窄屏自动堆叠。

---

## 4. 教学事件 → 可视化映射

| TeachEvent.phase | 卡片 | 对应 agent-loop 环节 |
|---|---|---|
| `user_input` | 🧑 用户输入 | 任务作为首条 user 消息 |
| `build_request` | ① 组装 LLM 请求 | context → 将发给模型的请求 |
| `llm_start` | ② 调用 DeepSeek（流式） | 发起流式请求 |
| `text_delta`/`toolcall_delta` | ~ 模型流式输出 | 增量实时拼接 |
| `llm_done` | ③ 模型返回完成 | stopReason + usage + 内容块 |
| `loop_decision` | ⑦ 循环判断 | 有无工具调用 |
| `tool_start` | ④ 准备工具调用 | prepare 阶段 |
| `tool_approved` | ⑤ 校验通过/审批 | 对应 pi 的 beforeToolCall 审批门 |
| `tool_result` | ⑥ 工具执行结果 | 回灌给模型的 toolResult |
| `agent_done` | ✅ 完成 | 总轮数 + 累计 token |
| `error` | ⚠ 错误 | 链路中断 |

---

## 5. 真实运行记录（端到端验证）

任务：「在工作目录新建 hello.txt，内容写 Hello from pi-mini。然后用 bash 列出目录确认文件存在，并打印文件内容。」

**真实事件序列**（delta 已折叠）：
```
user_input
→ build_request → llm_start → toolcall_delta×22 → llm_done(toolUse, write)
→ loop_decision(有工具) → tool_start(write) → tool_approved → tool_result("Wrote 18 bytes")
→ build_request → llm_start → toolcall_delta×22 → llm_done(toolUse, bash)
→ loop_decision(有工具) → tool_start(bash) → tool_approved → tool_result(ls+cat 输出)
→ build_request → llm_start → text_delta×32 → llm_done(stop, 最终回答)
→ loop_decision(无工具) → agent_done(3 turns, 2661 tokens)
```

**真实产物**：`workspace/hello.txt` 被创建，内容 `Hello from pi-mini`（18 字节）。

这完整演示了主链路：2 个工具轮 + 1 个回答轮，「有工具→执行→回灌→再问」真实运转。截图见 `pi-mini-教学页截图.png`。

---

## 5.5 增强：每个环节的耗时 + 各类型消息

在主链路跑通后，又加了两项「让流程更透明」的教学增强（截图见 `pi-mini-教学页截图-v2.png`）：

### ① 每个环节的耗时

在 `agent-loop.ts` 里就地打点，把耗时随事件带给前端，前端渲染成卡片右上角的 ⏱ 徽章：

| 环节 | 耗时字段 | 说明 |
|---|---|---|
| 调用 DeepSeek（`llm_done`） | `durationMs` + `ttftMs` | 本轮 LLM 调用总时长 + **首字延迟**（time-to-first-token，体现流式价值） |
| 工具执行（`tool_result`） | `durationMs` | 该工具 `execute` 的耗时 |
| 全链路（`agent_done`） | `durationMs` | 从收到任务到结束的总耗时（右栏「总耗时」也显示） |

实测一例：LLM 调用 4.35s（首字 4.12s）、write 工具 2ms、bash 工具 15ms、总计 7.84s。一眼看出**时间几乎都花在 LLM 上、工具执行可忽略**——这是 agent 性能的关键直觉。

### ② 每个环节的各类型消息

教学点：**同一段对话，在「统一层」和「厂商线上层」有不同的消息类型**。

- 新增 `WireMessage` 类型（`types.ts`）：翻译成 DeepSeek 后真正发出的消息形态——`system` 是独立 role、工具结果用 `role:"tool"`、工具调用挂在 `assistant.tool_calls`。
- `provider.ts` 的翻译函数改名为 `toWireMessages` 并**导出**；`agent-loop.ts` 在 `build_request` 事件里同时带上：
  - `messages`（统一格式：user / assistant / toolResult）
  - `requestMessages`（线上格式：system / user / assistant / tool）
- 前端「① 组装 LLM 请求」卡片可展开**发往 DeepSeek 的全部请求消息**，每条带彩色 role 徽章；右栏新增**消息类型统计**（如 `user×1 · assistant×2 · toolResult×2`）。

实测可见 `requestMessages` 随轮次增长：`[system,user]` → `[system,user,assistant,tool]` → `[system,user,assistant,tool,assistant,tool]`，直观展示「工具结果回灌后对话如何累积、各类型消息如何交替」。

> 这两项增强是一次跨 5 文件的强耦合改动（计时字段 + 消息透传必须前后一致），改完 `tsc --noEmit` 0 错误、真实端到端复测通过。

---

## 5.6 增强：历史记录 · 缓存命中 · Skills

主链路稳定后陆续加的三项功能（都做了真实端到端验证），让 pi-mini 从「看一次」变成「能反复调试 + 看清成本 + 可扩展能力」。

### ① 历史调用记录（localStorage）— 截图 `pi-mini-教学页截图-v3-历史.png`

左栏新增「历史调用记录」，**纯前端**（只改 `public/{index.html,app.js,style.css}`，未动后端）：

- 每次运行结束（含出错）**默认自动保存**整次的全部事件到浏览器 localStorage（key `pi-mini-history`，上限 30 条，超配额自动丢最旧）。
- 每条显示：状态圆点（成功绿/出错红）+ 任务文本 + `轮数 · tokens · 耗时 · 相对时间`。
- 点击任一条 → **从存档事件重放**整条时间线 + Context（不重新调用 API、不重复保存），并回填输入框便于重跑。
- 支持单条删除（hover 出 ×）、一键「清空」（带确认）。
- 布局从两栏改三栏：`历史 | 时间线 | Context`。

> 对照 pi：pi 用 JSONL 会话树做持久化（可分支/fork/resume）。pi-mini 这里是最朴素的前端线性历史，演示「保存+重放」的核心思路。

### ② 缓存命中可视化 — 截图 `pi-mini-教学页截图-v4-缓存命中.png`

DeepSeek 自动 prompt 缓存——多轮循环里系统提示 + 历史前缀每轮重复，正好命中。

- `types.ts` 的 `Usage` 扩展出 `cacheHit` / `cacheMiss`。
- `provider.ts` 读取 DeepSeek 的 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`。
- `agent-loop.ts` 跨轮聚合；前端每个「③ 模型返回完成」卡片显示**绿色缓存行** `命中 X · 未命中 Y · 命中率 Z%`，右栏新增「缓存命中 tok」统计。
- **实测**：命中率随轮次升高（前缀越来越长且被缓存）——turn1 87% → turn2 97% → 累计 93%。这就是「**多轮 agent 配 prompt caching 特别省钱**」的直观证据（缓存价约为全价 1/10）。

### ③ Skills（按需加载的能力）— 截图 `pi-mini-教学页截图-v5-skill.png`

**对照 pi**：`packages/agent/src/harness/skills.ts`。pi-mini 实现了最小版 skill 机制。

- 新增 **`src/skills.ts`（90 行）**：
  - `loadSkills(dir)`：扫描 `pi-mini/skills/` 下每个 `.md`，解析 frontmatter（`name` / `description`）+ 正文。
  - `formatSkillsForPrompt(skills)`：只把 name+description 注入系统提示的 `<available_skills>`（省 token）。
  - `createSkillTool(skills)`：一个 `skill` 工具，按需返回某个 skill 的完整正文。
- `server.ts` 每次请求重新加载 skills、挂上 `skill` 工具（改 `.md` 无需重启）。
- **流程**（对照 pi 的「延迟加载提示词片段」）：系统提示只列 name+description → 模型判断任务匹配 → 调 `skill(name)` 加载正文 → 按正文执行。skill 调用会作为一次 `skill` 工具调用出现在时间线里。

内置 2 个示例 skill（`skills/`）：`conventional-commit`（写规范提交信息）、`file-summary`（按固定结构总结文件）。

**怎么测**：运行匹配某 skill `description` 的任务即可：
- 「总结一下 workspace 下的 hello.txt」→ 触发 `file-summary`（实测：模型先 `skill(file-summary)` → `read(hello.txt)` → 按「一句话概括/关键点/风险」固定结构输出）。
- 「给这次改动写一条 git 提交信息」→ 触发 `conventional-commit`。
- 加自己的 skill：在 `skills/` 丢一个新 `.md`（带 `name`/`description` + 正文指令），再点运行即生效。

---

## 6. 与 pi 的差异总览（我们简化/省略了什么）

| 维度 | pi | pi-mini | 说明 |
|---|---|---|---|
| 多 provider | OpenAI/Anthropic/Google/Bedrock… | 仅 DeepSeek | 保留「provider 翻译层」边界，换厂商只改一个文件 |
| content block | text/thinking/image/toolCall | text/toolCall | 不展示思考/图片 |
| 工具参数 | TypeBox | JSON Schema | 省一层转换 |
| 主循环 | 双层（steering/followUp/子agent） | 单层 | 砍掉中途插话等高级特性 |
| 工具权限 | 三层（配置/注册/钩子） | 沙箱目录 + 校验 | 用 workspace 沙箱兜底 |
| 会话持久化 | JSONL 会话树 + 分支 | 后端无；前端 localStorage 历史（可重放/删/清空） | 见 5.6① |
| 上下文压缩 | compaction + 分支摘要 | 无 | MVP 不需要 |
| **skills** | 有（SKILL.md + 注入提示） | **有（最小版，`skill` 工具按需加载正文）** | 见 5.6③ |
| extensions | 有 | 无 | 核心无关 |
| 缓存可见性 | usage 含缓存明细 | 有（命中/未命中/命中率可视化） | 见 5.6② |
| 前端 | TUI 差分渲染 | 浏览器 SSE | 教学可视化 |

**主链路本身（消息格式、流式协议、工具三段式、循环逻辑、错误编码进流）与 pi 完全同构**——这正是要学的部分。

---

## 7. 代码精炼记录（code_simple 审查）

构建后做了多 agent 并行精炼审查（11 文件 + 跨文件冗余审计）。结论：8 个文件 clean，4 条 low 级建议，逐条评估后：

- **采纳**：删除 `loop_decision.willContinue` 字段（与 `hasToolCalls` 恒等、前端从不读取，是真冗余）。
- **保留并说明**：provider 的 `done.reason` 显式三元（比 `as` 断言更直观）、event-stream 的 `end()`（忠实对照 pi 的通用抽象）、tools/server 各自的 `safePath` 谓词（两处职责不同，独立可读优先）。

删除后 `tsc --noEmit` 0 错误、冒烟测试通过。

---

## 8. 下一步可以怎么扩展（沿教程第三阶段）

已完成（见 5.6）：~~历史记录（前端 localStorage）~~ ✅ · ~~缓存命中可视化~~ ✅ · ~~Skills（最小版）~~ ✅

按 `pi-学习指南.html` 第 13 站的进阶清单，还可逐项加：

1. **AbortSignal 已贯通**，前端可加「停止」按钮调用（断开连接即触发 abort）。
2. **后端会话持久化**：把每次 `context.messages` 落 JSONL，重启能 resume（前端已有历史，可升级为后端会话树）。
3. **steering / followUp 队列**：把单层循环升级成 pi 的双层，支持干活中途插话。
4. **上下文压缩**：超窗口时用 LLM 总结旧消息（抄 pi 的 compaction）。
5. **多 provider**：再写一个 `provider-anthropic.ts`，按 `model.api` 路由——provider 翻译层边界已经留好。
6. **真实审批 UI**：把 `tool_approved` 从自动通过改成前端弹窗确认（对应 pi 的 beforeToolCall）。

---

## 附：文件清单

| 文件 | 行数 | 职责 | 对照 pi |
|---|---|---|---|
| `src/types.ts` | 151 | 统一类型契约（含 WireMessage / 缓存 usage） | ai/types.ts |
| `src/event-stream.ts` | 78 | 流地基 | ai/utils/event-stream.ts |
| `src/config.ts` | 17 | 配置 | coding-agent/config |
| `src/provider.ts` | 252 | DeepSeek 翻译层（读缓存命中） | ai/providers/openai-completions.ts |
| `src/tools.ts` | 154 | bash/read/write | coding-agent/core/tools/* |
| `src/system-prompt.ts` | 33 | 系统提示（注入 skills） | coding-agent/core/system-prompt.ts |
| `src/agent-loop.ts` | 149 | ★ 主链路循环（含计时/缓存聚合） | agent/agent-loop.ts |
| `src/server.ts` | 133 | HTTP+SSE 服务（加载 skills） | coding-agent CLI 入口 |
| `src/skills.ts` | 90 | Skills 加载 + 注入 + skill 工具 | agent/harness/skills.ts |
| `public/index.html` | 101 | 教学页结构 | tui |
| `public/app.js` | 600 | 可视化逻辑（历史/缓存/skill） | tui |
| `public/style.css` | 758 | 样式 | tui |
| `skills/*.md` | 38 | 2 个示例 skill | agent skills |
| **合计** | **2554** | | |
