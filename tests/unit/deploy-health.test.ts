import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("部署健康检查仅接受 HTTP 200 并明确报告 ok 的应用", async () => {
  const requests: Record<string, number> = {};
  const server = createServer((req, res) => {
    const path = req.url!;
    requests[path] = (requests[path] ?? 0) + 1;
    switch (req.url) {
      case "/redirect": res.writeHead(302, { location: "/healthy" }).end(); break;
      case "/html": res.end("<html>proxy</html>"); break;
      case "/unavailable": res.writeHead(503).end('{"ok":true}'); break;
      case "/unhealthy": res.end('{"ok":false}'); break;
      case "/healthy": res.end('{"ok":true}'); break;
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
    for (const path of ["redirect", "html", "unavailable", "unhealthy"]) {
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
