/**
 * new-api 网关客户端的行为测试（playbook §3/§5.2/§5.3/§7，slice 4）：
 * 提交（Idempotency-Key + multipart 文件部件 + Bearer）、丢回包按键找回、瞬时分类、
 * 轮询归一化（query 路由 ETA/队列）、产物经宿主代理下载、取消非终态语义、
 * backend 分发（台账记录优先 / flag 默认）、首尾帧部件、句柄丢失。
 * 跑在 tsx 子进程里（替换 global fetch，不碰网络也不碰数据库），结果用 JSON 回传。
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const backendRoot = fileURLToPath(new URL('..', import.meta.url))

const PNG_B64 = Buffer.from('fake-png-bytes').toString('base64')
const DATA_URL = `data:image/png;base64,${PNG_B64}`

function runInBackend(body, env = {}) {
  const script = `
    import * as qwen from './src/services/adapters/qwen-jobs-client.ts'
    import * as h3 from './src/services/adapters/h3-jobs-client.ts'
    import * as newapi from './src/services/adapters/newapi-client.ts'
    const calls = []
    let route = () => new Response('{}', { status: 200 })
    globalThis.fetch = async (url, init) => {
      const entry = { url: String(url), method: (init && init.method) || 'GET',
                      headers: (init && init.headers) || {}, body: init && init.body }
      calls.push(entry)
      return route(entry)
    }
    const config = { id: 1, provider: 'qwen-jobs', baseUrl: 'http://central.invalid', apiKey: 'huobao:secret' }
    const png = '${DATA_URL}'
    const describeErr = (err) => ({
      name: err && err.name, status: err && err.status, code: err && err.code,
      transient: !!(err && err.transient), message: String((err && err.message) || err).slice(0, 200),
    })
    void (async () => {
      const out = {}
      try {
        ${body}
      } catch (err) {
        out.fatal = describeErr(err)
      }
      out.calls = calls.map(c => ({ url: c.url, method: c.method,
        'idempotency-key': c.headers['Idempotency-Key'] || c.headers['idempotency-key'] || null,
        authorization: c.headers.Authorization || c.headers.authorization || null,
        body_kind: c.body instanceof FormData ? 'multipart' : (typeof c.body === 'string' ? 'json' : 'other'),
        payload: c.body instanceof FormData
          ? JSON.parse(c.body.get('payload'))
          : (typeof c.body === 'string' ? JSON.parse(c.body) : null),
        files: c.body instanceof FormData
          ? [...c.body.entries()].filter(([, v]) => v instanceof Blob).map(([k, v]) => ({ field: k, name: v.name, type: v.type }))
          : [] }))
      process.stdout.write(JSON.stringify(out))
    })().catch(err => {
      console.error(err)
      process.exit(1)
    })
  `
  const out = execFileSync('npx', ['tsx', '--eval', script], {
    cwd: backendRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      NEWAPI_GATEWAY: '1',
      NEWAPI_BASE_URL: 'http://gateway.invalid',
      NEWAPI_API_KEY: 'sk-test',
      ...env,
    },
  })
  return JSON.parse(out)
}

// ---- 提交 ---------------------------------------------------------------------

test('new-api submit: Idempotency-Key + Bearer + multipart reference parts', () => {
  const result = runInBackend(`
    route = () => new Response(JSON.stringify({ task_id: 't-42', status: 'QUEUED' }), { status: 200 })
    const handle = await qwen.uploadReferenceImage(config, png, { backend: 'newapi' })
    out.job = await qwen.createQwenJob(config, {
      mode: 'image_edit', prompt: 'make it golden', reference_images: [handle],
    }, 'huobao-sys_task-1-key', { backend: 'newapi' })
  `)
  assert.equal(result.fatal, undefined)
  assert.deepEqual(result.job, {
    id: 't-42', status: 'queued', mode: 'image_edit',
    queue: null, progress: null, estimate: null,
    estimated_finish_seconds: null, cancel_requested: false,
  })
  const call = result.calls.find(c => c.method === 'POST')
  assert.equal(call.url, 'http://gateway.invalid/v1/tasks/joysort-qwen-image')
  assert.equal(call['idempotency-key'], 'huobao-sys_task-1-key')
  assert.equal(call.authorization, 'Bearer sk-test')
  assert.equal(call.body_kind, 'multipart', 'submit with references must be multipart')
  assert.equal(call.payload.prompt, 'make it golden')
  assert.equal(call.payload.mode, 'image_edit')
  assert.equal(call.files.length, 1)
  assert.equal(call.files[0].field, 'reference_image')
})

test('new-api submit without references is plain JSON', () => {
  const result = runInBackend(`
    route = () => new Response(JSON.stringify({ task_id: 't-9', status: 'queued' }), { status: 200 })
    out.job = await qwen.createQwenJob(config, { mode: 'text_to_image', prompt: 'hi' }, 'k-json', { backend: 'newapi' })
  `)
  assert.equal(result.fatal, undefined)
  const call = result.calls.find(c => c.method === 'POST')
  assert.equal(call.body_kind, 'json')
  assert.equal(call.payload.prompt, 'hi')
  assert.equal(call.payload.mode, 'text_to_image')
  assert.equal(call.files.length, 0)
})

test('h3 submit carries first/last frame parts and mid_frame time', () => {
  const result = runInBackend(`
    route = () => new Response(JSON.stringify({ task_id: 'v-7', status: 'queued' }), { status: 200 })
    const first = await h3.uploadH3File(config, png, { backend: 'newapi' })
    const last = await h3.uploadH3File(config, png, { backend: 'newapi' })
    const mid = await h3.uploadH3File(config, png, { backend: 'newapi' })
    out.job = await h3.createH3Job(config, {
      mode: 'firstlast', model: 'minimax-h3-int8', prompt: 'p', width: 960, height: 544,
      duration_seconds: 5, first_frame: first, last_frame: last,
      mid_frame: { file: mid, time_seconds: 2.5 },
    }, 'v-key', { backend: 'newapi' })
  `)
  assert.equal(result.fatal, undefined)
  assert.equal(result.job.id, 'v-7')
  const call = result.calls.find(c => c.method === 'POST')
  assert.equal(call.url, 'http://gateway.invalid/v1/tasks/joysort-h3-video')
  assert.equal(call['idempotency-key'], 'v-key')
  assert.equal(call.payload.mode, 'firstlast')
  assert.equal(call.payload.model, 'minimax-h3-int8')
  assert.equal(call.payload.mid_frame_time, 2.5)
  const fields = call.files.map(f => f.field)
  assert.ok(fields.includes('first_frame') && fields.includes('last_frame') && fields.includes('mid_frame'))
  // 帧部件不混进 payload（first_frame/last_frame 是文件，不是字符串）
  assert.equal(call.payload.first_frame, undefined)
  assert.equal(call.payload.last_frame, undefined)
})

// ---- 丢回包：按键找回（§5.3） ----------------------------------------------------

test('lost submit response recovers the task by key', () => {
  const result = runInBackend(`
    let postCount = 0
    route = (entry) => {
      if (entry.method === 'POST') {
        postCount++
        throw new TypeError('fetch failed: connection reset')
      }
      // GET /v1/tasks?key=…
      return new Response(JSON.stringify({ task_id: 't-recovered', status: 'IN_PROGRESS' }), { status: 200 })
    }
    out.job = await qwen.createQwenJob(config, { mode: 'text_to_image', prompt: 'p' }, 'lost-key', { backend: 'newapi' })
    out.postCount = postCount
  `)
  assert.equal(result.fatal, undefined)
  assert.equal(result.job.id, 't-recovered')
  assert.equal(result.job.status, 'running')
  assert.equal(result.postCount, 1)
  const keyCall = result.calls.find(c => c.url.includes('/v1/tasks?key='))
  assert.ok(keyCall, 'must attempt key-based recovery')
  assert.ok(keyCall.url.includes(encodeURIComponent('lost-key')))
})

test('lost response with unknown key stays transient (same-key replay is safe)', () => {
  const result = runInBackend(`
    route = (entry) => {
      if (entry.method === 'POST') throw new TypeError('fetch failed')
      return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 })
    }
    try {
      await qwen.createQwenJob(config, { mode: 'text_to_image', prompt: 'p' }, 'unknown-key', { backend: 'newapi' })
      out.threw = false
    } catch (err) {
      out.threw = true
      out.err = describeErr(err)
    }
  `)
  assert.equal(result.threw, true)
  assert.equal(result.err.name, 'QwenJobsError')
  assert.equal(result.err.transient, true, '404 on the key query proves nothing — stay transient')
})

// ---- 瞬时分类（§5.3/§6） ----------------------------------------------------------

test('gateway 409/429/503 are transient; 400 is fatal', () => {
  for (const [status, transient] of [[409, true], [429, true], [503, true], [400, false]]) {
    const result = runInBackend(`
      route = () => new Response(JSON.stringify({ error: { code: 'x', message: 'nope' } }), { status: ${status} })
      try {
        await qwen.createQwenJob(config, { mode: 'text_to_image', prompt: 'p' }, 'k${status}', { backend: 'newapi' })
        out.threw = false
      } catch (err) {
        out.threw = true
        out.err = describeErr(err)
      }
    `)
    assert.equal(result.threw, true, `status ${status} must throw`)
    assert.equal(result.err.transient, transient, `status ${status} transient`)
    assert.equal(result.err.name, 'QwenJobsError')
  }
})

// ---- 轮询归一化 ---------------------------------------------------------------------

test('poll normalizes host status + query-route ETA/queue projection', () => {
  const result = runInBackend(`
    route = (entry) => {
      if (entry.url.includes('/v1/tasks/query/')) {
        return new Response(JSON.stringify({
          status: 'IN_PROGRESS', queue_position: 2, eta_start_seconds: null,
          eta_finish_seconds: 45, progress: '40', worker: 'w24-0',
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        task_id: 't-1', platform: 'joyworker', status: 'IN_PROGRESS', progress: '40',
        fail_reason: '', created_at: 1000, finished_at: 0,
      }), { status: 200 })
    }
    out.jobs = await qwen.listQwenJobs(config, ['t-1'], { backend: 'newapi' })
  `)
  assert.equal(result.fatal, undefined)
  const job = result.jobs[0]
  assert.equal(job.id, 't-1')
  assert.equal(job.status, 'running')
  assert.equal(job.queue.position, 2)
  assert.equal(job.estimated_finish_seconds, 45)
  assert.equal(job.progress.fraction, 0.4)
})

test('poll failure carries the gateway fail reason; 404 drops the id', () => {
  const result = runInBackend(`
    route = (entry) => {
      if (entry.url.endsWith('/v1/tasks/gone')) {
        return new Response(JSON.stringify({ error: { message: 'Task not found' } }), { status: 404 })
      }
      return new Response(JSON.stringify({
        task_id: 't-fail', status: 'FAILURE', fail_reason: 'worker rejected: disk_full',
      }), { status: 200 })
    }
    out.jobs = await qwen.listQwenJobs(config, ['t-fail', 'gone'], { backend: 'newapi' })
  `)
  assert.equal(result.fatal, undefined)
  assert.equal(result.jobs.length, 1)
  assert.equal(result.jobs[0].status, 'failed')
  assert.equal(result.jobs[0].error.message, 'worker rejected: disk_full')
})

// ---- 产物：宿主代理下载（§4.2） -------------------------------------------------------

test('download goes through the host artifact proxy; missing artifact is 410', () => {
  const result = runInBackend(`
    route = (entry) => {
      if (entry.url.endsWith('/artifacts')) {
        return new Response(JSON.stringify({
          task_id: 't-1',
          artifacts: [{ key: 'out.png', type: 'image', mime_type: 'image/png' }],
        }), { status: 200 })
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } })
    }
    const dl = await qwen.downloadQwenOutput(config, 't-1', 0, { backend: 'newapi' })
    out.dl = { contentType: dl.contentType, byteLength: dl.bytes.length }
  `)
  assert.equal(result.fatal, undefined)
  assert.equal(result.dl.contentType, 'image/png')
  assert.equal(result.dl.byteLength, 3)
  const contentCall = result.calls.find(c => c.url.includes('/content'))
  assert.ok(contentCall)
  assert.equal(contentCall.url, 'http://gateway.invalid/v1/tasks/t-1/artifacts/out.png/content')
  assert.equal(contentCall.authorization, 'Bearer sk-test')

  const gone = runInBackend(`
    route = (entry) => {
      if (entry.url.includes('/artifacts') && !entry.url.includes('/content')) {
        return new Response(JSON.stringify({ task_id: 't-1', artifacts: [{ key: 'out.png' }] }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 404 })
    }
    try {
      await qwen.downloadQwenOutput(config, 't-1', 0, { backend: 'newapi' })
      out.threw = false
    } catch (err) {
      out.threw = true
      out.err = describeErr(err)
    }
  `)
  assert.equal(gone.threw, true)
  assert.equal(gone.err.status, 410, 'missing/expired artifact surfaces as 410 (tracker fail path)')
  assert.equal(gone.err.transient, false)
})

// ---- 取消（§5.1） ----------------------------------------------------------------------

test('cancel 2xx is not terminal; 404 is a non-transient rejection', () => {
  const result = runInBackend(`
    route = () => new Response(JSON.stringify({ task_id: 't-1', status: 'IN_PROGRESS' }), { status: 200 })
    out.job = await qwen.cancelQwenJob(config, 't-1', { backend: 'newapi' })
  `)
  assert.equal(result.fatal, undefined)
  assert.equal(result.job.status, 'running')
  assert.equal(result.job.cancel_requested, true, 'gateway accepted the cancel: tracker waits for convergence')

  const gone = runInBackend(`
    route = () => new Response(JSON.stringify({ error: { message: 'Task not found' } }), { status: 404 })
    try {
      await qwen.cancelQwenJob(config, 't-1', { backend: 'newapi' })
      out.threw = false
    } catch (err) {
      out.threw = true
      out.err = describeErr(err)
    }
  `)
  assert.equal(gone.threw, true)
  assert.equal(gone.err.status, 404)
  assert.equal(gone.err.transient, false)
})

// ---- backend 分发（台账优先 / flag 默认，§5.2/§10.3） ------------------------------------

test('explicit central backend keeps the legacy protocol; flag decides the default', () => {
  // 显式 central：走 /v1/jobs（即使 NEWAPI_GATEWAY=1）
  const legacy = runInBackend(`
    route = () => new Response(JSON.stringify({ id: 'job-1', status: 'queued' }), { status: 202 })
    out.job = await qwen.createQwenJob(config, { mode: 'text_to_image', prompt: 'p' }, 'k', { backend: 'central' })
  `)
  assert.equal(legacy.fatal, undefined)
  assert.equal(legacy.calls.find(c => c.method === 'POST').url, 'http://central.invalid/v1/jobs')

  // flag 关 + 无显式 backend：默认 central
  const off = runInBackend(`
    route = () => new Response(JSON.stringify({ id: 'job-2', status: 'queued' }), { status: 202 })
    out.job = await qwen.createQwenJob(config, { mode: 'text_to_image', prompt: 'p' }, 'k')
  `, { NEWAPI_GATEWAY: '0' })
  assert.equal(off.fatal, undefined)
  assert.equal(off.calls.find(c => c.method === 'POST').url, 'http://central.invalid/v1/jobs')

  // flag 开 + 无显式 backend：默认网关
  const on = runInBackend(`
    route = () => new Response(JSON.stringify({ task_id: 't-3', status: 'queued' }), { status: 200 })
    out.job = await qwen.createQwenJob(config, { mode: 'text_to_image', prompt: 'p' }, 'k')
  `)
  assert.equal(on.fatal, undefined)
  assert.equal(on.calls.find(c => c.method === 'POST').url, 'http://gateway.invalid/v1/tasks/joysort-qwen-image')
})

test('ledger helpers: recorded backend wins; unrecorded follows the fallback', () => {
  const result = runInBackend(`
    out.recorded = newapi.resolveBackend({ backend: 'newapi' }, 'central')
    out.recordedCentral = newapi.resolveBackend({ backend: 'central' }, 'newapi')
    out.unrecorded = newapi.resolveBackend({}, 'central')
    out.nullState = newapi.resolveBackend(null, 'newapi')
    out.submitBackend = newapi.submitBackend()
  `)
  assert.equal(result.fatal, undefined)
  assert.equal(result.recorded, 'newapi')
  assert.equal(result.recordedCentral, 'central')
  assert.equal(result.unrecorded, 'central')
  assert.equal(result.nullState, 'newapi')
  assert.equal(result.submitBackend, 'newapi', 'flag on → fresh submits go to the gateway')
})

// ---- 句柄丢失（重启恢复 → 完整提交路径） ---------------------------------------------------

test('unknown reference handle raises NewApiRefLostError (restart recovery)', () => {
  const result = runInBackend(`
    try {
      await qwen.createQwenJob(config, {
        mode: 'image_edit', prompt: 'p', reference_images: ['newapi:deadbeef00000000:deadbeef'],
      }, 'k', { backend: 'newapi' })
      out.threw = false
    } catch (err) {
      out.threw = true
      out.err = describeErr(err)
    }
  `)
  assert.equal(result.threw, true)
  assert.equal(result.err.name, 'NewApiRefLostError')
  assert.equal(result.calls.length, 0, 'must not hit the network with an unresolvable handle')
})

// ---- 网关级 stub（§6） ---------------------------------------------------------------------

// ---- 插件键按模型分发（issue #134） ------------------------------------------------

test('image/video plugin keys dispatch by model family, not image/video', () => {
  const result = runInBackend(`
    out.h3 = newapi.imagePluginKeyFor('minimax-h3-image')
    out.v100h3 = newapi.imagePluginKeyFor('v100-h3-image')
    out.qwen = newapi.imagePluginKeyFor('qwen-image-2.1')
    out.qwenOmni = newapi.imagePluginKeyFor('qwen-image-2.1-omni-uncensored')
    out.svg = newapi.imagePluginKeyFor('unlimited-svg')
    out.undef = newapi.imagePluginKeyFor(undefined)
    out.video = newapi.videoPluginKeyFor('minimax-h3-int8')
    out.imageDefault = newapi.imagePluginKey()
    out.videoDefault = newapi.videoPluginKey()
    route = () => new Response(JSON.stringify({ task_id: 't-1', status: 'QUEUED' }), { status: 200 })
    await qwen.createQwenJob(config, { mode: 'text_to_image', model: 'minimax-h3-image', prompt: 'p', width: 1024, height: 1024 }, 'k-h3', { backend: 'newapi' })
    await qwen.createQwenJob(config, { mode: 'text_to_image', model: 'qwen-image-2.1', prompt: 'p', width: 1024, height: 1024 }, 'k-q', { backend: 'newapi' })
  `)
  assert.equal(result.fatal, undefined)
  assert.equal(result.h3, 'joysort-h3-image')
  assert.equal(result.v100h3, 'joysort-h3-image')
  assert.equal(result.qwen, 'joysort-qwen-image')
  assert.equal(result.qwenOmni, 'joysort-qwen-image')
  assert.equal(result.svg, 'joysort-svg')
  assert.equal(result.undef, 'joysort-qwen-image')
  assert.equal(result.video, 'joysort-h3-video')
  assert.equal(result.imageDefault, 'joysort-qwen-image')
  assert.equal(result.videoDefault, 'joysort-h3-video')
  assert.equal(result.calls[0].url, 'http://gateway.invalid/v1/tasks/joysort-h3-image')
  assert.equal(result.calls[1].url, 'http://gateway.invalid/v1/tasks/joysort-qwen-image')
})

test('new-api submit injects config.model when the body omits it (issue #136)', () => {
  const result = runInBackend(`
    const cfg2 = { ...config, model: 'v100-qwen-image-2.1' }
    route = () => new Response(JSON.stringify({ task_id: 't-model', status: 'QUEUED' }), { status: 200 })
    await qwen.createQwenJob(cfg2, { mode: 'text_to_image', prompt: 'p', width: 1024, height: 1024 }, 'k-model', { backend: 'newapi' })
    route = () => new Response(JSON.stringify({ task_id: 't-model2', status: 'QUEUED' }), { status: 200 })
    await qwen.createQwenJob(cfg2, { mode: 'text_to_image', model: 'minimax-h3-image', prompt: 'p', width: 1024, height: 1024 }, 'k-model2', { backend: 'newapi' })
  `)
  assert.equal(result.fatal, undefined)
  assert.equal(result.calls[0].url, 'http://gateway.invalid/v1/tasks/joysort-qwen-image')
  assert.equal(result.calls[0].payload.model, 'v100-qwen-image-2.1')
  // Explicit body model wins over the config default (and dispatches to h3).
  assert.equal(result.calls[1].url, 'http://gateway.invalid/v1/tasks/joysort-h3-image')
  assert.equal(result.calls[1].payload.model, 'minimax-h3-image')
})

test('gateway estimate/capacity/queue stubs keep callers working', () => {
  const result = runInBackend(`
    out.est = await qwen.getQwenEstimate(config, { mode: 'text_to_image', references: 0 }, { backend: 'newapi' })
    out.cap = await qwen.getQwenCapacity(config, { backend: 'newapi' })
    out.queue = await h3.getH3Queue(config, { backend: 'newapi' })
    out.ves = await h3.getH3Estimate(config, { mode: 't2v', durationSeconds: 5, width: 960, height: 544, references: 0 }, { backend: 'newapi' })
    // new-api 路径没有 h3-central 契约可核对：直接通过
    await h3.assertH3Contract(config, { backend: 'newapi' })
    out.contractOk = true
  `)
  assert.equal(result.fatal, undefined)
  assert.equal(result.est.basis, 'gateway-default')
  assert.equal(result.cap.total, 0)
  assert.equal(result.queue.counts.queued, 0)
  assert.equal(result.ves.basis, 'gateway-default')
  assert.equal(result.contractOk, true)
})