# pi-mini

教学用的「最小 coding agent」，复刻 [pi](https://github.com/earendil-works/pi) 的主链路核心：

> **消息 → LLM 流式 → 工具 → 回灌 → 再循环**，直到模型不再要求工具。

模型用 DeepSeek（OpenAI 兼容 API）。配一个**精致的教学网页**：输入一个任务，把 agent 主链路的每个真实环节一步步可视化出来。

配套的教学文档（学习指南、逐文件建设文档、扩展/subagent 笔记）都在 [`docs/`](docs/) 目录里，可对照源码阅读。

---

## 快速启动

```bash
npm install                       # 只装 tsx / typescript / @types/node（0 运行时依赖）
DEEPSEEK_API_KEY=sk-xxx npm start  # 启动，默认 http://localhost:5173
```

浏览器打开 http://localhost:5173 ，在输入框写一个任务（或点示例 chip），点「运行」，即可看到完整的 agent 循环可视化。

> **必须设置 `DEEPSEEK_API_KEY`**（去 [DeepSeek 开放平台](https://platform.deepseek.com) 申请）。仓库里不含任何密钥。可选环境变量：
> ```bash
> DEEPSEEK_API_KEY=sk-xxx DEEPSEEK_MODEL=deepseek-chat PORT=5173 npm start
> ```

工具（bash/read/write）都被限制在 `workspace/` 沙箱目录内活动（启动时自动创建）。

## 命令

| 命令 | 作用 |
|---|---|
| `npm start` | 启动 HTTP + SSE 服务 |
| `npm run dev` | 同上，文件变更自动重启 |
| `npm run typecheck` | `tsc --noEmit` 类型检查 |

## 项目结构

```
pi-mini/
├── src/
│   ├── types.ts          统一消息 / 事件 / 工具 / 教学事件类型（契约层，含 ToolCtx）
│   ├── event-stream.ts   通用异步事件流（流的地基，照抄 pi）
│   ├── config.ts         DeepSeek 配置 + workspace 沙箱
│   ├── provider.ts       DeepSeek provider（厂商 SSE ⇄ 统一事件）
│   ├── tools.ts          bash / read / write 工具 + 参数校验
│   ├── system-prompt.ts  系统提示组装
│   ├── agent-loop.ts     ★ 主链路核心循环（含 tool_call / tool_result 钩子点）
│   ├── extensions.ts     扩展宿主：钩子分发器 + ExtensionAPI + loadExtensions
│   ├── setup.ts          组装 Agent 上下文（server 与 cli 共用）
│   ├── cli.ts            无头入口：子 agent 跑它，TeachEvent 按行打 JSON 到 stdout
│   ├── server.ts         HTTP + SSE 服务（驱动教学前端）
│   └── skills.ts         Skills 加载 + 注入提示 + skill 工具
├── extensions/           扩展（每个 .ts = 一个扩展，default export 工厂）
│   ├── subagent.ts       subagent 扩展：spawn 子进程委派 + onUpdate 回灌 + 防递归
│   └── safe-guard.ts     演示钩子：tool_call 拦截危险命令 + tool_result 打码密钥
├── public/
│   ├── index.html        教学页结构（含左栏历史记录）
│   ├── app.js            消费 SSE，把主链路可视化（历史/缓存/skill/扩展/subagent）
│   └── style.css         样式
├── skills/               按需加载的 skills（*.md，含 2 个示例）
└── workspace/            工具沙箱（agent 的活动目录）
```
