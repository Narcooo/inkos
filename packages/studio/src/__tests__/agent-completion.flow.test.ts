import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createWorkManifest, evictAgentCache, saveWorkManifest } from "@actalk/inkos-core";
import { createStudioServer } from "../api/server.js";

it("keeps answered and blocked outcomes distinct through API delivery and session reload", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-api-completion-"));
  const outcomes = [{ status: "answered", message: "A concise answer." }, { status: "blocked", message: "The requested source is unavailable." }];
  let calls = 0;
  let sessionId: string | undefined;
  const upstream = createServer(async (request, response) => {
    for await (const _chunk of request) {}
    const turn = calls++;
    const fn = turn === 1
      ? { name: "workspace__read", arguments: JSON.stringify({ workId: "source", artifactId: "absent" }) }
      : { name: "finish_turn", arguments: JSON.stringify(turn === 2 ? outcomes[1] : outcomes[0]) };
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: `finish-${calls}`, type: "function",
      function: fn }] } }] }));
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  try {
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
    await mkdir(join(root, ".inkos"));
    await writeFile(join(root, "inkos.json"), JSON.stringify({ name: "fixture", version: "0.1.0", language: "en", llm: {
      defaultModel: "fixture-model", services: [{ service: "custom", name: "fixture", baseUrl, apiFormat: "chat", stream: false, models: ["fixture-model"] }],
    } }));
    await writeFile(join(root, ".inkos/secrets.json"), JSON.stringify({ services: { "custom:fixture": { apiKey: "fixture" } } }));
    await saveWorkManifest(root, createWorkManifest({id:"source", title:"Source", profileId:"workspace-default", language:"en"}));
    const app = createStudioServer({} as never, root);
    const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const { session } = await (await app.request("/api/v1/sessions", post({ sessionKind: "chat" }))).json();
    sessionId = session.sessionId;
    const first = await app.request("/api/v1/agent", post({ sessionId: session.sessionId, instruction: "Explain a scene.", model: "fixture-model", service: "custom:fixture" }));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ completionStatus: "answered", response: outcomes[0].message });
    const second = await app.request("/api/v1/agent", post({ sessionId: session.sessionId, instruction: "Use the missing source.", model: "fixture-model", service: "custom:fixture" }));
    expect(second.status).toBe(422);
    const blocked = await second.json();
    expect(blocked).toMatchObject({ completionStatus: "blocked", error: { code: "AGENT_TASK_INCOMPLETE" },
      blockedEpisode: { episodeId: expect.any(String), failedActions: [
        {seq: expect.any(Number), actionId: "read", capabilityId: "workspace", code: "ARTIFACT_NOT_FOUND"},
      ] } });
    const reloaded = createStudioServer({} as never, root);
    const detail = await (await reloaded.request(`/api/v1/sessions/${session.sessionId}`)).json();
    expect(detail.chatRequest).toMatchObject({ status: "failed", completionStatus: "blocked", error: { code: "AGENT_TASK_INCOMPLETE" }, retry: { text: "Use the missing source." } });
    expect(detail.session.messages.filter((m: { role: string }) => m.role === "assistant").map((m: { content: string }) => m.content)).toEqual(outcomes.map(x => x.message));
    expect(detail.chatRequest.blockedEpisode).toEqual(blocked.blockedEpisode);
    const next = await app.request("/api/v1/agent", post({ sessionId, instruction: "Explain another scene.", model: "fixture-model", service: "custom:fixture" }));
    expect(next.status).toBe(200);
    expect((await (await reloaded.request(`/api/v1/sessions/${sessionId}`)).json()).chatRequest).not.toHaveProperty("blockedEpisode");
    expect(calls).toBe(4);
  } finally {
    if (sessionId) evictAgentCache(sessionId);
    upstream.closeAllConnections(); await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
