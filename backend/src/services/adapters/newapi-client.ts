/**
 * new-api 统一网关异步任务客户端（playbook gateway-newapi-cliproxy-20261226 §3/§5.2/§7，slice 4）。
 *
 * 与 central（qwen-jobs / h3-central）协议并行存在的第二条路径：火宝的 qwen-jobs / h3-jobs
 * provider 在 NEWAPI_GATEWAY=1 时改走网关的异步任务面，接口形态（submit/poll/cancel/estimate）
 * 与归一化后的任务对象保持 central 客户端同形，追踪器与 generation.ts 只多一个 backend 维度。
 *
 *   提交:   POST /v1/tasks/{pluginKey} + Idempotency-Key 头
 *           文件随任务 multipart 透传（§6：去重放客户端）——`payload` JSON 字段 +
 *           `reference_image`（可重复）/`first_frame`/`mid_frame`/`last_frame` 文件部件；
 *           无文件时退化为同形 JSON 体。网关没有客户端文件库（/v1/files 未实现）。
 *   轮询:   GET /v1/tasks/{taskId} —— 宿主状态视图；progress 只有百分比（§5.1）。
 *   结构化: 插件自有 query 路由（NEWAPI_QUERY_PATH 模板）投影
 *           {status, queue_position, eta_start_seconds, eta_finish_seconds, eta_breakdown,
 *            progress, worker, sampled_at}；404/失败只是没有 ETA 增强，宿主视图为准。
 *   取消:   POST /v1/tasks/{taskId}/cancel —— fork 宿主端点（§5.1）。2xx 不是本地终态：
 *           宿主在 worker 确认后映射 FAILURE(cancelled)，由轮询收敛。
 *   恢复:   GET /v1/tasks?key=<Idempotency-Key> —— 丢回包按键找回（§5.3）；404 不证明未受理。
 *   产物:   GET /v1/tasks/{taskId}/artifacts + /artifacts/{key}/content —— 客户端一律经宿主
 *           代理下载（§4.2）；签名 URL 只存在宿主持有，永不落客户端。
 *
 * 台账（§5.2/§10.3）：火宝的本地台账就是 sys_task.remote_state —— {idempotency_key
 * （=client_request_id）, backend, request} 在提交前落盘，task_id 即 sys_task.task_id。
 * 本模块提供 resolveBackend/submitBackend：已落盘 backend 的请求永远按记录的 backend 恢复
 * （含已停派单的 backend），未落盘的按当前 flag；新 backend 不得接走已记录的键。
 *
 * 瞬时语义比 central 更宽（§5.3/§6）：409 request_in_flight、429 queue_full、
 * 503 capacity_pressure/no_eligible_channel、5xx、网络错误都是「同一键重试」，任务没有消失。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { AIConfig } from './types'

export const NEWAPI_BACKEND = 'newapi' as const
export const CENTRAL_BACKEND = 'central' as const
export type BackendKind = typeof NEWAPI_BACKEND | typeof CENTRAL_BACKEND

/** 火宝任务对象里会被归一化出来的状态（与 central 客户端同词汇） */
export type NewApiTaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

/** 宿主 TaskStatus（model.Task）→ 火宝状态词汇；UNKNOWN 保持非终态，等宿主/管理员收敛（§5.3） */
const HOST_STATUS: Record<string, NewApiTaskStatus> = {
  NOT_START: 'queued', SUBMITTED: 'queued', QUEUED: 'queued',
  IN_PROGRESS: 'running', SUCCESS: 'succeeded', FAILURE: 'failed', UNKNOWN: 'queued',
}

/** 提交/取消响应里的原始状态 → 火宝状态词汇（缺省/未知按 queued：非终态，轮询收敛） */
export function mapHostStatus(raw: string | null | undefined): NewApiTaskStatus {
  return HOST_STATUS[String(raw || '').toUpperCase()] || 'queued'
}

// ---- 环境配置（密钥只走 env，不落库不进 git） --------------------------------

export function newApiGatewayEnabled(): boolean {
  return (process.env.NEWAPI_GATEWAY || '').trim() === '1'
}

export function newApiBaseUrl(): string {
  return (process.env.NEWAPI_BASE_URL || 'http://172.30.3.164:8400').replace(/\/+$/, '')
}

