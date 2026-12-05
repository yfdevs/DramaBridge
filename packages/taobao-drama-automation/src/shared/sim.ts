import type { Page } from "playwright";

/**
 * 滑块未出现或不可见时的处理策略
 * - 'throw': 抛出 Error（默认）
 * - 'return': 不抛错，返回 found: false 的结果
 */
export type NotFoundBehavior = "throw" | "return";

/**
 * 滑块轨迹模拟配置项
 */
export interface SimulateOffsetSlideOptions {
  /** 滑块选择器，默认 '#nc_1_n1z' */
  thumbSelector?: string;
  /** 滑轨选择器，默认 '#nc_1_n1t' */
  trackSelector?: string;
  /** 相对滑轨可滑动最大行程的比例（0 ~ 1），未传 offsetDistance 时生效，默认 1 */
  ratio?: number;
  /** 指定水平滑动像素距离（px），优先于 ratio */
  offsetDistance?: number | null;
  /** 轨迹采样步数，默认 32 */
  steps?: number;
  /** 垂直方向最大随机偏移（px），默认 14 */
  maxOffsetY?: number;
  /** 单步水平随机抖动范围（px），默认 4 */
  xJitterRange?: number;
  /** 尾段前（70%~88%）触发微回拉的概率（0 ~ 1），默认 0.35 */
  pullbackProbability?: number;
  /** 单次最大回拉进度比例，默认 0.025 */
  pullbackMax?: number;
  /** 等待滑块与滑轨网络加载完成并可见的超时时间（ms），默认 15000（15s） */
  timeout?: number;
  /** 元素超时未出现或不可见时的处理方式，默认 'throw' */
  onNotFound?: NotFoundBehavior;
  /** 是否额外在目标 DOM 元素上派发 PointerEvent / MouseEvent，默认 false */
  dispatchDomEvents?: boolean;
}

/**
 * 滑动执行结果
 */
export interface SimulateOffsetSlideResult {
  /** 是否成功找到可见滑块并执行滑动 */
  found: boolean;
  /** 未找到/不可见时的原因说明 */
  reason?: string;
  startX?: number;
  startY?: number;
  endX?: number;
  endY?: number;
  distance?: number;
}

type MousePhase = "mousedown" | "mousemove" | "mouseup";

