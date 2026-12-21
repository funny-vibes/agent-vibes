import { OpenaiCompatModule } from "../../llm/openai/openai-compat.module"
import { AudioController } from "./audio.controller"
import { FileAudioService } from "../../llm/openai/file-audio.service"
import { OpenaiFilesService } from "../../llm/openai/openai-files.service"
import { FilesController } from "./files.controller"
import { OpenaiCompatResponsesService } from "./openai-compat-responses.service"
import { RealtimeCallStore } from "./realtime-call-store"
import { ModelModule } from "../../llm/shared/model.module"
import { CodexResponsesService } from "./codex-responses.service"
import { Module } from "@nestjs/common"
import { CodexModule } from "../../llm/openai/codex.module"
import { ImageGenerationModule } from "../../llm/image-generation/image-generation.module"
import { RequiredApiKeyGuard } from "../../shared/required-api-key.guard"
import { AnthropicModule } from "../anthropic/anthropic.module"
import { ChatCompletionsController } from "./chat-completions.controller"
import { ChatCompletionsService } from "./chat-completions.service"
import { ImageJobStore } from "./image-job-store"
import { ImagesController } from "./images.controller"
import { RealtimeController } from "./realtime.controller"

/**
 * OpenAiModule — inbound OpenAI-compatible protocol surface.
 *
 * Reuses AnthropicModule's MessagesService (the canonical backend router)
 * so model routing, account pooling, error taxonomy, and usage accounting
 * are shared across the Anthropic and OpenAI surfaces. Only the wire
 * translation lives here.
 */
@Module({
  imports: [
    AnthropicModule,
    CodexModule,
    OpenaiCompatModule,
    ImageGenerationModule,
    ModelModule,
  ],
  controllers: [
    AudioController,
    ChatCompletionsController,
    FilesController,
    ImagesController,
    RealtimeController,
  ],
  providers: [
    FileAudioService,
    OpenaiFilesService,
    ChatCompletionsService,
    CodexResponsesService,
    OpenaiCompatResponsesService,
    ImageJobStore,
    RealtimeCallStore,
    RequiredApiKeyGuard,
  ],
})
export class OpenaiModule {}