export function newApiKey(): string {
  return process.env.NEWAPI_API_KEY || ''
}

/** 图片/视频插件键：网关渠道/插件部署的选择；模型身份仍在请求体 model 字段里。
 * 网关注册的插件是按模型家族分开的（joysort-qwen-image / joysort-h3-image /
 * joysort-svg / joysort-h3-video），不存在 'image'/'video' 通用键——用默认值
 * 提交会 400 "task plugin not found"。故按模型分发（见 *PluginKeyFor），
 * 各家族可用独立 env 覆盖，NEWAPI_IMAGE_PLUGIN 仍可作为全局覆盖。 */
export function imagePluginKey(): string {
  return (process.env.NEWAPI_IMAGE_PLUGIN || 'joysort-qwen-image').trim()
}

export function videoPluginKey(): string {
  return (process.env.NEWAPI_VIDEO_PLUGIN || 'joysort-h3-video').trim()
}

export function imagePluginKeyFor(model: string | undefined): string {
  if ((process.env.NEWAPI_IMAGE_PLUGIN || '').trim()) return imagePluginKey()
  const m = (model || '').toLowerCase()
  if (m === 'unlimited-svg' || m.includes('svg')) {
    return (process.env.NEWAPI_SVG_PLUGIN || 'joysort-svg').trim()
  }
  if (m.includes('h3')) {
    return (process.env.NEWAPI_H3_IMAGE_PLUGIN || 'joysort-h3-image').trim()
  }
  return (process.env.NEWAPI_QWEN_IMAGE_PLUGIN || 'joysort-qwen-image').trim()
}

export function videoPluginKeyFor(_model?: string): string {
  return videoPluginKey()
}

/** 结构化状态（query）路由模板：{task_id} 替换为公开任务 id；须与插件 manifest 的 query 路由一致 */
export function taskQueryPath(taskId: string): string {
  return (process.env.NEWAPI_QUERY_PATH || '/v1/tasks/query/{task_id}').replace('{task_id}', encodeURIComponent(taskId))
}

/** 网关不给客户端提交前估计：保守默认值让 UI 诚实显示（basis=gateway-default），真实 ETA 走 query 路由 */
export function imageEstimateSeconds(): number {
  return Number(process.env.NEWAPI_ESTIMATE_IMAGE_S || 30)
}

export function videoEstimateSeconds(): number {
  return Number(process.env.NEWAPI_ESTIMATE_VIDEO_S || 90)
}

// ---- 台账（§5.2/§10.3） -------------------------------------------------------

/** 本次新提交的 backend：flag 开 → 网关；否则 central（回滚路径） */
export function submitBackend(): BackendKind {
  return newApiGatewayEnabled() ? NEWAPI_BACKEND : CENTRAL_BACKEND
}

/**
 * 某个已落盘请求的 backend：remote_state.backend 记录优先（首录者赢，新 backend 不接走），
 * 未记录（网关时代之前的行 / 从未提交过）按 fallback——追踪器/恢复传 central（未记录的
 * remote_id 只可能来自 central），新提交传 submitBackend()。
 */
export function resolveBackend(
  state: { backend?: unknown } | null | undefined,
  fallback: BackendKind,
): BackendKind {
  return state?.backend === NEWAPI_BACKEND || state?.backend === CENTRAL_BACKEND
    ? state.backend
    : fallback
}

/** 客户端函数统一的后端选择入口：显式 backend（台账记录）优先，否则按当前 flag */
export interface BackendOpts {
  backend?: BackendKind
}

export function backendOf(opts: BackendOpts): BackendKind {
  return opts.backend ?? submitBackend()
}

// ---- 错误 ---------------------------------------------------------------------

/** 网关非 2xx：status 区分终态与可重试（409/429/5xx/网络 = 瞬时，同键重试） */
export class NewApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
    this.name = 'NewApiError'
  }

  get transient(): boolean {
    return this.status === 0 || this.status === 409 || this.status === 429 || this.status >= 500
  }
}

/**
 * 参考图句柄在重启后失效（进程内缓存丢失）：请求体里的句柄无法解析。
 * 调用方（resume）据此回到完整提交路径重新上传，而不是把任务判死。
 */
