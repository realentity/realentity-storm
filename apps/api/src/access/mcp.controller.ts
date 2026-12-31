import { BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpException, HttpStatus, Post, Req, Res } from "@nestjs/common";
import { type Response } from "express";
import { CurrentAccess, TokenRoute, type AuthenticatedAccess, type AuthenticatedRequest } from "../auth/public.decorator";
import { tooMany, TokenGate } from "../auth/token-gate.service";
import { McpService, PROTOCOL_VERSIONS } from "./mcp.service";

/**
 * M81-T4: `/api/mcp`, Storm as an MCP server (Streamable HTTP, no sessions): a POST carries JSON-RPC, answered in
 * JSON; notifications only, 202. No stream to open: GET is 405. A version in `MCP-Protocol-Version` (sent after
 * initialize, 2025-06-18) must be one this server speaks, else 400; without one, as before.
 */
@TokenRoute()
@Controller("mcp")
export class McpController {
  constructor(
    private readonly mcp: McpService,
    private readonly gate: TokenGate,
  ) {}

  @Post()
  @HttpCode(200)
  async post(
    @CurrentAccess() access: AuthenticatedAccess,
    @Body() body: unknown,
    @Headers("mcp-protocol-version") version: string | undefined,
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    // The token's access log says which tool and App, not only /api/mcp: set before anything can refuse the call.
    request.accessCall = this.mcp.describe(body);
    if (version !== undefined && !PROTOCOL_VERSIONS.includes(version))
      throw new BadRequestException(`MCP-Protocol-Version ${version.slice(0, 40)} isn't one this server speaks: ${PROTOCOL_VERSIONS.join(", ")}`);
    // Each message of a batch is a call: the gate counted the request, this the others.
    if (Array.isArray(body) && !this.gate.charge(access.accessTokenId, body.length - 1)) throw tooMany();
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
