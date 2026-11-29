import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { Static, TSchema } from "@sinclair/typebox";

/** Supporting tools stage values for one worker call. Only its final selection is consumed. */
export class RecordedInputs<T> {
  private readonly entries: T[] = [];

  record(value: T): number {
    return this.entries.push(value);
  }

  tool<S extends TSchema>(name: string, description: string, parameters: S, prepare: (input: Static<S>) => T): AgentTool {
    return {
      name, label:name, description, parameters,
      execute: async (_id, input) => {
        const changeId = this.record(prepare(input as Static<S>));
        const receipt = { changeId, operation:name, input };
        return { content:[{type:"text",text:JSON.stringify(receipt)}], details:receipt };
      },
    };
  }

  select(ids: readonly number[], unknownReceiptCode: string): T[] {
    return ids.map(id => {
      // The tool schema requires positive integers and rejects duplicate IDs.
      if (id > this.entries.length) {
        throw Object.assign(new Error(`Select an issued receipt. Unknown receipt: ${id}.`), {
          code: unknownReceiptCode, receiptId: id, issued: this.entries.length,
        });
      }
      return this.entries[id - 1]!;
    });
  }
}