export class NewApiRefLostError extends Error {
  constructor(handle: string) {
    super(`new-api 参考图句柄已失效（重启丢失）: ${handle}`)
    this.name = 'NewApiRefLostError'
  }
}

// ---- 参考图句柄（客户端侧，§6 去重放客户端） ------------------------------------

interface NewApiRef {
  bytes: Buffer
  mime: string
  filename: string
}

/** 进程内句柄缓存：句柄每次调用唯一（同字节不同文件名各保留各的），内容去重由调用方负责 */
const refCache = new Map<string, NewApiRef>()

function decodeSource(source: string): { bytes: Buffer; mime: string } {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(source)
  if (!match) throw new Error('参考图 data URL 格式错误')
  const mime = match[1]!
  const bytes = match[2] ? Buffer.from(match[3]!, 'base64') : Buffer.from(decodeURIComponent(match[3]!))
  return { bytes, mime }
}

/**
 * 读取一张参考图（data URL / http(s)）并注册为随任务提交的句柄。
 * 网关没有文件库：字节在 submit 时作为 multipart 文件部件上行。
 */
export async function uploadNewApiRef(source: string): Promise<string> {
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
  const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  const handle = `newapi:${sha}:${randomUUID().slice(0, 8)}`
  const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png'
  refCache.set(handle, { bytes, mime, filename: `ref_${sha}.${ext}` })
  return handle
}

/**
 * 解析句柄为随提交上行的文件部件（field = reference_image / first_frame / mid_frame / last_frame）；
 * 非句柄值原样返回 null（调用方自行处理）；句柄丢失（重启）抛 NewApiRefLostError。
 */
export function takeNewApiRef(handle: string, field: string): NewApiFilePart | null {
  if (typeof handle !== 'string' || !handle.startsWith('newapi:')) return null
  const entry = refCache.get(handle)
  if (!entry) throw new NewApiRefLostError(handle)
  return { field, filename: entry.filename, bytes: entry.bytes, mime: entry.mime }
}

/** 按句柄清缓存（422/回收补救路径与 central 的 evict 同口径） */
export function evictNewApiRefs(handles: readonly string[]): number {
  let removed = 0
  for (const h of handles) {
    if (refCache.delete(h)) removed++
  }
  return removed
}

// ---- HTTP 底层 ------------------------------------------------------------------

async function toError(resp: Response, what: string): Promise<NewApiError> {
  const text = await resp.text().catch(() => '')
  let code = 'http_error'
  let message = text.slice(0, 300)
  try {
    const parsed = JSON.parse(text)
    if (parsed?.error?.code) code = String(parsed.error.code)
    if (parsed?.error?.message) message = String(parsed.error.message)
    else if (parsed?.message) message = String(parsed.message).slice(0, 300)
  } catch {
    // 非 JSON（反代 502 的 HTML 页面）：保留截断文本
  }
  return new NewApiError(resp.status, code, `new-api ${resp.status} ${code}: ${message}（${what}）`)
}

