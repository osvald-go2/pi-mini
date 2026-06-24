/**
 * 集中配置。所有值都可被环境变量覆盖。
 *
 * 注意：apiKey 必须通过环境变量 DEEPSEEK_API_KEY 提供（不要把密钥写进代码或提交到仓库）。
 *   未设置时为空字符串，调用 LLM 会返回鉴权错误并显示在界面上。
 *   启动方式：DEEPSEEK_API_KEY=sk-xxx npm start
 */

import path from "node:path";

export const config = {
  baseUrl: process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com",
  apiKey: process.env.DEEPSEEK_API_KEY ?? "",
  model: process.env.DEEPSEEK_MODEL ?? "deepseek-chat",
  port: Number(process.env.PORT ?? 5173),
  /** 工具（bash/read/write）的工作目录沙箱：模型只能在此目录内活动。 */
  workspaceDir: path.resolve(process.cwd(), "workspace"),
};