interface NormalizedOptions {
  thumbSelector: string;
  trackSelector: string;
  ratio: number;
  offsetDistance: number | null;
  steps: number;
  maxOffsetY: number;
  xJitterRange: number;
  pullbackProbability: number;
  pullbackMax: number;
  timeout: number;
  onNotFound: NotFoundBehavior;
  dispatchDomEvents: boolean;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeOptions(options: SimulateOffsetSlideOptions = {}): NormalizedOptions {
  const {
    thumbSelector = "#nc_1_n1z",
    trackSelector = "#nc_1_n1t",
    ratio = 1,
    offsetDistance = null,
    steps = 32,
    maxOffsetY = 14,
    xJitterRange = 4,
    pullbackProbability = 0.35,
    pullbackMax = 0.025,
    timeout = 15000,
    onNotFound = "throw",
    dispatchDomEvents = false,
  } = options;

  return {
    thumbSelector,
    trackSelector,
    ratio: Math.max(0, Math.min(1, ratio)),
    offsetDistance,
    steps: Math.max(5, Math.floor(steps)),
    maxOffsetY,
    xJitterRange,
    pullbackProbability: Math.max(0, Math.min(1, pullbackProbability)),
    pullbackMax,
    timeout,
    onNotFound,
    dispatchDomEvents,
  };
}

/**
 * 等待单个元素在超时时间内变为可见（适配网络加载后渲染的场景）；超时返回 false
 */
async function waitUntilVisible(page: Page, selector: string, timeout: number): Promise<boolean> {
  try {
    await page.locator(selector).first().waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * 处理元素未出现或不可见的情况
 */
function handleMissingElement(
  behavior: NotFoundBehavior,
  message: string,
): SimulateOffsetSlideResult {
  if (behavior === "throw") {
    throw new Error(`[simulateOffsetSlide] ${message}`);
  }
  return {
    found: false,
    reason: message,
  };
}

async function dispatchPageEvent(
  page: Page,
  thumbSelector: string,
  type: MousePhase,
  x: number,
  y: number,
): Promise<void> {
  const pointerMap: Record<MousePhase, "pointerdown" | "pointermove" | "pointerup"> = {
    mousedown: "pointerdown",
    mousemove: "pointermove",
    mouseup: "pointerup",
  };

  await page.evaluate(
    ({ selector, mouseType, pointerType, clientX, clientY }) => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return;

      const buttons = mouseType === "mouseup" ? 0 : 1;
      const mouseInit: MouseEventInit = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX,
        clientY,
        buttons,
      };

      el.dispatchEvent(
        new PointerEvent(pointerType, {
          ...mouseInit,
          pointerId: 1,
          pointerType: "mouse",
        }),
      );
      el.dispatchEvent(new MouseEvent(mouseType, mouseInit));
    },
    {
      selector: thumbSelector,
      mouseType: type,
      pointerType: pointerMap[type],
      clientX: x,
      clientY: y,
    },
  );
}

/**
 * 等待网络加载出滑块与滑轨并可见后，模拟带偏移与缓动的拖动
 */
export async function simulateOffsetSlide(
  page: Page,
  options: SimulateOffsetSlideOptions = {},
): Promise<SimulateOffsetSlideResult> {
  if (!page) {
    throw new Error("[simulateOffsetSlide] 缺少有效的 Playwright Page 实例");
  }

  const cfg = normalizeOptions(options);
  const deadline = Date.now() + cfg.timeout;

  // 1. 等待滑块加载完成且可见（默认最长等 15s）
  const thumbVisible = await waitUntilVisible(page, cfg.thumbSelector, cfg.timeout);
  if (!thumbVisible) {
    return handleMissingElement(
      cfg.onNotFound,
      `滑块元素在 ${cfg.timeout}ms 内未加载完成或不可见: ${cfg.thumbSelector}`,
    );
  }

  // 2. 等待滑轨加载完成且可见（共享总超时预算）
  const remainingForTrack = Math.max(100, deadline - Date.now());
  const trackVisible = await waitUntilVisible(page, cfg.trackSelector, remainingForTrack);
  if (!trackVisible) {
    return handleMissingElement(
      cfg.onNotFound,
      `滑轨元素在超时时间内未加载完成或不可见: ${cfg.trackSelector}`,
    );
  }

  const thumbLocator = page.locator(cfg.thumbSelector).first();
  const trackLocator = page.locator(cfg.trackSelector).first();

  const [thumbRect, trackRect] = await Promise.all([
    thumbLocator.boundingBox(),
    trackLocator.boundingBox(),
  ]);

  if (!thumbRect || !trackRect || thumbRect.width <= 0 || trackRect.width <= 0) {
    return handleMissingElement(
      cfg.onNotFound,
      "滑块或滑轨当前无有效可见尺寸（boundingBox 宽高为 0 或为空）",
    );
  }

  const startX = thumbRect.x + thumbRect.width / 2;
  const startY = thumbRect.y + thumbRect.height / 2;
  const maxTravelX = trackRect.x + trackRect.width - thumbRect.width / 2;
  const maxDistance = Math.max(0, maxTravelX - startX);

  const targetDistance =
    typeof cfg.offsetDistance === "number"
      ? Math.max(0, Math.min(maxDistance, cfg.offsetDistance))
      : maxDistance * cfg.ratio;

  const targetX = startX + targetDistance;

  let offsetY = (Math.random() - 0.5) * 8;
  let currentY = startY;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  if (cfg.dispatchDomEvents) {
    await dispatchPageEvent(page, cfg.thumbSelector, "mousedown", startX, startY);
  }

  let prevX = startX;

  for (let i = 1; i <= cfg.steps; i++) {
    const rawProgress = i / cfg.steps;
    let easedProgress = easeInOutCubic(rawProgress);

    if (rawProgress > 0.7 && rawProgress < 0.88 && Math.random() < cfg.pullbackProbability) {
      easedProgress -= Math.random() * cfg.pullbackMax;
    }

    const xJitter = (Math.random() - 0.5) * cfg.xJitterRange;
    const currentX = Math.min(
      targetX + 4,
      Math.max(startX, startX + targetDistance * easedProgress + xJitter),
    );

    offsetY += (Math.random() - 0.5) * 6;
    offsetY = Math.max(-cfg.maxOffsetY, Math.min(cfg.maxOffsetY, offsetY));
    currentY = startY + offsetY;

    await page.mouse.move(currentX, currentY);
    if (cfg.dispatchDomEvents) {
      await dispatchPageEvent(page, cfg.thumbSelector, "mousemove", currentX, currentY);
    }

    const stepDeltaX = Math.abs(currentX - prevX);
    prevX = currentX;

    const baseDelay = stepDeltaX < 3 ? 28 : 14;
    const delay = baseDelay + Math.random() * 18;
    await sleep(delay);
  }

  await sleep(40 + Math.random() * 50);
  await page.mouse.up();
  if (cfg.dispatchDomEvents) {
    await dispatchPageEvent(page, cfg.thumbSelector, "mouseup", targetX, currentY);
  }

  return {
    found: true,
    startX,
    startY,
    endX: targetX,
    endY: currentY,
    distance: targetDistance,
  };
}

export default simulateOffsetSlide;
