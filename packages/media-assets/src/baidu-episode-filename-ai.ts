import { buildBaiduEpisodeFilenamePrompts, type BaiduEpisodeFilenameCandidate } from "@dramabridge/platform-prompts";
import { parseAiJsonObject, type DramaAiClient } from "@dramabridge/ai";

export type { BaiduEpisodeFilenameCandidate };

export type BaiduEpisodeFilenameSelection = {
  path: string;
  index: number;
};

export async function selectBaiduEpisodePathsWithAi(options: {
  client: DramaAiClient;
  resourceName: string;
  expectedEpisodeCount?: number;
  candidates: BaiduEpisodeFilenameCandidate[];
}) {
  const result = await options.client.generateText({
    ...buildBaiduEpisodeFilenamePrompts(options),
    maxTokens: Math.max(1_024, Math.min(4_096, options.candidates.length * 32)),
    temperature: 0,
  });
  const data = parseAiJsonObject(result.text);
  const candidatesById = new Map(options.candidates.map((file) => [file.id, file]));
  if (!Array.isArray(data.selected)) throw new Error("BAIDU_EPISODE_AI_SELECTION_REQUIRED");

  const selections = data.selected.map((item) => {
    if (!item || typeof item !== "object") {
      throw new Error("BAIDU_EPISODE_AI_SELECTION_INVALID");
    }
    const record = item as Record<string, unknown>;
    return { id: Number(record.id), index: Number(record.episode) };
  });
  if (selections.some(({ id, index }) =>
    !Number.isInteger(id) || id <= 0 || !Number.isInteger(index) || index <= 0
  )) {
    throw new Error("BAIDU_EPISODE_AI_SELECTION_INVALID");
  }
  if (new Set(selections.map(({ id }) => id)).size !== selections.length) {
    throw new Error("BAIDU_EPISODE_AI_SELECTED_ID_DUPLICATE");
  }
  if (selections.some(({ id }) => !candidatesById.has(id))) {
    throw new Error("BAIDU_EPISODE_AI_SELECTED_ID_INVALID");
  }
  return selections.map(({ id, index }) => ({
    path: candidatesById.get(id)!.path,
    index,
  } satisfies BaiduEpisodeFilenameSelection));
}
