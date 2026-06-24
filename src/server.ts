/**
 * HTTP + SSE 服务器 —— 对照 pi 原版的 CLI 入口（packages/cli）。
 *
 * pi 用终端 REPL 驱动 agent-loop；这里换成浏览器：
 *  - 静态服务 public 下的教学前端；
 *  - POST /api/run 用 SSE 把 agent-loop emit 的每个 TeachEvent 实时推给前端，
 *    让流程「可视化」。
 */

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config } from "./config.ts";
import { buildAgentContext } from "./setup.ts";
import { runAgentLoop } from "./agent-loop.ts";
import type { TeachEvent } from "./types.ts";

// 本文件所在目录 -> ../public（静态资源）。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");

// 按扩展名设置 Content-Type（教学前端只用到这三种）。
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

  if (req.method === "POST" && url.pathname === "/api/run") {
    void handleRun(req, res);
    return;
  }

  if (req.method === "GET") {
    void serveStatic(url.pathname, res);
    return;
  }

  res.writeHead(404).end("Not Found");
});

/** 静态文件服务：/ 映射到 index.html，其余映射到 public 下同名文件。 */
async function serveStatic(pathname: string, res: http.ServerResponse): Promise<void> {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.join(PUBLIC_DIR, rel);

  // 防越界：解析后的路径必须仍在 public 目录内。
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(404).end("Not Found");
    return;
  }

  try {
    const data = await fs.readFile(filePath);
    const type = CONTENT_TYPES[path.extname(filePath)] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": type }).end(data);
  } catch {
    res.writeHead(404).end("Not Found");
  }
}

/** POST /api/run：读取 {task}，以 SSE 流式回送 agent-loop 的全部教学事件。 */
async function handleRun(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // 读取并解析 JSON 请求体。
  const raw = await readBody(req);
  let task = "";
  try {
    task = (JSON.parse(raw) as { task?: string }).task ?? "";
  } catch {
    task = "";
  }
  if (!task.trim()) {
    res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "task is required" }));
    return;
  }

  // SSE 响应头：保持长连接、不缓存。
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  // emit：把一个 TeachEvent 写成一帧 SSE 数据（"data: <json>\n\n"）。
  const emit = (e: TeachEvent): void => {
    res.write(`data: ${JSON.stringify(e)}\n\n`);
  };

  // 客户端断开时中断 LLM 请求与循环。
  const ac = new AbortController();
  req.on("close", () => ac.abort());

  try {
    // 每次请求重新组装上下文（工具 / skills / 扩展 / 系统提示），便于改完直接重跑。
    const { context, hooks, extensionNames } = await buildAgentContext();
    emit({ phase: "extensions_loaded", names: extensionNames });
    await runAgentLoop(task, context, emit, ac.signal, hooks);
  } catch (err) {
    emit({ phase: "error", message: String(err) });
  } finally {
    res.end();
  }
}

/** 把请求体读成完整字符串。 */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

server.listen(config.port, () => {
  console.log(`pi-mini running at http://localhost:${config.port}`);
});
