/**
 * h3-central（.102 双卡 MiniMax-H3 视频任务队列）HTTP 客户端，公共 API 契约 v1。
 *
 * 形态与图片的 qwen-jobs 一致：应用只传参数不传工作流，队列自己调度两张卡、记录按时长分桶的实测耗时。
 *   契约核对:   GET  /healthz                          -> { service:'h3-central', version:'1', … }
 *   上传图片:   POST /v1/files (multipart file)        -> { id: "file_…" }（同内容去重）
 *   建任务:     POST /v1/jobs + Idempotency-Key        -> 202 任务对象（同 key 同体重放，异体 409）
 *   批量查询:   GET  /v1/jobs?ids=a,b,c（≤100）        -> { data: [job…] }
 *   取消/删除:  POST /v1/jobs/{id}/cancel、DELETE /v1/jobs/{id}
 *   取件:       GET  /v1/jobs/{id}/outputs/{n}         -> video/mp4；全部取回后服务端立即删除（再取 410）
 *   概览/估计:  GET  /v1/queue、GET /v1/estimate
 * base URL 为队列地址（loopback，无鉴权）；api_key 非空时按网关 Basic 携带，与 qwen-jobs 同口径。
 */
import { createHash } from 'node:crypto'
import type { AIConfig } from './types'
import {
  backendOf, type BackendOpts, NEWAPI_BACKEND, type NewApiFilePart, type NewApiSubmitResult,
  cancelIsDone, cancelNewApiTask, downloadNewApiArtifact, evictNewApiRefs, listNewApiArtifacts,
  mapHostStatus, newApiEstimateStub, newApiQueueStub, NewApiError, pollNewApiTasks,
  submitNewApiTask, takeNewApiRef, uploadNewApiRef, videoPluginKeyFor, type NormalizedTask,
} from './newapi-client.js'

/** 队列契约：客户端依赖的字段以本文件的类型为准，队列改字段必须同步改这里 */
export const H3_CONTRACT_SERVICE = 'h3-central'
export const H3_CONTRACT_VERSION = '1'
/** 批量查询一次最多 100 个 id */
export const H3_JOBS_IDS_CHUNK = 100
/** 参考图上限（契约 reference_images 1..9） */
export const H3_MAX_REFS = 9

export type H3JobMode = 't2v' | 'firstlast' | 'reference'
export type H3JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
export type H3QueueModel = 'minimax-h3-int8' | 'minimax-h3-fasth3-omni-int8'

export interface H3JobRequest {
  mode: H3JobMode
  model: H3QueueModel
  prompt: string
  width: number
  height: number
  duration_seconds: number
  seed?: number
  first_frame?: string
  mid_frame?: { file: string; time_seconds: number }
  last_frame?: string
  reference_images?: string[]
  metadata?: Record<string, string | number>
}

export interface H3JobQueueInfo {
  position: number
  length: number
  estimated_start_seconds: number | null
}

export interface H3JobProgress {
  phase: string
  step?: number | null
  total_steps?: number | null
  fraction: number
  elapsed_seconds: number
  remaining_seconds: number | null
}

export interface H3JobEstimate {
  run_seconds: number
  basis: string
  samples: number
  duration_key: number
}

export interface H3Job {
  id: string
  status: H3JobStatus
  input?: Partial<H3JobRequest> & { steps?: number; seed?: number }
  duration_key?: number
  queue: H3JobQueueInfo | null
  progress: H3JobProgress | null
  estimate: H3JobEstimate | null
  estimated_finish_seconds: number | null
  cancel_requested: boolean
  outputs?: { index: number; url: string; content_type: string; width: number; height: number; bytes: number; duration_seconds?: number }[]
  outputs_deleted?: boolean
  error?: { code: string; message: string } | null
}

export interface H3QueueEntry {
  job_id: string | null
  client: string
  mine: boolean
  mode: H3JobMode
  duration_key: number
  started_at?: string
  progress?: H3JobProgress | null
  position?: number
  estimated_start_seconds?: number | null
  estimated_finish_seconds: number | null
}

export interface H3QueueOverview {
  counts: { running: number; queued: number }
  running: H3QueueEntry[]
  queued: H3QueueEntry[]
  workers: { total: number; idle: number; busy: number; offline: number }
  estimated_wait_seconds: number
}

