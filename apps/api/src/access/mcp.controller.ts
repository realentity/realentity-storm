import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Post, Res } from "@nestjs/common";
import { type Response } from "express";
import { CurrentAccess, TokenRoute, type AuthenticatedAccess } from "../auth/public.decorator";
import { McpService } from "./mcp.service";

/**
 * M81-T4: `/api/mcp`, Storm as an MCP server (Streamable HTTP, no sessions): a POST carries JSON-RPC, answered in
 * JSON; notifications only, 202. No stream to open: GET is 405.
 */
@TokenRoute()
@Controller("mcp")
export class McpController {
  constructor(private readonly mcp: McpService) {}

  @Post()
  @HttpCode(200)
  async post(@CurrentAccess() access: AuthenticatedAccess, @Body() body: unknown, @Res({ passthrough: true }) response: Response): Promise<unknown> {
    const answer = await this.mcp.handle(access, body);
    if (answer === null) {
      response.status(HttpStatus.ACCEPTED);
      return undefined;
    }
    return answer;
  }

  @Get()
  stream(): never {
    throw new HttpException("No event stream: send JSON-RPC with POST", HttpStatus.METHOD_NOT_ALLOWED);
  }
}
