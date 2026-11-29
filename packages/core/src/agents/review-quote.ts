import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { recordExecutionEvidence } from "../harness/execution-evidence.js";

const reference = {
  sourceId: Type.String({ minLength: 1, description: "ID of the supplied text containing the literal." }),
  quote: Type.String({ minLength: 1, maxLength: 1024, description: "Exact characters of the inscription or passage to measure." }),
};
const QuoteParameters = Type.Object({
  ...reference,
  compareWith: Type.Optional(Type.Object(reference, { additionalProperties: false, description: "A second exact quotation to compare with the first." })),
}, { additionalProperties: false });

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function measureLiteral(sources: ReadonlyMap<string, string>, { sourceId, quote }: { sourceId: string; quote: string }) {
  const source = sources.get(sourceId);
  let start = source?.indexOf(quote) ?? -1;
  if (source === undefined || start < 0) {
    throw Object.assign(new Error("Select an exact quote from a supplied review source."), {
      code: "REVIEW_SOURCE_MISMATCH", sourceId, quote, sourceIds: [...sources.keys()],
    });
  }
  // A substring can start inside a combining sequence, even when a later
  // occurrence of the same text forms a complete character.
  const segments = segmenter.segment(source);
  while (start >= 0) {
    const end = start + quote.length;
    if (segments.containing(start)!.index === start &&
        (end === source.length || segments.containing(end)!.index === end)) {
      const graphemes = Array.from(segmenter.segment(source.slice(start, end)), part => part.segment);
      return { sourceId, quote, graphemes, graphemeCount: graphemes.length };
    }
    start = source.indexOf(quote, start + 1);
  }
  throw Object.assign(new Error("Select complete characters in the source, including their combining marks."), {
    code: "REVIEW_QUOTE_PARTIAL_GRAPHEME", sourceId, quote,
  });
}

export function createReviewQuoteTool(sources: ReadonlyMap<string, string>): AgentTool {
  return {
    name: "measure_review_quote",
    label: "Measure quoted text",
    description: "Count visible characters (Unicode grapheme clusters) in an exact source quotation. For a claim about shared lettering, supply both complete inscriptions using compareWith. The result lists the distinct shared characters in the first quote's order. Spaces and punctuation count literally. Available source IDs: " + [...sources.keys()].join(", "),
    parameters: QuoteParameters,
    async execute(_id, input) {
      if (!Value.Check(QuoteParameters, input)) {
        throw Object.assign(new Error("Supply a source ID and a short, nonempty literal for each quotation."), { code: "REVIEW_QUOTE_INVALID" });
      }
      const first = measureLiteral(sources, input);
      let comparison;
      if (input.compareWith) {
        const second = measureLiteral(sources, input.compareWith);
        const present = new Set(second.graphemes);
        const sharedGraphemes = [...new Set(first.graphemes)].filter(part => present.has(part));
        comparison = { ...second, sharedGraphemes };
      }
      const result = { kind: "review_quote_measurement", ...first, ...(comparison ? { comparison } : {}) };
      recordExecutionEvidence("review-quote-measured", result);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  };
}
