import type { ScriptAiConfig } from "@dramabridge/drama-script-ai";

export type PinduoduoReviewStep = { id: string; title: string; status: "running" | "completed" | "warning" | "failed"; detail?: string; elapsedMs?: number };
export type PinduoduoReviewEvidence = { id: string; file: string; startSeconds: number; endSeconds: number; thumbnail: string };
export type PinduoduoVideoReviewResult = { id: string; sourceUrl: string; directory: string; reportPath: string; report: string; transcript: string; audioReviewed: boolean; durationSeconds: number; width: number; height: number; intervalSeconds: number; sampleCount: number; evidence: PinduoduoReviewEvidence[]; model: string; elapsedMs: number; warnings: string[] };
export type PinduoduoReviewState = { id?: string; status: "idle" | "running" | "completed" | "failed" | "cancelled"; steps: PinduoduoReviewStep[]; result?: PinduoduoVideoReviewResult; error?: string; startedAt?: number };
export type PinduoduoVideoReviewInput = { url: string; promptTemplate?: string; instructions?: string };
export type PinduoduoVideoReviewOptions = { dedicatedOutput?: boolean; localVideo?: string; evidenceOnly?: boolean; outputRoot: string; ai: ScriptAiConfig; signal?: AbortSignal; onStep?: (step: PinduoduoReviewStep) => void; transcribe?: (source: string, output: string, signal: AbortSignal) => Promise<string> };
