import { Controller, Get } from "@nestjs/common";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TokenRoute } from "../auth/public.decorator";
import { openApiDocument } from "./openapi";

/** The api's package version (in Docker, /app/package.json; else apps/api/package.json). */
function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8")) as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** M81-T2: `GET /api/v1/openapi.json`: the public API as OpenAPI 3.1, with a token as every v1 route. */
@TokenRoute()
@Controller("v1")
export class V1OpenApiController {
  private readonly document = openApiDocument(packageVersion());

  @Get("openapi.json")
  openApi(): Record<string, unknown> {
    return this.document;
  }
}
