// @ts-check
/**
 * pi-mini 教学前端。纯原生 JS，无任何依赖。
 *
 * 核心职责：
 *  1. POST /api/run（请求体 {task}），后端用 SSE 回传 TeachEvent（见 src/types.ts）。
 *  2. 读响应体的 ReadableStream，TextDecoder 累积、按行解析 "data:" 后的 JSON。
 *  3. 按 TeachEvent.phase 分发到不同渲染函数，把 agent 主链路可视化。
 *
 * 注意：所有事件字段必须严格匹配 src/types.ts 的 TeachEvent 定义。
 */

// ===================== DOM 引用 =====================
const taskInput = /** @type {HTMLTextAreaElement} */ (document.getElementById("task-input"));
const runBtn = /** @type {HTMLButtonElement} */ (document.getElementById("run-btn"));
const timelineEl = /** @type {HTMLElement} */ (document.getElementById("timeline"));
const messagesPreviewEl = /** @type {HTMLElement} */ (document.getElementById("messages-preview"));
const legendEl = /** @type {HTMLElement} */ (document.getElementById("legend"));
const historyListEl = /** @type {HTMLElement} */ (document.getElementById("history-list"));
const clearHistoryBtn = /** @type {HTMLButtonElement} */ (document.getElementById("clear-history"));
const statTurns = /** @type {HTMLElement} */ (document.getElementById("stat-turns"));
const statInput = /** @type {HTMLElement} */ (document.getElementById("stat-input"));
const statOutput = /** @type {HTMLElement} */ (document.getElementById("stat-output"));
const statTotal = /** @type {HTMLElement} */ (document.getElementById("stat-total"));
const statTime = /** @type {HTMLElement} */ (document.getElementById("stat-time"));
const statCache = /** @type {HTMLElement} */ (document.getElementById("stat-cache"));

// ===================== phase 元信息（序号图标 / 标题 / 颜色 / 教学批注）=====================
// 颜色与 style.css 里左侧竖条 class 一一对应。
const PHASE_META = {
  user_input: { icon: "🧑", title: "用户输入", color: "user", note: "把任务作为第一条 user 消息放进 context。" },
  extensions_loaded: { icon: "🧩", title: "加载扩展", color: "build", note: "扫描 extensions/ 目录，每个 .ts 是一个扩展，注册工具或挂钩子。" },
  hook_fired: { icon: "🪝", title: "钩子触发", color: "tool", note: "扩展在工具前后无缝接入：block 拦截调用，或 mutate 改写结果。" },
  build_request: { icon: "①", title: "组装 LLM 请求", color: "build", note: "把当前 context（systemPrompt + messages + tools）转成将发给模型的请求。" },
  llm_start: { icon: "②", title: "调用 DeepSeek（流式）", color: "llm", note: "发起流式请求，开始逐块接收模型输出。" },
  stream: { icon: "~", title: "模型流式输出", color: "llm", note: "text_delta / toolcall_delta 增量实时拼接，体现流式。" },
  llm_done: { icon: "③", title: "模型返回完成", color: "llm", note: "拿到完整 assistant 消息：stopReason + usage + 内容块。" },
  tool_start: { icon: "④", title: "准备工具调用", color: "tool", note: "prepare 阶段：解析出工具名与参数，准备执行。" },
  tool_result: { icon: "⑥", title: "工具执行结果", color: "tool", note: "工具返回的纯文本，将作为 toolResult 消息回灌给模型。" },
  loop_decision: { icon: "⑦", title: "循环判断", color: "loop", note: "有工具调用就回灌结果再转一轮，否则结束循环。" },
  agent_done: { icon: "✅", title: "完成", color: "done", note: "主链路结束，汇总轮数与累计 token。" },
  error: { icon: "⚠", title: "错误", color: "error", note: "链路中断。" },
};

// 图例：用于右栏说明每种 phase 的含义。
const LEGEND = [
  { color: "user", label: "user_input · 用户输入" },
  { color: "build", label: "build_request · 组装请求" },
  { color: "llm", label: "llm_* · 调用模型 / 流式 / 完成" },
  { color: "tool", label: "tool_* · 工具准备 / 执行" },
  { color: "loop", label: "loop_decision · 循环判断" },
  { color: "done", label: "agent_done · 完成" },
  { color: "error", label: "error · 错误" },
];

