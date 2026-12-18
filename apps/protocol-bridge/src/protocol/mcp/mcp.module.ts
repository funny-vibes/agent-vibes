import {
  type DynamicModule,
  Module,
  type Provider,
  type Type,
} from "@nestjs/common"
import { McpAuthGuard } from "./mcp-auth.guard"
import { McpController } from "./mcp.controller"
import { McpDiagnosticProvider } from "./mcp-diagnostic.provider"
import { McpRelayGateway } from "./mcp-relay.gateway"
import { McpService } from "./mcp.service"

export interface McpModuleOptions {
  /**
   * Include the local-editor Cursor tool bridge (`McpCursorToolsProvider` and
   * `McpRelayAgent`). Disabled in `BRIDGE_MODE=gateway` so the public relay
   * does not load any `protocol/cursor/*` code.
   */
  includeCursorTools?: boolean
}

/**
 * McpModule — the bridge's Model Context Protocol surface.
 *
 * Nothing here implements a tool. The endpoint serves whatever providers are
 * attached to McpService, and in `full` mode McpRelayAgent carries Cursor's
 * own tools out to a public relay; without either, the tool list is empty.
 */
@Module({})
export class McpModule {
  static forRoot(options?: McpModuleOptions): DynamicModule {
    const includeCursorTools = options?.includeCursorTools ?? true
    const providers: Provider[] = [
      McpService,
      McpAuthGuard,
      McpDiagnosticProvider,
      McpRelayGateway,
    ]
    const exportsList: Array<Type<unknown> | string | symbol> = [McpService]

    if (includeCursorTools) {
      // Lazy require keeps Cursor tool providers out of gateway runtime.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { McpRelayAgent } = require("./mcp-relay.agent") as {
        McpRelayAgent: Type<unknown>
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const cursorToolsMod = require("./mcp-cursor-tools.provider") as {
        McpCursorToolsProvider: Type<unknown>
      }
      providers.push(McpRelayAgent, cursorToolsMod.McpCursorToolsProvider)
      exportsList.push(cursorToolsMod.McpCursorToolsProvider)
    }

    return {
      module: McpModule,
      controllers: [McpController],
      providers,
      exports: exportsList,
    }
  }
}
