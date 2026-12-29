/**
 * qwen-jobs（110 上的 Qwen-Image 2.1 多租户任务服务）HTTP 客户端。
 *
 * 服务端自己排队、调度两张卡、按分辨率记录实测耗时，应用只传参数不传工作流：
 *   上传参考图: POST /v1/files (multipart file)        -> { id: "file_…" }（同内容去重）
 *   建任务:     POST /v1/jobs + Idempotency-Key        -> 202 任务对象（同 key 同体重放返回原任务）
 *   批量查询:   GET  /v1/jobs?ids=a,b,c（≤100）        -> { data: [job…] }
 *   取消/删除:  POST /v1/jobs/{id}/cancel、DELETE /v1/jobs/{id}
 *   取件:       GET  /v1/jobs/{id}/outputs/{n}         -> 图片字节；全部取回后服务端立即删除（再取 410）
 *   容量/估计:  GET  /v1/capacity、GET /v1/estimate
 * base URL 为网关地址（如 https://110.joyai.dev/image），凭据是 api_key 里的 "user:password"。
 */
import { createHash } from 'node:crypto'
import type { AIConfig } from './types'
import { promptMentionsReferences, renderReferencePrompt, usesImageTags } from '../asset-reference-prompt.js'
import {
  backendOf, type BackendOpts, NEWAPI_BACKEND, type NewApiFilePart, type NewApiSubmitResult,
  cancelIsDone, cancelNewApiTask, downloadNewApiArtifact, evictNewApiRefs, imagePluginKeyFor,
  listNewApiArtifacts, mapHostStatus, newApiCapacityStub, newApiEstimateStub,
  NewApiError, pollNewApiTasks, submitNewApiTask, takeNewApiRef,
  uploadNewApiRef, type NormalizedTask,
} from './newapi-client.js'

/** 单任务参考图上限（与服务端 16 张上限相比更保守，沿用火宝既有规则） */
export const QWEN_MAX_REFS = 9
const MAX_PIXELS = 2048 * 2048
const MIN_SIDE = 256
/** 批量查询一次最多 100 个 id */
export const QWEN_JOBS_IDS_CHUNK = 100

/** qwen-jobs 统一队列的 MiniMax-H3-Image 模型 id（.24 双 8G worker；6 步 PDD、无 CFG、32px 网格） */
export const H3_IMAGE_MODEL = 'minimax-h3-image'
/** H3-Image 家族的全部队列模型 id（.24 的 minimax-h3-image 与 V100 队列的 v100-h3-image，Issue #131）：
 *  都按同一套规则组装（<Picture N>、固定 6 步、无 CFG），但请求体必须带所选 id 原值，
 *  由各队列按自己的 canonical id 路由；不在表内的模型则不带 model、由队列缺省到 Qwen-Image。 */
export const H3_IMAGE_MODELS: Record<string, true> = { [H3_IMAGE_MODEL]: true, 'v100-h3-image': true }
/** 所选模型是否为 H3-Image 家族成员；是则返回小写规范 id（请求体应发送这个值），否则 null */
export function h3ImageModelId(model: string | null | undefined): string | null {
  const id = (model || '').trim().toLowerCase()
  return H3_IMAGE_MODELS[id] ? id : null
}

/** 非 H3 家族的显式队列模型（Issue #132）：所选模型命中表时，请求体带归一化小写 id
 *  与表内固定步数（omni-uncensored = vidgen qwen_omni 同口径，8 步 Turbo）；
 *  max_pixels 是该模型的 worker 像素上限（uncensored 8G worker 强制 width*height ≤ 1024²，
 *  超限 422），命中时把 pickQwenSize 结果按比例缩到上限内。
 *  不在表内的模型名维持现状：不带 model、由队列缺省路由到 Qwen-Image；本表不是模型名校验。 */
export const QWEN_QUEUE_MODELS: Record<string, { steps?: number; max_pixels?: number }> = {
  'qwen-image-2.1-omni-uncensored': { steps: 8, max_pixels: 1024 * 1024 },
}

export type QwenJobMode = 'text_to_image' | 'image_edit' | 'reference_to_image'
export type QwenJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface QwenJobRequest {
  mode: QwenJobMode
  /** 队列模型选择：缺省 qwen-image-2.1；H3-Image 家族 id（见 H3_IMAGE_MODELS）按所选 id 发送 */
  model?: string
  prompt: string
  negative_prompt?: string
  width?: number
  height?: number
  reference_images?: string[]
  seed?: number
  denoising_strength?: number
  steps?: number
  metadata?: Record<string, string>
}

