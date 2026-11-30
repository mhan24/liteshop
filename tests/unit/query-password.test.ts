import { hash, verify } from "@node-rs/argon2";
import { describe, expect, it, vi } from "vitest";
import { queryPasswordFromBytes, hashQueryPassword, verifyQueryPassword } from "@/lib/query-password";

vi.mock("@node-rs/argon2", { spy: true });

describe("查单密码（Argon2id）", () => {
  it("生成 8 位、无易混淆字符", () => {
    for (let i = 0; i < 256; i += 8) {
      const pwd = queryPasswordFromBytes(Uint8Array.from({ length: 8 }, (_, offset) => i + offset));
      expect(pwd).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
    }
  });

  it("哈希可验证，错密码拒绝", async () => {
    const pwd = "2ABCDE89";
    const hash = await hashQueryPassword(pwd);
    expect(hash).toContain("$argon2id$");
    await expect(verifyQueryPassword(hash, pwd)).resolves.toBe(true);
    const wrong = "2AAAAAAA";
    await expect(verifyQueryPassword(hash, wrong)).resolves.toBe(false);
  });

  it("畸形输入不抛错、返回 false（抹平时间差）", async () => {
    const hash = await hashQueryPassword("2ABCDE89");
    await expect(verifyQueryPassword(hash, "bad input!")).resolves.toBe(false);
    await expect(verifyQueryPassword(hash, "12345678")).resolves.toBe(false);
    await expect(verifyQueryPassword(hash, "abcdefgh")).resolves.toBe(false);
  });

  it("缺失与损坏的记录仍校验一次模拟密码，临时哈希失败后可重试", async () => {
    vi.mocked(hash).mockRejectedValueOnce(new Error("worker unavailable"));
    await expect(verifyQueryPassword(null, "2ABCDE89")).rejects.toThrow("重试");
    vi.mocked(verify).mockClear();
    await expect(verifyQueryPassword(null, "2ABCDE89")).resolves.toBe(false);
    const dummy = vi.mocked(verify).mock.lastCall![0];
    expect(dummy).toMatch(/^\$argon2id\$/);
    vi.mocked(verify).mockClear();
    await expect(verifyQueryPassword("malformed", "2ABCDE89")).resolves.toBe(false);
    expect(vi.mocked(verify).mock.calls.map(([stored]) => stored)).toEqual(["malformed", dummy]);
  });
});
