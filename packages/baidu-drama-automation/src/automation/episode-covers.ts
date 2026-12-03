import type { Page } from "playwright";
import { baiduEpisodePlaceholderFiles, coverSlotState, readBaiduCoverStates, uploadCoverSlot } from "./form-controls.js";

const cardSelector = 'div[class*="-selfVideo"]';
const numberSelector = 'div[class*="-num"]';
const orientations = {
  portrait: { name: "竖版", selector: 'div[class*="-verticalCover"]' },
  landscape: { name: "横版", selector: 'div[class*="-horizontalCover"]' },
} as const;
type Kind = keyof typeof orientations;
type MissingCover = { episode: number; kind: Kind };

function episodeNumber(label = "") {
  const match = /^(?:第\s*)?(\d+)(?:\s*集)?$/.exec(label.trim());
  return match ? Number(match[1]) : NaN;
}

export async function ensureBaiduEpisodeCovers(
  page: Page,
  expectedCount: number,
  files: Record<Kind, string>,
  options: {
    automaticWaitMs?: number;
    onRepair?: (message: string) => void;
    resolveFile?: (episode: number, kind: Kind) => Promise<string>;
    afterRejection?: boolean;
  } = {},
) {
  const cards = page.locator(cardSelector).filter({ has: page.locator(numberSelector) });
  const slots = cards.locator(Object.values(orientations).map(({ selector }) => selector).join(", "));
  const deadline = Date.now() + (options.afterRejection ? 0 : options.automaticWaitMs ?? 30_000);
  const episodeLabels = () => cards.locator(numberSelector).allTextContents();
  let labels = await episodeLabels();
  while (expectedCount > 0 && labels.length < expectedCount && Date.now() < deadline) {
    await page.waitForTimeout(250);
    labels = await episodeLabels();
  }
  if (expectedCount < 1 || labels.length !== expectedCount) {
    throw new Error(`BAIDU_DRAMA_EPISODE_COVER_COUNT_MISMATCH: expected=${expectedCount} actual=${labels.length}`);
  }
  const numbers = new Set(labels.map(episodeNumber));
  if (numbers.size !== expectedCount || [...numbers].some(number => !Number.isSafeInteger(number) || number <= 0)) {
    throw new Error(`BAIDU_DRAMA_EPISODE_COVER_IDENTITY: 无法确定剧集编号：${labels.join("、")}`);
  }

  async function missingCovers(): Promise<MissingCover[]> {
    const readSlots = () => slots.evaluateAll(readBaiduCoverStates, baiduEpisodePlaceholderFiles);
    let states = await readSlots();
    const mountDeadline = Math.max(deadline, Date.now() + 2_000);
    while (states.length < expectedCount * 2 && Date.now() < mountDeadline) {
      await page.waitForTimeout(250);
      states = await readSlots();
    }
    const seen = new Set<string>();
    const missing: MissingCover[] = [];
    for (const state of states) {
      const episode = episodeNumber(state.episodeLabel);
      const kind = state.episodeKind;
      const key = `${episode}/${kind}`;
      if (!kind || !numbers.has(episode) || seen.has(key)) {
        throw new Error(`BAIDU_DRAMA_EPISODE_COVER_IDENTITY: 封面所属章节或方向发生变化：${key}`);
      }
      seen.add(key);
      if (!state.ready) missing.push({ episode, kind });
    }
    if (seen.size !== expectedCount * 2 || await cards.count() !== expectedCount) {
      throw new Error("BAIDU_DRAMA_EPISODE_COVER_COUNT_MISMATCH: 章节或横竖封面槽位数量不完整");
    }
    return missing;
  }

  let missing = await missingCovers();
  while (missing.length && Date.now() < deadline) {
    await page.waitForTimeout(500);
    missing = await missingCovers();
  }
  // A late crop callback can restore stale data on a previously repaired card.
  for (let pass = 0; pass < 3; pass += 1) {
    for (const { episode, kind } of missing) {
      const label = page.locator(numberSelector).filter({ hasText: new RegExp(`^\\s*(?:第\\s*)?0*${episode}(?:\\s*集)?\\s*$`) });
      const orientation = orientations[kind];
      const slot = cards.filter({ has: label }).locator(orientation.selector);
      if ((await coverSlotState(slot)).ready) continue;
      const file = await options.resolveFile?.(episode, kind) ?? files[kind];
      const description = `第${episode}集${orientation.name}`;
      options.onRepair?.(`补齐${description}封面`);
      await uploadCoverSlot(page, slot, file, { label: description, onRetry: options.onRepair });
    }
    missing = await missingCovers();
    if (!missing.length) {
      await page.waitForTimeout(500);
      missing = await missingCovers();
      if (!missing.length) return;
    }
  }
  const details = missing.map(({ episode, kind }) => `第${episode}集${orientations[kind].name}`).join("、");
  throw new Error(`BAIDU_DRAMA_EPISODE_COVERS_NOT_READY: 封面多次回填后仍缺失：${details}`);
}