export interface QwenJobQueueInfo {
  position: number
  length: number
  estimated_start_seconds: number | null
}

export interface QwenJobProgress {
  fraction: number
  elapsed_seconds: number
  remaining_seconds: number | null
  phase: string
  step?: number
  total_steps?: number
}

export interface QwenJobEstimate {
  run_seconds: number
  basis: string
  samples: number
}

export interface QwenJob {
  id: string
  status: QwenJobStatus
  /** central 协议的任务模式；new-api 归一化对象没有这个字段（宿主视图不投影它） */
  mode?: QwenJobMode
  queue: QwenJobQueueInfo | null
  progress: QwenJobProgress | null
  estimate: QwenJobEstimate | null
  estimated_finish_seconds: number | null
  cancel_requested: boolean
  outputs?: { index: number; url: string; content_type: string; width: number; height: number; bytes: number }[]
  outputs_deleted?: boolean
  error?: { code: string; message: string } | null
}

export interface QwenCapacity {
  workers: { id: string; state: 'idle' | 'busy' | 'offline'; job_id: string | null; model?: string }[]
  total: number
  idle: number
  busy: number
  offline: number
  queue: { length: number; by_client: Record<string, number> }
  estimated_wait_seconds: number
}

export interface QwenEstimateResult {
  run_seconds: number
  basis: string
  samples: number
  queue_wait_seconds: number
  model?: string
}

/** 远端返回的非 2xx：status 用于区分终态（404/410/409/422）与可重试的网络/5xx 错误 */
export class QwenJobsError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
    this.name = 'QwenJobsError'
  }

  /**
   * 网络中断、网关抖动（530/502）、5xx：任务仍然有效，下一轮重试。
   * 429 queue_full 同样是暂时的：服务端队列满时请求体没有被记账（幂等键未落盘），
   * 原样重发同一个 body + Idempotency-Key 即可，不该让任务失败。
   */
  get transient(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500
  }
}

// ---- new-api 网关路径（NEWAPI_GATEWAY=1；playbook §3/§5.2/§7） ------------------

/**
 * new-api 路径的错误：继承 QwenJobsError 保持调用方的 instanceof 与错误分流语义，
 * 但瞬时集合更宽（§5.3/§6）：409 request_in_flight 也是「同一键重试」，不是终态。
 */
class NewApiQwenError extends QwenJobsError {
  override get transient(): boolean {
    return this.status === 0 || this.status === 409 || this.status === 429 || this.status >= 500
  }
}

function rethrowAsQwen(err: unknown): never {
  if (err instanceof NewApiError) throw new NewApiQwenError(err.status, err.code, err.message)
  throw err
}

/** 归一化任务对象 → QwenJob（追踪器/写回逻辑无感知协议差异） */
function normalizedToQwenJob(task: NormalizedTask): QwenJob {
  return {
    id: task.id,
    status: task.status,
    queue: task.queue,
    progress: task.progress,
    estimate: task.estimate,
    estimated_finish_seconds: task.estimated_finish_seconds,
    cancel_requested: task.cancel_requested,
    // 网关产物描述符不带像素/字节数；消费方只用 index/url/content_type
    outputs: task.outputs?.map(o => ({ index: o.index, url: o.url, content_type: o.content_type, width: 0, height: 0, bytes: 0 })),
    outputs_deleted: task.outputs_deleted,
    error: task.error ?? null,
  }
}

/** 图片任务体 → 网关提交负载：标量进 payload JSON，参考图句柄转 multipart 文件部件 */
function buildNewApiImageSubmit(body: QwenJobRequest): { payload: Record<string, unknown>; files: NewApiFilePart[] } {
  const { reference_images, ...scalars } = body
  const files: NewApiFilePart[] = []
  for (const ref of reference_images ?? []) {
    const part = takeNewApiRef(ref, 'reference_image')
    if (part) files.push(part)
  }
  return { payload: { ...scalars }, files }
}

/** qwen-jobs 公平调度与任务/文件归属用的客户端身份，由应用自己声明（网关不再写入） */
const QWEN_CLIENT_ID = 'huobao'

function baseOf(config: AIConfig): string {
  return config.baseUrl.replace(/\/+$/, '')
}

