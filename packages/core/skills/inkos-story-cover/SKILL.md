---
name: inkos-story-cover
description: 根据作品、平台与用户视觉要求设计或生成封面。Use for story-cover direction and confirmed cover generation.
---
# Story cover

Use this skill when the user wants cover strategy, a cover prompt, generation, or regeneration.

- Start from the actual work: title, genre, protagonist, central conflict, emotional promise, platform, and display size.
- Treat the user's visual instructions as authoritative. Do not impose a fixed InkOS house style, watermark, frame, collage, typography, or text prohibition.
- Distinguish a mobile book cover, cinematic key art, interactive-world scene image, character image, and item image. They serve different purposes.
- When the author names visual examples, inspect their registered images and pass those revisions as style references. Use their drawing treatment and title hierarchy to depict the new story. When a fresh drawing is requested, the supplied examples still guide the medium.
- When the composition depicts a verifiable event or piece of evidence, read the passage that establishes it and pass its registered line range in `storyExcerpts`. Check the resulting image against what the reader can see in that passage, including details inside a depicted record when they matter to the story. A decorative or symbolic composition may need no specific passage.
- Generate through the available `generate_cover` action within the user-authorized scope. For an authorized redesign that replaces the former brief, supply a complete `coverPrompt` with `visualBriefMode: "replace"`. Carry forward the author’s requirements; choose the single story moment whose conflict a reader can recognize at list size. Use `newComposition` independently when the author wants a fresh drawing. For a local change, amend the existing design.
- Carry the requested medium from the author’s brief through generation and pixel review. For illustration, check how contour, color and shadows are drawn. For photography, check the requested photographic treatment. A legible title and the right props can coexist with a mismatch in medium.
- After generation, read the registered image artifact and inspect the actual pixels against the requested work and visual brief. Check the printed title, subject, recognizable story details and readability at the intended display size. A generation receipt or prompt describes an attempt, not the returned picture. If the image is unrelated or required content is absent, report that specific mismatch and continue the authorized correction; if visual inspection is unavailable, state that it remains unverified.
- Do not promise textual accuracy from an image model. If deterministic title layout is available, separate background generation from typography.
- Keep the cover faithful to the finished content; do not advertise events absent from the story.
- Decide what the reader should actually be able to read on a prop. Spell out any story-bearing inscription from its source or the author’s art direction. For the remaining areas specify a visual treatment such as empty ruled lines, a turned page or indistinct marks. Inspect the rendered prop for extra legible claims as well as the commissioned lettering.
- Check who appears to perform the central action, using the hands, props and poses visible at thumbnail size. A character who discovers or presents evidence should not be pictured committing the act it proves. If the actor is ambiguous, compose the scene around the evidence or its consequence.
- When the author asks for a professional check of the artwork, use `review_work_artifact` on its registered image revision. Supply the relevant registered story or design artifacts for comparison. A small pictured record or object can carry the central conflict; inspect its actual edges, placement and contents in the original pixels before judging it.
- Respond in the user's language.

## Read a finished cover

Compare the existing description with the visible image at thumbnail and original size. Check the actual lettering, arrangement, medium and subjects. Transcribe only text that can be read from the supplied image. When a stylized word or small inscription is ambiguous, describe its position and mark the reading as uncertain. Describe the relationships the image establishes through position, scale, overlap and contact. When people handle objects, trace the visible hands and limbs to their owners and distinguish an object from its loose parts. Inspect consequential details within the image at original size before accepting their description. A cover can consist entirely of type, objects or scenery. Preserve accurate details and leave ambiguous actions or intentions open. The author's request sets the scope of the edit.

When the author commissions a replacement caption of the finished art, use `retainedCoverDescription` with `mode: "rewrite"`. Write in the author's language and requested format. A compact paragraph for a publisher can describe the legible title treatment, medium, principal subject, central action and distinctive setting or object. The title and synopsis can identify what is visible. Leave out details that only appear in the story. For a localized wording correction, use the existing description and retain its accurate surrounding copy.

Load `references/cover-brief.md` when converting a manuscript into a production-ready visual brief.

Use `references/illustration.md` for the instructions sent to the image renderer. A custom cover Skill can supply its own drawing instructions at that path.
