/**
 * 统一生成任务服务 — 图片/视频生成共用 sys_task 表与同一条生命周期：
 * 创建(processing) → 适配器构建请求 → 同步完成或异步轮询 → 下载落盘 → 回写业务表
 */
import { db, getInsertId, schema } from '../db/index.js'
import { and, eq, inArray } from 'drizzle-orm'
import { getActiveConfig, getConfigById, validateVideoModel } from './ai.js'
import { now } from '../utils/response.js'
import { downloadFile, fetchImageAsCompressedDataUrl, generateImageThumb, readImageAsCompressedDataUrl, readImageAsDataUrl, readImageAsPngDataUrl, saveBase64Image, saveImageBuffer, saveVideoBuffer } from '../utils/storage.js'
import { extractVideoPoster } from '../utils/video-poster.js'
import { authHeaders } from './adapters/comfyui-client'
import { getImageAdapter, getVideoAdapter } from './adapters/registry'
import type { AIConfig, ImageGenerationRecord, VideoGenerationRecord } from './adapters/types'
import { logTaskError, logTaskPayload, logTaskProgress, logTaskStart, logTaskSuccess, logTaskWarn, redactUrl } from '../utils/task-logger.js'
import { assertKeyframeEligible, FRAME_TYPE_SLOT, invalidateKeyframeConfirmation, KeyframeIneligibleError } from './keyframes.js'
import { completionStamp } from './media-time.js'
import { saveStylingVersion } from './styling-version.js'
import { onAssetLibraryChanged } from './asset-review.js'
import { resolveDramaProjectType } from './project-type.js'
import { normalizeLayerDoc } from './layer-doc.js'
import { parseJsonObject } from './poster-store.js'
import sharp from 'sharp'
import { getAbsolutePath } from '../utils/storage.js'
import { invalidateSegmentSpec } from './layer-segment.js'
import { aspectLockedMismatchMessage } from './asset-image-size.js'
import { renderReferencePrompt, citedReferenceIndices, referenceToken } from './asset-reference-prompt.js'
import type { ReferenceOrigin } from '../modules/asset-studio/index.js'
import {
  buildImageJobBody,
  cancelQwenJob,
  createQwenJob,
  evictQwenFileIds,
  isFluxJobsConfig,
  FLUX_REFS_DROPPED_NOTE,
  QWEN_MAX_REFS,
  QwenJobsError,
  type QwenJobRequest,
  uploadReferenceImage,
} from './adapters/qwen-jobs-client.js'
import {
  assertH3Contract,
  cancelH3Job,
  createH3Job,
  evictH3FileIds,
  H3_MAX_REFS,
  H3JobsError,
  h3QueueModel,
  h3RequestFileIds,
  type H3JobMode,
  type H3JobRequest,
  uploadH3File,
} from './adapters/h3-jobs-client.js'
import { buildH3Prompt } from './adapters/h3-prompt.js'
import {
  CENTRAL_BACKEND, NewApiRefLostError, resolveBackend, submitBackend, type BackendKind,
} from './adapters/newapi-client.js'
import { pickResolution } from './video-resolution.js'
import {
  ACTIVE_TASK_STATUSES,
  isActiveTaskStatus,
  isH3JobsTask,
  isQwenJobsTask,
  mapRemoteStatus,
  parseRemoteState,
  patchTaskRemoteState,
  queueIdempotencyKey,
  remoteSnapshot,
} from './sys-task.js'

/** ComfyUI 公网网关的 /view 取件要带网关鉴权头；其它 provider 的输出直链无需鉴权。
 *  四个完成回调调用点需保持同一行为，故收敛成一处。 */
function downloadHeaders(config: AIConfig): Record<string, string> | undefined {
  return config.provider.toLowerCase() === 'comfyui' ? authHeaders(config) : undefined
}

type TaskType = 'image' | 'video'

const taskLabel = (type: TaskType) => (type === 'image' ? 'ImageTask' : 'VideoTask')

// 轮询节奏：图片 5s×120（上限 10 分钟）；视频 10s×300
const POLL_PROFILES: Record<TaskType, { attempts: number; intervalMs: number; maxDurationMs: number | null }> = {
  image: { attempts: 120, intervalMs: 5000, maxDurationMs: 600_000 },
  video: { attempts: 300, intervalMs: 10_000, maxDurationMs: null },
}

/**
 * 重试相关的可选字段（全链路共用）：
 * - episodeId：任务归属集，供全局任务中心按集筛选/编号
 * - sourcePrompt：渲染前的源提示词（含风格前缀，@名字 未解析），换厂商重试时据此重新渲染
 * - refNameIndex：资产名 → 参考图序号（1 基），重新渲染引用格式时用
 * - retryOf：来源任务 id
 */
interface TaskOriginParams {
  episodeId?: number
  sourcePrompt?: string
  refNameIndex?: Record<string, number>
  retryOf?: number
  /**
   * 资产引用任务（Issue #121）：referenceImages 已是按 final_prompt 引用过滤的发送子集，
   * 提示词编号 = 请求编号；提交侧先归一成中性 @参考图N 再按厂商渲染。重试沿用落盘子集。
   */
  assetCitation?: boolean
  /** Poster 任务归属（Issue #39）：只带 episode/drama，完成后回写 poster_versions */
  posterId?: number
  posterGenMode?: 'initial' | 'composite' | 'layers'
  posterTextPrompt?: string
  /** AI 构想方案的三案生图（Issue #72）：冻结方案快照的 id，不读当前编辑字段 */
  posterConceptComposition?: string
  /** 无底图时，仅推荐方案成功后自动设为临时编辑底图（不设为最终版本） */
  posterAutoBase?: boolean
  /** Poster 输出画幅（WxH）；自动底图据此同步 LayerDoc 画布 */
  posterSize?: string
}

interface GenerateImageParams extends TaskOriginParams {
  storyboardId?: number
  dramaId?: number
  sceneId?: number
  characterId?: number
  propId?: number
  prompt: string
  model?: string
  size?: string
  referenceImages?: string[]
  /** Audit-only identities aligned with referenceImages; not passed to the provider. */
  pipelineReferenceOrigins?: ReferenceOrigin[]
  frameType?: string
  configId?: number
  /**
   * 角色造型版本出图（Issue #15）：仍带 characterId（任务落在该角色的版本历史里），
   * 但完成后只回写 episode_characters.styling_version.image_path，**不动**角色基础形象图。
   */
  characterVersion?: { episodeId: number; name: string }
  /**
   * 资产流水线的轮次出图（Issue #56）：只进版本历史，**绝不自动成为资产当前图**。
   * 「采用」必须人工点（Issue「明确不做」第 7 条）——否则一张还没过闸门、甚至已被
   * 打回的美化图会在落地瞬间顶掉原件。
   */
  pipelineRound?: boolean
  /**
   * 地图质感底纹（Issue #84）：扩散模型在地图链路里**只被允许做这一件事**——出一张纸纹/底色，
   * 绝不参与任何地理几何。因此这条任务刻意**不带 propId**：它既不回写资产当前图，
   * 也不进该地图的版本历史，只作为工作流的中间产物被引用。
   */
  mapTexture?: { propId?: number; propName: string }
  /**
   * 画幅锁定（Issue #94）：这张图必须按 `size` 的比例出，**有参考图也不许跟随参考图比例**
   * （qwen-jobs 的 image_edit 模式就是跟随第 1 张参考图的，场景按项目画幅出图正是栽在这里）。
   * 落库为 `params.aspect_locked`，提交时让适配器带上画幅，完成时再核验实际出图比例。
   */
  aspectLocked?: boolean
  /** 资产画幅版本（Issue #94）：任务中心据此解释这条任务的来由，回写与普通资产出图一致 */
  aspectVersion?: boolean
}

interface GenerateVideoParams extends TaskOriginParams {
  storyboardId?: number
  dramaId?: number
  prompt: string
  model?: string
  referenceMode?: string
  imageUrl?: string
  firstFrameUrl?: string
  /** 中间关键帧引导（仅 supportsMidFrameGuide 的模型会收到） */
  midFrameUrl?: string
  midFrameTime?: number
  lastFrameUrl?: string
  referenceImageUrls?: string[]
  referenceVideoUrls?: string[]
  referenceAudioUrls?: string[]
  generateAudio?: boolean
  duration?: number
  aspectRatio?: string
  resolution?: string
  seed?: number
  promptExtend?: boolean
  watermark?: boolean
  configId?: number
  /** #11 开场转场：T=转场秒数，E=本次实际加长的秒数（duration 已含 E） */
  transition?: { T: number; E: number }
  junction_hash?: string
  junction_slot?: 'first' | 'last'
}