/** 网关 Basic 鉴权（api_key 形如 "user:password"）；无 key 时走 LAN 免鉴权入口 */
export function qwenAuthHeaders(config: AIConfig): Record<string, string> {
  if (!config.apiKey) return {}
  return { Authorization: `Basic ${Buffer.from(config.apiKey, 'utf8').toString('base64')}` }
}

/** "WxH" → 对齐到 32 的宽高，总像素不超过 2048²；无法解析时返回 1024x1024 */
export function pickQwenSize(size: string | null | undefined): [number, number] {
  const match = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec((size || '').trim())
  if (!match) return [1024, 1024]
  let w = Number(match[1])
  let h = Number(match[2])
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (w * h)))
  w *= scale
  h *= scale
  const snap = (v: number) => Math.max(MIN_SIDE, Math.round(v / 32) * 32)
  return [snap(w), snap(h)]
}

/** 按比例缩到像素上限内并对齐 32（模型级 worker 上限，Issue #132）。
 *  floor 保证乘积不超上限；小于 MIN_SIDE 的维度抬到 MIN_SIDE（与 pickQwenSize 同口径）。 */
function fitPixels(width: number, height: number, maxPixels: number): [number, number] {
  if (width * height <= maxPixels) return [width, height]
  const scale = Math.sqrt(maxPixels / (width * height))
  const snap = (v: number) => Math.max(MIN_SIDE, Math.floor((v * scale) / 32) * 32)
  return [snap(width), snap(height)]
}

/**
 * 提示词里的参考图引用：中性写法 `@参考图N` 与其它厂商的 `图片N` 都渲染成本厂商的写法
 * （qwen-jobs → `<imageN>`，其余厂商 → `图片N`，见 services/asset-reference-prompt.ts）。
 * 提示词本来就没有引用任何参考图时，补一句泛化前缀让模型知道要以参考图为基础；
 * 已经逐张引用（含中性写法）时不再补，避免和提示词里的逐张说明打架。
 */
export function withReferenceHint(prompt: string, refCount: number, provider: string | null = 'qwen-jobs', picture = false): string {
  if (!refCount) return prompt
  const rendered = renderReferencePrompt(prompt, refCount, provider, picture)
  if (promptMentionsReferences(prompt)) return rendered
  const tags = Array.from({ length: refCount }, (_, i) => (picture ? `<Picture ${i + 1}>` : usesImageTags(provider) ? `<image${i + 1}>` : `图片${i + 1}`)).join('、')
  return `以 ${tags} 为参考：${rendered}`
}

/** FLUX 任务服务（qwen-jobs v1 克隆）的参考图 img2img 去噪强度：服务端默认一致 */
export const FLUX_DENOISING_STRENGTH = 0.75

/**
 * 是否 FLUX 任务服务（qwen-jobs 协议克隆，模型名 flux-dev / flux-schnell）。
 * FLUX 不支持 image_edit，reference_to_image 只接受恰好 1 张参考图（img2img），
 * 请求体字段也不容忍任何多余字段，提交前必须走 FLUX 专用的 body 组装。
 */
export function isFluxJobsConfig(config: AIConfig): boolean {
  return /(^|[,;\s])flux/i.test(` ${config.model || ''} `)
}

export interface ImageJobBodyOptions {
  prompt: string
  /** 已上传的参考图 file id（FLUX 只用第 1 张） */
  fileIds: string[]
  /** 关键帧槽位任务（按剧集画幅出图） */
  isKeyframe: boolean
  /** "WxH" 画幅 */
  size: string | null | undefined
  flux: boolean
  /** Poster 任务模式（Issue #39）：initial 按画幅出图；composite/layers 跟随参考图尺寸 */
  posterMode?: string | null
  /** 画幅锁定（Issue #94）：有参考图也必须按 size 出图（场景按项目画幅、资产画幅版本） */
  aspectLocked?: boolean
  /** 队列模型 id（record.model 优先于 config.model）；H3-Image 家族 id 时按 H3-Image 规则组装 */
  model?: string | null
}

/** 多参考图在 FLUX 下被降级为第 1 张时的说明，写入任务 metadata（远端任务详情可查） */
export const FLUX_REFS_DROPPED_NOTE = 'flux_reference_to_image_only_takes_1_reference'

