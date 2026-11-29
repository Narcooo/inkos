import { z } from "zod";
import { completeLongForm } from "../llm/long-form-completion.js";
import { BaseAgent } from "./base.js";
import { countChapterLength } from "../utils/length-metrics.js";

export const ShortDramaClientBriefSchema = z.object({
  projectName: z.string().trim().min(1),
  sourceKind: z.string().optional(),
  targetEpisodes: z.number().int().positive().optional(),
  episodeDuration: z.string().optional(),
  mustKeep: z.array(z.string()).optional(),
  desiredStrengths: z.array(z.string()).optional(),
  taboos: z.array(z.string()).optional(),
  additionalNotes: z.array(z.string()).optional(),
});
export type ShortDramaClientBrief = z.infer<typeof ShortDramaClientBriefSchema>;

export interface ShortDramaFirstEpisodesWriterInput {
  readonly clientBrief: ShortDramaClientBrief;
  readonly sourceAnalysis: string;
  readonly benchmarkMechanisms?: string;
  readonly seriesOutline: string;
  readonly firstEpisodesOutline: string;
  readonly referenceNotes?: string;
  readonly episodeCount?: number;
}

export interface ShortDramaScriptReviewInput {
  readonly clientBrief: ShortDramaClientBrief;
  readonly sourceAnalysis: string;
  readonly benchmarkMechanisms?: string;
  readonly seriesOutline: string;
  readonly script: ShortDramaScriptDraft;
}

export interface ShortDramaEpisodeScript {
  readonly number: number;
  readonly title: string;
  readonly content: string;
  readonly charCount: number;
}

export interface ShortDramaScriptDraft {
  readonly title: string;
  readonly episodes: ReadonlyArray<ShortDramaEpisodeScript>;
  readonly rawContent: string;
}

export class ShortDramaFirstEpisodesWriterAgent extends BaseAgent {
  get name(): string {
    return "short-drama-first-episodes-writer";
  }

  async writeFirstEpisodes(input: ShortDramaFirstEpisodesWriterInput): Promise<ShortDramaScriptDraft> {
    const episodeCount = input.episodeCount ?? 10;
    const response = await completeLongForm({
      language: "zh",
      messages: [
        { role: "system", content: buildShortDramaFirstEpisodesSystemPrompt() },
        { role: "user", content: buildShortDramaFirstEpisodesUserPrompt(input) },
      ],
      generate: messages => this.chat(messages, {
        temperature: 0.55,
        maxTokens: Math.min(this.ctx.client.defaults.maxTokens, Math.max(16_384, episodeCount * 2_400)),
      }),
    });
    return parseShortDramaScriptDraft(response.content, episodeCount);
  }
}

export class ShortDramaScriptReviewerAgent extends BaseAgent {
  get name(): string {
    return "short-drama-script-reviewer";
  }

  async reviewScript(input: ShortDramaScriptReviewInput): Promise<string> {
    const response = await this.chat([
      { role: "system", content: buildShortDramaReviewerSystemPrompt() },
      { role: "user", content: buildShortDramaReviewerUserPrompt(input) },
    ], {
      temperature: 0.35,
      maxTokens: Math.min(8192, this.ctx.client.defaults.maxTokens),
    });
    const review = response.content.trim();
    if (!review) throw Object.assign(new Error("Short-drama review is empty."), { code: "SHORT_DRAMA_REVIEW_EMPTY" });
    return review;
  }
}

