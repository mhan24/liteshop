import { hashPassword } from "../../src/lib/admin-password";

const password = process.argv[2];
if (!password) {
  console.error("用法: npm run hash-password -- <密码>");
  process.exit(1);
}
hashPassword(password).then(console.log).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
