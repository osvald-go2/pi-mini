/**
 * 内置工具集：bash / read / write。
 *
 * 对照 pi 原版：packages/coding-agent/src/core/tools/{bash,read,write}.ts。
 * 每个工具就是一份 JSON Schema（给模型看的参数契约）加一个 execute（真正干活）。
 * 教学简化：全部内联在一个文件里，去掉 pi 的 permission / diff 等周边。
 */

import { exec } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import type { Tool } from "./types.ts";

const execAsync = promisify(exec);

// bash 输出与 read 内容的硬上限，避免把巨量文本灌进上下文。
const MAX_BASH_OUTPUT = 4000;
const MAX_READ_LINES = 400;
const MAX_READ_CHARS = 8000;

/**
 * 沙箱边界：把相对路径解析到 cwd 内，并禁止逃逸到 workspace 之外。
 * 对照 pi：工具对 workspace 的路径约束（防 ../../ 越权读写）。
 */
function safePath(cwd: string, p: string): string {
  const abs = path.resolve(cwd, p);
  if (abs !== cwd && !abs.startsWith(cwd + path.sep)) {
    throw new Error("path escapes workspace sandbox");
  }
  return abs;
}

/**
 * 构造三个工具，闭包捕获 cwd 作为沙箱根目录。
 * 对照 pi：在 agent 启动时按 workspace 实例化工具。
 */
export function createTools(cwd: string): Tool[] {
  // —— bash：在沙箱目录下执行 shell 命令 ——
  const bash: Tool = {
    name: "bash",
    description: "在工作目录下执行一条 bash 命令，返回合并后的 stdout/stderr。",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的 bash 命令" },
      },
      required: ["command"],
    },
    async execute(args) {
      const command = args.command as string;
      try {
        const { stdout, stderr } = await execAsync(command, {
          cwd,
          timeout: 30000,
          maxBuffer: 1024 * 1024,
        });
        return clip([stdout, stderr].join("").trim());
      } catch (err) {
        // 命令非零退出属于「正常结果」，要回给模型看而不是抛出。
        const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
        const merged = [e.stdout ?? "", e.stderr ?? ""].join("").trim();
        const note = e.code != null ? `(exit code ${e.code})` : `(error: ${e.message ?? "unknown"})`;
        return clip(merged ? `${merged}\n${note}` : note);
      }
    },
  };

  // —— read：读取文件，支持按行 offset/limit 分页 ——
  const read: Tool = {
    name: "read",
    description: "读取工作目录内某个文件的内容，可用 offset/limit 按行分页。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "要读取的文件路径（相对工作目录）" },
        offset: { type: "number", description: "起始行号（从 1 开始，默认 1）" },
        limit: { type: "number", description: "最多读取的行数（默认到文件末尾）" },
      },
      required: ["path"],
    },
    async execute(args) {
      const p = args.path as string;
      const abs = safePath(cwd, p);
      const text = await fs.readFile(abs, "utf8"); // 文件不存在则 throw，由循环捕获
      const lines = text.split("\n");
      const total = lines.length;

      const offset = Math.max(1, (args.offset as number) ?? 1); // 1-indexed
      const limit = (args.limit as number) ?? total;
      const start = offset - 1;
      let slice = lines.slice(start, start + limit);

      // 整体上限：最多 400 行，且不超过 8000 字符，超出则截断并注明。
      let truncated = false;
      if (slice.length > MAX_READ_LINES) {
        slice = slice.slice(0, MAX_READ_LINES);
        truncated = true;
      }
      let body = slice.join("\n");
      if (body.length > MAX_READ_CHARS) {
        body = body.slice(0, MAX_READ_CHARS);
        truncated = true;
      }

      const header = `[read ${p} — ${total} lines]`;
      const tail = truncated ? "\n[... truncated]" : "";
      return `${header}\n${body}${tail}`;
    },
  };

  // —— write：写文件，自动创建父目录 ——
  const write: Tool = {
    name: "write",
    description: "把内容写入工作目录内的文件（覆盖写），自动创建父目录。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "要写入的文件路径（相对工作目录）" },
        content: { type: "string", description: "要写入的完整内容" },
      },
      required: ["path", "content"],
    },
    async execute(args) {
      const p = args.path as string;
      const content = args.content as string;
      const abs = safePath(cwd, p);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, "utf8");
      return `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${p}`;
    },
  };

  return [bash, read, write];
}

/** 把文本 trim 后截断到 MAX_BASH_OUTPUT；空则返回占位符。 */
function clip(text: string): string {
  const t = text.trim();
  if (t.length === 0) return "(no output)";
  return t.length > MAX_BASH_OUTPUT ? `${t.slice(0, MAX_BASH_OUTPUT)}\n[... truncated]` : t;
}

/**
 * 参数校验。对照 pi：validateToolArguments。
 * 教学上这就是「调用工具前的校验」步骤：遍历 required，缺哪个就报错。
 */
export function validateArgs(tool: Tool, args: Record<string, unknown>): void {
  for (const key of tool.parameters.required ?? []) {
    if (!(key in args)) {
      throw new Error(`Missing required argument: ${key}`);
    }
  }
}