export async function generateImage(params: GenerateImageParams): Promise<number> {
  // 指定配置（集锁定）可能已停用/删除/厂商收敛，失效时回退到当前启用配置，避免生成被旧引用卡死
  const config = params.configId
    ? (await getConfigById(params.configId)) ?? await getActiveConfig('image')
    : await getActiveConfig('image')
  if (!config) throw new Error('未配置图片模型，请先到「设置」页添加并启用 AI 服务')
  if (params.posterGenMode === 'layers' && isFluxJobsConfig({ ...config, model: params.model || config.model })) {
    throw new Error('FLUX 不支持底图＋文字图层的双参考图模式，请改用合成图再生成')
  }

  const episodeId = await resolveEpisodeId(params)
  const slot = FRAME_TYPE_SLOT[String(params.frameType || '')]
  if (params.storyboardId && slot) await assertKeyframeEligible(params.storyboardId, slot, true)
  const id = await createTask('image', config, {
    storyboardId: params.storyboardId,
    episodeId,
    dramaId: params.dramaId,
    sceneId: params.sceneId,
    characterId: params.characterId,
    propId: params.propId,
    prompt: params.prompt,
    model: params.model || config.model,
  }, {
    size: params.size || '1920x1080',
    ...(params.aspectLocked ? { aspect_locked: true } : {}),
    ...(params.assetCitation ? { asset_citation: true } : {}),
    ...(params.aspectVersion ? { aspect_version: true } : {}),
    frameType: params.frameType,
    referenceImages: params.referenceImages,
    characterVersion: params.characterVersion,
    ...(params.pipelineRound ? { pipeline_round: true } : {}),
    // 地图底纹（#84）：标记用于任务中心识别与重试；不带 propId，因此完成回调也不会回写任何资产
    ...(params.mapTexture ? { map_texture: { prop_id: params.mapTexture.propId, prop_name: params.mapTexture.propName } } : {}),
    ...(params.pipelineReferenceOrigins ? { pipeline_reference_origins: params.pipelineReferenceOrigins } : {}),
    ...originParams(params),
  })

  logTaskStart('ImageTask', 'enqueue', {
    id,
    provider: config.provider,
    storyboardId: params.storyboardId,
    sceneId: params.sceneId,
    characterId: params.characterId,
    frameType: params.frameType,
    model: params.model || config.model,
  })
  logTaskPayload('ImageTask', 'enqueue params', {
    id,
    config: { provider: config.provider, model: config.model, baseUrl: config.baseUrl },
    params,
  })
  return id
}

export async function generateVideo(params: GenerateVideoParams): Promise<number> {
  const owner = params.storyboardId ? (await db.select({ dramaId: schema.episodes.dramaId }).from(schema.storyboards)
    .innerJoin(schema.episodes, eq(schema.episodes.id, schema.storyboards.episodeId))
    .where(eq(schema.storyboards.id, params.storyboardId)))[0] : undefined
  const documentary = owner && resolveDramaProjectType(owner.dramaId) === 'documentary'
  const selected = params.configId ? await getConfigById(params.configId, documentary ? 'video' : undefined) : null
  if (documentary && params.configId !== undefined && !selected) throw new Error('指定的视频配置已停用或不存在，请重新选择；不会自动切换到其它服务')
  const config = selected ?? await getActiveConfig('video')
  if (!config) throw new Error('未配置视频模型，请先到「设置」页添加并启用 AI 服务')

  const id = await createTask('video', config, {
    storyboardId: params.storyboardId,
    episodeId: await resolveEpisodeId(params),
    dramaId: params.dramaId,
    prompt: params.prompt,
    model: params.model || config.model,
  }, {
    referenceMode: params.referenceMode || 'reference',
    imageUrl: params.imageUrl,
    firstFrameUrl: params.firstFrameUrl,
    midFrameUrl: params.midFrameUrl,
    midFrameTime: params.midFrameTime,
    lastFrameUrl: params.lastFrameUrl,
    referenceImageUrls: params.referenceImageUrls,
    referenceVideoUrls: params.referenceVideoUrls,
    referenceAudioUrls: params.referenceAudioUrls,
    generateAudio: params.generateAudio === false ? 0 : 1,
    duration: params.duration,
    aspectRatio: params.aspectRatio,
    // 统一存为项目内部格式，各适配器再转换为官方大小写与枚举。
    resolution: normalizeStoredVideoResolution(params.resolution),
    seed: params.seed,
    promptExtend: params.promptExtend,
    watermark: params.watermark,
    transition: params.transition,
    ...(documentary ? { config_id: config.id } : {}),
    ...(params.junction_hash && params.junction_slot ? { junction_hash: params.junction_hash, junction_slot: params.junction_slot } : {}),
    ...originParams(params),
  })

  logTaskStart('VideoTask', 'enqueue', {
    id,
    provider: config.provider,
    storyboardId: params.storyboardId,
    dramaId: params.dramaId,
    referenceMode: params.referenceMode || 'reference',
    duration: params.duration || 5,
  })
  logTaskPayload('VideoTask', 'enqueue params', {
    id,
    config: { provider: config.provider, model: config.model, baseUrl: config.baseUrl },
    params,
  })
  return id
}

/**
 * 任务归属集：显式传入优先，否则由分镜反查（分镜任务必有集，资产出图可空）。
 */
async function resolveEpisodeId(params: TaskOriginParams & { storyboardId?: number }): Promise<number | undefined> {
  if (params.episodeId) return params.episodeId
  if (!params.storyboardId) return undefined
  const [sb] = await db.select().from(schema.storyboards).where(eq(schema.storyboards.id, params.storyboardId))
  return sb?.episodeId ?? undefined
}

/** 换厂商重试需要的溯源字段，只在有值时写入 params */
function originParams(params: TaskOriginParams): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (params.sourcePrompt) out.sourcePrompt = params.sourcePrompt
  if (params.refNameIndex && Object.keys(params.refNameIndex).length) out.refNameIndex = params.refNameIndex
  if (params.retryOf) out.retry_of = params.retryOf
  if (params.posterId) out.posterId = params.posterId
  if (params.posterGenMode) out.posterGenMode = params.posterGenMode
  if (params.posterTextPrompt) out.text_prompt = params.posterTextPrompt
  if (params.posterConceptComposition) out.posterConceptComposition = params.posterConceptComposition
  if (params.posterAutoBase) out.posterAutoBase = true
  if (typeof params.posterSize === 'string' && /^\d+x\d+$/.test(params.posterSize)) out.posterSize = params.posterSize
  return out
}

async function createTask(
  type: TaskType,
  config: AIConfig,
  fields: {
    storyboardId?: number
    episodeId?: number
    dramaId?: number
    sceneId?: number
    characterId?: number
    propId?: number
    prompt: string
    model?: string | null
  },
  params: Record<string, unknown>,
): Promise<number> {
  const ts = now()
  const res = await db.insert(schema.sysTask).values({
    type,
    ...fields,
    provider: config.provider,
    params: JSON.stringify(params),
    status: 'processing',
    createdAt: ts,
    updatedAt: ts,
  })

  const id = getInsertId(res)
  processTask(id, config).catch(err => {
    logTaskError(taskLabel(type), 'process', { id, error: err.message })
    console.error(`${taskLabel(type)} ${id} failed:`, err)
  })
  return id
}

function parseTaskParams(raw: string | null | undefined): Record<string, any> {
  if (!raw) return {}
  try {
    return JSON.parse(raw) || {}
  } catch {
    return {}
  }
}

/** 任务可能在上传/恢复期间改成 A 或锁槽；任何上游提交前都读当前资格。 */
async function imageTaskEligible(record: SysTaskRecord, params = parseTaskParams(record.params)): Promise<boolean> {
  const slot = FRAME_TYPE_SLOT[String(params.frameType || '')]
  if (!record.storyboardId || !slot) return true
  try {
    await assertKeyframeEligible(record.storyboardId, slot, true)
    return true
  } catch (err) {
    if (!(err instanceof KeyframeIneligibleError)) throw err
    await db.update(schema.sysTask).set({
      status: 'cancelled',
      errorMsg: err.message,
      params: JSON.stringify({ ...params, keyframe_skip_reason: err.eligibility }),
      updatedAt: now(),
    }).where(eq(schema.sysTask.id, record.id))
    return false
  }
}