/**
 * qwen-jobs 图片任务请求体组装（generation.ts 唯一构造点）。
 * - Qwen：无参考图 text_to_image；关键帧/画幅锁定 reference_to_image（带画幅）；其余 image_edit（跟随第 1 张参考图，不带画幅），提示词补 <imageN> 标记。
 * - H3-Image（model ∈ H3_IMAGE_MODELS）：模式选择与 Qwen 相同，但显式带所选 model id、固定 6 步（PDD 蒸馏头只认 6 步）、
 *   引用渲染成 <Picture N>；无 CFG，不带 negative_prompt。
 * - FLUX：无参考图 text_to_image；有参考图一律 reference_to_image（img2img，只带第 1 张参考图，
 *   画幅照常、显式 denoising_strength），提示词不加 <imageN>（FLUX 不解析）。
 */
export function buildImageJobBody(opts: ImageJobBodyOptions): QwenJobRequest {
  const { prompt, fileIds, isKeyframe, size, flux } = opts
  const [width, height] = pickQwenSize(size)
  if (flux) {
    const refs = fileIds.slice(0, 1)
    const mode: QwenJobMode = refs.length ? 'reference_to_image' : 'text_to_image'
    return {
      mode,
      // FLUX 不解析 <imageN>：中性 @参考图N 渲染成「图片N」，不留火宝自己的占位写法
      prompt: renderReferencePrompt(prompt, fileIds.length, null),
      metadata: {},
      width,
      height,
      ...(refs.length ? { reference_images: refs, denoising_strength: FLUX_DENOISING_STRENGTH } : {}),
    }
  }
  const h3ModelId = h3ImageModelId(opts.model)
  const h3img = h3ModelId !== null
  // 非 H3 显式队列模型（Issue #132）：命中表后带归一化小写 id 与固定步数；未命中维持缺省路由
  const queueId = (opts.model || '').trim().toLowerCase()
  const queueCfg = !h3ModelId && QWEN_QUEUE_MODELS[queueId] ? QWEN_QUEUE_MODELS[queueId] : null
  // Poster initial 需要按剧集画幅出图；composite/layers 的第一张参考图已是 Poster 画幅，
  // 用 image_edit 跟随它并保留文字保真度。
  // 画幅锁定（#94）同理走 reference_to_image：image_edit 不带 width/height，输出一定跟随参考图比例。
  const fixedAspect = isKeyframe || opts.posterMode === 'initial' || opts.aspectLocked === true
  const mode: QwenJobMode = !fileIds.length ? 'text_to_image' : fixedAspect ? 'reference_to_image' : 'image_edit'
  // 模型像素上限（Issue #132）：uncensored 8G worker 强制 width*height ≤ 1024²，命中即缩
  const [outW, outH] = queueCfg?.max_pixels ? fitPixels(width, height, queueCfg.max_pixels) : [width, height]
  return {
    mode,
    ...(h3ModelId ? { model: h3ModelId, steps: 6 } : queueCfg ? { model: queueId, ...(queueCfg.steps ? { steps: queueCfg.steps } : {}) } : {}),
    prompt: withReferenceHint(prompt, fileIds.length, 'qwen-jobs', h3img),
    metadata: {},
    ...(mode === 'image_edit' ? {} : { width: outW, height: outH }),
    ...(fileIds.length ? { reference_images: fileIds } : {}),
  }
}

async function toError(resp: Response): Promise<QwenJobsError> {
  const text = await resp.text().catch(() => '')
  let code = 'http_error'
  let message = text.slice(0, 300)
  try {
    const parsed = JSON.parse(text)
    if (parsed?.error?.code) code = String(parsed.error.code)
    if (parsed?.error?.message) message = String(parsed.error.message)
  } catch {
    // 非 JSON（网关 502/530 的 HTML 页面）：保留截断文本
  }
  return new QwenJobsError(resp.status, code, `qwen-jobs ${resp.status} ${code}: ${message}`)
}

