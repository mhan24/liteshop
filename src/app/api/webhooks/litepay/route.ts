import { handlePaymentWebhook } from "@/server/orders";
import { MAX_LITEPAY_BODY_BYTES, readLitepayBody } from "@/server/payments/litepay-body";
import { clientIpFromHeaders, rateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

// 只有网关可结束重试的结果才应答 success。
export async function POST(request: Request) {
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_LITEPAY_BODY_BYTES) return plain("fail");
  const limited = rateLimit(`webhook:${clientIpFromHeaders(request.headers)}`, 120, 60_000);
  if (!limited.ok) return plain("fail");

  let rawBody: string;
  try {
    rawBody = await readLitepayBody(request.body);
  } catch {
    return plain("fail");
  }

  const result = await handlePaymentWebhook("litepay", rawBody);
  return plain(result.respond);
}

function plain(body: "success" | "fail"): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
