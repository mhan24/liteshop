import { createInterface } from "node:readline";
import { hashPassword } from "../../src/lib/admin-password";

async function main() {
  if (process.argv.length > 2) throw new Error("请运行 npm run hash-password，在提示后输入密码。");
  const terminal = Boolean(process.stdin.isTTY);
  // 终端使用行编辑，但不绑定输出流，按键与历史都不回显。
  const lines = createInterface({ input: process.stdin, terminal, historySize: 0 });
  if (terminal) process.stderr.write("管理员密码（输入隐藏）：");
  let password: string | undefined;
  try {
    for await (const line of lines) {
      password = line;
      break;
    }
  } finally {
    lines.close();
    if (terminal) process.stderr.write("\n");
  }
  if (!password) throw new Error("未收到密码。");
  console.log(await hashPassword(password));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