async function request(
  config: AIConfig,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: BodyInit; timeoutMs?: number } = {},
): Promise<Response> {
  let resp: Response
  try {
    resp = await fetch(`${baseOf(config)}${path}`, {
      method: init.method || 'GET',
      headers: { 'X-Qwen-Client': QWEN_CLIENT_ID, ...qwenAuthHeaders(config), ...init.headers },
      body: init.body,
      signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
    })
  } catch (err) {
    // 网络层失败（tunnel 抖动、超时）：标记为可重试
    throw new QwenJobsError(0, 'network_error', `qwen-jobs 网络错误: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!resp.ok) throw await toError(resp)
  return resp
}

/** 进程内 sha256 → file id 缓存：同一组参考图（角色三视图等）跨任务只上传一次 */
const fileIdCache = new Map<string, string>()

/**
 * 服务端在没有任何排队/运行任务引用某个文件后会把它删除，缓存里的 id 随之失效
 * （再提交会得到 422 unknown reference image）。按 file id 清掉对应缓存，
 * 下一次提交会重新上传（同内容会拿回同一个 id，只是多一次上传）。
 */
export function evictQwenFileIds(ids: readonly string[]): number {
  let removed = evictNewApiRefs(ids)   // new-api 句柄与 central file id 同列清除
  if (!ids.length) return removed
  const drop = new Set(ids)
  for (const [key, value] of fileIdCache) {
    if (!drop.has(value)) continue
    fileIdCache.delete(key)
    removed++
  }
  return removed
}

function decodeSource(source: string): { bytes: Buffer; mime: string } {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(source)
  if (!match) throw new Error('参考图 data URL 格式错误')
  const mime = match[1]!
  const bytes = match[2] ? Buffer.from(match[3]!, 'base64') : Buffer.from(decodeURIComponent(match[3]!))
  return { bytes, mime }
}

/**
 * 上传一张参考图（data URL / http(s)），返回服务端 file id。
 * new-api 路径：网关没有文件库（§6），字节注册为随任务提交的句柄，submit 时 multipart 上行。
 */
export async function uploadReferenceImage(config: AIConfig, source: string, opts: BackendOpts = {}): Promise<string> {
  if (backendOf(opts) === NEWAPI_BACKEND) return uploadNewApiRef(source)
  let bytes: Buffer
  let mime = 'image/png'
  if (source.startsWith('data:')) {
    ({ bytes, mime } = decodeSource(source))
  } else if (/^https?:\/\//.test(source)) {
    const resp = await fetch(source, { signal: AbortSignal.timeout(60_000) })
    if (!resp.ok) throw new Error(`参考图下载失败 ${resp.status}: ${source}`)
    mime = resp.headers.get('content-type')?.split(';')[0] || mime
    bytes = Buffer.from(await resp.arrayBuffer())
  } else {
    throw new Error(`参考图无法读取: ${source.slice(0, 80)}`)
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const cacheKey = `${baseOf(config)}|${config.apiKey}|${sha256}`
  const cached = fileIdCache.get(cacheKey)
  if (cached) return cached

  const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png'
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), `ref_${sha256.slice(0, 16)}.${ext}`)
  const resp = await request(config, '/v1/files', { method: 'POST', body: form, timeoutMs: 120_000 })
  const uploaded = (await resp.json()) as { id?: string }
  if (!uploaded.id) throw new Error('qwen-jobs 上传响应缺少 file id')
  fileIdCache.set(cacheKey, uploaded.id)
  return uploaded.id
}

export async function createQwenJob(
  config: AIConfig,
  body: QwenJobRequest,
  idempotencyKey: string,
  opts: BackendOpts = {},
): Promise<QwenJob> {
  if (backendOf(opts) === NEWAPI_BACKEND) {
    // Idempotency-Key + 台账由调用方保证（generation.ts 提交前已落盘 request/key/backend）；
    // 丢回包时 submitNewApiTask 先按键找回，找回不到才抛瞬时错误由调用方同键重发（§5.3）。
    const { payload, files } = buildNewApiImageSubmit(body)
    // 网关宿主要求 payload.model（issue #136）：central 路径靠 base_url 路由，
    // buildImageJobBody 只对 H3 / QWEN_QUEUE_MODELS 命中时带 model；网关分支
    // 缺省时注入配置的首项模型 id，插件键分发也按生效模型走。
    if (!payload.model && config.model) payload.model = config.model
    let result: NewApiSubmitResult
    try {
      result = await submitNewApiTask({
        pluginKey: imagePluginKeyFor(payload.model as string | undefined),
        payload,
        files: files.length ? files : undefined,
        idempotencyKey,
      })
    } catch (err) {
      rethrowAsQwen(err)
    }
    return {
      id: result.task_id,
      status: mapHostStatus(result.status),
      mode: body.mode,
      queue: null,
      progress: null,
      estimate: null,
      estimated_finish_seconds: null,
      cancel_requested: false,
    }
  }
  const resp = await request(config, '/v1/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify(body),
    timeoutMs: 60_000,
  })
  return (await resp.json()) as QwenJob
}

export async function listQwenJobs(config: AIConfig, ids: string[], opts: BackendOpts = {}): Promise<QwenJob[]> {
  if (!ids.length) return []
  if (backendOf(opts) === NEWAPI_BACKEND) {
    // 宿主没有批量任务端点：逐个 GET，瞬时错误中断整批（调用方下一轮重试），真 404 丢弃
    try {
      const polled = await pollNewApiTasks(ids)
      return [...polled.values()].map(normalizedToQwenJob)
    } catch (err) {
      rethrowAsQwen(err)
    }
  }
  const resp = await request(config, `/v1/jobs?ids=${encodeURIComponent(ids.join(','))}`)
  const parsed = (await resp.json()) as { data?: QwenJob[] }
  return parsed.data ?? []
}

export async function cancelQwenJob(config: AIConfig, id: string, opts: BackendOpts = {}): Promise<QwenJob> {
  if (backendOf(opts) === NEWAPI_BACKEND) {
    // fork 宿主端点（§5.1）：2xx 不是本地终态——cancel_requested 置位让追踪器等轮询收敛，
    // 而不是重复取消；宿主给出终态时才算 done。
    try {
      const result = await cancelNewApiTask(id)
      return {
        id: result.task_id,
        status: result.status,
        queue: null,
        progress: null,
        estimate: null,
        estimated_finish_seconds: null,
        cancel_requested: !cancelIsDone(result),
        error: result.fail_reason ? { code: 'gateway', message: result.fail_reason } : null,
      }
    } catch (err) {
      rethrowAsQwen(err)
    }
  }
  const resp = await request(config, `/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
  return (await resp.json()) as QwenJob
}

export async function deleteQwenJob(config: AIConfig, id: string, opts: BackendOpts = {}): Promise<void> {
  if (backendOf(opts) === NEWAPI_BACKEND) {
    // §6：网关没有 fetch-and-delete（产物 72h 硬保护）；「丢弃」= 尽最大努力取消远端工作
    await cancelNewApiTask(id).catch(() => undefined)
    return
  }
  await request(config, `/v1/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** 取回输出字节（必须先落盘再标完成：服务端在全部取回后立即删除文件） */
export async function downloadQwenOutput(
  config: AIConfig,
  jobId: string,
  index: number,
  opts: BackendOpts = {},
): Promise<{ bytes: Buffer; contentType: string }> {
  if (backendOf(opts) === NEWAPI_BACKEND) {
    // §4.2：客户端一律经宿主代理下载（/artifacts/{key}/content）；签名 URL 不出宿主
    try {
      const artifacts = await listNewApiArtifacts(jobId)
      const artifact = artifacts[index]
      if (!artifact) throw new NewApiError(410, 'output_gone', `new-api 任务没有产物 #${index}: ${jobId}`)
      return await downloadNewApiArtifact(jobId, artifact.key)
    } catch (err) {
      rethrowAsQwen(err)
    }
  }
  const resp = await request(config, `/v1/jobs/${encodeURIComponent(jobId)}/outputs/${index}`, { timeoutMs: 120_000 })
  return {
    bytes: Buffer.from(await resp.arrayBuffer()),
    contentType: resp.headers.get('content-type')?.split(';')[0] || 'image/png',
  }
}

export async function getQwenCapacity(config: AIConfig, opts: BackendOpts = {}): Promise<QwenCapacity> {
  // 网关的 worker 是渠道内务，客户端没有容量视图（§6）：报一个合法的空形态
  if (backendOf(opts) === NEWAPI_BACKEND) return newApiCapacityStub() as QwenCapacity
  const resp = await request(config, '/v1/capacity', { timeoutMs: 15_000 })
  return (await resp.json()) as QwenCapacity
}

export async function getQwenEstimate(
  config: AIConfig,
  params: { mode: QwenJobMode; width?: number; height?: number; references: number; model?: string | null },
  opts: BackendOpts = {},
): Promise<QwenEstimateResult> {
  // 网关不给客户端提交前估计：保守默认值（basis=gateway-default），真实 ETA 走 query 路由
  if (backendOf(opts) === NEWAPI_BACKEND) return newApiEstimateStub('image') as QwenEstimateResult
  const query = new URLSearchParams({ mode: params.mode, references: String(params.references) })
  if (params.width) query.set('width', String(params.width))
  if (params.height) query.set('height', String(params.height))
  if (params.model) query.set('model', params.model)
  const resp = await request(config, `/v1/estimate?${query}`, { timeoutMs: 15_000 })
  return (await resp.json()) as QwenEstimateResult
}