// ===================== 运行期状态 =====================
/** 当前 Turn 的容器（按轮分组）。 */
let currentTurnEl = null;
/** 当前轮的「模型流式输出」卡片及其文本/工具调用容器（增量拼接）。 */
let streamCard = null;
let streamTextEl = null;
let streamToolEl = null;
/** 本次运行收集的全部事件（用于自动保存到历史）。 */
let recordingEvents = [];
/** 历史列表中当前选中的记录 id（高亮用）。 */
let activeRecordId = null;

// ===================== 工具函数 =====================
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function pretty(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function firstLine(str) {
  const s = String(str ?? "");
  const idx = s.indexOf("\n");
  return idx === -1 ? s : s.slice(0, idx);
}

/** 毫秒格式化：>=1s 显示秒，否则毫秒。 */
function fmtMs(ms) {
  if (typeof ms !== "number") return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

/** 确保存在「按 Turn 分组」的容器；turn 变化时新建一组。 */
function ensureTurnGroup(turn) {
  if (currentTurnEl && Number(currentTurnEl.dataset.turn) === turn) return;
  currentTurnEl = el("div", "turn-group");
  currentTurnEl.dataset.turn = String(turn);
  currentTurnEl.appendChild(el("div", "turn-label", `Turn ${turn}`));
  timelineEl.appendChild(currentTurnEl);
  // 新一轮开始，重置流式卡片引用。
  streamCard = null;
  streamTextEl = null;
  streamToolEl = null;
}

/** 创建一张 phase 卡片骨架并追加到当前轮（或时间线根）。badge 为右上角耗时徽章（可选）。 */
function addCard(phaseKey, badge) {
  const meta = PHASE_META[phaseKey];
  const card = el("div", `card card-${meta.color}`);
  const head = el("div", "card-head");
  head.appendChild(el("span", "card-icon", meta.icon));
  head.appendChild(el("span", "card-title", meta.title));
  if (badge) head.appendChild(el("span", "card-time", badge));
  card.appendChild(head);
  const body = el("div", "card-body");
  card.appendChild(body);
  card.appendChild(el("div", "card-note", "教学批注：" + meta.note));
  (currentTurnEl ?? timelineEl).appendChild(card);
  return { card, body };
}

/** 折叠区：点标题展开/收起。content 可传字符串（渲染成代码块）或现成节点。 */
function addCollapsible(parent, summaryText, content) {
  const details = el("details", "collapsible");
  details.appendChild(el("summary", undefined, summaryText));
  details.appendChild(typeof content === "string" ? el("pre", "code-block", content) : content);
  parent.appendChild(details);
}

function scrollTimeline() {
  timelineEl.scrollTop = timelineEl.scrollHeight;
}

// ===================== 各 phase 渲染 =====================

function renderUserInput(ev) {
  // user_input 不属于任何编号轮，挂到时间线根。
  currentTurnEl = null;
  const { body } = addCard("user_input");
  body.appendChild(el("div", "user-text", ev.text));
}

function renderBuildRequest(ev) {
  ensureTurnGroup(ev.turn);
  const { body } = addCard("build_request");
  body.appendChild(
    el("div", "kv-row", `统一消息：${ev.messages.length} 条 · 发往 DeepSeek：${ev.requestMessages.length} 条`),
  );

  const toolNames = ev.tools.map((t) => t.name).join("、");
  body.appendChild(el("div", "kv-row", `工具清单：${toolNames || "（无）"}`));

  // 展开「翻译成 DeepSeek 后真正发出的各类型消息」（system / user / assistant / tool）。
  const wireList = el("div", "wire-list");
  for (const m of ev.requestMessages) renderWireMessage(wireList, m);
  addCollapsible(body, `展开发往 DeepSeek 的 ${ev.requestMessages.length} 条请求消息（各类型）`, wireList);

  // 同步更新右栏 Context 的 messages 预览（统一格式）。
  renderMessagesPreview(ev.messages);
}

/** 渲染一条线上消息（WireMessage）：role 徽章 + 文本 / 工具调用 / tool_call_id。 */
function renderWireMessage(parent, m) {
  const row = el("div", `wire-msg wire-${m.role}`);
  row.appendChild(el("span", "wire-role", m.role));

  const wrap = el("div", "wire-body-wrap");
  if (m.content && m.content.trim()) {
    wrap.appendChild(el("pre", "wire-body", m.content));
  }
  for (const tc of m.tool_calls ?? []) {
    wrap.appendChild(el("div", "wire-tc", `⚙ ${tc.function.name}(${tc.function.arguments})`));
  }
  if (m.tool_call_id) {
    wrap.appendChild(el("div", "wire-tcid", `↳ tool_call_id: ${m.tool_call_id}`));
  }
  if (!wrap.childNodes.length) wrap.appendChild(el("span", "wire-empty", "（空）"));

  row.appendChild(wrap);
  parent.appendChild(row);
}

function renderLlmStart(ev) {
  ensureTurnGroup(ev.turn);
  const { body } = addCard("llm_start");
  body.appendChild(el("div", "kv-row", `model：${ev.model}`));
  body.appendChild(el("div", "kv-row", `turn：${ev.turn}`));
}

/** 惰性创建当前轮的「模型流式输出」卡片。 */
function ensureStreamCard() {
  if (streamCard) return;
  const { card, body } = addCard("stream");
  streamCard = card;
  body.appendChild(el("div", "stream-sub", "文本输出"));
  streamTextEl = el("pre", "code-block stream-text");
  body.appendChild(streamTextEl);
  body.appendChild(el("div", "stream-sub", "工具调用参数（流式形成中）"));
  streamToolEl = el("pre", "code-block stream-tool");
  body.appendChild(streamToolEl);
}

function renderTextDelta(ev) {
  ensureStreamCard();
  streamTextEl.textContent += ev.delta;
  scrollTimeline();
}

function renderToolcallDelta(ev) {
  ensureStreamCard();
  streamToolEl.textContent += ev.delta;
  scrollTimeline();
}

/** 缓存命中行：命中时绿色高亮。usage 可能来自旧历史记录（无 cache 字段），用 ?? 0 兜底。 */
function cacheRow(usage, label) {
  const hit = usage.cacheHit ?? 0;
  const miss = usage.cacheMiss ?? Math.max(0, (usage.input ?? 0) - hit);
  const rate = usage.input > 0 ? Math.round((hit / usage.input) * 100) : 0;
  return el("div", "cache-row" + (hit > 0 ? " hit" : ""), `${label}命中 ${hit} · 未命中 ${miss} · 命中率 ${rate}%`);
}

function renderLlmDone(ev) {
  const msg = ev.message; // AssistantMessage
  const { body } = addCard("llm_done", `⏱ ${fmtMs(ev.durationMs)} · 首字 ${fmtMs(ev.ttftMs)}`);
  body.appendChild(el("div", "kv-row", `stopReason：${msg.stopReason}`));
  body.appendChild(el("div", "kv-row", `usage：input ${msg.usage.input} · output ${msg.usage.output} · total ${msg.usage.total}`));
  body.appendChild(cacheRow(msg.usage, "缓存："));

  // 展示 assistant 内容：文本块 + 工具调用（name + 已解析 arguments）。
  for (const block of msg.content) {
    if (block.type === "text") {
      if (block.text.trim()) {
        body.appendChild(el("div", "stream-sub", "文本块"));
        body.appendChild(el("pre", "code-block", block.text));
      }
    } else if (block.type === "toolCall") {
      body.appendChild(el("div", "stream-sub", `工具调用：${block.name}`));
      body.appendChild(el("pre", "code-block", pretty(block.arguments)));
    }
  }

  updateUsage(msg.usage);
}

function renderExtensionsLoaded(ev) {
  // 扩展加载不属于任何编号轮，挂到时间线根。
  currentTurnEl = null;
  const { body } = addCard("extensions_loaded");
  if (!ev.names.length) {
    body.appendChild(el("div", "kv-row", "（extensions/ 下没有扩展）"));
    return;
  }
  body.appendChild(el("div", "kv-row", `已加载 ${ev.names.length} 个扩展：`));
  for (const n of ev.names) body.appendChild(el("div", "kv-row", `🧩 ${n}`));
}

function renderHookFired(ev) {
  const { card, body } = addCard("hook_fired");
  if (ev.action === "block") card.classList.add("card-error");
  const label = ev.action === "block" ? "拦截 (block · 决策型短路)" : "改写 (mutate · 管线型链式)";
  body.appendChild(el("div", "kv-row", `钩子 ${ev.hook} → ${label} · 工具 ${ev.tool}`));
  body.appendChild(el("div", "tool-output" + (ev.action === "block" ? " is-error" : ""), ev.detail));
}

function renderToolUpdate(ev) {
  // 轻量进度行：subagent 的子进度通过 ctx.onUpdate 实时刷到这里（无缝回灌）。
  const line = el("div", "approve-badge");
  line.appendChild(el("span", "approve-icon", "↻"));
  line.appendChild(el("span", undefined, `${ev.name} 进度：${ev.partial}`));
  (currentTurnEl ?? timelineEl).appendChild(line);
  scrollTimeline();
}

function renderToolStart(ev) {
  const { body } = addCard("tool_start");
  body.appendChild(el("div", "kv-row", `工具：${ev.name}`));
  body.appendChild(el("pre", "code-block", pretty(ev.args)));
}

function renderToolApproved(ev) {
  // ⑤ 校验通过：对应 pi 的 beforeToolCall 审批门，用小徽章呈现。
  const badge = el("div", "approve-badge");
  badge.appendChild(el("span", "approve-icon", "⑤"));
  badge.appendChild(el("span", undefined, `校验通过 / 审批：${ev.name}（对应 pi 的 beforeToolCall 审批门）`));
  (currentTurnEl ?? timelineEl).appendChild(badge);
  scrollTimeline();
}

function renderToolResult(ev) {
  const { card, body } = addCard("tool_result", `⏱ ${fmtMs(ev.durationMs)}`);
  if (ev.isError) card.classList.add("card-error");
  body.appendChild(el("div", "kv-row", `工具：${ev.name}${ev.isError ? " · 执行失败" : ""}`));
  const pre = el("pre", "code-block tool-output" + (ev.isError ? " is-error" : ""));
  pre.textContent = ev.content;
  body.appendChild(pre);
}

function renderLoopDecision(ev) {
  ensureTurnGroup(ev.turn);
  const { body } = addCard("loop_decision");
  if (ev.hasToolCalls) {
    body.appendChild(el("div", "decision yes", "有工具调用 → 把结果回灌，进入下一轮"));
  } else {
    body.appendChild(el("div", "decision no", "无工具调用 → 结束循环"));
  }
}

function renderAgentDone(ev) {
  const { body } = addCard("agent_done", `⏱ 总计 ${fmtMs(ev.durationMs)}`);
  body.appendChild(el("div", "kv-row", `总轮数：${ev.turns} · 总耗时：${fmtMs(ev.durationMs)}`));
  body.appendChild(el("div", "kv-row", `累计 usage：input ${ev.usage.input} · output ${ev.usage.output} · total ${ev.usage.total}`));
  body.appendChild(cacheRow(ev.usage, "累计缓存："));
  statTurns.textContent = String(ev.turns);
  statTime.textContent = fmtMs(ev.durationMs);
  updateUsage(ev.usage);
}

function renderError(ev) {
  currentTurnEl = null;
  const { card, body } = addCard("error");
  card.classList.add("card-error");
  body.appendChild(el("div", "tool-output is-error", ev.message));
}

// ===================== 右栏 Context =====================

function updateUsage(usage) {
  if (!usage) return;
  statInput.textContent = String(usage.input);
  statOutput.textContent = String(usage.output);
  statTotal.textContent = String(usage.total);
  statCache.textContent = String(usage.cacheHit ?? 0);
}

/** 用 build_request 的 messages 重建消息列表预览。 */
function renderMessagesPreview(messages) {
  messagesPreviewEl.replaceChildren();
  if (!messages.length) {
    messagesPreviewEl.appendChild(el("p", "empty-hint", "尚无消息。"));
    return;
  }
  // 同步轮次统计：build_request 时 assistant 轮数 = assistant 消息数。
  statTurns.textContent = String(messages.filter((m) => m.role === "assistant").length);

  // 类型统计：直观展示「各种类型的消息」各有多少。
  const counts = { user: 0, assistant: 0, toolResult: 0 };
  for (const m of messages) counts[m.role] += 1;
  messagesPreviewEl.appendChild(
    el("div", "type-tally", `类型 · user×${counts.user} · assistant×${counts.assistant} · toolResult×${counts.toolResult}`),
  );

  for (const m of messages) {
    const item = el("div", `msg-item msg-${m.role}`);
    item.appendChild(el("span", "msg-role", m.role));
    item.appendChild(el("span", "msg-summary", summarizeMessage(m)));
    messagesPreviewEl.appendChild(item);
  }
}

/** 按 role 生成一条消息的摘要文本。 */
function summarizeMessage(m) {
  if (m.role === "user") return firstLine(m.content);
  if (m.role === "assistant") {
    const parts = [];
    for (const block of m.content) {
      if (block.type === "text" && block.text.trim()) parts.push(firstLine(block.text));
      else if (block.type === "toolCall") parts.push(`⚙ ${block.name}()`);
    }
    return parts.join("  ") || "（空）";
  }
  // toolResult
  return `${m.toolName} → ${firstLine(m.content)}`;
}

// ===================== 事件分发 =====================
function dispatch(ev) {
  switch (ev.phase) {
    case "user_input": return renderUserInput(ev);
    case "extensions_loaded": return renderExtensionsLoaded(ev);
    case "build_request": return renderBuildRequest(ev);
    case "llm_start": return renderLlmStart(ev);
    case "text_delta": return renderTextDelta(ev);
    case "toolcall_delta": return renderToolcallDelta(ev);
    case "llm_done": return renderLlmDone(ev);
    case "tool_start": return renderToolStart(ev);
    case "tool_approved": return renderToolApproved(ev);
    case "hook_fired": return renderHookFired(ev);
    case "tool_update": return renderToolUpdate(ev);
    case "tool_result": return renderToolResult(ev);
    case "loop_decision": return renderLoopDecision(ev);
    case "agent_done": return renderAgentDone(ev);
    case "error": return renderError(ev);
    default: return undefined;
  }
}

// ===================== SSE 流读取 =====================
/**
 * 读 fetch 响应体的 ReadableStream，按 SSE 行协议解析。
 * 每条事件是以 "data:" 开头的一行 JSON；空行分隔事件。
 */
async function readSSE(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // 按行切，最后一段可能不完整，留在 buffer 里下次再拼。
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        const event = JSON.parse(payload);
        recordingEvents.push(event); // 收集本次运行的事件，结束后存入历史。
        dispatch(event);
        scrollTimeline();
      } catch {
        // 解析失败的行跳过，避免中断整条流。
      }
    }
  }
}

