import { hash, verify } from "@node-rs/argon2";

export function hashBuyerPassword(plain: string) {
  return hash(plain, { memoryCost: 19_456, timeCost: 2, parallelism: 1 });
}

export class PasswordVerificationUnavailable extends Error {}

let dummyHash: Promise<string> | undefined;

/** 缺失或损坏的记录也执行一次完整校验。 */
async function matchesPassword(stored: string | null, plain: string) {
  if (stored !== null) {
    try {
      return await verify(stored, plain);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "InvalidArg")) throw error;
    }
  }
  dummyHash ??= hashBuyerPassword("not-a-real-password").catch((error) => {
    dummyHash = undefined;
    throw error;
  });
  await verify(await dummyHash, plain);
  return false;
}

export async function verifyBuyerPassword(stored: string | null, plain: string) {
  try {
    return await matchesPassword(stored, plain);
  } catch (cause) {
    throw new PasswordVerificationUnavailable("暂时无法验证密码，请稍后重试。", { cause });
  }
}
