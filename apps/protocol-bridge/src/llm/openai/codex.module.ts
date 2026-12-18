import {
  CodexRoutingController,
  CodexRoutingKeyGuard,
} from "./codex-routing.controller"
import { Module } from "@nestjs/common"
import { UsageStatsModule } from "../../usage"
import { CodexAuthService } from "./codex-auth.service"
import { CodexCacheService } from "./codex-cache.service"
import { CodexClientIdentityService } from "./codex-client-identity.service"
import { CodexWebSocketService } from "./codex-websocket.service"
import { CodexService } from "./codex.service"
import { CodexVoiceCallService } from "./codex-voice-call.service"

@Module({
  imports: [UsageStatsModule],
  controllers: [CodexRoutingController],
  providers: [
    CodexRoutingKeyGuard,
    CodexAuthService,
    CodexCacheService,
    CodexClientIdentityService,
    CodexWebSocketService,
    CodexService,
    CodexVoiceCallService,
  ],
  exports: [
    CodexAuthService,
    CodexCacheService,
    CodexClientIdentityService,
    CodexWebSocketService,
    CodexService,
    CodexVoiceCallService,
  ],
})
export class CodexModule {}
