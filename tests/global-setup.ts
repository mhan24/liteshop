import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** 测试开始前，用应用的迁移入口核对并初始化 Vitest 指定的数据库。 */
export async function setup(project: { config: { env: { DATABASE_URL?: string } } }): Promise<void> {
  const connectionString = project.config.env.DATABASE_URL;
  if (!connectionString) throw new Error("缺少测试库连接配置");
  await promisify(execFile)(process.execPath, ["scripts/db/migrate.mjs"], {
    env: { ...process.env, DATABASE_URL: connectionString },
  });
}