async function processTask(id: number, config: AIConfig) {
  try {
    const [record] = await db.select().from(schema.sysTask).where(eq(schema.sysTask.id, id))
    if (!record) return
    const type = record.type as TaskType
    const label = taskLabel(type)
    const params = parseTaskParams(record.params)
    logTaskProgress(label, 'build-request', {
      id,
      provider: config.provider,
      storyboardId: record.storyboardId,
      sceneId: record.sceneId,
      characterId: record.characterId,
    })

    let url: string, method: string, headers: Record<string, string>, body: unknown

    if (type === 'image') {
      if (!await imageTaskEligible(record, params)) return
      // qwen-jobs：服务端排队的任务 API，提交后由追踪器（services/qwen-jobs.ts）按远端 id 跟踪
      if (isQwenJobsTask(config.provider)) {
        // 追踪器可能已经抢先在恢复这一行（3 s 一拍）：同一任务只允许一个提交在途
        if (inFlightQwenSubmits.has(record.id)) return
        inFlightQwenSubmits.add(record.id)
        try {
          await submitQwenJobsImage(record, config, params)
        } finally {
          inFlightQwenSubmits.delete(record.id)
        }
        return
      }
      const adapter = getImageAdapter(config.provider)
      const resolvedReferenceImages = params.posterId
        ? await normalizePosterReferenceImages(params.posterGenMode, params.referenceImages)
        : await normalizeReferenceImages(params.referenceImages)
      const imageRecord: ImageGenerationRecord = {
        id: record.id,
        model: record.model,
        // 资产引用任务（#121）：params.referenceImages 已是按引用过滤的发送子集，
        // 提示词里的编号是请求编号；先归一成中性 @参考图N，再由提交侧按目标厂商渲染，
        // 换厂商重试不会把旧厂商的 <imageN> 当资产编号二次映射。
        // 其余任务（关键帧/Poster/旧任务）沿用全量渲染旧口径。
        prompt: params.asset_citation === true
          ? neutralizeAssetCitations(record.prompt || '', (params.refNameIndex || {}) as Record<string, number>)
          : renderReferencePrompt(record.prompt || '', resolvedReferenceImages.length, config.provider),
        size: params.size,
        frameType: params.frameType,
        referenceImages: resolvedReferenceImages.length ? JSON.stringify(resolvedReferenceImages) : null,
      }
      const preparedImage = adapter.prepare ? await adapter.prepare(config, imageRecord) : imageRecord
      ;({ url, method, headers, body } = adapter.buildGenerateRequest(config, preparedImage))
    } else {
      // h3-jobs：服务端排队的视频任务 API，提交后由追踪器（services/h3-jobs.ts）按远端 id 跟踪
      if (isH3JobsTask(config.provider)) {
        if (inFlightH3Submits.has(record.id)) return
        inFlightH3Submits.add(record.id)
        try {
          await submitH3JobsVideo(record, config, params)
        } finally {
          inFlightH3Submits.delete(record.id)
        }
        return
      }
      const adapter = getVideoAdapter(config.provider)
      const resolvedImageUrl = await normalizeVideoReferenceUrl(params.imageUrl)
      const resolvedFirstFrameUrl = await normalizeVideoReferenceUrl(params.firstFrameUrl)
      const resolvedMidFrameUrl = await normalizeVideoReferenceUrl(params.midFrameUrl)
      const resolvedLastFrameUrl = await normalizeVideoReferenceUrl(params.lastFrameUrl)
      const resolvedReferenceImageUrls = await normalizeVideoReferenceUrls(params.referenceImageUrls)
      // 参考视频/音频文件较大，不适合 dataURL 内联，需解析为公网可访问 URL
      const resolvedReferenceVideoUrls = resolvePublicMediaUrls(params.referenceVideoUrls, 'video')
      const resolvedReferenceAudioUrls = resolvePublicMediaUrls(params.referenceAudioUrls, 'audio')
      const videoRecord: VideoGenerationRecord = {
        id: record.id,
        model: record.model,
        prompt: record.prompt,
        referenceMode: params.referenceMode,
        imageUrl: resolvedImageUrl,
        firstFrameUrl: resolvedFirstFrameUrl,
        midFrameUrl: resolvedMidFrameUrl,
        midFrameTime: params.midFrameTime,
        lastFrameUrl: resolvedLastFrameUrl,
        referenceImageUrls: resolvedReferenceImageUrls.length ? JSON.stringify(resolvedReferenceImageUrls) : null,
        referenceVideoUrls: resolvedReferenceVideoUrls.length ? JSON.stringify(resolvedReferenceVideoUrls) : null,
        referenceAudioUrls: resolvedReferenceAudioUrls.length ? JSON.stringify(resolvedReferenceAudioUrls) : null,
        generateAudio: params.generateAudio,
        duration: params.duration,
        aspectRatio: params.aspectRatio,
        resolution: params.resolution,
        seed: params.seed,
        promptExtend: params.promptExtend,
        watermark: params.watermark,
      }
      // 可选预处理（如 ComfyUI：上传参考图、扩写提示词）；抛错落入 catch 写入 error_msg
      const prepared = adapter.prepare ? await adapter.prepare(config, videoRecord) : videoRecord
      ;({ url, method, headers, body } = adapter.buildGenerateRequest(config, prepared))
    }

    logTaskProgress(label, 'request', {
      id,
      provider: config.provider,
      method,
      url: redactUrl(url),
      model: record.model,
    })

    const isMultipart = body instanceof FormData
    logTaskPayload(label, 'request payload', {
      id, method, url, headers,
      // multipart 表单（如 OpenAI /v1/images/edits）无法 JSON 化，记录字段摘要
      body: isMultipart ? `[multipart/form-data: ${[...(body as FormData).keys()].join(', ')}]` : body,
    })

    if (type === 'image' && !await imageTaskEligible(record, params)) return
    const resp = await fetch(url, {
      method,
      headers,
      body: isMultipart ? (body as FormData) : JSON.stringify(body),
      signal: AbortSignal.timeout(600_000),
    })

    if (!resp.ok) throw new Error(`API error ${resp.status}: ${await resp.text()}`)
    const result = await resp.json() as any
    logTaskPayload(label, 'response payload', { id, provider: config.provider, result })

    if (type === 'image') {
      const adapter = getImageAdapter(config.provider)
      const { isAsync, taskId, imageUrl } = adapter.parseGenerateResponse(result)

      if (!isAsync && imageUrl) {
        logTaskProgress(label, 'sync-complete', { id, imageUrl })
        await handleImageComplete(record, imageUrl, downloadHeaders(config))
        return
      }

      if (!isAsync && !imageUrl) {
        // 同步模式但无 URL（Gemini 等返回 base64）
        const b64 = adapter.extractImageBase64(result)
        if (b64) {
          logTaskProgress(label, 'sync-base64-complete', { id, mimeType: b64.mimeType })
          await handleImageCompleteBase64(record, b64.data, b64.mimeType)
          return
        }
        throw new Error('No image URL or base64 data in response')
      }

      await markPolling(id, taskId)
      pollTask(record, config, taskId!)
      return
    }

    const adapter = getVideoAdapter(config.provider)
    const { isAsync, taskId, videoUrl } = adapter.parseGenerateResponse(result)

    if (!isAsync && videoUrl) {
      logTaskProgress(label, 'sync-complete', { id, videoUrl })
      await handleVideoComplete(record, videoUrl, params.duration, downloadHeaders(config))
      return
    }

    await markPolling(id, taskId)
    pollTask(record, config, taskId!)
  } catch (err: any) {
    await failTask(id, err.message)
  }
}

async function markPolling(id: number, taskId: string | undefined) {
  await db.update(schema.sysTask)
    .set({ taskId, status: 'processing', updatedAt: now() })
    .where(eq(schema.sysTask.id, id))
  logTaskProgress('SysTask', 'poll-start', { id, taskId })
}

export async function failTask(id: number, message: string) {
  logTaskError('SysTask', 'failed', { id, error: message })
  // 终态不覆盖：用户取消过的任务不能再被迟到的失败改写
  await db.update(schema.sysTask)
    .set({ status: 'failed', errorMsg: message, updatedAt: now() })
    .where(and(eq(schema.sysTask.id, id), inArray(schema.sysTask.status, ACTIVE_TASK_STATUSES)))
}

type SysTaskRecord = typeof schema.sysTask.$inferSelect

/** 本进程正在提交（上传参考图 → POST /v1/jobs）的任务：追踪器据此不重复提交 */
const inFlightQwenSubmits = new Set<number>()

/**
 * qwen-jobs 提交：先把完整请求体（含已上传的 file id）落盘到 remote_state.request，
 * 再调 POST /v1/jobs —— 提交途中重启时启动恢复可按同一幂等键原样重发（服务端去重）。
 * 参考图被服务端回收（422 unknown reference image）时清掉 file id 缓存并重传一次。
 */
/**
 * 资产引用任务（#121）的提示词归一：请求编号 1..M 的五种写法统一换成中性 @参考图N，
 * 提交侧再按目标厂商渲染。从大到小替换，避免 图片1 吃掉 图片10 的尾巴。
 */
