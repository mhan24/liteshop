import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const prefix = "scrypt:16384:8:1:";

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 8) throw new Error("密码至少 8 位");
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  return prefix + salt.toString("hex") + ":" + hash.toString("hex");
}

export function parseAdminPasswordHash(stored: string) {
  return stored.startsWith(prefix) ? /^([0-9a-f]{32}):([0-9a-f]{128})$/.exec(stored.slice(prefix.length)) : null;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const fields = parseAdminPasswordHash(stored);
  if (!fields) return false;
  const actual = await derive(password, Buffer.from(fields[1]!, "hex"));
  return timingSafeEqual(actual, Buffer.from(fields[2]!, "hex"));
}
