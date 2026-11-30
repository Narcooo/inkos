import { isDeepStrictEqual } from "node:util";
import type { StructuredEdit } from "../harness/structured-edit-permission.js";
import type { StoryGraph, StoryNode } from "./graph-schema.js";

function scenesById(graph: StoryGraph) {
  const scenes = new Map<string, StoryNode[]>();
  for (const node of graph.nodes) {
    const group = scenes.get(node.id);
    if (group) group.push(node);
    else scenes.set(node.id, [node]);
  }
  return scenes;
}

/** Inspect the ordered player-visible alternatives as a unit, including their
 * destinations and state rules. Retain repeated IDs in older source graphs. */
export function changedPlayerChoices(before: StoryGraph, after: StoryGraph): StructuredEdit[] {
  const prior = scenesById(before);
  const next = scenesById(after);
  const changes: StructuredEdit[] = [];
  for (const id of new Set([...prior.keys(), ...next.keys()])) {
    const left = prior.get(id) ?? [];
    const right = next.get(id) ?? [];
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const oldNode = left[i];
      const newNode = right[i];
      const oldChoices = oldNode?.choices ?? [];
      const newChoices = newNode?.choices ?? [];
      if (isDeepStrictEqual(oldChoices, newChoices)) continue;
      changes.push({
        subject: {nodeId: id, scene: (oldNode ?? newNode!).title, field: "playerChoices"},
        before: oldChoices.map(choice => ({...choice, destinationScenes: prior.get(choice.targetNodeId)?.map(n => n.title) ?? []})),
        after: newChoices.map(choice => ({...choice, destinationScenes: next.get(choice.targetNodeId)?.map(n => n.title) ?? []})),
      });
    }
  }
  return changes;
}