export function neutralizeAssetCitations(prompt: string, nameToIndex: Record<string, number>): string {
  if (!prompt) return prompt
  // 资产编号 → 请求编号：只归一映射里存在的编号（@ 前缀可选、一次吃掉，避免 @@）。
  // 从大到小：先处理 参考图10 再处理 参考图1，否则裸写法会吃掉两位数的尾巴。
  const entries = Object.entries(nameToIndex)
    .map(([name, requestNo]) => ({ assetNo: Number(name.replace('参考图', '')), requestNo }))
    .filter(e => Number.isFinite(e.assetNo))
    .sort((a, b) => b.assetNo - a.assetNo)
  let out = prompt
  for (const { assetNo, requestNo } of entries) {
    const token = referenceToken(requestNo)
    out = out.replace(new RegExp(`@?参考图${assetNo}(?!\\d)`, 'gi'), token)
    out = out.replace(new RegExp(`<image${assetNo}>`, 'gi'), token)
    out = out.replace(new RegExp(`<Picture ${assetNo}>`, 'gi'), token)
    out = out.replace(new RegExp(`图片${assetNo}(?!\\d)`, 'gi'), token)
  }
  return out
}

async function submitQwenJobsImage(record: SysTaskRecord, config: AIConfig, params: Record<string, any>) {
  if (!await imageTaskEligible(record, params)) return
  const refs = params.posterId
    ? await normalizePosterReferenceImages(params.posterGenMode, params.referenceImages)
    : await normalizeReferenceImages(params.referenceImages)
  if (refs.length > QWEN_MAX_REFS) {
    throw new Error(`参考图超限：共 ${refs.length} 张，单次最多 ${QWEN_MAX_REFS} 张，请减少绑定的角色/场景/道具`)
  }
  // 已落盘过请求的（重启恢复后走完整提交路径）沿用原键，否则新生成
  const idempotencyKey = parseRemoteState(record.remoteState).idempotency_key || queueIdempotencyKey(record.id)
  // 台账 backend（§5.2/§10.3）：已落盘的按记录执行；全新提交按当前 flag（默认 central）
  const backend = resolveBackend(parseRemoteState(record.remoteState), submitBackend())

  for (let attempt = 1; attempt <= 2; attempt++) {
    const fileIds: string[] = []
    // FLUX：reference_to_image 只收 1 张参考图（img2img），多张时降级为第 1 张；
    // 降级说明写入任务 metadata（远端任务详情可查）并记 warning，不静默丢弃。
    const flux = isFluxJobsConfig(record.params && params.posterId ? { ...config, model: record.model || config.model } : config)
    if (flux && refs.length > 1) {
      logTaskWarn('ImageTask', 'flux uses only the first reference image', { id: record.id, refs: refs.length })
    }
    for (const ref of (flux ? refs.slice(0, 1) : refs)) fileIds.push(await uploadReferenceImage(config, ref, {backend}))

    // Qwen：关键帧与画幅锁定任务按指定画幅 reference_to_image，其余角色/道具编辑走 image_edit
    //（不带画幅、跟随第 1 张参考图），提示词补 <imageN>；
    // FLUX：有参考图一律 reference_to_image + denoising_strength，只带第 1 张，不加 <imageN>。
    const isKeyframe = !!FRAME_TYPE_SLOT[String(params.frameType || '')]
    const body: QwenJobRequest = buildImageJobBody({
      prompt: params.asset_citation === true
        ? neutralizeAssetCitations(record.prompt || '', (params.refNameIndex || {}) as Record<string, number>)
        : record.prompt || '',
      fileIds,
      isKeyframe,
      size: params.size,
      flux,
      posterMode: params.posterGenMode,
      aspectLocked: params.aspect_locked === true,
      // 换模型重试（record.model）优先于配置默认：minimax-h3-image 走 .24 双 8G worker
      model: record.model || config.model,
    })
    body.metadata = flux && refs.length > 1
      ? { sys_task_id: String(record.id), [FLUX_REFS_DROPPED_NOTE]: String(refs.length) }
      : { sys_task_id: String(record.id) }
    const row = await patchTaskRemoteState(
      record.id,
      // 台账先于提交落盘：request/key/backend 一起写（§5.2），丢回包后恢复按 backend 路由
      { request: body, config_id: config.id, idempotency_key: idempotencyKey, backend },
      { status: 'queued' },
    )
    // 上传期间被取消：请求体已落盘但不提交，追踪器也只看活跃任务
    if (!row || !isActiveTaskStatus(row.status)) {
      logTaskWarn('ImageTask', 'qwen-jobs submit skipped (cancelled)', { id: record.id, status: row?.status })
      return
    }
    logTaskPayload('ImageTask', 'qwen-jobs request', { id: record.id, body })
    const result = await sendQwenJob(record.id, config, body, idempotencyKey, backend)
    // 服务端已回收参考文件：缓存已在 sendQwenJob 里清掉，重新上传后再提交一次
    if (result !== 'stale_refs') return
    logTaskWarn('ImageTask', 'qwen-jobs re-upload refs', { id: record.id, attempt })
  }
  await failTask(record.id, '参考图已被服务端回收，重新上传后仍然提交失败，请重试')
}

type SendResult = 'submitted' | 'retry_later' | 'stale_refs' | 'failed'

/**
 * 调远端建任务并立即落盘远端 id。
 * 422 unknown reference（参考文件被回收）可重传一次；409 幂等冲突是终态。
 * 网络错误/5xx/网关抖动/429 queue_full 都不是终态：请求体已落盘，任务保持 queued
 * 且没有 task_id，追踪器下一拍按同一幂等键原样重发（服务端对失败请求不记幂等键）。
 */
async function sendQwenJob(
  id: number,
  config: AIConfig,
  body: QwenJobRequest,
  idempotencyKey: string,
  backend: BackendKind = submitBackend(),
): Promise<SendResult> {
  try {
    const record = db.select().from(schema.sysTask).where(eq(schema.sysTask.id, id)).get()
    if (!record || !isActiveTaskStatus(record.status) || !await imageTaskEligible(record)) return 'failed'
    const job = await createQwenJob(config, body, idempotencyKey, {backend})
    const row = await patchTaskRemoteState(id, remoteSnapshot(job), {
      taskId: job.id,
      status: mapRemoteStatus(job.status) ?? 'processing',
    })
    // 提交在途时本地已终结（取消/失败）：远端任务马上取消，别让它白占一张卡
    if (row && !isActiveTaskStatus(row.status)) {
      logTaskWarn('ImageTask', 'qwen-jobs cancel after local terminal', { id, jobId: job.id, status: row.status })
      await patchTaskRemoteState(id, { cancel_pending: true })
      await cancelQwenJob(config, job.id, {backend}).catch(err => {
        // 取消失败：cancel_pending 已落盘，追踪器会接着重试
        logTaskWarn('ImageTask', 'qwen-jobs cancel retry', { id, jobId: job.id, error: err instanceof Error ? err.message : String(err) })
      })
      return 'submitted'
    }
    logTaskProgress('ImageTask', 'qwen-jobs submitted', { id, jobId: job.id, status: job.status })
    return 'submitted'
  } catch (err) {
    if (err instanceof QwenJobsError && err.transient) {
      logTaskWarn('ImageTask', 'qwen-jobs submit retry', { id, error: err.message })
      return 'retry_later'
    }
    if (err instanceof QwenJobsError && (err.status === 409 || err.status === 422)) {
      const refs = body.reference_images ?? []
      const evicted = evictQwenFileIds(refs)
      if (err.status === 422 && refs.length) {
        logTaskWarn('ImageTask', 'qwen-jobs stale refs', { id, evicted, error: err.message })
        return 'stale_refs'
      }
      await failTask(id, `${err.message}（请重试，将重新上传参考图并新建任务）`)
      return 'failed'
    }
    throw err
  }
}

/**
 * 追踪器驱动的恢复（含启动恢复）：
 * - remote_state.request 已落盘但没有远端 id（提交途中重启）→ 按同一幂等键原样重发；
 * - 连请求体都没有（createTask 后、上传参考图途中重启）→ 用 sys_task.params 走完整提交路径；
 *   这种行从未调过 POST /v1/jobs，新生成幂等键即可（键随请求体一起落盘）。
 * 本进程正在提交的任务直接跳过，避免追踪器与提交线程重复上传。
 */
