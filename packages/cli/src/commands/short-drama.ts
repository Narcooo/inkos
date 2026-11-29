import { Command, InvalidArgumentError } from "commander";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  commitAtomicFileSet, PipelineRunner, renderShortDramaScriptDraft, ShortDramaClientBriefSchema,
  ShortDramaFirstEpisodesWriterAgent, ShortDramaScriptReviewerAgent,
} from "@actalk/inkos-core";
import { buildPipelineConfig, findProjectRoot, loadConfig } from "../utils.js";

interface DramaWriteOptions {
  brief: string;
  sourceAnalysis: string;
  mechanisms?: string;
  seriesOutline: string;
  episodesOutline: string;
  reference?: string;
  episodes: number;
  out?: string;
  jsonOut?: string;
  reviewOut?: string;
  model?: string;
  llmBaseUrl?: string;
  json?: boolean;
}

function episodeCount(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 30) throw new InvalidArgumentError("Choose 1–30 episodes.");
  return n;
}

export const dramaWriteCommand = new Command("drama-write")
  .description("Write the opening episodes of a vertical drama from a brief and outlines")
  .requiredOption("--brief <path>", "Client brief JSON with projectName")
  .requiredOption("--source-analysis <path>", "Analysis of your source material")
  .requiredOption("--series-outline <path>", "Full-series outline")
  .requiredOption("--episodes-outline <path>", "Outline for the requested episodes")
  .option("--mechanisms <path>", "Your reference mechanism notes")
  .option("--reference <path>", "Additional reference notes")
  .option("--episodes <n>", "Number of opening episodes", episodeCount, 10)
  .option("--out <path>", "Script Markdown output")
  .option("--json-out <path>", "Also save the parsed episode draft")
  .option("--review-out <path>", "Run the script reviewer and save its report")
  .option("--llm-base-url <url>", "Override the configured service URL")
  .option("--model <model>", "Override the configured writing and review model")
  .option("--json", "Print the output manifest as JSON")
  .action(async (opts: DramaWriteOptions) => {
    const root = findProjectRoot();
    const text = async (path: string) => {
      const content = (await readFile(resolve(root, path), "utf8")).trim();
      if (!content) throw Object.assign(new Error(`Empty input file: ${path}`), { code: "SHORT_DRAMA_INPUT_EMPTY" });
      return content;
    };
    const clientBrief = ShortDramaClientBriefSchema.parse(JSON.parse(await text(opts.brief)));
    if (clientBrief.targetEpisodes !== undefined && opts.episodes > clientBrief.targetEpisodes) {
      throw Object.assign(new Error("Requested episode count exceeds the series length."), {code:"SHORT_DRAMA_EPISODE_RANGE"});
    }
    const [sourceAnalysis, seriesOutline, firstEpisodesOutline, benchmarkMechanisms, referenceNotes] = await Promise.all([
      text(opts.sourceAnalysis), text(opts.seriesOutline), text(opts.episodesOutline),
      opts.mechanisms && text(opts.mechanisms), opts.reference && text(opts.reference),
    ]);
    const config = await loadConfig({projectRoot:root, cli:{model:opts.model, baseUrl:opts.llmBaseUrl}});
    for (const role of ["short-drama-first-episodes-writer", "short-drama-script-reviewer"]) {
      const override = config.modelOverrides?.[role];
      if (override && (opts.model || opts.llmBaseUrl)) {
        const settings = typeof override === "string" ? { model: override } : override;
        config.modelOverrides![role] = { ...settings, ...(opts.model && {model:opts.model}), ...(opts.llmBaseUrl && {baseUrl:opts.llmBaseUrl}) };
      }
    }
    const pipeline = new PipelineRunner(buildPipelineConfig(config, root, {quiet:opts.json}));
    const input = {clientBrief, sourceAnalysis, benchmarkMechanisms, seriesOutline, firstEpisodesOutline, referenceNotes, episodeCount:opts.episodes};
    const writer = new ShortDramaFirstEpisodesWriterAgent(pipeline.createAgentContext("short-drama-first-episodes-writer"));
    const draft = await writer.writeFirstEpisodes(input);
    const output = resolve(root, opts.out ?? `short-dramas/assembly/episodes-01-${String(opts.episodes).padStart(2, "0")}-script.md`);
    const files = [{path:output, content:renderShortDramaScriptDraft(draft)+"\n"}];
    if (opts.jsonOut) files.push({path:resolve(root, opts.jsonOut), content:JSON.stringify(draft, null, 2)+"\n"});
    if (opts.reviewOut) {
      const reviewer = new ShortDramaScriptReviewerAgent(pipeline.createAgentContext("short-drama-script-reviewer"));
      files.push({path:resolve(root, opts.reviewOut), content:await reviewer.reviewScript({...input, script:draft})+"\n"});
    }
    let rootDir = dirname(output);
    for (const {path} of files) {
      while (true) {
        const rel = relative(rootDir, path);
        if (rel !== ".." && !rel.startsWith(".."+sep) && !isAbsolute(rel)) break;
        const parent = dirname(rootDir);
        if (parent === rootDir) throw new Error("Episode outputs must share one filesystem root.");
        rootDir = parent;
      }
    }
    await commitAtomicFileSet({rootDir, writes:files.map(f=>({relativePath:relative(rootDir,f.path), content:f.content}))});
    const manifest = {title:draft.title, episodes:draft.episodes.length, scriptPath:output,
      ...(opts.jsonOut && {jsonPath:resolve(root, opts.jsonOut)}), ...(opts.reviewOut && {reviewPath:resolve(root, opts.reviewOut)})};
    console.log(opts.json ? JSON.stringify(manifest) : files.map(f=>f.path).join("\n"));
  });