export interface H3EstimateResult {
  duration_key: number
  run_seconds: number
  basis: string
  samples: number
  queue_wait_seconds: number
  estimated_finish_seconds: number
}

/** 远端返回的非 2xx：status 用于区分终态（404/409/410/422）与可重试的网络/5xx/429 */
export class H3JobsError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
    this.name = 'H3JobsError'
  }

  /** 网络中断、5xx、429 queue_full：任务仍然有效，下一轮按同一请求体与幂等键重发 */
  get transient(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500
  }
}

// ---- new-api 网关路径（NEWAPI_GATEWAY=1；playbook §3/§5.2/§7） ------------------

/**
 * new-api 路径的错误：继承 H3JobsError 保持调用方的 instanceof 与错误分流语义，
 * 但瞬时集合更宽（§5.3/§6）：409 request_in_flight 也是「同一键重试」，不是终态。
 */
class NewApiH3Error extends H3JobsError {
  override get transient(): boolean {
    return this.status === 0 || this.status === 409 || this.status === 429 || this.status >= 500
  }
}

function rethrowAsH3(err: unknown): never {
  if (err instanceof NewApiError) throw new NewApiH3Error(err.status, err.code, err.message)
  throw err
}

/** 归一化任务对象 → H3Job（追踪器/写回逻辑无感知协议差异） */
function normalizedToH3Job(task: NormalizedTask): H3Job {
  return {
    id: task.id,
    status: task.status,
    queue: task.queue,
    progress: task.progress,
    estimate: task.estimate,
    estimated_finish_seconds: task.estimated_finish_seconds,
    cancel_requested: task.cancel_requested,
    // 网关产物描述符不带像素/字节数/时长；消费方只用 index/url/content_type
    outputs: task.outputs?.map(o => ({ index: o.index, url: o.url, content_type: o.content_type, width: 0, height: 0, bytes: 0 })),
    outputs_deleted: task.outputs_deleted,
    error: task.error ?? null,
  }
}

/**
 * 视频任务体 → 网关提交负载：标量进 payload JSON（mid_frame 的时间进 payload.mid_frame_time），
 * 首/中/尾帧与参考图句柄转 multipart 文件部件（first_frame/last_frame 顺序即语义，§4.1.6）。
 */
function buildNewApiVideoSubmit(body: H3JobRequest): { payload: Record<string, unknown>; files: NewApiFilePart[] } {
  const { first_frame, mid_frame, last_frame, reference_images, ...scalars } = body
  const payload: Record<string, unknown> = { ...scalars }
  if (mid_frame) payload.mid_frame_time = mid_frame.time_seconds
  const files: NewApiFilePart[] = []
  for (const ref of reference_images ?? []) {
    const part = takeNewApiRef(ref, 'reference_image')
    if (part) files.push(part)
  }
  if (first_frame) {
    const part = takeNewApiRef(first_frame, 'first_frame')
    if (part) files.push(part)
  }
  if (mid_frame?.file) {
    const part = takeNewApiRef(mid_frame.file, 'mid_frame')
    if (part) files.push(part)
  }
  if (last_frame) {
    const part = takeNewApiRef(last_frame, 'last_frame')
    if (part) files.push(part)
  }
  return { payload, files }
}

/** 队列公平调度与任务/文件归属用的客户端身份（契约沿用 qwen 队列的头名） */
const H3_CLIENT_ID = 'huobao'

/** 火宝配置里的模型显示名 → 队列模型 id（未知模型报错，不静默降级） */
const QUEUE_MODELS: Record<string, H3QueueModel> = {
  'minimax-h3-int8-comfyui': 'minimax-h3-int8',
  'minimax-h3-int8': 'minimax-h3-int8',
  'minimax-h3-fasth3-omni-int8': 'minimax-h3-fasth3-omni-int8',
}

export function h3QueueModel(model: string | null | undefined): H3QueueModel {
  const queueModel = QUEUE_MODELS[(model || '').trim().toLowerCase()]
  if (!queueModel) {
    throw new Error(`H3 视频队列不支持该模型：${model || '（空）'}（可用：MiniMax-H3-INT8-ComfyUI、MiniMax-H3-FastH3-Omni-INT8）`)
  }
  return queueModel
}

function baseOf(config: AIConfig): string {
  return config.baseUrl.replace(/\/+$/, '')
}