export async function resumeQwenJobsTask(row: SysTaskRecord, config: AIConfig): Promise<void> {
  if (inFlightQwenSubmits.has(row.id)) return
  inFlightQwenSubmits.add(row.id)
  try {
    if (!await imageTaskEligible(row)) return
    const state = parseRemoteState(row.remoteState)
    const idempotencyKey = state.idempotency_key || queueIdempotencyKey(row.id)
    // 台账 backend（§5.2/§10.3）：已落盘的按记录恢复（含已停派单的一侧）；
    // 未落盘 backend 的行只可能来自 central 时代。
    const backend = resolveBackend(state, CENTRAL_BACKEND)
    if (state.request) {
      logTaskProgress('ImageTask', 'qwen-jobs resubmit', { id: row.id, idempotencyKey, backend })
      try {
        const result = await sendQwenJob(row.id, config, state.request as QwenJobRequest, idempotencyKey, backend)
        if (result !== 'stale_refs') return
        // 参考文件已被回收：回到完整提交路径重新上传
      } catch (err) {
        if (!(err instanceof NewApiRefLostError)) throw err
        // 重启后 new-api 句柄缓存丢失：回到完整提交路径从原始参考图重新上传
        logTaskWarn('ImageTask', 'qwen-jobs refs lost after restart, full resubmit', { id: row.id })
      }
    }
    logTaskProgress('ImageTask', 'qwen-jobs resume submit', { id: row.id, idempotencyKey })
    await submitQwenJobsImage(row, config, parseTaskParams(row.params))
  } catch (err) {
    if (err instanceof QwenJobsError && err.transient) {
      logTaskWarn('ImageTask', 'qwen-jobs resume retry', { id: row.id, error: err.message })
      return
    }
    await failTask(row.id, err instanceof Error ? err.message : String(err))
  } finally {
    inFlightQwenSubmits.delete(row.id)
  }
}

/**
 * 远端输出取回后落盘并走与其它 provider 相同的完成链路（落盘成功才标 completed）。
 * 下载期间任务可能已被取消：completed 只在任务仍活跃时落库，否则不写回任何图片。
 */
export async function completeImageTaskFromBytes(record: SysTaskRecord, bytes: Buffer, contentType: string) {
  const localPath = await saveImageBuffer(bytes, contentType, 'images')
  if (await rejectAspectLockedMismatch(record, localPath)) return
  await generateImageThumb(localPath)
  const res = await db.update(schema.sysTask)
    .set({ localPath, status: 'completed', ...completionStamp(), updatedAt: now() })
    .where(and(eq(schema.sysTask.id, record.id), inArray(schema.sysTask.status, ACTIVE_TASK_STATUSES)))
  if (!(res?.changes ?? 0)) {
    logTaskWarn('ImageTask', 'completion dropped (task no longer active)', { id: record.id, status: record.status })
    return
  }
  logTaskSuccess('ImageTask', 'downloaded', { id: record.id, provider: record.provider, localPath })
  await writeBackImageAssets(record, localPath)
}

// ─── h3-jobs：h3-central 视频任务队列 ───────────────────────────────

/** 本进程正在提交（扩写提示词 → 上传图片 → POST /v1/jobs）的视频任务：追踪器据此不重复提交 */
const inFlightH3Submits = new Set<number>()

/** 与 ComfyUI 直连同一口径：火宝只发 4–15 的整数秒（整数 × 24 帧恰在 H3 帧网格的输入上） */
const H3_DEFAULT_DURATION_S = 5

/** 提交前确定的 H3 任务形态（图片仍是 data URL / http 源，上传后才换成 file id） */
interface H3Plan {
  body: Omit<H3JobRequest, 'first_frame' | 'mid_frame' | 'last_frame' | 'reference_images'>
  first?: string
  mid?: { source: string; time: number }
  last?: string
  refs: string[]
}

/**
 * 按任务参数确定 H3 任务形态，规则与 ComfyUI 直连（comfyui-video.ts prepare）逐条一致：
 * 有参考图 → reference（首/中/尾作引导帧）；只有首帧 → firstlast；都没有 → t2v；omni 只走 reference。
 * persistedPrompt：请求体已落盘过（重启恢复 / 参考图被回收重传）时沿用其中已扩写的提示词，
 * 绝不重新扩写——扩写结果每次不同，重扩会让同一幂等键对应不同请求体。
 */
async function planH3Job(
  record: SysTaskRecord,
  config: AIConfig,
  params: Record<string, any>,
  persistedPrompt: string | undefined,
): Promise<H3Plan> {
  if ((params.referenceVideoUrls ?? []).length || (params.referenceAudioUrls ?? []).length) {
    throw new Error('H3 视频仅支持参考图，不支持参考视频/音频')
  }
  const userPrompt = (record.prompt || '').trim()
  if (!userPrompt) throw new Error('H3 视频要求必须提供提示词')
  const modelName = record.model || config.model
  const modelError = validateVideoModel(config.provider, modelName)
  if (modelError) throw new Error(`${modelError}: ${modelName}`)
  const model = h3QueueModel(modelName)
  const omni = model === 'minimax-h3-fasth3-omni-int8'

  const first = await normalizeVideoReferenceUrl(params.firstFrameUrl || params.imageUrl)
  const midSource = await normalizeVideoReferenceUrl(params.midFrameUrl)
  const last = await normalizeVideoReferenceUrl(params.lastFrameUrl)
  const refs = await normalizeVideoReferenceUrls(params.referenceImageUrls)
  if (omni && !refs.length && first) refs.push(first)
  if (omni && !refs.length) throw new Error('FastH3-Omni 需要至少一张参考图或首帧')
  if (refs.length > H3_MAX_REFS) {
    throw new Error(`参考图超限：共 ${refs.length} 张，单次最多 ${H3_MAX_REFS} 张，请减少绑定的角色/场景/道具`)
  }
  const mode: H3JobMode = refs.length ? 'reference' : first ? 'firstlast' : 't2v'
  const durationS = Math.min(15, Math.max(4, Math.round(Number(params.duration || H3_DEFAULT_DURATION_S))))
  const midTime = params.midFrameTime != null ? Number(params.midFrameTime) : NaN
  // 中间帧引导只在参考图模式可用（契约：firstlast 不收 mid）
  const mid = mode === 'reference' && midSource && Number.isFinite(midTime) ? { source: midSource, time: midTime } : undefined
  const prompt = persistedPrompt || await buildH3Prompt(userPrompt, mode, durationS, {
    hasFirst: mode !== 't2v' && !!first,
    midTime: mid?.time,
    hasLast: mode !== 't2v' && !!last,
  })
  const [width, height] = pickResolution(params.resolution, params.aspectRatio)
  const body: H3Plan['body'] = { mode, model, prompt, width, height, duration_seconds: durationS }
  if (Number.isInteger(params.seed)) body.seed = params.seed
  if (mode === 't2v') return { body, refs }
  if (mode === 'firstlast') return { body, refs, first: first!, last: last || undefined }
  return { body, refs, first: first || undefined, mid, last: last || undefined }
}

/** 上传形态里的全部图片（同内容命中 file id 缓存），组装最终请求体 */
async function uploadH3Plan(config: AIConfig, plan: H3Plan, sysTaskId: number, backend: BackendKind): Promise<H3JobRequest> {
  const body: H3JobRequest = { ...plan.body, metadata: { sys_task_id: sysTaskId } }
  if (plan.refs.length) {
    body.reference_images = []
    for (const ref of plan.refs) body.reference_images.push(await uploadH3File(config, ref, {backend}))
  }
  if (plan.first) body.first_frame = await uploadH3File(config, plan.first, {backend})
  if (plan.mid) body.mid_frame = { file: await uploadH3File(config, plan.mid.source, {backend}), time_seconds: plan.mid.time }
  if (plan.last) body.last_frame = await uploadH3File(config, plan.last, {backend})
  return body
}

/**
 * h3-jobs 提交（镜像 submitQwenJobsImage）：先把完整请求体（含已上传的 file id 与已扩写的提示词）
 * 落盘到 remote_state.request，再调 POST /v1/jobs —— 提交途中重启时按同一幂等键原样重发（服务端去重）。
 * 图片被服务端回收（422）时清掉 file id 缓存并重传一次。
 */
