import { type AppDetailView, type AppDraftConflictView } from "@realentity/storm-shared";
import type request from "supertest";

/** M72-T7: an App's next version that removes something: refused, asking about exactly `losses`; saved with a yes to them. */
export async function saveAgreed(agent: ReturnType<typeof request.agent>, appId: string, source: string, losses: string[]): Promise<AppDetailView> {
  const asked = await agent.put(`/api/apps/${appId}`).send({ source }).expect(409);
  expect((asked.body as AppDraftConflictView).losses).toEqual(losses);
  return (await agent.put(`/api/apps/${appId}`).send({ source, losses }).expect(200)).body as AppDetailView;
}