async function toError(resp: Response): Promise<H3JobsError> {
  const text = await resp.text().catch(() => '')
  let code = 'http_error'
  let message = text.slice(0, 300)
  try {
    const parsed = JSON.parse(text)
    if (parsed?.error?.code) code = String(parsed.error.code)
    if (parsed?.error?.message) message = String(parsed.error.message)
  } catch {
    // 非 JSON（反代 502 的 HTML 页面）：保留截断文本
  }
  return new H3JobsError(resp.status, code, `h3-jobs ${resp.status} ${code}: ${message}`)
}

async function request(
  config: AIConfig,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: BodyInit; timeoutMs?: number } = {},
): Promise<Response> {
  const auth: Record<string, string> = config.apiKey
    ? { Authorization: `Basic ${Buffer.from(config.apiKey, 'utf8').toString('base64')}` }
    : {}
  let resp: Response
  try {
    resp = await fetch(`${baseOf(config)}${path}`, {
      method: init.method || 'GET',
      headers: { 'X-Qwen-Client': H3_CLIENT_ID, ...auth, ...init.headers },
      body: init.body,
      signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
    })
  } catch (err) {
    throw new H3JobsError(0, 'network_error', `h3-jobs 网络错误: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!resp.ok) throw await toError(resp)
  return resp
}

/** 已核对过契约版本的队列地址（进程内）；核对失败不缓存，下次提交重新核对 */
const verifiedBases = new Set<string>()

/**
 * 契约版本核对：service 与 version 不符即抛终态错误（任务失败，不降级）；
 * 网络/5xx 抛可重试的 H3JobsError，由调用方按暂时性故障处理。
 * new-api 路径没有 h3-central 契约可核对（协议不同）：直接通过，提交本身会暴露网关问题。
 */
export async function assertH3Contract(config: AIConfig, opts: BackendOpts = {}): Promise<void> {
  if (backendOf(opts) === NEWAPI_BACKEND) return
  const base = baseOf(config)
  if (verifiedBases.has(base)) return
  const resp = await request(config, '/healthz', { timeoutMs: 15_000 })
  const health = (await resp.json()) as { service?: unknown; version?: unknown }
  if (health.service !== H3_CONTRACT_SERVICE || String(health.version) !== H3_CONTRACT_VERSION) {
    throw new Error(
      `视频队列契约版本不匹配（期望 ${H3_CONTRACT_SERVICE} v${H3_CONTRACT_VERSION}，实际 ${String(health.service)} v${String(health.version)}），请更新火宝或队列`,
    )
  }
  verifiedBases.add(base)
}

/** 进程内 sha256 → file id 缓存：同一组参考图跨任务只上传一次 */
const fileIdCache = new Map<string, string>()

/** 服务端回收了未被引用的文件（422 unknown file）：按 file id 清掉缓存，下一次提交重新上传 */
export function evictH3FileIds(ids: readonly string[]): number {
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

/**
 * 上传一张图片（data URL / http(s)），返回服务端 file id。
 * new-api 路径：网关没有文件库（§6），字节注册为随任务提交的句柄，submit 时 multipart 上行。
 */
export async function uploadH3File(config: AIConfig, source: string, opts: BackendOpts = {}): Promise<string> {
  if (backendOf(opts) === NEWAPI_BACKEND) return uploadNewApiRef(source)
  let bytes: Buffer
  let mime = 'image/png'
  const dataUrl = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(source)
  if (dataUrl) {
    mime = dataUrl[1]!
    bytes = dataUrl[2] ? Buffer.from(dataUrl[3]!, 'base64') : Buffer.from(decodeURIComponent(dataUrl[3]!))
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
  if (!uploaded.id) throw new Error('h3-jobs 上传响应缺少 file id')
  fileIdCache.set(cacheKey, uploaded.id)
  return uploaded.id
}

/** 请求体里引用的全部 file id（422 时按此清缓存） */
export function h3RequestFileIds(body: H3JobRequest): string[] {
  return [
    body.first_frame,
    body.mid_frame?.file,
    body.last_frame,
    ...(body.reference_images ?? []),
  ].filter((id): id is string => !!id)
}

export async function createH3Job(
  config: AIConfig,
  body: H3JobRequest,
  idempotencyKey: string,
  opts: BackendOpts = {},
): Promise<H3Job> {
  if (backendOf(opts) === NEWAPI_BACKEND) {
    // Idempotency-Key + 台账由调用方保证（generation.ts 提交前已落盘 request/key/backend）；
    // 丢回包时 submitNewApiTask 先按键找回，找回不到才抛瞬时错误由调用方同键重发（§5.3）。
    const { payload, files } = buildNewApiVideoSubmit(body)
    let result: NewApiSubmitResult
    try {
      result = await submitNewApiTask({
        pluginKey: videoPluginKeyFor(body.model),
        payload,
        files: files.length ? files : undefined,
        idempotencyKey,
      })
    } catch (err) {
      rethrowAsH3(err)
    }
    return {
      id: result.task_id,
      status: mapHostStatus(result.status),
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
  return (await resp.json()) as H3Job
}

export async function listH3Jobs(config: AIConfig, ids: string[], opts: BackendOpts = {}): Promise<H3Job[]> {
  if (!ids.length) return []
  if (backendOf(opts) === NEWAPI_BACKEND) {
    // 宿主没有批量任务端点：逐个 GET，瞬时错误中断整批（调用方下一轮重试），真 404 丢弃
    try {
      const polled = await pollNewApiTasks(ids)
      return [...polled.values()].map(normalizedToH3Job)
    } catch (err) {
      rethrowAsH3(err)
    }
  }
  const resp = await request(config, `/v1/jobs?ids=${encodeURIComponent(ids.join(','))}`)
  const parsed = (await resp.json()) as { data?: H3Job[] }
  return parsed.data ?? []
}

export async function cancelH3Job(config: AIConfig, id: string, opts: BackendOpts = {}): Promise<H3Job> {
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
      rethrowAsH3(err)
    }
  }
  const resp = await request(config, `/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
  return (await resp.json()) as H3Job
}

export async function deleteH3Job(config: AIConfig, id: string, opts: BackendOpts = {}): Promise<void> {
  if (backendOf(opts) === NEWAPI_BACKEND) {
    // §6：网关没有 fetch-and-delete（产物 72h 硬保护）；「丢弃」= 尽最大努力取消远端工作
    await cancelNewApiTask(id).catch(() => undefined)
    return
  }
  await request(config, `/v1/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** 取回输出视频字节（必须先落盘再标完成：服务端在全部取回后立即删除文件） */
export async function downloadH3Output(config: AIConfig, jobId: string, index: number, opts: BackendOpts = {}): Promise<Buffer> {
  if (backendOf(opts) === NEWAPI_BACKEND) {
    // §4.2：客户端一律经宿主代理下载（/artifacts/{key}/content）；签名 URL 不出宿主
    try {
      const artifacts = await listNewApiArtifacts(jobId)
      const artifact = artifacts[index]
      if (!artifact) throw new NewApiError(410, 'output_gone', `new-api 任务没有产物 #${index}: ${jobId}`)
      const { bytes } = await downloadNewApiArtifact(jobId, artifact.key)
      return bytes
    } catch (err) {
      rethrowAsH3(err)
    }
  }
  const resp = await request(config, `/v1/jobs/${encodeURIComponent(jobId)}/outputs/${index}`, { timeoutMs: 300_000 })
  return Buffer.from(await resp.arrayBuffer())
}

export async function getH3Queue(config: AIConfig, opts: BackendOpts = {}): Promise<H3QueueOverview> {
  // 网关的 worker 是渠道内务，客户端没有队列概览（§6）：报一个合法的空形态
  if (backendOf(opts) === NEWAPI_BACKEND) return newApiQueueStub() as H3QueueOverview
  const resp = await request(config, '/v1/queue', { timeoutMs: 15_000 })
  return (await resp.json()) as H3QueueOverview
}

export async function getH3Estimate(
  config: AIConfig,
  params: { mode: H3JobMode; durationSeconds: number; width: number; height: number; references: number },
  opts: BackendOpts = {},
): Promise<H3EstimateResult> {
  // 网关不给客户端提交前估计：保守默认值（basis=gateway-default），真实 ETA 走 query 路由
  if (backendOf(opts) === NEWAPI_BACKEND) return newApiEstimateStub('video') as H3EstimateResult
  const query = new URLSearchParams({
    mode: params.mode,
    duration_seconds: String(params.durationSeconds),
    width: String(params.width),
    height: String(params.height),
    references: String(params.references),
  })
  const resp = await request(config, `/v1/estimate?${query}`, { timeoutMs: 15_000 })
  return (await resp.json()) as H3EstimateResult
}