async function submitH3JobsVideo(record: SysTaskRecord, config: AIConfig, params: Record<string, any>) {
  const state = parseRemoteState(record.remoteState)
  const idempotencyKey = state.idempotency_key || queueIdempotencyKey(record.id)
  // 台账 backend（§5.2/§10.3）：已落盘的按记录执行；全新提交按当前 flag（默认 central）
  const backend = resolveBackend(state, submitBackend())
  try {
    await assertH3Contract(config, {backend})
  } catch (err) {
    if (err instanceof H3JobsError && err.transient) throw new H3JobsError(err.status, err.code, `视频队列不可达：${err.message}`)
    throw err
  }
  const plan = await planH3Job(record, config, params, (state.request as H3JobRequest | undefined)?.prompt)
  let lastError = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    const body = await uploadH3Plan(config, plan, record.id, backend)
    const row = await patchTaskRemoteState(
      record.id,
      // 台账先于提交落盘：request/key/backend 一起写（§5.2），丢回包后恢复按 backend 路由
      { request: body, config_id: config.id, idempotency_key: idempotencyKey, backend },
      { status: 'queued' },
    )
    // 扩写/上传期间被取消：请求体已落盘但不提交，追踪器也只看活跃任务
    if (!row || !isActiveTaskStatus(row.status)) {
      logTaskWarn('VideoTask', 'h3-jobs submit skipped (cancelled)', { id: record.id, status: row?.status })
      return
    }
    logTaskPayload('VideoTask', 'h3-jobs request', { id: record.id, body })
    const result = await sendH3Job(record.id, config, body, idempotencyKey, backend)
    if (typeof result !== 'object') return
    lastError = result.error
    logTaskWarn('VideoTask', 'h3-jobs re-upload files', { id: record.id, attempt, error: lastError })
  }
  await failTask(record.id, `图片已被视频队列回收，重新上传后仍然提交失败，请重试（${lastError}）`)
}

/**
 * 调远端建任务并立即落盘远端 id（镜像 sendQwenJob）。
 * 409 幂等冲突是终态；422 且请求带图片 → 清缓存交给调用方重传一次（返回 { error }）。
 * 网络错误/5xx/429 queue_full 都不是终态：请求体已落盘，任务保持 queued 且没有 task_id，
 * 追踪器下一拍按同一幂等键原样重发（服务端对失败请求不记幂等键）。
 */
async function sendH3Job(
  id: number,
  config: AIConfig,
  body: H3JobRequest,
  idempotencyKey: string,
  backend: BackendKind = submitBackend(),
): Promise<'submitted' | 'retry_later' | 'failed' | { error: string }> {
  try {
    const record = db.select().from(schema.sysTask).where(eq(schema.sysTask.id, id)).get()
    if (!record || !isActiveTaskStatus(record.status)) return 'failed'
    const job = await createH3Job(config, body, idempotencyKey, {backend})
    const row = await patchTaskRemoteState(id, remoteSnapshot(job), {
      taskId: job.id,
      status: mapRemoteStatus(job.status) ?? 'processing',
    })
    // 提交在途时本地已终结（取消/失败）：远端任务马上取消，别让它白占一张卡
    if (row && !isActiveTaskStatus(row.status)) {
      logTaskWarn('VideoTask', 'h3-jobs cancel after local terminal', { id, jobId: job.id, status: row.status })
      await patchTaskRemoteState(id, { cancel_pending: true })
      await cancelH3Job(config, job.id, {backend}).catch(err => {
        // 取消失败：cancel_pending 已落盘，追踪器会接着重试
        logTaskWarn('VideoTask', 'h3-jobs cancel retry', { id, jobId: job.id, error: err instanceof Error ? err.message : String(err) })
      })
      return 'submitted'
    }
    logTaskProgress('VideoTask', 'h3-jobs submitted', { id, jobId: job.id, status: job.status })
    return 'submitted'
  } catch (err) {
    if (err instanceof H3JobsError && err.transient) {
      logTaskWarn('VideoTask', 'h3-jobs submit retry', { id, error: err.message })
      return 'retry_later'
    }
    if (err instanceof H3JobsError && (err.status === 409 || err.status === 422)) {
      const files = h3RequestFileIds(body)
      const evicted = evictH3FileIds(files)
      if (err.status === 422 && files.length) {
        logTaskWarn('VideoTask', 'h3-jobs stale files', { id, evicted, error: err.message })
        return { error: err.message }
      }
      await failTask(id, `${err.message}（请重试，将重新上传图片并新建任务）`)
      return 'failed'
    }
    throw err
  }
}

/**
 * 追踪器驱动的恢复（含启动恢复），镜像 resumeQwenJobsTask：
 * - remote_state.request 已落盘但没有远端 id → 按同一幂等键原样重发；
 * - 连请求体都没有（扩写/上传途中重启）→ 用 sys_task.params 走完整提交路径。
 * 本进程正在提交的任务直接跳过，避免追踪器与提交线程重复上传。
 */
export async function resumeH3JobsTask(row: SysTaskRecord, config: AIConfig): Promise<void> {
  if (inFlightH3Submits.has(row.id)) return
  inFlightH3Submits.add(row.id)
  try {
    const state = parseRemoteState(row.remoteState)
    const idempotencyKey = state.idempotency_key || queueIdempotencyKey(row.id)
    // 台账 backend（§5.2/§10.3）：已落盘的按记录恢复（含已停派单的一侧）；
    // 未落盘 backend 的行只可能来自 central 时代。
    const backend = resolveBackend(state, CENTRAL_BACKEND)
    if (state.request) {
      logTaskProgress('VideoTask', 'h3-jobs resubmit', { id: row.id, idempotencyKey, backend })
      try {
        const result = await sendH3Job(row.id, config, state.request as H3JobRequest, idempotencyKey, backend)
        if (typeof result !== 'object') return
        // 图片已被回收：回到完整提交路径重新上传（沿用已扩写的提示词）
      } catch (err) {
        if (!(err instanceof NewApiRefLostError)) throw err
        // 重启后 new-api 句柄缓存丢失：回到完整提交路径从原始图片重新上传
        logTaskWarn('VideoTask', 'h3-jobs refs lost after restart, full resubmit', { id: row.id })
      }
    }
    logTaskProgress('VideoTask', 'h3-jobs resume submit', { id: row.id, idempotencyKey })
    await submitH3JobsVideo(row, config, parseTaskParams(row.params))
  } catch (err) {
    if (err instanceof H3JobsError && err.transient) {
      logTaskWarn('VideoTask', 'h3-jobs resume retry', { id: row.id, error: err.message })
      return
    }
    await failTask(row.id, err instanceof Error ? err.message : String(err))
  } finally {
    inFlightH3Submits.delete(row.id)
  }
}

/**
 * 队列输出取回后落盘 → 海报帧 → 仅当任务仍活跃时标 completed 并写回分镜视频。
 * 与 handleVideoComplete 不同，这里带活跃状态守卫：取消后迟到的结果绝不写回。
 */
export async function completeVideoTaskFromBytes(record: SysTaskRecord, bytes: Buffer) {
  const localPath = await saveVideoBuffer(bytes, 'videos')
  await extractVideoPoster(localPath)
  const res = await db.update(schema.sysTask)
    .set({ localPath, status: 'completed', ...completionStamp(), updatedAt: now() })
    .where(and(eq(schema.sysTask.id, record.id), inArray(schema.sysTask.status, ACTIVE_TASK_STATUSES)))
  if (!(res?.changes ?? 0)) {
    logTaskWarn('VideoTask', 'completion dropped (task no longer active)', { id: record.id, status: record.status })
    return
  }
  logTaskSuccess('VideoTask', 'downloaded', { id: record.id, localPath, storyboardId: record.storyboardId })
  if (record.storyboardId) {
    // 与 handleVideoComplete 同口径：只写视频地址，不回写时长（storyboards.duration 是内容时长）
    const [storyboard] = await db.update(schema.storyboards)
      .set({ videoUrl: localPath, updatedAt: now() })
      .where(eq(schema.storyboards.id, record.storyboardId))
      .returning({ episodeId: schema.storyboards.episodeId })
    if (storyboard) invalidateSegmentSpec(storyboard.episodeId)
  }
}

