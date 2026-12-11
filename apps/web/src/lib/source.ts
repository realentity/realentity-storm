export { definitionToSource } from "@realentity/storm-shared";

/** A new pipeline: no description (its box says what goes there). */
export const NEW_PIPELINE_TEMPLATE = `title: My pipeline
trigger: manual            # or { schedule: "0 8 * * 1-5", tz: Europe/Sofia }, { on: run.finished, pipeline: jobs }, { webhook: hmac-sha256 }
steps:
  - id: summary
    type: llm.generate
    with:
      instruction: Write a two-line good-morning note
  - id: tell
    type: notify.telegram
    with:
      text: "{{summary.text}}"
`;
