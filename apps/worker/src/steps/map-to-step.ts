import { type PrismaClient } from "@realentity/storm-db";
import { mapItems, ReadFailure } from "@realentity/storm-shared";
import { type StepContext, type StepExecutor } from "../runner/step-executor";
import { appType } from "./entity-steps";

/**
 * data.mapTo (M75-T1): items of another shape onto a type of the pipeline's App, each field read at its path as its
 * kind (mapItems). The ones that don't fit are left out and said in `invalid`. When no item has the key's path, or a
 * required field's, the answer has most likely changed shape: the step fails, saying which, rather than leaving out
 * every item one by one.
 */
export class MapToStep implements StepExecutor {
  readonly type = "data.mapTo";

  constructor(private readonly prisma: PrismaClient) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { items, type: typeName, fields } = input as { items: unknown[]; type: string; fields: Record<string, string> };
    const { type } = await appType(this.prisma, context, typeName);
    const mapped = mapItems(type, fields, items);
    if (mapped.absent.length > 0) {
      const which = mapped.absent.join(", ");
      throw new ReadFailure("shape", `data.mapTo: none of the ${items.length} items has ${which}: has the answer changed? Map ${typeName} again from a sample`);
    }
    return { items: mapped.items, invalid: mapped.invalid };
  }
}
