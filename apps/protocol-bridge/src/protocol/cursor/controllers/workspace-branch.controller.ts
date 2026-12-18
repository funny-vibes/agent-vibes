import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Put,
  Req,
} from "@nestjs/common"
import { ApiOperation, ApiTags } from "@nestjs/swagger"
import type { FastifyRequest } from "fastify"
import {
  GitBranchService,
  type GitBranchState,
} from "../session/git-branch.service"
import { WorkspacePreferenceService } from "../session/workspace-preference.service"
import { requireAgentInputControlAccess } from "./agent-input-control-access"

interface BranchSelectionBody {
  branch?: unknown
}

type BranchPickerState = GitBranchState | { kind: "no-project" }

type BranchSelectionResult = { ok: boolean; message?: string }

@ApiTags("Agent Input Control")
@Controller("api/agent-input")
export class WorkspaceBranchController {
  constructor(
    private readonly workspacePreferences: WorkspacePreferenceService,
    private readonly gitBranches: GitBranchService
  ) {}

  @Get("branches/:composerId")
  @ApiOperation({
    summary:
      "Get Git branch picker state for a composer chat (loopback + control token)",
  })
  async getBranches(
    @Req() request: FastifyRequest,
    @Headers("authorization") authorization: string | undefined,
    @Param("composerId") composerId: string
  ): Promise<BranchPickerState> {
    const controlToken = requireAgentInputControlAccess(request, authorization)
    const folder = this.workspacePreferences.resolveSelectedFolder(
      controlToken,
      composerId
    )
    if (!folder) return { kind: "no-project" }
    return this.gitBranches.getBranchState(folder.path)
  }

  @Put("branches/:composerId")
  @ApiOperation({
    summary:
      "Checkout Git branch for a composer chat workspace (loopback + control token)",
  })
  async selectBranch(
    @Req() request: FastifyRequest,
    @Headers("authorization") authorization: string | undefined,
    @Param("composerId") composerId: string,
    @Body() body: BranchSelectionBody
  ): Promise<BranchSelectionResult> {
    const controlToken = requireAgentInputControlAccess(request, authorization)
    if (typeof body.branch !== "string" || !body.branch.trim()) {
      throw new BadRequestException("branch is required")
    }
    const folder = this.workspacePreferences.resolveSelectedFolder(
      controlToken,
      composerId
    )
    if (!folder) {
      return { ok: false, message: "No project selected for this chat" }
    }
    const result = await this.gitBranches.checkout(
      folder.path,
      body.branch.trim()
    )
    return result.ok ? { ok: true } : { ok: false, message: result.message }
  }
}
