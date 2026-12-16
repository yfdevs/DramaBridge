import type { Locator, Page } from "playwright";

// Deliberately use complete semantic labels: missing/ambiguous controls stop the task.
// Browser automation cannot grant options that YouTube does not expose to the channel.
export const youtubeRightsFields = [
  {
    kind: "choice",
    label: /^(上传政策|上传策略|Upload policy)$/i,
    value: /^(全球获利|Monetize in all countries|Monetize worldwide)$/i,
    description: "上传政策：全球获利",
  },
  {
    kind: "checkbox",
    label: /^(启用 Content ID(?: 匹配)?|开启 Content ID 匹配|打开 Content ID 匹配|Content ID 匹配|Enable Content ID matching)$/i,
    description: "Content ID 匹配",
  },
  {
    kind: "choice",
    label: /^(匹配政策|匹配策略|Match policy)$/i,
    value: /^(全球屏蔽|Block in all countries|Block worldwide)$/i,
    description: "匹配政策：全球屏蔽",
  },
  {
    kind: "radio",
    label: /^(全球|Worldwide|全球所有权|Worldwide ownership|我在全球拥有版权)$/i,
    description: "全球所有权",
  },
  {
    kind: "choice",
    label: /^(资产类型|Asset type)$/i,
    value: /^(网络|Web)$/i,
    description: "资产类型：网络",
  },
] as const;

async function oneVisible(locator: Locator, description: string) {
  const visible = locator.filter({ visible: true });
  await visible.first().waitFor({ state: "visible", timeout: 15_000 }).catch(error => {
    if (error instanceof Error && error.name === "TimeoutError")
      throw new Error(`YouTube 未显示“${description}”，请检查频道权限及权利管理表单`, {cause:error});
    throw error;
  });
  if ((await visible.count()) !== 1)
    throw new Error(
      `当前视频编辑页未显示唯一的“${description}”选项，请检查频道权限或页面是否已变更`,
    );
  return visible;
}

type RightsField = (typeof youtubeRightsFields)[number];

function controlFor(scope: Page | Locator, field: RightsField) {
  if (field.kind === "radio") return scope.getByRole("radio", {name:field.label})
    .or(scope.locator('ytcms-asset-ownership-territory #global-radio-button[name="GLOBAL"]'));
  if (field.kind !== "choice") return scope.getByRole(field.kind, { name: field.label });
  // Studio dropdowns can expose both the floating label and the current value as their name.
  const name = new RegExp(field.label.source.replace(/\$$/, "(?:$|\\s)"), "i");
  const page="page" in scope ? scope.page() : scope;
  const named=page.getByRole("combobox",{name}).or(page.getByRole("button",{name}));
  const candidates=scope.getByRole("combobox", { name }).or(scope.getByRole("button", { name }))
    .or(scope.locator("ytcp-dropdown-trigger").filter({ has: page.getByText(field.label) }));
  // The same dropdown can expose both its host and inner container as buttons.
  // Keep the innermost named control per subtree; unrelated duplicates remain
  // separate and are rejected by oneVisible instead of silently taking first().
  return candidates.filter({hasNot:page.locator(":scope *").and(named)});
}

async function visibleControl(page: Page, field: RightsField) {
  return oneVisible(controlFor(page, field), field.description);
}

async function choiceMatches(control: Locator, value: RegExp) {
  return control.evaluate(
    (node, pattern) => {
      const text =
        node instanceof HTMLSelectElement
          ? (node.selectedOptions[0]?.textContent ?? "")
          : (node.textContent ?? "");
      const expected = new RegExp(pattern.source, pattern.flags);
      return expected.test(text.trim()) || [...node.querySelectorAll("*")].some(
        child => !(node instanceof HTMLSelectElement) && child.getClientRects().length > 0 && expected.test((child.textContent ?? "").trim()),
      );
    },
    { source: value.source, flags: value.flags },
  );
}

const assetType = youtubeRightsFields[4];
const assetTitleLabel = /^(?:添加|Add\s+)?(?:(?:剧集|资产|视频)?标题|(?:Episode |Asset |Video )?Title)(?:\s*[（(](?:必填|required)[）)])?$/i;

async function syncAssetTitle(scope: Page | Locator, title: string, verifyOnly = false) {
  const metadataTitle=scope.locator("ytcms-asset-metadata-editor #metadata-title-input textarea").filter({visible:true});
  const field=await oneVisible(await metadataTitle.count()?metadataTitle:scope.getByRole("textbox",{name:assetTitleLabel}),"版权资产标题");
  const read = () => field.evaluate(node => node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
    ? node.value : (node as HTMLElement).innerText);
  if (await read() === title) return;
  if (!verifyOnly && await field.isEditable()) {
    await field.fill(title);
    await field.press("Tab");
    if (await read() === title) return;
  }
  throw new Error(`版权资产标题与预期不符，应为“${title}”`);
}

