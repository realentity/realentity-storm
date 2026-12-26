import { appTypes, appUses, apps as appResources, dataItems, pipelines as pipelineResources } from "@realentity/storm-db";
import { readAppSource, type CompiledDefinition, type DataTypesView } from "@realentity/storm-shared";
import { Injectable } from "@nestjs/common";
import { appOf } from "../apps/app-pipelines";
import { PrismaService } from "../database/prisma.service";
import { dataTypesOf, type DataApp, type DataPipeline } from "./data-types";

/**
 * M68-T1: the Data page's logic, no HTTP in it (an api's or a public API's to serve): my Apps' types, read only through
 * their resolvers, each with what is kept of it. Storm's own Apps have no types and aren't listed.
 */
@Injectable()
export class DataService {
  constructor(private readonly prisma: PrismaService) {}

  async types(userId: string): Promise<DataTypesView> {
    const db = this.prisma.client;
    const owner = { userId };
    // Storm's own Apps have no version (their data is Storm's own tables): never among these.
    const saved = await appResources.listCurrent(db, owner, { select: { appId: true, name: true, acronym: true } });
    const apps: DataApp[] = await Promise.all(
      saved.map(async ({ app, version }) => {
        const ids = await appTypes.ids(db, owner, { kind: "app", id: app.appId });
        return {
          appId: app.appId,
          name: app.name,
          acronym: app.acronym,
          definition: readAppSource(version.source),
          typeId: (type: string) => ids.tryType(type),
        };
      }),
    );
    const appIds = apps.map((a) => a.appId);
    const counts = await dataItems.counts(db, owner, appIds, { removed: false });
    const uses = await appUses.ofApps(db, owner, appIds);
    const pipelines: DataPipeline[] = (await pipelineResources.listCurrent(db, owner)).flatMap(({ pipeline, version }) => {
      const definition = version.definition as unknown as CompiledDefinition | undefined;
      const app = appOf(definition, apps);
      return app && definition ? [{ pipelineId: pipeline.pipelineId, name: pipeline.name, appId: app.appId, definition }] : [];
    });
    return dataTypesOf(apps, counts, uses, pipelines);
  }
}
