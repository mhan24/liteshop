export const MAX_LITEPAY_BODY_BYTES = 64 * 1024;

/** 回调和网关回执都按实际收到的字节限制大小，跨块的 UTF-8 字符由解码器拼接。 */
export async function readLitepayBody(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) throw new Error("LitePay 报文为空");
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_LITEPAY_BODY_BYTES) throw new Error("LitePay 报文超过 64 KiB");
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