async function selectRightsChoice(page: Page, locator: Locator, field: Extract<RightsField, {kind: "choice"}>) {
  if (!(await locator.isEnabled())) throw new Error(`“${field.description}”当前无法修改，请检查该视频的权利管理页面`);
  if (await locator.evaluate((node) => node.tagName === "SELECT")) {
    const options = await locator
      .locator("option")
      .evaluateAll(
        (nodes, pattern) =>
          nodes
            .filter((node) =>
              new RegExp(pattern.source, pattern.flags).test((node.textContent ?? "").trim()),
            )
            .map((node) => (node as HTMLOptionElement).value),
        { source: field.value.source, flags: field.value.flags },
      );
    if (options.length !== 1) throw new Error(`找不到唯一的“${field.description}”选项`);
    await locator.selectOption(options[0]);
  } else {
    await locator.click();
    // Studio's policy host has zero height. Its virtualized list and footer
    // are visible in a popup, and selection is only a preview until Apply.
    if (field !== assetType && await locator.evaluate(node => !!node.closest("ytcms-policy-select"))) {
      const menu = page.locator("ytcms-policy-select-menu").filter({has:page.locator(".policy-list:visible")});
      const list = menu.locator(".policy-list");
      await list.waitFor({state:"visible",timeout:15_000});
      const option = list.getByRole("option", {name:field.value});
      const search = menu.locator("#policy-filter-input");
      if (!await option.count() && await search.isVisible()) {
        const terms = field === youtubeRightsFields[0]
          ? ["Monetize in all countries", "全球获利", "Monetize worldwide"]
          : ["Block in all countries", "全球屏蔽", "Block worldwide"];
        for (const term of terms) {
          await search.fill(term);
          await option.first().waitFor({state:"visible",timeout:2000}).catch(error => {
            if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
          });
          if (await option.count()) break;
        }
      }
      await (await oneVisible(option, field.description)).click();
      await menu.locator("#apply-policy").getByRole("button").click();
      await list.waitFor({state:"hidden"});
    } else {
      const options = page.getByRole("option", {name:field.value}).or(page.getByRole("menuitem", {name:field.value}));
      await (await oneVisible(options, field.description)).click();
    }
  }
  if (!(await choiceMatches(locator, field.value))) throw new Error(`未能选中“${field.description}”`);
}

async function enableContentId(page:Page, locator:Locator, enabled: boolean) {
  const checkbox=await oneVisible(locator,youtubeRightsFields[1].description);
  if(await checkbox.isChecked() === enabled) return;
  if(!await checkbox.isEnabled()) throw new Error("“Content ID 匹配”当前无法修改，请检查频道权限或页面中的提示");
  if(await checkbox.evaluate(node=>node instanceof HTMLInputElement)) {
    await checkbox.setChecked(enabled,{timeout:5_000});
  } else {
    // ytcp-checkbox-lit handles Space via onKeydown -> onTap, including its
    // change/binding events. Its #checkbox-container can intercept pointer hits
    // on the inner role=checkbox, causing click() to scroll/retry indefinitely.
    // Use the component's supported keyboard interaction once, never force a
    // pointer click or write aria-checked/checked directly.
    await checkbox.focus({timeout:5_000});
    if(!await checkbox.evaluate(node=>{
      const root=node.getRootNode();
      return (root instanceof Document||root instanceof ShadowRoot)&&root.activeElement===node;
    })) throw new Error("Content ID 匹配未能取得键盘焦点，请先处理页面中的弹窗或提示");
    await checkbox.press("Space",{timeout:5_000});
  }
  // Lit can replace the inner node asynchronously. Resolve the locator afresh
  // and require the checked state instead of assuming key dispatch succeeded.
  await checkbox.and(page.getByRole("checkbox",{checked:enabled})).waitFor({state:"visible",timeout:3_000});
}

