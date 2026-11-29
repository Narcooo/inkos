import { once } from "node:events";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { expect, it } from "vitest";
import { fetchWithProxy } from "../utils/proxy-fetch.js";

it("delivers a request through the configured HTTP proxy using this Node runtime", async () => {
  const origin = createServer((_req, res) => {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true }));
  });
  const proxy = createServer();
  const sockets = new Set<Duplex>();
  const destinations: string[] = [];
  try {
    origin.listen(0, "127.0.0.1");
    await once(origin, "listening");
    const port = (origin.address() as AddressInfo).port;
    proxy.on("connect", (req, client, head) => {
      destinations.push(req.url!);
      const upstream = connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      sockets.add(upstream);
      sockets.add(client);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as AddressInfo).port;
    const response = await fetchWithProxy(`http://127.0.0.1:${port}/test`, { method: "POST" }, `http://127.0.0.1:${proxyPort}`);
    expect(destinations).toEqual([`127.0.0.1:${port}`]);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ accepted: true });
  } finally {
    for (const socket of sockets) socket.destroy();
    await Promise.all([proxy, origin].filter(server => server.listening).map(server =>
      new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
  }
});
