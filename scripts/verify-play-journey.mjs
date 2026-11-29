import {readFile} from "node:fs/promises";
import {pathToFileURL} from "node:url";
import {isDeepStrictEqual} from "node:util";
import {readArtifactRevision} from "../packages/core/dist/harness/artifact-reader.js";
import {WorkResourceIdSchema} from "../packages/core/dist/harness/contracts.js";
import {PlayEventSchema, PlayCurrentStateSchema} from "../packages/core/dist/models/play.js";
import {PlayTranscriptTurnSchema} from "../packages/core/dist/play/play-store.js";
import {PlayPresentationSchema} from "../packages/core/dist/play/play-presentation.js";

function invalid(message, cause) {
  return Object.assign(new Error(message, {cause}), {code: "PLAY_JOURNEY_EVIDENCE_INVALID"});
}

function parseDocument(text, schema, source) {
  try { return schema.parse(JSON.parse(text)); }
  catch (cause) { throw invalid("Invalid " + source, cause); }
}

function rows(text, schema, source) {
  if (!text.trim()) return [];
  return text.trimEnd().split("\n").map((line, i) => ({
    line: i + 1, value: parseDocument(line, schema, source + " line " + (i + 1)),
  }));
}

/** Reconstruct the edition a reader actually played, including turns completed
 * after retry. Request observations are separate evidence of attempts. */
export async function readCommittedPlayJourney(projectRoot, snapshot, runId) {
  const prefix = "source/runs/" + WorkResourceIdSchema.parse(runId) + "/";
  const pins = {};
  async function source(file) {
    const pin = snapshot.artifacts.find(a => a.path === prefix + file);
    if (!pin || !pin.revisionId) throw invalid("The edition has no pinned " + file);
    const {bytes, revision} = await readArtifactRevision({projectRoot, workId: snapshot.workId,
      artifactId: pin.id, revisionId: pin.revisionId});
    if (revision.path !== pin.path || revision.checksum !== pin.checksum) throw invalid("Wrong revision for " + file);
    pins[file] = {workId: snapshot.workId, artifactId: pin.id, revisionId: revision.id, checksum: revision.checksum, path: pin.path};
    return bytes.toString("utf8");
  }
  const [stateText, sceneText, transcript] = await Promise.all([
    source("state/current.json"), source("presentation.json"), source("transcript.jsonl"),
  ]);
  const state = parseDocument(stateText, PlayCurrentStateSchema, "current state");
  const scene = parseDocument(sceneText, PlayPresentationSchema, "presentation");
  // A new opening has no event log until the player first acts.
  const hasEvents = snapshot.artifacts.some(a => a.path === prefix + "events.jsonl");
  const events = state.turn === 0 && !hasEvents ? [] : rows(await source("events.jsonl"), PlayEventSchema, "event log");
  if ((state.worldId !== undefined && state.worldId !== snapshot.workId) || (state.runId !== undefined && state.runId !== runId) ||
      state.turn !== events.length || scene.turn !== state.turn) throw invalid("State, presentation and event count disagree");
  const log = rows(transcript, PlayTranscriptTurnSchema, "transcript");
  const dialogue = log.filter(row => row.value.role === "assistant" || row.value.role === "user");
  const auxiliary = log.filter(row => row.value.role === "tool" || row.value.role === "system");
  const opening = dialogue[0]?.value.role === "assistant" ? dialogue.shift() : undefined;
  if (dialogue.length !== events.length * 2) throw invalid("The saved edition does not contain one exchange per event");
  const turns = events.map(({value: event, line}, index) => {
    const request = dialogue[index * 2], response = dialogue[index * 2 + 1];
    if (event.turn !== index + 1 || request.value.role !== "user" || request.value.content !== event.rawInput ||
        response.value.role !== "assistant" || !response.value.content.trim()) {
      throw invalid("Event and transcript do not agree at turn " + (index + 1));
    }
    return {turn: event.turn, eventId: event.id, input: event.rawInput, scene: response.value.content,
      choices: response.value.suggestedActions ?? null, eventLine: line, requestLine: request.line, sceneLine: response.line};
  });
  const last = turns.at(-1);
  if ((last?.eventId ?? null) !== state.lastEventId) throw invalid("Latest event differs from the state watermark");
  const visible = last ?? (opening && {scene: opening.value.content, choices: opening.value.suggestedActions ?? null});
  if (!visible || visible.scene !== scene.sceneText || !isDeepStrictEqual(visible.choices, scene.suggestedActions)) {
    throw invalid("Current scene does not match the selected transcript");
  }
  return {workId: snapshot.workId, runId, pins, opening, auxiliary, turns};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [projectRoot, snapshotPath, runId] = process.argv.slice(2);
  if (!projectRoot || !snapshotPath || !runId) throw invalid("Expected project root, Work snapshot JSON and run ID");
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
  console.log(JSON.stringify(await readCommittedPlayJourney(projectRoot, snapshot, runId), null, 2));
}