async function pollTask(record: SysTaskRecord, config: AIConfig, taskId: string) {
  const type = record.type as TaskType
  const label = taskLabel(type)
  const profile = POLL_PROFILES[type]
  const adapter = type === 'image' ? getImageAdapter(config.provider) : getVideoAdapter(config.provider)
  const startedAt = Date.now()

  for (let i = 0; i < profile.attempts; i++) {
    if (profile.maxDurationMs && Date.now() - startedAt >= profile.maxDurationMs) {
      await failTask(record.id, 'Timeout: Polling exceeded 10 minutes')
      return
    }
    await new Promise(r => setTimeout(r, profile.intervalMs))
    try {
      const { url, method, headers } = adapter.buildPollRequest(config, taskId)
      logTaskProgress(label, 'poll-request', {
        id: record.id,
        taskId,
        provider: config.provider,
        method,
        url: redactUrl(url),
        attempt: i + 1,
      })
      const remainingMs = profile.maxDurationMs
        ? Math.max(1_000, profile.maxDurationMs - (Date.now() - startedAt))
        : 600_000
      const resp = await fetch(url, {
        method,
        headers,
        signal: AbortSignal.timeout(remainingMs),
      })
      if (!resp.ok) continue
      const result = await resp.json() as any

      // 图片/视频 PollResponse 结构不同，这里统一按 any 取值后按 type 分支
      const pollResp: any = adapter.parsePollResponse(result, config)

      if (pollResp.status === 'completed') {
        if (type === 'image') {
          if (pollResp.imageUrl) {
            logTaskSuccess(label, 'poll-complete', { id: record.id, taskId, imageUrl: pollResp.imageUrl })
            await handleImageComplete(record, pollResp.imageUrl, downloadHeaders(config))
            return
          }
          if (adapter.provider === 'gemini') {
            // Gemini 可能返回 base64
            const b64 = (adapter as ReturnType<typeof getImageAdapter>).extractImageBase64(result)
            if (b64) {
              logTaskSuccess(label, 'poll-base64-complete', { id: record.id, taskId, mimeType: b64.mimeType })
              await handleImageCompleteBase64(record, b64.data, b64.mimeType)
              return
            }
          }
        } else if (pollResp.videoUrl) {
          logTaskSuccess(label, 'poll-complete', { id: record.id, taskId, videoUrl: pollResp.videoUrl })
          await handleVideoComplete(record, pollResp.videoUrl, pollResp.duration, downloadHeaders(config))
          return
        }
      }
      if (pollResp.status === 'failed') {
        // 上游明确失败（如内容审核拦截）属终态：立即落库，不重试不等待超时
        await failTask(record.id, pollResp.error || 'Generation failed')
        return
      }
    } catch (err: any) {
      const exhausted = i === profile.attempts - 1
        || (profile.maxDurationMs != null && Date.now() - startedAt >= profile.maxDurationMs)
      if (exhausted) {
        await failTask(record.id, `Timeout: ${err.message}`)
        return
      }
      logTaskWarn(label, 'poll-retry', { id: record.id, taskId, attempt: i + 1, error: err.message })
    }
  }
  await failTask(record.id, 'Timeout: polling attempts exhausted')
}

/**
 * 画幅锁定任务（Issue #94）的出图比例核验：厂商忽略画幅参数时（有参考图的编辑模式最常见）
 * 出来的是跟随参考图的横图，静默回写就等于把挤压问题推到图层渲染。比例不符一律标失败、
 * 不回写任何资产当前图；返回 true 表示本次完成已被拒绝。
 */
async function rejectAspectLockedMismatch(record: SysTaskRecord, localPath: string): Promise<boolean> {
  const params = parseTaskParams(record.params)
  if (params.aspect_locked !== true) return false
  let metadata: { width?: number; height?: number }
  try {
    metadata = await sharp(getAbsolutePath(localPath)).metadata()
  } catch (err) {
    // 探测失败不构成新的失败来源：照常完成，比例问题留给底图视觉验证兜底
    logTaskWarn('ImageTask', 'aspect-probe-failed', { id: record.id, localPath, error: err instanceof Error ? err.message : String(err) })
    return false
  }
  const message = aspectLockedMismatchMessage(params.size, metadata)
  if (!message) return false
  logTaskError('ImageTask', 'aspect-locked-mismatch', {
    id: record.id,
    requested: params.size,
    actual: `${metadata.width}x${metadata.height}`,
  })
  await failTask(record.id, message)
  return true
}

async function handleImageComplete(record: SysTaskRecord, imageUrl: string, headers?: Record<string, string>) {
  const localPath = await downloadFile(imageUrl, 'images', headers)
  if (await rejectAspectLockedMismatch(record, localPath)) return
  // 列表页缩略图（前端按命名约定推导地址，失败不影响主流程）
  await generateImageThumb(localPath)

  await db.update(schema.sysTask)
    .set({ resultUrl: imageUrl, localPath, status: 'completed', ...completionStamp(), updatedAt: now() })
    .where(eq(schema.sysTask.id, record.id))

  logTaskSuccess('ImageTask', 'downloaded', { id: record.id, provider: record.provider, localPath })

  await writeBackImageAssets(record, localPath)
}

async function handleImageCompleteBase64(record: SysTaskRecord, base64Data: string, mimeType: string) {
  const localPath = await saveBase64Image(base64Data, mimeType, 'images')
  if (await rejectAspectLockedMismatch(record, localPath)) return
  await generateImageThumb(localPath)

  await db.update(schema.sysTask)
    .set({ localPath, status: 'completed', ...completionStamp(), updatedAt: now() })
    .where(eq(schema.sysTask.id, record.id))

  logTaskSuccess('ImageTask', 'saved-base64', { id: record.id, provider: record.provider, mimeType, localPath })

  await writeBackImageAssets(record, localPath)
}

// 图片完成后回写业务表：分镜(按 frameType)、角色、场景、道具
async function writeBackImageAssets(record: SysTaskRecord, localPath: string) {
  const params = parseTaskParams(record.params)
  // 流水线轮次图只落版本行，不回写资产当前图（Issue #56）
  // 兼容历史数字 1 的行（旧流水线遗留）：防止重试/回写再污染 faithful 资产当前图；新任务一律布尔 true
  if (params.pipeline_round === true || params.pipeline_round === 1) return
  const posterId = Number(params.posterId || 0)
  if (posterId) {
    // Poster 生图只新增候选版本，不改当前底图/排版，也不自动选中（用户显式选择）
    if (record.episodeId && record.dramaId) {
      await db.insert(schema.posterVersions).values({
        posterId,
        episodeId: record.episodeId,
        dramaId: record.dramaId,
        kind: 'generate',
        image: localPath,
        prompt: record.prompt || null,
        textPrompt: typeof params.text_prompt === 'string' ? params.text_prompt : null,
        mode: typeof params.posterGenMode === 'string' ? params.posterGenMode : null,
        referenceImages: Array.isArray(params.referenceImages) ? JSON.stringify(params.referenceImages) : null,
        // AI 构想三案生图（Issue #72）：版本带所属方案，刷新后可恢复候选归属
        conceptCompositionId: typeof params.posterConceptComposition === 'string' ? params.posterConceptComposition : null,
        provider: record.provider || null,
        model: record.model || null,
        sysTaskId: record.id,
        createdAt: now(),
        generatedAt: Math.floor(Date.now() / 1000),
      })
      // 无底图时只让推荐方案的成功图成为临时编辑底图；完成瞬间用户已有底图则不覆盖
      if (params.posterAutoBase === true) {
        const [posterRow] = await db.select().from(schema.episodePosters)
          .where(eq(schema.episodePosters.id, posterId))
        if (posterRow && !posterRow.baseImage) {
          const doc = normalizeLayerDoc(parseJsonObject(posterRow.layerDoc))
          const [width, height] = String(params.posterSize || `${doc.base.width}x${doc.base.height}`)
            .split('x').map(Number)
          doc.base.path = localPath
          // 新底图不继承上一张图的裁切/资产锚点；画幅与源尺寸按本次结果重算
          delete doc.base.crop
          delete doc.base.ref
          if (width > 0 && height > 0) {
            doc.base.width = width
            doc.base.height = height
          }
          try {
            const metadata = await sharp(getAbsolutePath(localPath)).metadata()
            if (metadata.width && metadata.height) {
              doc.base.source_width = metadata.width
              doc.base.source_height = metadata.height
            }
          } catch { /* 源图尺寸探测失败不影响自动底图 */ }
          await db.update(schema.episodePosters).set({
            baseImage: localPath,
            layerDoc: JSON.stringify(doc),
            updatedAt: now(),
          }).where(eq(schema.episodePosters.id, posterId))
          logTaskSuccess('ImageTask', 'poster-auto-base', { id: record.id, posterId })
        }
      }
      logTaskSuccess('ImageTask', 'poster-version-saved', { id: record.id, posterId })
    } else {
      logTaskWarn('ImageTask', 'poster-task-missing-episode', { id: record.id, posterId })
    }
  }
  if (record.storyboardId) {
    const slot = FRAME_TYPE_SLOT[String(params.frameType || '')]
    const sbUpdate: Record<string, any> = { updatedAt: now() }
    if (slot === 'first') sbUpdate.firstFrameImage = localPath
    else if (slot === 'mid') sbUpdate.midFrameImage = localPath
    else if (slot === 'last') sbUpdate.lastFrameImage = localPath
    else sbUpdate.composedImage = localPath
    await db.update(schema.storyboards).set(sbUpdate).where(eq(schema.storyboards.id, record.storyboardId))
    // 新关键帧自动成为该槽位的选定版本 → 之前的人工确认作废（并连带继承它的下一镜）
    if (slot) await invalidateKeyframeConfirmation(record.storyboardId)
  }
  if (record.characterId) {
    // 造型版本出图（Issue #15）：只回写本集造型图，基础形象图保持不变
    const version = params.characterVersion as { episodeId?: number; name?: string } | undefined
    if (version?.episodeId && version.name) {
      const saved = await saveStylingVersion(Number(version.episodeId), record.characterId, { name: version.name, image_path: localPath })
      // 造型图是关键帧/视频绑定里角色的默认图（读时解析，Issue #18），无需回写选版
      if (saved) {
        logTaskSuccess('ImageTask', 'styling-version-image', { id: record.id, characterId: record.characterId, episodeId: version.episodeId, name: version.name })
      }
      // 关联行被删（角色已从本集移除）：图片仍在任务历史里，但无处落版本
      else logTaskWarn('ImageTask', 'styling-version-link-missing', { id: record.id, characterId: record.characterId, episodeId: version.episodeId })
    } else {
      await db.update(schema.characters).set({ imageUrl: localPath, updatedAt: now() }).where(eq(schema.characters.id, record.characterId))
    }
  }
  if (record.sceneId) {
    await db.update(schema.scenes).set({ imageUrl: localPath, status: 'completed', updatedAt: now() }).where(eq(schema.scenes.id, record.sceneId))
  }
  if (record.propId) {
    await db.update(schema.props).set({ imageUrl: localPath, updatedAt: now() }).where(eq(schema.props.id, record.propId))
  }
  // 审核清单（#55）：资产当前版本被改写 = 资产库变更，按关联表反查逐集记横幅理由
  if (record.characterId) await onAssetLibraryChanged('character', record.characterId, 'version_registered')
  if (record.sceneId) await onAssetLibraryChanged('scene', record.sceneId, 'version_registered')
  if (record.propId) await onAssetLibraryChanged('prop', record.propId, 'version_registered')
}

