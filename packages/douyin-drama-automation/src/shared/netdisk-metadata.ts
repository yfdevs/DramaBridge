import {
  buildDouyinMetadataPrompts,
  buildDouyinNetdiskSummaryInstructions,
  buildDouyinRoleIntroPrompts,
  buildDouyinRolePortraitPrompt,
} from "@dramabridge/platform-prompts";
import { optimizeDouyinSummary } from "./summary.js";
import { optimizeTextLength } from "@dramabridge/ai";
import { createHash } from "node:crypto";
import { safeFileName, walkFiles } from "@dramabridge/file-utils";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import * as mammoth from "mammoth";
import { z } from "zod";
import { listLocalPosterImages } from "@dramabridge/media-assets";
import { log, warn } from "./logger.js";
import { isDouyinRoleIntroValid } from "./role-intro.js";
import type {
  ClaimedDouyinDramaTask,
  DouyinDramaAiClient,
  DouyinDramaRole,
  DouyinDramaRuntimeOptions,
} from "./types.js";

const imageExtensions = new Set([".jpg", ".jpeg", ".png", ".bmp", ".webp"]);
const textExtensions = new Set([".txt", ".md", ".doc", ".docx", ".rtf"]);
const MAX_TEXT_FILES = 10;
const MAX_TOTAL_TEXT_CHARACTERS = 30_000;
const MAX_IMAGE_CANDIDATES = 100;
const MAX_TEXT_FILE_BYTES = 8 * 1024 * 1024;

function parseAiJsonObject(text: string): Record<string, unknown> {
  const trimmed = text.trim().replace(/^\uFEFF/, "");
  const normalized = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1]?.trim() ?? trimmed;
  const candidates = [normalized];
  const start = normalized.indexOf("{");
  const end = normalized.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(normalized.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try the provider-trimmed object candidate below.
    }
  }
  throw new Error("DOUYIN_DRAMA_AI_JSON_RESPONSE_INVALID");
}

const aiRoleSchema = z.object({
  name: z.string().trim().min(1).max(30),
  roleType: z.enum(["主角", "配角", "参演"]),
  // Missing or short prose is repaired by the role-introduction AI pass.
  intro: z.string().trim().max(100).nullish().transform((value) => value || undefined),
  photoImageId: z.string().trim().nullish(),
});

const aiMetadataSchema = z.object({
  // Validate the AI response shape before repairing its length.
  summary: z.string().trim().min(1),
  roles: z.array(aiRoleSchema).min(2).max(10),
});

type MetadataImage = {
  id: string;
  file: string;
  fileName: string;
  relativePath: string;
};

type MetadataInputs = {
  images: MetadataImage[];
  texts: Array<{ fileName: string; relativePath: string; content: string }>;
  textReadFailures: Array<{ relativePath: string; reason: string }>;
};

function replacementCharacterCount(value: string) {
  return value.split("").filter((character) => character === "\uFFFD").length;
}

function decodeText(buffer: Buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString("utf16le");
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buffer.length - 2);
    for (let index = 2; index + 1 < buffer.length; index += 2) {
      swapped[index - 2] = buffer[index + 1];
      swapped[index - 1] = buffer[index];
    }
    return swapped.toString("utf16le");
  }
  const utf8 = buffer.toString("utf8").replace(/^\uFEFF/, "");
  if (replacementCharacterCount(utf8) <= Math.max(1, utf8.length / 200)) return utf8;
  try {
    return new TextDecoder("gb18030").decode(buffer).replace(/^\uFEFF/, "");
  } catch {
    return utf8;
  }
}

function decodeRtf(buffer: Buffer) {
  const source = buffer.toString("latin1");
  return source
    .replace(/\\u(-?\d+)\??/gi, (_match, value: string) => {
      const codeUnit = Number.parseInt(value, 10);
      return String.fromCharCode(codeUnit < 0 ? codeUnit + 65_536 : codeUnit);
    })
    .replace(/(?:\\'[0-9a-f]{2})+/gi, (encoded) => {
      const bytes = Buffer.from(encoded.match(/[0-9a-f]{2}/gi)?.join("") ?? "", "hex");
      try {
        return new TextDecoder("gb18030").decode(bytes);
      } catch {
        return bytes.toString("latin1");
      }
    })
    .replace(/\\par[d]?\b/gi, "\n")
    .replace(/\\tab\b/gi, "\t")
    .replace(/\\[a-z]+-?\d* ?/gi, "")
    .replace(/\\([{}\\])/g, "$1")
    .replace(/[{}]/g, "")
    .split("\u0000").join("")
    .trim();
}