async function newApiFetch(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: BodyInit; timeoutMs?: number } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...init.headers }
  const key = newApiKey()
  if (key) headers.Authorization = `Bearer ${key}`
  let resp: Response
  try {
    resp = await fetch(`${newApiBaseUrl()}${path}`, {
      method: init.method || 'GET',
      headers,
      body: init.body,
      signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
    })
  } catch (err) {
    throw new NewApiError(0, 'network_error', `new-api 网络错误: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!resp.ok) throw await toError(resp, path)
  return resp
}

// ---- 提交 ------------------------------------------------------------------------

export interface NewApiFilePart {
  /** multipart 字段名：reference_image / first_frame / mid_frame / last_frame */
  field: string
  filename: string
  bytes: Buffer
  mime: string
}

export interface NewApiSubmitResult {
  task_id: string
  /** 宿主返回的原始状态（大写），归一化由调用方做 */
  status: string
}

/**
 * POST /v1/tasks/{pluginKey} + Idempotency-Key。有文件 → multipart（`payload` JSON 字段 +
 * 文件部件）；无文件 → 同形 JSON。丢回包（网络错误）先按键找回（§5.3），找不到才抛瞬时错误
 * ——调用方用同一键重发是安全的（宿主按 (租户, 键) 去重）。
 */
export async function submitNewApiTask(opts: {
  pluginKey: string
  payload: Record<string, unknown>
  files?: NewApiFilePart[]
  idempotencyKey: string
}): Promise<NewApiSubmitResult> {
  const path = `/v1/tasks/${encodeURIComponent(opts.pluginKey)}`
  const headers: Record<string, string> = { 'Idempotency-Key': opts.idempotencyKey.slice(0, 128) }
  let resp: Response
  try {
    if (opts.files && opts.files.length) {
      const form = new FormData()
      form.append('payload', JSON.stringify(opts.payload))
      for (const f of opts.files) {
        form.append(f.field, new Blob([new Uint8Array(f.bytes)], { type: f.mime }), f.filename)
      }
      // 不设 Content-Type：fetch 对 FormData 自动生成 multipart 边界
      resp = await newApiFetch(path, { method: 'POST', headers, body: form, timeoutMs: 120_000 })
    } else {
      headers['Content-Type'] = 'application/json'
      resp = await newApiFetch(path, { method: 'POST', headers, body: JSON.stringify(opts.payload), timeoutMs: 60_000 })
    }
  } catch (err) {
    if (err instanceof NewApiError && err.status === 0) {
      // 丢回包：按键找回（§5.3）。404 不证明未受理——返回 null，调用方同键重发。
      const recovered = await recoverNewApiByKey(opts.idempotencyKey).catch(() => null)
      if (recovered) return recovered
    }
    throw err
  }
  const body = (await resp.json().catch(() => ({}))) as { task_id?: string; id?: string; status?: string }
  const taskId = body.task_id || body.id
  if (!taskId) throw new NewApiError(resp.status, 'no_task_id', `new-api 提交响应缺少 task_id: ${JSON.stringify(body).slice(0, 200)}`)
  return { task_id: String(taskId), status: String(body.status || 'queued') }
}

// ---- 轮询 / 结构化状态 / 产物 ------------------------------------------------------

export interface NewApiArtifact {
  key: string
  mime_type?: string
  type?: string
}

export interface NewApiStructuredStatus {
  status?: string
  queue_position?: number | null
  eta_start_seconds?: number | null
  eta_finish_seconds?: number | null
  eta_breakdown?: Record<string, number> | null
  progress?: string | number | null
  worker?: string | null
  sampled_at?: string | null
}

/** GET /v1/tasks/{taskId} → 宿主视图（task_id/platform/status/progress/fail_reason/created_at/finished_at） */
export async function pollNewApiTaskView(taskId: string): Promise<Record<string, any>> {
  const resp = await newApiFetch(`/v1/tasks/${encodeURIComponent(taskId)}`, { timeoutMs: 15_000 })
  return (await resp.json().catch(() => ({}))) as Record<string, any>
}

/** 插件 query 路由投影（§3）：404/失败只是没有增强，返回 null */
export async function fetchNewApiStructuredStatus(taskId: string): Promise<NewApiStructuredStatus | null> {
  try {
    const resp = await newApiFetch(taskQueryPath(taskId), { timeoutMs: 10_000 })
    return (await resp.json().catch(() => null)) as NewApiStructuredStatus | null
  } catch {
    return null
  }
}

/** GET /v1/tasks/{taskId}/artifacts → 产物描述符（content_url 是宿主代理路径，非签名 URL） */
export async function listNewApiArtifacts(taskId: string): Promise<NewApiArtifact[]> {
  const resp = await newApiFetch(`/v1/tasks/${encodeURIComponent(taskId)}/artifacts`, { timeoutMs: 15_000 })
  const body = (await resp.json().catch(() => ({}))) as { artifacts?: NewApiArtifact[] }
  return (body.artifacts || []).slice().sort((a, b) => String(a.key).localeCompare(String(b.key)))
}

/** 宿主代理取产物字节（§4.2：客户端一律经 /artifacts/{key}/content；签名 URL 不出宿主） */
export async function downloadNewApiArtifact(taskId: string, artifactKey: string, timeoutMs = 300_000): Promise<{ bytes: Buffer; contentType: string }> {
  let resp: Response
  try {
    const headers: Record<string, string> = {}
    const key = newApiKey()
    if (key) headers.Authorization = `Bearer ${key}`
    resp = await fetch(
      `${newApiBaseUrl()}/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactKey)}/content`,
      { headers, signal: AbortSignal.timeout(timeoutMs) },
    )
  } catch (err) {
    throw new NewApiError(0, 'network_error', `new-api 产物下载网络错误: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!resp.ok) {
    if (resp.status === 404 || resp.status === 410) {
      // 产物不存在或源文件已清理（§4.2 expired）：对本任务而言是终态
      throw new NewApiError(410, 'output_gone', `new-api 产物不存在或已过期: ${taskId}/${artifactKey}`)
    }
    throw await toError(resp, 'artifact content')
  }
  return {
    bytes: Buffer.from(await resp.arrayBuffer()),
    contentType: resp.headers.get('content-type')?.split(';')[0] || 'application/octet-stream',
  }
}

