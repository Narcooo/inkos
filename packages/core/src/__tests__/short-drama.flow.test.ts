import { describe, expect, it } from "vitest";
import { parseShortDramaScriptDraft, renderShortDramaScriptDraft } from "../agents/short-drama.js";

describe("episode script delivery", () => {
  const one = "## 第1集 归还\n1-1 日 内 柜台\n△值班员翻开失物簿。";
  const two = "## 第2集 更正\n2-1 日 内 柜台\n△船工签收旧表。";
  it("round-trips the numbered scenes through the public Markdown format", () => {
    const draft = parseShortDramaScriptDraft(["# 失物窗口", one, two].join("\n\n"), 2);
    expect(draft.episodes.map(e => e.number)).toEqual([1, 2]);
    expect(parseShortDramaScriptDraft(renderShortDramaScriptDraft(draft), 2).episodes).toEqual(draft.episodes);
  });
  it.each([[one], [one, one], [two, one], [one, "## 第2集 更正"], [one, two, two]])(
    "rejects partial, empty or incorrectly numbered model output", (...parts) => {
      expect(() => parseShortDramaScriptDraft(["# 失物窗口", ...parts].join("\n\n"), 2))
        .toThrow(expect.objectContaining({code:"SHORT_DRAMA_STRUCTURE_INVALID"}));
    },
  );
});