// ===================== 历史记录（localStorage）=====================
const HISTORY_KEY = "pi-mini-history";
const MAX_HISTORY = 30;

function loadHistory() {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]");
  } catch {
    return [];
  }
}

/** 写回 localStorage；超配额时丢弃最旧记录再试。 */
function persistHistory(list) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
  } catch {
    while (list.length > 1) {
      list.pop();
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
        return;
      } catch {
        // 继续丢弃。
      }
    }
  }
}

/** 从一次运行的事件序列提炼一条历史记录（含全部事件，供重放）。 */
function buildRecord(task, events) {
  const done = events.find((e) => e.phase === "agent_done");
  const failed = events.some((e) => e.phase === "error");
  return {
    id: String(Date.now()),
    ts: Date.now(),
    task,
    status: failed ? "error" : "done",
    turns: done?.turns ?? 0,
    tokens: done?.usage?.total ?? 0,
    durationMs: done?.durationMs ?? 0,
    events,
  };
}

/** 保存记录（置顶、限量 MAX_HISTORY），并选中它。 */
function addHistoryRecord(record) {
  const list = loadHistory();
  list.unshift(record);
  while (list.length > MAX_HISTORY) list.pop();
  persistHistory(list);
  activeRecordId = record.id;
  renderHistoryList();
}

