import { verifyBuyerPassword } from "./buyer-password";
export { hashBuyerPassword as hashQueryPassword } from "./buyer-password";

/**
 * 买家凭邮箱、订单号和查单密码查询订单。
 *
 * - 结算回执提供明文密码，库中仅存 Argon2id 哈希
 * - 字符集剔除易混淆字符（0/O/1/I/l），8 位 ≈ 40 bit 熵 + 限流足以抗暴力破解
 */

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const PASSWORD_LENGTH = 8;

export function queryPasswordFromBytes(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes.subarray(0, PASSWORD_LENGTH)) out += ALPHABET[b % ALPHABET.length];
  return out;
}

/**
 * 校验查单密码。hashStr 为 null（订单不存在/邮箱不符）时仍执行一次同等开销的
 * Argon2 校验再返回 false——否则「订单号 + 邮箱」是否匹配可以按响应耗时枚举。
 * 输入大小写与首尾空白不敏感。
 */
export async function verifyQueryPassword(hashStr: string | null, input: string): Promise<boolean> {
  const plain = input.trim().toUpperCase();
  const wellFormed = /^[2-9A-Z]{8}$/.test(plain);
  const ok = await verifyBuyerPassword(hashStr, wellFormed ? plain : "2AAAAAAA");
  return ok && wellFormed;
}