export function buildShortDramaFirstEpisodesSystemPrompt(): string {
  return [
    "你是竖屏短剧的分集编剧，负责把小说、原始剧本、大纲或抽取文本改编成可拍短剧正文。",
    "你的目标不是写小说摘要，也不是把故事拆成表格；你的目标是写出能拍、能演、每集有眼前冲突和集尾卡点的短剧剧本。",
    "短剧正文优先写场面、动作、对白、人物站位和事件后果；少用旁白和心理说明。",
    "动作行只写观众能看见、演员能演、镜头能拍的信息；不要写“他已经追了一路”“他知道这很危险”这类作者解释。",
    "每集 2-4 个场次，单集时长以 brief 为准；如果 brief 是 2-3 分钟，正文要把场面写开，不要压成 1 分钟快切梗概。",
    "brief 为 2-3 分钟时，每集正文通常写到 850-1200 个中文字符；第1集尤其不能偏短，要完整写出开局强事件、人物选择和集尾卡点。",
    "每集只围绕一个中心事件推进，但这个事件必须让冲突、证据、关系、危机或情绪至少发生一个明确变化。",
    "开篇让人物面对必须立刻回应的事件。阶段结尾用已经铺垫的选择、秘密或关系变化承接后续；如果本批包含全剧终集，兑现主线回报。",
    "只能借 benchmark 机制，不能照搬样本人名、地点、道具、连续桥段顺序或可识别表达。",
    "如果主角或关键人物有观察线索、识破规则等能力，要让能力通过行动体现，不要只写成设定。",
    "宏大场面是 brief 驱动的可选强化项，不是所有短剧的默认要求。只有客户明确要求，或原素材卖点本来就是战斗、灾难、阵法、奇观时，才提高大场面密度。",
    "启用宏大场面时，每个大场面都必须服务剧情：人物要达成什么、主角付出什么代价、关键人物看见什么线索、结束后留下什么新危机。",
    "没有宏大场面要求时，不要为了场面大牺牲人物、主线和生产成本感。",
    "长线短剧不能前十集把终局牌打完：按全剧方案分配揭晓、代价和回报，给后续冲突留下成立的条件。",
    "输出只写剧本，不写创作说明、格式解释、审稿意见、字数说明或模型自述。",
  ].join("\n");
}

export function buildShortDramaReviewerSystemPrompt(): string {
  return [
    "你是竖屏短剧主编，负责判断本批分集剧本是否能作为商业短剧继续推进。",
    "不要做机械规则打分；要像制片和主编一样看内容：像不像短剧、能不能拍、观众为什么看下一集、是否保留原素材主线。",
    "如果 brief 明确要求宏大场面，要判断大场面是否落实到剧情功能；如果 brief 没有宏大要求，不要把小而精准误判为弱。",
    "重点看是否过早消耗长线大牌：前十集可以有阶段性大场面，检查阶段性回报是否成立、后续关键转折是否提前透支。",
    "输出必须指出具体集数、具体问题、为什么伤留存或交付、如何重写、哪些优点必须保留。",
  ].join("\n");
}

export function buildShortDramaFirstEpisodesUserPrompt(input: ShortDramaFirstEpisodesWriterInput): string {
  const episodeCount = input.episodeCount ?? 10;
  return [
    "## 任务",
    `根据原素材理解、benchmark 机制、全剧方案和前${episodeCount}集细纲，写出前${episodeCount}集竖屏短剧正文。`,
    "这是正文剧本，不是分集大纲。",
    "",
    "## 客户 Brief",
    formatShortDramaClientBrief(input.clientBrief),
    "",
    "## 原素材理解",
    input.sourceAnalysis.trim(),
    "",
    ...(input.benchmarkMechanisms ? ["## Benchmark 机制", input.benchmarkMechanisms.trim()] : []),
    "",
    "## 全剧方案",
    input.seriesOutline.trim(),
    "",
    `## 前${episodeCount}集细纲`,
    input.firstEpisodesOutline.trim(),
    input.referenceNotes ? ["", "## 额外参考", input.referenceNotes.trim()].join("\n") : "",
    "",
    "## 写作要求",
    `- 必须一次性输出完整前${episodeCount}集。不要因为篇幅只写前5集，也不要写“后续略”。`,
    "- 严格按 brief 处理甲方要求。brief 没有要求宏大场面时，不要默认加大场面；brief 明确要求时，必须有阶段性大场面。",
    "- 大场面如果启用，必须有目标、代价、线索和后续钩子，不要只写镜头词。",
    "- 让主角或关键人物通过行动成立：观察异常、识破线索、救人、误判、反击、付出代价。",
    "- 台词短句，带冲突；动作要能拍；每场都要推动事件。",
    "- brief 为 2-3 分钟时，单集正文尽量保持 850-1200 个中文字符；第1集不能只写成预告片，要写完整开局事件。",
    "- 动作行只写可拍信息，不写作者解释、心理总结或“他已经如何如何”的叙述补丁。",
    "- 本批末集推进到细纲约定的阶段结点。若为全剧终集，用场面兑现结局。",
    "- 不要输出任何解释，只输出剧本。",
    "",
    "## 输出格式",
    `# ${input.clientBrief.projectName} 前${episodeCount}集剧本`,
    "",
    ...Array.from({ length: episodeCount }, (_, index) => [
      `## 第${index + 1}集 标题`,
      "",
      `${index + 1}-1 时间 内/外 地点`,
      "人物：",
      "△动作。",
      "角色：台词。",
      "",
      "集尾钩子：",
    ].join("\n")),
  ].filter(Boolean).join("\n");
}

