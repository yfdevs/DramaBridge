export type AiImageDetail = "auto" | "low" | "high";

export type AiImageInput =
  | {
      type: "url";
      url: string;
      detail?: AiImageDetail;
    }
  | {
      type: "file";
      path: string;
      mimeType?: string;
      detail?: AiImageDetail;
    }
  | {
      type: "data-url";
      dataUrl: string;
      /** Original file for diagnostics when the request uses converted image bytes. */
      sourceFile?: string;
      detail?: AiImageDetail;
    };

export interface OpenAiCompatibleClientOptions {
  apiKey: string;
  model: string;
  baseURL?: string;
  maxRetries?: number;
  /** Timeout per AI request; defaults to five minutes. */
  timeoutMs?: number;
}

export type DoubaoClientOptions = OpenAiCompatibleClientOptions;

export interface AiGenerationOptions {
  systemPrompt?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
}

export interface TextGenerationOptions extends AiGenerationOptions {
  prompt: string;
}

export interface ImageAnalysisOptions extends AiGenerationOptions {
  signal?: AbortSignal;
  images: readonly AiImageInput[];
  prompt: string;
}

export interface ImageGenerationOptions {
  signal?: AbortSignal;
  /** Maximum output images for providers supporting sequential group generation. */
  count?: number;
  prompt: string;
  referenceImages?: readonly AiImageInput[];
  model?: string;
  size?: string;
  watermark?: boolean;
}

export interface AiGeneratedImage {
  data: Uint8Array;
  mimeType: string;
  revisedPrompt?: string;
}

export interface AiImageGenerationResult {
  images: AiGeneratedImage[];
  model: string;
  requestId?: string;
}

export interface AiTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface AiCompletionResult {
  finishReason: string | null;
  model: string;
  requestId?: string;
  text: string;
  usage?: AiTokenUsage;
}

export interface AiJsonCompletionResult extends AiCompletionResult {
  data: Record<string, unknown>;
}

export interface DramaAiClient {
  analyzeImages(options: ImageAnalysisOptions): Promise<AiCompletionResult>;
  generateImage(options: ImageGenerationOptions): Promise<AiImageGenerationResult>;
  generateText(options: TextGenerationOptions): Promise<AiCompletionResult>;
}
