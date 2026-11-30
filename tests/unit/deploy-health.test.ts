import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("健康探针要求 HTTP(S) 地址和明确的重试参数", async () => {
  const calls = [
    ["data:application/json,%7B%22ok%22%3Atrue%7D"],
    ["http://127.0.0.1:1/health", "--rety"],
    ["http://127.0.0.1:1/health", "--retry", "extra"],
  ];
  for (const args of calls) {
    await expect(promisify(execFile)(process.execPath, ["scripts/check-health.mjs", ...args]))
      .rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("[--retry]") });
  }
});

it("部署健康检查仅接受 HTTP 200 并明确报告 ok 的应用", async () => {
  const requests: Record<string, number> = {};
  const server = createServer((req, res) => {
    const path = req.url!;
    requests[path] = (requests[path] ?? 0) + 1;
    switch (req.url) {
      case "/redirect": res.writeHead(302, { location: "/healthy" }).end(); break;
      case "/html": res.end("PRIVATE_FIXTURE"); break;
      case "/unavailable": res.writeHead(503).end('{"ok":true}'); break;
      case "/unhealthy": res.end('{"ok":false}'); break;
      case "/healthy": res.end('{"ok":true}'); break;
      case "/oversized":
        res.write('{"ok":true,"extra":"');
        res.end("x".repeat(65536) + '"}');
        break;
      case "/recover":
        if (requests[path] === 1) req.socket.destroy();
        else res.end('{"ok":true}');
        break;
      default: res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const probe = (path: string, ...options: string[]) => promisify(execFile)(process.execPath, [
    "scripts/check-health.mjs", `http://127.0.0.1:${port}/${path}`, ...options,
  ]);
  try {
    await expect(probe("healthy")).resolves.toBeDefined();
    await expect(probe("oversized")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("64 KiB") });
    await expect(probe("html")).rejects.toMatchObject({
      code: 1, stderr: expect.not.stringContaining("PRIVATE_FIXTURE"),
    });
    for (const path of ["redirect", "unavailable", "unhealthy"]) {
      await expect(probe(path)).rejects.toMatchObject({ code: 1 });
    }
    await expect(probe("recover", "--retry")).resolves.toBeDefined();
    await expect(probe("unhealthy", "--retry")).rejects.toMatchObject({ code: 1 });
    expect(requests["/recover"]).toBe(2);
    expect(requests["/unhealthy"]).toBe(4);
  } finally {
    await promisify(server.close.bind(server))();
  }
});