export function buildShortDramaReviewerUserPrompt(input: ShortDramaScriptReviewInput): string {
  return [
    "## 审稿任务",
    "请逐集审读下面的短剧剧本。不要泛泛夸奖，不要只说加强冲突。",
    "",
    "## 客户 Brief",
    formatShortDramaClientBrief(input.clientBrief),
    "",
    "## 原素材理解",
    input.sourceAnalysis.trim(),
    "",
    ...(input.benchmarkMechanisms ? ["## Benchmark 机制", input.benchmarkMechanisms.trim()] : []),
    "",
    "## 全剧方案",
    input.seriesOutline.trim(),
    "",
    "## 待审剧本",
    renderShortDramaScriptDraft(input.script),
    "",
    "## 输出要求",
    "1. 总判断：能否进入下一轮",
    "2. 最大的 3 个问题：必须点名具体集数",
    "3. 为什么伤留存或交付",
    "4. 应该怎样重写",
    "5. 哪些地方必须保留，不要误伤",
  ].join("\n");
}

export function parseShortDramaScriptDraft(rawContent: string, expectedEpisodes: number): ShortDramaScriptDraft {
  const title = /^#[ \t]+(.+)$/mu.exec(rawContent)?.[1]?.trim();
  const headings = Array.from(rawContent.matchAll(/^#{1,3}[ \t]*第[ \t]*(\d+)[ \t]*集[ \t]*([^\r\n]*)$/gmu));
  if (!title || headings.length !== expectedEpisodes) {
    throw Object.assign(new Error(`Expected a script title and ${expectedEpisodes} episode headings; found ${headings.length} episodes.`),
      { code: "SHORT_DRAMA_STRUCTURE_INVALID" });
  }
  const episodes = headings.map((heading, index) => {
    const number = Number(heading[1]);
    const content = rawContent.slice(heading.index! + heading[0].length, headings[index + 1]?.index ?? rawContent.length).trim();
    if (number !== index + 1 || !content) {
      throw Object.assign(new Error(`Missing, empty or out-of-order episode at position ${index + 1}.`),
        { code: "SHORT_DRAMA_STRUCTURE_INVALID" });
    }
    return { number, title: heading[2]!.trim(), content, charCount: countChapterLength(content, "zh_chars") };
  });
  return { title, episodes, rawContent };
}

export function renderShortDramaScriptDraft(draft: ShortDramaScriptDraft): string {
  return [
    `# ${draft.title}`,
    ...draft.episodes.map((episode) => [
      `## 第${episode.number}集 ${episode.title}`,
      episode.content,
    ].join("\n")),
  ].join("\n\n");
}

function formatShortDramaClientBrief(brief: ShortDramaClientBrief): string {
  return [
    `项目名：${brief.projectName}`,
    brief.sourceKind ? `原素材类型：${brief.sourceKind}` : "",
    brief.targetEpisodes ? `目标集数：${brief.targetEpisodes}` : "",
    brief.episodeDuration ? `单集时长：${brief.episodeDuration}` : "",
    formatList("必须保留", brief.mustKeep),
    formatList("希望强化", brief.desiredStrengths),
    formatList("禁忌", brief.taboos),
    formatList("其他说明", brief.additionalNotes),
  ].filter(Boolean).join("\n");
}

function formatList(title: string, items?: ReadonlyArray<string>): string {
  const normalized = (items ?? []).map((item) => item.trim()).filter(Boolean);
  if (normalized.length === 0) return "";
  return [`${title}：`, ...normalized.map((item) => `- ${item}`)].join("\n");
}
