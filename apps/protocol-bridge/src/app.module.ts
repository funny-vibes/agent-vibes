import { type DynamicModule, Module, type Type } from "@nestjs/common"
import { ConfigModule } from "@nestjs/config"
import { ContextModule } from "./context/context.module"
import { HealthController } from "./health.controller"
import { KiroModule } from "./llm/aws/kiro.module"
import { GoogleModule } from "./llm/google/google.module"
import { ModelModule } from "./llm/shared/model.module"
import { PersistenceModule } from "./persistence"
import { AnthropicModule } from "./protocol/anthropic/anthropic.module"
import { GoogleProtocolModule } from "./protocol/google/google.module"
import { McpModule } from "./protocol/mcp/mcp.module"
import { OpenaiModule } from "./protocol/openai/openai.module"
import {
  type BridgeMode,
  getEnvFileCandidates,
  resolveRuntimeBridgeMode,
} from "./shared/bridge-mode"
import { validateEnv } from "./shared/env.validation"
import { UsageStatsModule } from "./usage"

@Module({})
export class AppModule {
  static register(
    mode: BridgeMode = resolveRuntimeBridgeMode()
  ): DynamicModule {
    const gatewayMode = mode === "gateway"
    const imports: DynamicModule["imports"] = [
      ConfigModule.forRoot({
        isGlobal: true,
        envFilePath: getEnvFileCandidates(),
        validate: validateEnv,
      }),
      PersistenceModule,
      GoogleModule,
      AnthropicModule,
      GoogleProtocolModule,
      McpModule.forRoot({ includeCursorTools: !gatewayMode }),
      OpenaiModule,
      ContextModule,
      ModelModule,
      UsageStatsModule,
      KiroModule,
    ]
    const controllers: DynamicModule["controllers"] = [HealthController]

    if (!gatewayMode) {
      // Lazy require keeps Cursor modules out of gateway runtime (where
      // dist/protocol/cursor is stripped) while remaining statically bundlable by SEA.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { CursorModule } = require("./protocol/cursor/cursor.module") as {
        CursorModule: Type<unknown>
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { ContextController } = require("./context.controller") as {
        ContextController: Type<unknown>
      }
      imports.push(CursorModule)
      controllers.push(ContextController)
    }

    return {
      module: AppModule,
      imports,
      controllers,
    }
  }
}