export async function setUploadAsset(page: Page, dialog: Locator, title?: string, contentIdMatching = false) {
  // After the stepper changes, Studio still needs to mount the rights form.
  const uploadPolicy = await oneVisible(controlFor(dialog,youtubeRightsFields[0]),youtubeRightsFields[0].description);
  const matching = controlFor(dialog, youtubeRightsFields[1]).filter({visible:true});
  if (contentIdMatching || await matching.count()) await enableContentId(page,matching,contentIdMatching);
  // Apply policy/ownership controls in the upload wizard when their step is
  // visible. Later steps are visited by the upload runner, not a second pass.
  for (const field of [youtubeRightsFields[0], youtubeRightsFields[2], youtubeRightsFields[3]]) {
    if (field === youtubeRightsFields[2] && !contentIdMatching) continue;
    const target = field === youtubeRightsFields[0] ? uploadPolicy : await oneVisible(controlFor(dialog,field), field.description);
    if (field.kind === "choice") {
      if (!await choiceMatches(target, field.value)) await selectRightsChoice(page, target, field);
    } else if (!await target.isChecked()) {
      await target.click();
      if (!await target.isChecked()) throw new Error(`未能选中“${field.description}”`);
    }
  }
  const asset = await oneVisible(controlFor(dialog, assetType),assetType.description);
  if (!(await choiceMatches(asset, assetType.value))) await selectRightsChoice(page, asset, assetType);
  if (title) await syncAssetTitle(dialog, title);
}

async function verified(page: Page, episodeTitle: string | undefined, contentIdMatching: boolean) {
  for (const field of youtubeRightsFields) {
    if (field === youtubeRightsFields[2] && !contentIdMatching) continue;
    const locator = await visibleControl(page, field);
    if (
      field.kind === "checkbox" ? (await locator.isChecked()) !== contentIdMatching : field.kind !== "choice"
        ? !(await locator.isChecked())
        : !(await choiceMatches(locator, field.value))
    )
      throw new Error(`YouTube 尚未确认保存“${field.description}”，已保留页面，请检查后重试`);
  }
  if (episodeTitle) await syncAssetTitle(page, episodeTitle, true);
}

export async function applyYoutubeBrowserRights(page: Page, assertActive: () => Promise<void>, episodeTitle?: string, contentIdMatching = false) {
  const target = new URL(page.url());
  if (
    target.origin !== "https://studio.youtube.com" ||
    !/^\/video\/[A-Za-z0-9_-]{11}\/edit$/.test(target.pathname)
  )
    throw new Error("未进入指定视频的 YouTube Studio 编辑页，停止版权操作");
  const videoPath = target.pathname.slice(0, -"/edit".length);
  const checkVideo = () => {
    const current = new URL(page.url());
    if (current.origin !== target.origin || !current.pathname.startsWith(videoPath + "/"))
      throw new Error("当前页面已离开指定视频，停止版权维护");
  };
  const name = /^(权利管理|權利管理|Rights management)$/i;
  const heading = page.getByRole("heading", { name });
  const openRights = async (fromDetails = false) => {
    checkVideo();
    const nav = page.getByRole("link", { name }).or(page.getByRole("tab", { name }))
      .or(page.getByRole("button", { name })).or(page.getByRole("menuitem", { name }));
    if (fromDetails || (!(await heading.isVisible()) && !(await controlFor(page, youtubeRightsFields[0]).isVisible()))) {
      await assertActive();
      await nav.click({ timeout: 30_000 });
    }
    await visibleControl(page, youtubeRightsFields[0]);
    checkVideo();
  };
  await openRights(true);
  const save = page.getByRole("button", { name: /^(保存|Save)$/i });
  for (const field of youtubeRightsFields) {
    if (field === youtubeRightsFields[2] && !contentIdMatching) continue;
    await assertActive();
    checkVideo();
    const locator = await visibleControl(page, field);
    if (field.kind === "checkbox") {
      await enableContentId(page,locator,contentIdMatching);
    } else if (field.kind !== "choice") {
      if (!(await locator.isChecked())) await locator.click();
    } else if (!(await choiceMatches(locator, field.value))) {
      await selectRightsChoice(page, locator, field);
    }
  }
  if (episodeTitle) await syncAssetTitle(page, episodeTitle);
  await assertActive();
  await verified(page, episodeTitle, contentIdMatching);
  await save.waitFor({ state: "visible", timeout: 30_000 });
  checkVideo();
  if (await save.isEnabled()) {
    await save.click();
    const submitted = Date.now();
    // The safety buffer is additional to the save check, never a success signal.
    while (Date.now() - submitted < 10_000) {
      await assertActive();
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(500, 10_000 - (Date.now() - submitted))),
      );
    }
    if (!(await save.isDisabled()))
      await page.getByRole("button", { name: /^(保存|Save)$/i, disabled: true })
        .waitFor({ state: "visible", timeout: 30_000 });
  }
  await assertActive();
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
  await openRights();
  await verified(page, episodeTitle, contentIdMatching);
}
