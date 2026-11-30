import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createInitialRuntimeState, buildRuntimeStateArtifactsFromSnapshot, saveRuntimeStateSnapshot, loadRuntimeStateSnapshot } from "../state/runtime-state-store.js";
import { retrieveMemorySelection } from "../utils/memory-retrieval.js";
import type { HookRecord, RuntimeStateDelta } from "../models/runtime-state.js";
import { createSettlementTools } from "../agents/settler-tool.js";

it("archives explicitly withdrawn premises, excludes them from future retrieval and preserves resolved history", async () => {
  const bookDir = await mkdtemp(join(tmpdir(), "inkos-withdrawn-hooks-"));
  const planned: HookRecord = { hookId: "plan", startChapter: 0, type: "promise", status: "deferred", lastAdvancedChapter: 0, expectedPayoff: "Discover the workshop prohibition", notes: "Original plan" };
  const resolved: HookRecord = { ...planned, hookId: "past", status: "resolved" };
  const active: HookRecord = { ...planned, hookId: "active", status: "open" };
  try {
    const settlement = createSettlementTools(new Set([planned.hookId, resolved.hookId, active.hookId]), false);
    expect(settlement.tools.some(t=>t.name==="propose_new_hook")).toBe(false);
    const update = settlement.tools.find(t=>t.name==="update_existing_hook")!;
    await expect(update.execute("bad", {...planned, hookId:"unknown"})).rejects.toMatchObject({code:"STATE_HOOK_ID_UNKNOWN"});
    const resultOfUpdate=await update.execute("withdraw", {...planned,status:"superseded",notes:"Current book rules explicitly withdraw the workshop prohibition"});
    const receipt=resultOfUpdate.details as {changeId:number};
    const mention=settlement.tools.find(t=>t.name==="record_hook_transition")!;
    await mention.execute("withdrawn-mention",{hookId:active.hookId,operation:"mention"});
    expect(()=>settlement.selectedChanges([receipt.changeId,99])).toThrowError(expect.objectContaining({code:"STATE_CHANGE_RECEIPT_UNKNOWN"}));
    const delta:RuntimeStateDelta={chapter:1,...settlement.selectedChanges([receipt.changeId])};
    expect(delta.hookOps.mention).toEqual([]);
    const before = await createInitialRuntimeState({ bookDir, language: "en", hooks: [planned, resolved, active] });
    const result = buildRuntimeStateArtifactsFromSnapshot({ snapshot: before, delta, language: "en" });
    await saveRuntimeStateSnapshot(bookDir, result.snapshot);
    const saved = await loadRuntimeStateSnapshot(bookDir);
    expect(saved.hooks.hooks.find(hook => hook.hookId === "plan")).toMatchObject({ ...planned, status: "superseded", notes: planned.notes + "\n" + delta.hookOps.upsert[0]!.notes });
    expect(saved.hooks.hooks.find(hook => hook.hookId === "past")).toEqual(resolved);
    const selection = await retrieveMemorySelection({ bookDir, chapterNumber: 2, goal: "workshop prohibition", semanticSelector: async request => request.candidates.map(candidate => candidate.id) });
    expect(new Set([...selection.hooks, ...selection.lookupHooks].map(hook => hook.hookId))).toEqual(new Set(["active"]));
    const reactivated = buildRuntimeStateArtifactsFromSnapshot({ snapshot: saved, delta: { ...delta, chapter: 2, hookOps: { ...delta.hookOps, upsert: [planned] } }, language: "en" });
    expect(reactivated.snapshot.hooks.hooks.find(hook => hook.hookId === "plan")?.status).toBe("superseded");
    expect(() => buildRuntimeStateArtifactsFromSnapshot({ snapshot: saved, delta: { ...delta, chapter: 2, hookOps: { ...delta.hookOps, upsert: [{ ...resolved, status: "superseded", notes: "Replace the plan" }] } }, language: "en" })).toThrowError(expect.objectContaining({ code: "HOOK_RESOLVED_HISTORY" }));
    expect((await loadRuntimeStateSnapshot(bookDir)).hooks).toEqual(saved.hooks);
  } finally {
    await rm(bookDir, { recursive: true, force: true });
  }
});
