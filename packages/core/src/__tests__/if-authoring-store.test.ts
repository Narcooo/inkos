import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createWorkManifest, saveWorkManifest, loadWorkManifest } from "../harness/work-store.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyGraphDelta, loadAuthoringState, revertToSnapshot } from "../interactive-film/authoring-store.js";
import { loadStoryGraph } from "../interactive-film/graph-store.js";
import { StoryGraphDeltaSchema } from "../interactive-film/delta.js";
import { createConnectChoiceTool, createRemoveNodeTool } from "../agent/film-authoring-tools.js";
import { withExecutionEvidence } from "../harness/execution-evidence.js";
import { withStructuredEditReviewer, type StructuredEdit } from "../harness/structured-edit-permission.js";

const emptyTitleDelta = StoryGraphDeltaSchema.parse({ worldAnchor: { storyCore: "核心A" } });

describe("authoring-store", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "if-auth-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("starts at phase=world rev=0 when nothing exists", async () => {
    expect(await loadAuthoringState(root, "p")).toEqual({ phase: "world", rev: 0 });
  });

  it("applies a delta onto an empty graph, persists graph + bumps rev", async () => {
    await saveWorkManifest(root,createWorkManifest({id:'p',title:'Film title',profileId:'interactive-film',language:'en'}));
    const { graph, rev } = await applyGraphDelta({
      projectRoot: root, projectId: "p",
      delta: StoryGraphDeltaSchema.parse({
        nodes: { upsert: [{ id: "s", type: "start", choices: [] }] },
        worldAnchor: { storyCore: "核心A" },
      }),
      phase: "structure",
    });
    expect(rev).toBe(1);
    expect(graph.title).toBe('Film title');
    expect(graph.nodes.map(n => n.id)).toEqual(["s"]);
    expect((await loadStoryGraph(root, "p"))?.worldAnchor?.storyCore).toBe("核心A");
    expect(await loadAuthoringState(root, "p")).toEqual({ phase: "structure", rev: 1 });
    const work = await loadWorkManifest(root,'p');
    const artifact = work.artifacts.find(a=>a.revisions.some(r=>r.id===a.currentRevisionId&&r.path==='source/story-graph.json'))!;
    expect(artifact.revisions.find(r=>r.id===artifact.currentRevisionId)?.checksum).toBe('sha256:'+createHash('sha256').update(await readFile(join(root,'works/p/source/story-graph.json'))).digest('hex'));
  });

  it("writes a snapshot before applying, and revert restores it", async () => {
    await applyGraphDelta({ projectRoot: root, projectId: "p", delta: StoryGraphDeltaSchema.parse({ worldAnchor: { storyCore: "v1" } }) });
    await applyGraphDelta({ projectRoot: root, projectId: "p", delta: StoryGraphDeltaSchema.parse({ worldAnchor: { storyCore: "v2" } }) });
    // snapshot 1 captured the state before the 2nd apply (storyCore v1)
    const reverted = await revertToSnapshot({ projectRoot: root, projectId: "p", rev: 1 });
    expect(reverted.worldAnchor?.storyCore).toBe("v1");
    expect((await loadAuthoringState(root,'p')).rev).toBe(3);
    expect((await revertToSnapshot({projectRoot:root,projectId:'p',rev:2})).worldAnchor?.storyCore).toBe('v2');
    expect((await loadAuthoringState(root,'p')).rev).toBe(4);
    const snaps = await readdir(join(root, "works", "p", "source", "snapshots"));
    expect(snaps.length).toBeGreaterThanOrEqual(1);
  });

  it("serializes concurrent applyGraphDelta calls without losing updates", async () => {
    await Promise.all([
      applyGraphDelta({ projectRoot: root, projectId: "p", delta: StoryGraphDeltaSchema.parse({ variables: { upsert: [{ name: "a", type: "counter", default: 0, desc: "" }] } }) }),
      applyGraphDelta({ projectRoot: root, projectId: "p", delta: StoryGraphDeltaSchema.parse({ variables: { upsert: [{ name: "b", type: "counter", default: 0, desc: "" }] } }) }),
    ]);
    const graph = await loadStoryGraph(root, "p");
    expect(graph?.variables.map(v => v.name).sort()).toEqual(["a", "b"]); // both landed, no lost update
    const state = await loadAuthoringState(root, "p");
    expect(state.rev).toBe(2); // two distinct revs, not 1
  });

  it("checks the complete change to player choices before a graph transaction and preserves authorized rewiring", async () => {
    await saveWorkManifest(root, createWorkManifest({id: "p", title: "Glasshouse", profileId: "interactive-film", language: "en"}));
    const initial = await applyGraphDelta({projectRoot: root, projectId: "p", delta: StoryGraphDeltaSchema.parse({
      nodes: {upsert: [
        {id: "hall", type: "start", sceneDesc: "A bell rings.", choices: [{id: "ring", text: "Answer", targetNodeId: "desk"}]},
        {id: "desk", type: "ending"}, {id: "terrace", type: "ending"},
      ]},
    })});
    const work = await loadWorkManifest(root, "p");
    const original = initial.graph.nodes[0]!.choices[0]!;
    const connect = createConnectChoiceTool(root, "p");
    const reviewed: StructuredEdit[][] = [];
    const run = (permitted: boolean, action: () => Promise<unknown>) =>
      withExecutionEvidence(() => {}, () => withStructuredEditReviewer(async (source, changes) => {
        expect(source.workId).toBe(work.id);
        reviewed.push([...changes]);
        return changes.map(() => ({decision: permitted ? "permitted" : "outside_scope", evidence: [{start: 0, end: 6, text: "rewire"}]}));
      }, action), undefined, work);

    await expect(run(false, () => connect.execute("rename", {nodeId: "hall", choices: [{...original, text: "Pick up"}]})))
      .rejects.toMatchObject({code: "ARTIFACT_EDIT_NOT_AUTHORIZED"});
    await expect(run(false, () => createRemoveNodeTool(root, "p").execute("remove", {nodeId: "desk"})))
      .rejects.toMatchObject({code: "ARTIFACT_EDIT_NOT_AUTHORIZED"});
    expect(await loadWorkManifest(root, "p")).toEqual(work);
    expect((await loadAuthoringState(root, "p")).rev).toBe(initial.rev);
    expect(reviewed.map(group => group[0]!.after)).toEqual([
      [expect.objectContaining({id: "ring", text: "Pick up", targetNodeId: "desk"})], [],
    ]);
    await run(true, () => connect.execute("rewire", {nodeId: "hall", choices: [{...original, targetNodeId: "terrace"}]}));
    expect((await loadStoryGraph(root, "p"))!.nodes[0]).toEqual({...initial.graph.nodes[0], choices: [{...original, targetNodeId: "terrace"}]});
    expect((await loadAuthoringState(root, "p")).rev).toBe(initial.rev + 1);

    const redirect = StoryGraphDeltaSchema.parse({nodes: {upsert: [initial.graph.nodes[0]]}});
    let awaitingReview!: () => void, finishReview!: () => void;
    const started = new Promise<void>(resolve => { awaitingReview = resolve; });
    const resume = new Promise<void>(resolve => { finishReview = resolve; });
    const pending = withExecutionEvidence(() => {}, () => withStructuredEditReviewer(async () => {
      awaitingReview();
      await resume;
      return [{decision: "permitted", evidence: [{start: 0, end: 6, text: "rewire"}]}];
    }, () => applyGraphDelta({projectRoot: root, projectId: "p", delta: redirect})), undefined, work);
    await started;
    const colleague = {...original, text: "Take the call", targetNodeId: "terrace"};
    await connect.execute("colleague", {nodeId: "hall", choices: [colleague]});
    finishReview();
    await expect(pending).rejects.toMatchObject({code: "FILM_CHOICE_SOURCE_CHANGED"});
    expect((await loadStoryGraph(root, "p"))!.nodes[0]!.choices).toEqual([colleague]);
  });
});
