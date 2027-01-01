import { DesignCheckSchema, type BundleCheckView, type DesignCheckRequest } from "@realentity/storm-shared";
import { Body, Controller, Get, HttpCode, NotFoundException, Param, Post } from "@nestjs/common";
import { CurrentAccess, TokenRoute, type AuthenticatedAccess } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { DesignService } from "./design.service";

/**
 * M82-T2: `/api/v1/design`, with the Design right: Storm's steps, formats, rules and example Apps, for an AI client (or
 * a script) designing an App with the user. What MCP's design tools give, the same service. Without Design: 404.
 */
@TokenRoute()
@Controller("v1/design")
export class V1DesignController {
  constructor(private readonly design: DesignService) {}

  /** Every step in one line. */
  @Get("steps")
  steps(@CurrentAccess() access: AuthenticatedAccess): { text: string } {
    return this.design.steps(access);
  }

  /** One step whole. */
  @Get("steps/:type")
  step(@CurrentAccess() access: AuthenticatedAccess, @Param("type") type: string): { text: string } {
    const { text, unknown } = this.design.readSteps(access, [type]);
    if (unknown.length > 0) throw new NotFoundException(`No step ${type.slice(0, 60)}: GET /api/v1/design/steps lists every step`);
    return { text };
  }

  /** The parts of the formats, each with what it is. */
  @Get("formats")
  formats(@CurrentAccess() access: AuthenticatedAccess): ReturnType<DesignService["formats"]> {
    return this.design.formats(access);
  }

  /** One part of the formats, whole. */
  @Get("formats/:part")
  format(@CurrentAccess() access: AuthenticatedAccess, @Param("part") part: string): ReturnType<DesignService["format"]> {
    return this.design.format(access, part);
  }

  /** Storm's rules for Apps and pipelines. */
  @Get("guide")
  guide(@CurrentAccess() access: AuthenticatedAccess): { text: string } {
    return this.design.guide(access);
  }

  /** M82-T3: an App file checked as Import would take it, nothing saved. */
  @Post("check")
  @HttpCode(200)
  check(@CurrentAccess() access: AuthenticatedAccess, @Body(new ZodBodyPipe(DesignCheckSchema)) body: DesignCheckRequest): Promise<BundleCheckView> {
    return this.design.check(access, body);
  }

  /** The example Apps. */
  @Get("examples")
  examples(@CurrentAccess() access: AuthenticatedAccess): { text: string } {
    return this.design.exampleList(access);
  }

  /** One example App's file. */
  @Get("examples/:id")
  example(@CurrentAccess() access: AuthenticatedAccess, @Param("id") id: string): { id: string; text: string } {
    return this.design.example(access, id);
  }
}