function deleteRecord(id) {
  persistHistory(loadHistory().filter((r) => r.id !== id));
  if (activeRecordId === id) activeRecordId = null;
  renderHistoryList();
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / 月/日。 */
function relTime(ts) {
  const m = Math.floor((Date.now() - ts) / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  if (m < 1440) return `${Math.floor(m / 60)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function renderHistoryList() {
  historyListEl.replaceChildren();
  const list = loadHistory();
  if (!list.length) {
    historyListEl.appendChild(el("p", "empty-hint small", "暂无历史记录。运行后自动保存。"));
    return;
  }
  for (const r of list) {
    const item = el("div", "hist-item" + (r.id === activeRecordId ? " active" : ""));

    const top = el("div", "hist-top");
    top.appendChild(el("span", `hist-dot ${r.status === "error" ? "err" : "ok"}`));
    top.appendChild(el("span", "hist-task", r.task));
    item.appendChild(top);

    item.appendChild(el("div", "hist-meta", `${r.turns} 轮 · ${r.tokens} tok · ${fmtMs(r.durationMs)} · ${relTime(r.ts)}`));

    const del = el("button", "hist-del", "×");
    del.title = "删除这条记录";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteRecord(r.id);
    });
    item.appendChild(del);

    item.addEventListener("click", () => replayRecord(r));
    historyListEl.appendChild(item);
  }
}

/** 点击历史：把存档事件重放成时间线（不重新请求、不重复保存）。 */
function replayRecord(r) {
  activeRecordId = r.id;
  taskInput.value = r.task;
  resetView();
  for (const ev of r.events) dispatch(ev);
  timelineEl.scrollTop = 0;
  renderHistoryList();
}

// ===================== 运行入口 =====================
function resetView() {
  timelineEl.replaceChildren();
  messagesPreviewEl.replaceChildren();
  messagesPreviewEl.appendChild(el("p", "empty-hint", "尚无消息。"));
  statTurns.textContent = "0";
  statTime.textContent = "—";
  statInput.textContent = "0";
  statOutput.textContent = "0";
  statTotal.textContent = "0";
  statCache.textContent = "0";
  currentTurnEl = null;
  streamCard = null;
  streamTextEl = null;
  streamToolEl = null;
}

async function run() {
  const task = taskInput.value.trim();
  if (!task) return;

  // 运行时置灰按钮，防重复提交。
  runBtn.disabled = true;
  runBtn.textContent = "运行中…";
  resetView();
  recordingEvents = [];
  activeRecordId = null; // 新运行，取消历史选中。

  try {
    const response = await fetch("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task }),
    });
    if (!response.ok || !response.body) {
      throw new Error(`请求失败：HTTP ${response.status}`);
    }
    await readSSE(response);
  } catch (err) {
    const ev = { phase: "error", message: err instanceof Error ? err.message : String(err) };
    recordingEvents.push(ev);
    dispatch(ev);
  } finally {
    runBtn.disabled = false;
    runBtn.textContent = "运行";
    // 默认保存这次调试结果。
    if (recordingEvents.length) addHistoryRecord(buildRecord(task, recordingEvents));
  }
}

// ===================== 初始化 =====================
function initLegend() {
  for (const item of LEGEND) {
    const li = el("li", "legend-item");
    li.appendChild(el("span", `legend-swatch sw-${item.color}`));
    li.appendChild(el("span", "legend-label", item.label));
    legendEl.appendChild(li);
  }
}

function initChips() {
  const chips = document.querySelectorAll("#example-chips .chip");
  chips.forEach((chip) => {
    chip.addEventListener("click", () => {
      taskInput.value = chip.textContent ?? "";
      taskInput.focus();
    });
  });
}

runBtn.addEventListener("click", run);
// Ctrl/Cmd + Enter 也可运行。
taskInput.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") run();
});

// 清空全部历史记录。
clearHistoryBtn.addEventListener("click", () => {
  if (!loadHistory().length) return;
  if (!confirm("清空全部历史调用记录？此操作不可撤销。")) return;
  localStorage.removeItem(HISTORY_KEY);
  activeRecordId = null;
  renderHistoryList();
});

initLegend();
initChips();
renderHistoryList(); // 启动时加载已保存的历史。