async function handleVideoComplete(record: SysTaskRecord, videoUrl: string, duration: number | null | undefined, headers?: Record<string, string>) {
  const localPath = await downloadFile(videoUrl, 'videos', headers)
  // 海报帧供列表/封面展示，避免前端为显示首帧缓冲整个视频
  await extractVideoPoster(localPath)
  await db.update(schema.sysTask)
    .set({ resultUrl: videoUrl, localPath, status: 'completed', ...completionStamp(), updatedAt: now() })
    .where(eq(schema.sysTask.id, record.id))

  logTaskSuccess('VideoTask', 'downloaded', { id: record.id, localPath, storyboardId: record.storyboardId, duration })

  if (record.storyboardId) {
    // storyboards.duration 是「内容时长」：带转场提交时视频比它长 E 秒（#11），
    // 把返回时长写回会让下次生成再叠加一次转场，所以只写视频地址。
    const [storyboard] = await db.update(schema.storyboards)
      .set({ videoUrl: localPath, updatedAt: now() })
      .where(eq(schema.storyboards.id, record.storyboardId))
      .returning({ episodeId: schema.storyboards.episodeId })
    if (storyboard) invalidateSegmentSpec(storyboard.episodeId)
  }
}

// ─── 参考素材归一化 ───────────────────────────────────────────────

async function normalizeReferenceImages(refs: string[] | null | undefined): Promise<string[]> {
  if (!Array.isArray(refs) || !refs.length) return []

  const deduped = Array.from(
    new Set(
      refs
        .map((item) => String(item || '').trim())
        .filter(Boolean),
    ),
  )

  const normalized = await Promise.all(deduped.map(async (value) => {
    if (value.startsWith('data:image/')) return value
    if (value.startsWith('static/') || value.startsWith('/static/')) {
      const localPath = value.startsWith('/static/') ? value.slice(1) : value
      try {
        return await readImageAsCompressedDataUrl(localPath, {
          maxWidth: 768,
          maxHeight: 768,
          quality: 68,
        })
      } catch (err) {
        logTaskWarn('ImageTask', 'reference-read-failed', { path: localPath, error: (err as Error).message })
        return null
      }
    }
    // 远程 URL：下载压缩为 data URL，保证 multipart 上传（OpenAI edits）/ inline_data（Gemini）都可用
    if (/^https?:\/\//.test(value)) {
      try {
        return await fetchImageAsCompressedDataUrl(value, {
          maxWidth: 768,
          maxHeight: 768,
          quality: 68,
        })
      } catch (err) {
        logTaskWarn('ImageTask', 'reference-fetch-failed', { url: value, error: (err as Error).message })
        return null
      }
    }
    return value
  }))

  // 不做张数截断：厂商上限由各 adapter 明确报错（静默丢参考图会让用户得到无法解释的结果）
  return normalized.filter((item): item is string => !!item)
}

/** Poster 合成图/文字图层的 PNG 长边上限，与关键帧出图档位一致 */
const POSTER_PNG_MAX_SIDE = 1344

/**
 * Poster 二次生成的参考图：合成图/底图/透明文字图层必须保留 alpha 与文字清晰度，
 * 走 PNG；initial 的资产参考图仍用通用 JPEG 归一化，避免多图 payload 膨胀。
 */
async function normalizePosterReferenceImages(
  mode: string | undefined,
  refs: string[] | null | undefined,
): Promise<string[]> {
  if (mode !== 'composite' && mode !== 'layers') return normalizeReferenceImages(refs)
  if (!Array.isArray(refs) || !refs.length) return []

  const deduped = Array.from(new Set(refs.map(item => String(item || '').trim()).filter(Boolean)))
  const normalized = await Promise.all(deduped.map(async value => {
    if (value.startsWith('static/') || value.startsWith('/static/')) {
      const localPath = value.startsWith('/static/') ? value.slice(1) : value
      try {
        return await readImageAsPngDataUrl(localPath, POSTER_PNG_MAX_SIDE)
      } catch (err) {
        logTaskWarn('ImageTask', 'poster-reference-read-failed', { path: localPath, error: (err as Error).message })
        return null
      }
    }
    // data URL / 远程 URL：上传环节保留原字节（含 alpha）
    return value
  }))
  return normalized.filter((item): item is string => !!item)
}

async function normalizeVideoReferenceUrl(value: string | null | undefined): Promise<string | null> {
  const raw = String(value || '').trim()
  if (!raw) return null
  if (raw.startsWith('data:image/')) return raw
  if (raw.startsWith('static/') || raw.startsWith('/static/')) {
    const localPath = raw.startsWith('/static/') ? raw.slice(1) : raw
    try {
      // 视频参考图直接编码原文件，保留原始尺寸、格式、透明通道和画质。
      return readImageAsDataUrl(localPath)
    } catch (err) {
      logTaskWarn('VideoTask', 'reference-read-failed', { path: localPath, error: (err as Error).message })
      return null
    }
  }
  return raw
}

async function normalizeVideoReferenceUrls(refs: string[] | null | undefined): Promise<string[]> {
  if (!Array.isArray(refs) || !refs.length) return []
  const normalized = await Promise.all(
    Array.from(new Set(refs.map((item) => String(item || '').trim()).filter(Boolean))).map((item) => normalizeVideoReferenceUrl(item)),
  )
  return normalized.filter((item): item is string => !!item)
}

/**
 * 将参考视频/音频解析为 Seedance API 可访问的 URL。
 * http(s)/dataURL 直通；本地 static 路径需要 PUBLIC_BASE_URL 拼成公网地址，
 * 未配置时抛出可操作的中文错误（落入 catch 写入 error_msg 供前端展示）。
 */
function resolvePublicMediaUrl(value: string | null | undefined, kind: 'video' | 'audio'): string | null {
  const raw = String(value || '').trim()
  if (!raw) return null
  if (raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('data:')) return raw
  if (raw.startsWith('static/') || raw.startsWith('/static/')) {
    const base = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '')
    if (!base) {
      const label = kind === 'video' ? '视频' : '音频'
      throw new Error(
        `参考${label}为本地路径 ${raw}，但后端未配置 PUBLIC_BASE_URL，上游视频生成 API 无法访问内网地址。` +
        `请在 backend/.env 配置 PUBLIC_BASE_URL（如 https://your-domain.com）后重试，或改用公网 URL。`,
      )
    }
    const p = raw.startsWith('/') ? raw : `/${raw}`
    return `${base}${p}`
  }
  return raw
}

function resolvePublicMediaUrls(refs: string[] | null | undefined, kind: 'video' | 'audio'): string[] {
  if (!Array.isArray(refs) || !refs.length) return []
  const items = Array.from(new Set(refs.map((item) => String(item || '').trim()).filter(Boolean)))
  return items.map((item) => resolvePublicMediaUrl(item, kind)).filter((item): item is string => !!item)
}

function normalizeStoredVideoResolution(resolution: string | null | undefined): string | undefined {
  const value = String(resolution || '').trim().toLowerCase()
  if (value === '480p' || value === '720p' || value === '1080p') return value
  if (value === '2k') return '2K'
  return undefined
}