async function readMetadataText(file: string) {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new Error("文件不存在或无法访问");
  if (info.size <= 0) throw new Error("文件内容为空");
  if (info.size > MAX_TEXT_FILE_BYTES) throw new Error("文件超过 8 MB 读取上限");
  const extension = path.extname(file).toLowerCase();
  if (extension === ".docx") {
    return (await mammoth.extractRawText({ path: file })).value.split("\u0000").join("").trim();
  }
  if (extension === ".doc") {
    throw new Error("旧版 DOC 文件暂不支持读取，请另存为 DOCX 或 TXT");
  }
  const buffer = await readFile(file);
  return extension === ".rtf"
    ? decodeRtf(buffer)
    : decodeText(buffer).split("\u0000").join("").trim();
}

function metadataTextPriority(file: string) {
  const normalized = file.replace(/\\/g, "/");
  return Number(!/剧情资料|简介|剧情|梗概|故事|介绍/u.test(normalized));
}

export async function collectDouyinNetdiskMetadataInputs(
  resourceDir: string,
): Promise<MetadataInputs> {
  const files = await walkFiles(resourceDir);
  const preferredOriginalImageRoot = path.join(resourceDir, "海报封面", "原始图片");
  const hasOriginalImages = (await stat(preferredOriginalImageRoot).catch(() => undefined))?.isDirectory();
  const imageFiles = files
    .filter((file) => imageExtensions.has(path.extname(file).toLowerCase()))
    .filter((file) => {
      const normalized = file.replace(/\\/g, "/");
      if (/\/权属文件\//.test(normalized)) return false;
      if (hasOriginalImages) {
        return path.relative(preferredOriginalImageRoot, file).split(path.sep)[0] !== "..";
      }
      return /\/(?:海报|封面|角色|人物|头像)[^/]*\//.test(normalized)
        || /海报|封面|角色|人物|头像/.test(path.basename(file));
    })
    .slice(0, MAX_IMAGE_CANDIDATES);

  let remainingCharacters = MAX_TOTAL_TEXT_CHARACTERS;
  const textFiles = files
    .filter((file) => textExtensions.has(path.extname(file).toLowerCase()) && !path.basename(file).startsWith("~$"))
    .sort((left, right) => metadataTextPriority(left) - metadataTextPriority(right)
      || left.localeCompare(right, "zh-CN", { numeric: true }));
  const texts: MetadataInputs["texts"] = [];
  const textReadFailures: MetadataInputs["textReadFailures"] = [];
  for (const file of textFiles) {
    if (remainingCharacters <= 0 || texts.length >= MAX_TEXT_FILES) break;
    let content: string;
    try {
      content = await readMetadataText(file);
      if (!content) throw new Error("未读取到有效文本内容");
    } catch (error) {
      textReadFailures.push({
        relativePath: path.relative(resourceDir, file),
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const clipped = content.slice(0, remainingCharacters);
    remainingCharacters -= clipped.length;
    texts.push({
      fileName: path.basename(file),
      relativePath: path.relative(resourceDir, file),
      content: clipped,
    });
  }

  return {
    images: imageFiles.map((file, index) => ({
      id: `image-${index + 1}`,
      file,
      fileName: path.basename(file),
      relativePath: path.relative(resourceDir, file),
    })),
    texts,
    textReadFailures,
  };
}

export function douyinTaskNeedsNetdiskMetadata(task: ClaimedDouyinDramaTask) {
  return task.playlet.summary.trim().length < 101
    || task.playlet.roles.length < 2
    || task.playlet.roles.some((role) => !role.roleType || !isDouyinRoleIntroValid(role.intro) || !role.photoFile);
}

function mergeRoles(
  supplied: DouyinDramaRole[],
  generated: z.infer<typeof aiRoleSchema>[],
  images: MetadataImage[],
) {
  const imageForRole = (role: z.infer<typeof aiRoleSchema> | undefined) => {
    const photoImageId = role?.photoImageId?.trim();
    const selectedByAi = photoImageId
      ? images.find((image) => image.id === photoImageId)
      : undefined;
    if (selectedByAi) return selectedByAi;
    if (!role?.name) return undefined;
    const normalizedRoleName = role.name.replace(/[\s·•:：_-]/g, "").toLowerCase();
    return images.find((image) => {
      const normalizedFileName = path.parse(image.fileName).name
        .replace(/-\d+$/, "")
        .replace(/[\s·•:：_-]/g, "")
        .toLowerCase();
      return normalizedRoleName.length >= 2 && normalizedFileName.includes(normalizedRoleName);
    });
  };
  const generatedByName = new Map(generated.map((role) => [role.name, role]));
  const source: DouyinDramaRole[] = supplied.length >= 2
    ? supplied
    : generated.map((role) => ({
        name: role.name,
        roleType: role.roleType,
        intro: role.intro,
      }));
  return source.slice(0, 10).map((role, index) => {
    const generatedRole = generatedByName.get(role.name) ?? generated[index];
    const matchedImage = imageForRole(generatedRole);
    return {
      ...role,
      roleType: role.roleType ?? generatedRole?.roleType ?? (index === 0 ? "主角" : "配角"),
      intro: isDouyinRoleIntroValid(role.intro) ? role.intro : generatedByName.get(role.name)?.intro ?? role.intro,
      photoFile: role.photoFile ?? matchedImage?.file,
    } satisfies DouyinDramaRole;
  });
}

async function completeRoleIntroductions(
  task: ClaimedDouyinDramaTask, roles: DouyinDramaRole[], summary: string,
  client: DouyinDramaAiClient, options: DouyinDramaRuntimeOptions, inputs?: MetadataInputs,
) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const pending = roles.flatMap((role, index) => isDouyinRoleIntroValid(role.intro) ? [] : [{ index, name: role.name, roleType: role.roleType, intro: role.intro ?? "" }]);
    if (!pending.length) return;
    log(options, `[douyin-drama] AI 补充人物简介：${pending.map(role => role.name).join("、")}（${attempt}/2）`, undefined, "metadata");
    try {
      const completion = await client.generateText({
        ...buildDouyinRoleIntroPrompts(task.playlet.title, summary, pending, inputs?.texts, attempt),
        maxTokens: 2_000, temperature: 0.1,
      });
      const result = z.object({ roles: z.array(z.object({ index: z.number().int().nonnegative(), intro: z.string().trim().max(100) })).max(10) })
        .parse(parseAiJsonObject(completion.text));
      const allowed = new Set(pending.map(role => role.index));
      const seen = new Set<number>();
      for (const role of result.roles) {
        if (!allowed.has(role.index) || seen.has(role.index)) throw new Error("AI 人物简介返回了无效或重复的角色序号");
        seen.add(role.index);
      }
      for (const role of result.roles) if (isDouyinRoleIntroValid(role.intro)) roles[role.index]!.intro = role.intro;
    } catch (error) { lastError = error; }
  }
  const invalid = roles.filter(role => !isDouyinRoleIntroValid(role.intro));
  if (invalid.length) throw Object.assign(new Error(`DOUYIN_DRAMA_AI_ROLE_INTRO_INVALID: AI 未能生成10–100字的人物简介：${invalid.map(role => role.name).join("、")}`), { cause: lastError });
}

async function generateMissingRolePortraits(
  task: ClaimedDouyinDramaTask,
  roles: DouyinDramaRole[],
  resourceDir: string,
  options: DouyinDramaRuntimeOptions,
  client: DouyinDramaAiClient,
  summary: string,
  referenceCoverFile?: string,
) {
  const missing = roles.filter((role) => !role.photoFile);
  if (missing.length === 0) return roles;
  if (!client.generateImage) throw new Error("DOUYIN_DRAMA_AI_ROLE_IMAGE_CLIENT_REQUIRED");
  const model = options.aiImageModelFactory?.().trim();
  if (!model) throw new Error("DRAMA_AI_IMAGE_MODEL_REQUIRED");
  const outputDir = path.join(resourceDir, "海报封面", "AI角色头像");
  await mkdir(outputDir, { recursive: true });

  for (const role of missing) {
    const prompt = buildDouyinRolePortraitPrompt(task.playlet.title, role, summary);
    const cacheKey = createHash("sha256").update(model).update(prompt).digest("hex").slice(0, 12);
    const output = path.join(outputDir, `AI角色头像-${safeFileName(role.name, { fallback: "角色", replacement: " " })}-${cacheKey}.png`);
    const existing = await stat(output).catch(() => undefined);
    if (existing?.isFile() && existing.size > 0) {
      role.photoFile = output;
      log(options, `[douyin-drama] 复用 AI 角色头像：角色=${role.name} 文件=${output}`, undefined, "metadata");
      continue;
    }
    log(options, `[douyin-drama] 网盘未匹配到角色头像，开始 AI 生成：角色=${role.name}`, {
      accountTaskId: task.accountTaskId,
      roleName: role.name,
      roleType: role.roleType,
      model,
    }, "metadata");
    let imageData: Uint8Array | undefined;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const generated = await client.generateImage({
          model,
          prompt,
          referenceImages: referenceCoverFile
            ? [{ type: "file", path: referenceCoverFile, detail: "high" }]
            : undefined,
          size: "1024x1024",
          watermark: false,
        });
        imageData = generated.images[0]?.data;
        if (!imageData?.length) {
          throw new Error(`DOUYIN_DRAMA_AI_ROLE_IMAGE_RESPONSE_MISSING: role=${role.name}`);
        }
        break;
      } catch (error) {
        lastError = error;
        warn(options, `[douyin-drama] AI 角色头像生成失败，准备重试：角色=${role.name} ${attempt}/3`, {
          accountTaskId: task.accountTaskId,
          roleName: role.name,
          error,
        }, "metadata");
      }
    }
    if (!imageData?.length) {
      throw Object.assign(
        new Error(`DOUYIN_DRAMA_AI_ROLE_IMAGE_GENERATION_FAILED: role=${role.name}`),
        { cause: lastError },
      );
    }
    await writeFile(output, Buffer.from(imageData));
    role.photoFile = output;
    log(options, `[douyin-drama] AI 角色头像生成完成：角色=${role.name} 文件=${output}`, undefined, "metadata");
  }
  return roles;
}