// ---- 取消 / 按键恢复 -----------------------------------------------------------------

export interface NewApiCancelResult {
  task_id: string
  status: NewApiTaskStatus
  fail_reason?: string
}

/**
 * POST /v1/tasks/{taskId}/cancel（fork 宿主端点，§5.1）。2xx 不是本地终态：宿主在 worker
 * 确认后映射 FAILURE(cancelled)，由轮询收敛；too_late 类拒绝同样保持任务活跃。
 * 404 抛非瞬时（调用方按既有语义本地作废）。
 */
export async function cancelNewApiTask(taskId: string): Promise<NewApiCancelResult> {
  let resp: Response
  try {
    resp = await newApiFetch(`/v1/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST', timeoutMs: 30_000 })
  } catch (err) {
    if (err instanceof NewApiError && err.status === 404) throw err
    throw err
  }
  const body = (await resp.json().catch(() => ({}))) as { task_id?: string; status?: string; fail_reason?: string }
  const raw = String(body.status || '').toUpperCase()
  return {
    task_id: String(body.task_id || taskId),
    status: HOST_STATUS[raw] || 'queued',
    fail_reason: body.fail_reason ? String(body.fail_reason) : undefined,
  }
}

/** GET /v1/tasks?key=（fork 端点，查询条件 = 认证用户 + 键）：丢回包找回原任务；404 → null */
export async function recoverNewApiByKey(key: string): Promise<NewApiSubmitResult | null> {
  let resp: Response
  try {
    resp = await newApiFetch(`/v1/tasks?key=${encodeURIComponent(key)}`, { timeoutMs: 15_000 })
  } catch {
    return null
  }
  const body = (await resp.json().catch(() => ({}))) as { task_id?: string; id?: string; status?: string }
  const taskId = body.task_id || body.id
  if (!taskId) return null
  return { task_id: String(taskId), status: String(body.status || 'queued') }
}

// ---- 归一化：宿主视图 + query 投影 → central 同形任务对象 -------------------------------

export interface NormalizedTask {
  id: string
  status: NewApiTaskStatus
  queue: { position: number; length: number; estimated_start_seconds: number | null } | null
  progress: {
    phase: string
    step?: number
    total_steps?: number
    fraction: number
    elapsed_seconds: number
    remaining_seconds: number | null
  } | null
  estimate: null
  estimated_finish_seconds: number | null
  cancel_requested: boolean
  outputs?: { index: number; url: string; content_type: string; mime_type?: string }[]
  outputs_deleted?: boolean
  error?: { code: string; message: string } | null
}

function fractionOf(value: unknown): number | null {
  if (value == null || value === '') return null
  const n = Number(String(value).replace(/%$/, ''))
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(1, n / 100))
}

/**
 * 宿主任务视图（+ 可选 query 投影 / 产物列表）→ central 客户端同形对象。
 * 追踪器/写回逻辑（remoteSnapshot、mapRemoteStatus、applyJob）无需感知协议差异。
 */
export function normalizeTaskView(
  view: Record<string, any>,
  taskId: string,
  structured?: NewApiStructuredStatus | null,
  artifacts?: NewApiArtifact[] | null,
): NormalizedTask {
  const raw = String(view.status || '').toUpperCase()
  const status = HOST_STATUS[raw] || 'queued'
  const qp = structured?.queue_position
  const etaFinish = structured?.eta_finish_seconds ?? null
  const fraction = fractionOf(structured?.progress ?? view.progress)
  const task: NormalizedTask = {
    id: taskId,
    status,
    // 网关投影没有队列深度（length）：0 = 未知，central 客户端的 QueueInfo 类型要求 number
    queue: qp != null
      ? { position: qp, length: 0, estimated_start_seconds: structured?.eta_start_seconds ?? null }
      : null,
    progress: fraction != null
      ? {
          phase: status,
          fraction,
          elapsed_seconds: 0,
          remaining_seconds: etaFinish,
        }
      : null,
    estimate: null,
    estimated_finish_seconds: etaFinish,
    cancel_requested: false,
  }
  if (status === 'failed' && view.fail_reason) {
    task.error = { code: 'gateway', message: String(view.fail_reason) }
  }
  if (status === 'succeeded' && artifacts) {
    task.outputs = artifacts.map((a, i) => ({
      index: i,
      // 宿主代理路径（与网关同源）；downloadNewApiOutput 按 key 取字节
      url: `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(a.key)}/content`,
      content_type: a.mime_type || a.type || '',
      mime_type: a.mime_type,
    }))
  }
  return task
}

/** 轮询一步：宿主视图 +（非终态时）query 投影 +（成功时）产物列表 → 归一化对象 */
export async function pollNewApiTask(taskId: string): Promise<NormalizedTask> {
  const view = await pollNewApiTaskView(taskId)
  const raw = String(view.status || '').toUpperCase()
  const terminal = raw === 'SUCCESS' || raw === 'FAILURE'
  const structured = terminal ? null : await fetchNewApiStructuredStatus(taskId)
  const artifacts = raw === 'SUCCESS' ? await listNewApiArtifacts(taskId).catch(() => null) : null
  return normalizeTaskView(view, String(view.task_id || taskId), structured, artifacts)
}

/** 批量轮询（逐个 GET——宿主没有批量任务端点；插件 collect 路由是插件自有的）。
 *  瞬时错误中断整批（调用方下一轮重试）；真 404 丢弃该 id（调用方按记录过期处理）。 */
export async function pollNewApiTasks(taskIds: string[]): Promise<Map<string, NormalizedTask>> {
  const out = new Map<string, NormalizedTask>()
  for (const id of taskIds) {
    if (!id) continue
    try {
      const task = await pollNewApiTask(id)
      out.set(task.id, task)
    } catch (err) {
      if (err instanceof NewApiError && err.status === 404) continue
      throw err
    }
  }
  return out
}

// ---- 取消后的本地收尾语义（与 central 追踪器同口径） ------------------------------------

/** cancel 响应里宿主已给出终态时才算 done；否则保持 cancel_pending 等轮询收敛 */
export function cancelIsDone(result: NewApiCancelResult): boolean {
  return result.status === 'cancelled' || result.status === 'failed' || result.status === 'succeeded'
}

// ---- 网关级 stub（§6：客户端没有对应面） -----------------------------------------------

export function newApiCapacityStub(): Record<string, any> {
  return {
    workers: [], total: 0, idle: 0, busy: 0, offline: 0,
    queue: { length: 0, by_client: {} }, estimated_wait_seconds: 0,
  }
}

export function newApiQueueStub(): Record<string, any> {
  return {
    counts: { running: 0, queued: 0 }, running: [], queued: [],
    workers: { total: 0, idle: 0, busy: 0, offline: 0 }, estimated_wait_seconds: 0,
  }
}

export function newApiEstimateStub(kind: 'image' | 'video'): Record<string, any> {
  const seconds = kind === 'video' ? videoEstimateSeconds() : imageEstimateSeconds()
  return {
    run_seconds: seconds, basis: 'gateway-default', samples: 0, queue_wait_seconds: 0,
    ...(kind === 'video' ? { estimated_finish_seconds: null, duration_key: null } : {}),
  }
}

/** 类型占位：AIConfig 在 new-api 路径下只提供 provider/model 身份与 config_id 绑定，
 *  网关地址与凭据一律来自 env（NEWAPI_BASE_URL / NEWAPI_API_KEY），不读 config.baseUrl/apiKey。 */
export type { AIConfig }