export async function enrichDouyinTaskFromNetdisk(
  task: ClaimedDouyinDramaTask,
  options: DouyinDramaRuntimeOptions,
): Promise<ClaimedDouyinDramaTask> {
  if (task.playlet.summary.trim() && options.aiClientFactory) {
    task.playlet.summary = await optimizeDouyinSummary(task.playlet.summary, options.aiClientFactory);
  }
  if (!douyinTaskNeedsNetdiskMetadata(task)) return task;
  if (task.playlet.summary.trim().length >= 101 && task.playlet.roles.length >= 2
    && task.playlet.roles.every(role => role.roleType && role.photoFile)) {
    if (!options.aiClientFactory) throw new Error("DOUYIN_DRAMA_AI_CLIENT_REQUIRED: 补充人物简介需要全局 AI 配置");
    await completeRoleIntroductions(task, task.playlet.roles, task.playlet.summary, options.aiClientFactory(), options);
    return task;
  }
  const root = options.localEpisodeVideoRoot?.trim();
  if (!root) throw new Error("DOUYIN_DRAMA_LOCAL_VIDEO_ROOT_REQUIRED");
  const resourceDir = path.join(root, task.originalTitle.trim());
  const inputs = await collectDouyinNetdiskMetadataInputs(resourceDir);
  if (task.playlet.summary.trim().length < 101 && inputs.texts.length === 0) {
    if (inputs.textReadFailures.length > 0) {
      const files = inputs.textReadFailures.slice(0, 3)
        .map((failure) => `${failure.relativePath}（${failure.reason}）`).join("、");
      throw new Error(`DOUYIN_DRAMA_NETDISK_TEXT_UNREADABLE: 已找到百度网盘简介文件，但读取失败：${files}。请检查文件内容，或在“短剧信息填写”中补充 101-200 字简介`);
    }
    const summaryLength = task.playlet.summary.trim().length;
    const summaryStatus = summaryLength === 0
      ? "“短剧信息填写”中也未提供简介"
      : `“短剧信息填写”中的简介不足 101 字（当前 ${summaryLength} 字）`;
    throw new Error(`DOUYIN_DRAMA_NETDISK_TEXT_REQUIRED: 百度网盘链接对应的素材中未找到 TXT、MD、DOCX 或 RTF 简介文件，${summaryStatus}。请在网盘中补充简介文件，或在“短剧信息填写”中填写 101-200 字简介`);
  }
  if (!options.aiClientFactory) {
    throw new Error("DOUYIN_DRAMA_AI_CLIENT_REQUIRED: 网盘简介和角色资料需要全局 AI 配置");
  }

  log(options, "[douyin-drama] 开始一次性 AI 整理网盘简介、角色资料和头像文件名", {
    accountTaskId: task.accountTaskId,
    textFiles: inputs.texts.map((text) => text.relativePath),
    imageCandidates: inputs.images.map((image) => image.relativePath),
  }, "metadata");
  const aiClient = options.aiClientFactory();
  const completion = await aiClient.generateText({
    ...buildDouyinMetadataPrompts(task.playlet, inputs),
    maxTokens: 2_000,
    temperature: 0.1,
  });
  const generated = aiMetadataSchema.parse(parseAiJsonObject(completion.text));
  const sourceSummary = task.playlet.summary.trim().length >= 101
    ? task.playlet.summary.trim()
    : generated.summary;
  const summary = await optimizeTextLength({
    client: aiClient, text: sourceSummary, minLength: 101, maxLength: 200,
    ...buildDouyinNetdiskSummaryInstructions(task.originalTitle, inputs.texts),
  });
  if (sourceSummary.length !== summary.length) log(options, `[douyin-drama] AI 简介长度修复完成：${sourceSummary.length} → ${summary.length}字符`, undefined, "metadata");
  const roles = mergeRoles(task.playlet.roles, generated.roles, inputs.images);
  if (summary.length < 101) {
    throw new Error(`DOUYIN_DRAMA_AI_SUMMARY_TOO_SHORT: AI 整理后的简介需要至少101字，实际=${summary.length}`);
  }
  if (roles.length < 2) {
    throw new Error(
      `DOUYIN_DRAMA_ROLE_PHOTO_REQUIRED: 网盘中至少需要找到2个可与角色姓名匹配的角色图片，实际=${roles.length}`,
    );
  }
  await completeRoleIntroductions(task, roles, summary, aiClient, options, inputs);
  const referenceCover = (await listLocalPosterImages({
    root: resourceDir,
    resourceName: task.originalTitle,
    rootIsResourceDir: true,
  }))[0]?.file;
  await generateMissingRolePortraits(
    task,
    roles,
    resourceDir,
    options,
    aiClient,
    summary,
    referenceCover,
  );
  const rolesWithoutPhoto = roles.filter((role) => !role.photoFile);
  if (rolesWithoutPhoto.length > 0) {
    throw new Error(
      `DOUYIN_DRAMA_ROLE_PHOTO_REQUIRED: 网盘中找不到角色图片：${rolesWithoutPhoto.map((role) => role.name).join("、")}`,
    );
  }
  task.playlet.summary = await optimizeDouyinSummary(summary, aiClient);
  task.playlet.roles = roles;
  log(options, "[douyin-drama] 网盘元数据整理及人物简介校验完成", {
    accountTaskId: task.accountTaskId,
    model: completion.model,
    summaryLength: task.playlet.summary.length,
    roles: roles.map((role) => ({ name: role.name, roleType: role.roleType, photoFile: role.photoFile })),
    usage: completion.usage,
  }, "metadata");
  return task;
}
