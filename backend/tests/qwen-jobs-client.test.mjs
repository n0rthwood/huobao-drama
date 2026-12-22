/**
 * qwen-jobs 客户端的行为测试：参考图 file id 缓存失效、错误分类。
 * 跑在 tsx 子进程里（替换 global fetch，不碰网络也不碰数据库），结果用 JSON 回传。
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const backendRoot = fileURLToPath(new URL('..', import.meta.url))

function runInBackend(body) {
  const script = `
    import * as client from './src/services/adapters/qwen-jobs-client.ts'
    const uploads = []
    globalThis.fetch = async url => {
      uploads.push(String(url))
      return new Response(JSON.stringify({ id: 'file_' + uploads.length }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    }
    const config = { id: 1, provider: 'qwen-jobs', baseUrl: 'http://qwen-jobs.invalid/image', apiKey: 'huobao:secret' }
    const png = 'data:image/png;base64,' + Buffer.from('fake-png-bytes').toString('base64')
    // tsx --eval 走 cjs，不支持顶层 await；失败时必须非 0 退出，否则父进程只拿到空输出
    void (async () => {
      ${body}
    })().catch(err => {
      console.error(err)
      process.exit(1)
    })
  `
  const out = execFileSync('npx', ['tsx', '--eval', script], { cwd: backendRoot, encoding: 'utf8' })
  return JSON.parse(out)
}

test('reference uploads are cached per content and re-uploaded after the id is evicted', () => {
  const result = runInBackend(`
    const first = await client.uploadReferenceImage(config, png)
    const cached = await client.uploadReferenceImage(config, png)
    const uploadsBeforeEvict = uploads.length
    const evicted = client.evictQwenFileIds([first])
    const afterEvict = await client.uploadReferenceImage(config, png)
    process.stdout.write(JSON.stringify({
      first, cached, evicted, afterEvict, uploadsBeforeEvict, uploadsAfterEvict: uploads.length,
    }))
  `)

  // 同一张图第二次命中缓存，不再上传
  assert.equal(result.cached, result.first)
  assert.equal(result.uploadsBeforeEvict, 1)
  // 服务端回收文件后按 file id 清缓存 → 重新上传，拿到新的 id
  assert.equal(result.evicted, 1)
  assert.equal(result.uploadsAfterEvict, 2)
  assert.notEqual(result.afterEvict, result.first)
})

test('evicting an unknown file id keeps the cache intact', () => {
  const result = runInBackend(`
    const first = await client.uploadReferenceImage(config, png)
    const evicted = client.evictQwenFileIds(['file_not_in_cache'])
    const again = await client.uploadReferenceImage(config, png)
    process.stdout.write(JSON.stringify({ first, evicted, again, uploads: uploads.length }))
  `)

  assert.equal(result.evicted, 0)
  assert.equal(result.again, result.first)
  assert.equal(result.uploads, 1)
})

test('queue_full, gateway and network errors are transient; request errors are terminal', () => {
  const result = runInBackend(`
    const { QwenJobsError } = client
    const of = (status, code) => new QwenJobsError(status, code, 'x').transient
    process.stdout.write(JSON.stringify({
      network: of(0, 'network_error'),
      queueFull: of(429, 'queue_full'),
      gateway: of(530, 'http_error'),
      serverError: of(500, 'internal'),
      invalid: of(422, 'invalid_request'),
      conflict: of(409, 'idempotency_conflict'),
      notFound: of(404, 'not_found'),
      gone: of(410, 'output_gone'),
    }))
  `)

  // 队列满 = 服务端还没受理这次请求，原样重发即可，不该让任务失败
  assert.deepEqual(result, {
    network: true, queueFull: true, gateway: true, serverError: true,
    invalid: false, conflict: false, notFound: false, gone: false,
  })
})

test('FLUX configs are detected case-insensitively; qwen models are not', () => {
  const result = runInBackend(`
    const { isFluxJobsConfig } = client
    const cfg = model => ({ provider: 'qwen-jobs', baseUrl: 'http://x', apiKey: '', model })
    process.stdout.write(JSON.stringify({
      dev: isFluxJobsConfig(cfg('flux-dev')),
      schnell: isFluxJobsConfig(cfg('flux-schnell')),
      upper: isFluxJobsConfig(cfg('FLUX-dev')),
      qwen: isFluxJobsConfig(cfg('qwen-image-2.1')),
      multi: isFluxJobsConfig(cfg('qwen-image-2.1, flux-dev')),
      empty: isFluxJobsConfig(cfg('')),
      serviceId: isFluxJobsConfig(cfg('flux1-schnell-nf4')),
      qwenPrefixTrap: isFluxJobsConfig(cfg('qwen-image-2.1,fluxish')),
    }))
  `)
  assert.deepEqual(result, { dev: true, schnell: true, upper: true, qwen: false, multi: true, empty: false, serviceId: true, qwenPrefixTrap: true })
})

test('image job body: qwen keeps image_edit semantics, flux maps refs to reference_to_image', () => {
  const result = runInBackend(`
    const { buildImageJobBody, FLUX_DENOISING_STRENGTH } = client
    const base = { prompt: 'P', size: '1344x768' }
    const out = {
      qwenNoRefs: buildImageJobBody({ ...base, fileIds: [], isKeyframe: false, flux: false }),
      qwenKeyframe: buildImageJobBody({ ...base, fileIds: ['f1', 'f2'], isKeyframe: true, flux: false }),
      qwenEdit: buildImageJobBody({ ...base, fileIds: ['f1', 'f2'], isKeyframe: false, flux: false }),
      fluxNoRefs: buildImageJobBody({ ...base, fileIds: [], isKeyframe: false, flux: true }),
      fluxRef: buildImageJobBody({ ...base, fileIds: ['f1', 'f2'], isKeyframe: false, flux: true }),
      fluxKeyframe: buildImageJobBody({ ...base, fileIds: ['f1'], isKeyframe: true, flux: true }),
      strength: FLUX_DENOISING_STRENGTH,
    }
    process.stdout.write(JSON.stringify(out))
  `)
  // Qwen 路径逐字段回归（与旧内联构造一致）
  assert.deepEqual(result.qwenNoRefs, { mode: 'text_to_image', prompt: 'P', metadata: {}, width: 1344, height: 768 })
  assert.deepEqual(result.qwenKeyframe, {
    mode: 'reference_to_image', prompt: '以 <image1>、<image2> 为参考：P', metadata: {},
    width: 1344, height: 768, reference_images: ['f1', 'f2'],
  })
  assert.deepEqual(result.qwenEdit, {
    mode: 'image_edit', prompt: '以 <image1>、<image2> 为参考：P', metadata: {},
    reference_images: ['f1', 'f2'],
  })
  // FLUX 路径：text_to_image 带画幅；参考图一律 reference_to_image + 0.75，只带第 1 张，无 <imageN>
  assert.deepEqual(result.fluxNoRefs, { mode: 'text_to_image', prompt: 'P', metadata: {}, width: 1344, height: 768 })
  assert.deepEqual(result.fluxRef, {
    mode: 'reference_to_image', prompt: 'P', metadata: {}, width: 1344, height: 768,
    reference_images: ['f1'], denoising_strength: 0.75,
  })
  assert.deepEqual(result.fluxKeyframe, {
    mode: 'reference_to_image', prompt: 'P', metadata: {}, width: 1344, height: 768,
    reference_images: ['f1'], denoising_strength: 0.75,
  })
  assert.equal(result.strength, 0.75)
})

test('poster reference generation fixes initial aspect but edits composite/layers at reference dimensions', () => {
  const result = runInBackend(`
    const base = { prompt: 'Poster', size: '768x1344', fileIds: ['base', 'text'], isKeyframe: false, flux: false }
    process.stdout.write(JSON.stringify(['initial', 'composite', 'layers'].map(posterMode =>
      client.buildImageJobBody({ ...base, posterMode }))))
  `)
  assert.equal(result[0].mode, 'reference_to_image')
  assert.equal(result[0].width, 768)
  assert.equal(result[0].height, 1344)
  for (const request of result.slice(1)) {
    assert.equal(request.mode, 'image_edit')
    assert.equal('width' in request, false)
    assert.equal('height' in request, false)
    assert.deepEqual(request.reference_images, ['base', 'text'])
  }
})

test('image job body: minimax-h3-image carries model + fixed 6 steps and <Picture N> citations', () => {
  const result = runInBackend(`
    const base = { prompt: '以 @参考图1 的形制、@参考图2 的材质画一只灯笼', size: '1344x768', model: 'minimax-h3-image' }
    const out = {
      t2i: client.buildImageJobBody({ ...base, prompt: 'P', fileIds: [], isKeyframe: false, flux: false }),
      keyframe: client.buildImageJobBody({ ...base, fileIds: ['f1', 'f2'], isKeyframe: true, flux: false }),
      edit: client.buildImageJobBody({ ...base, fileIds: ['f1', 'f2'], isKeyframe: false, flux: false }),
      qwenUnchanged: client.buildImageJobBody({ ...base, model: 'qwen-image-2.1', fileIds: ['f1'], isKeyframe: true, flux: false }),
      pictureFromImageTag: client.buildImageJobBody({ ...base, prompt: '<image1> 的形制', fileIds: ['f1'], isKeyframe: false, flux: false }),
    }
    process.stdout.write(JSON.stringify(out))
  `)
  assert.deepEqual(result.t2i, { mode: 'text_to_image', model: 'minimax-h3-image', steps: 6, prompt: 'P', metadata: {}, width: 1344, height: 768 })
  assert.deepEqual(result.keyframe, {
    mode: 'reference_to_image', model: 'minimax-h3-image', steps: 6,
    prompt: '以 <Picture 1> 的形制、<Picture 2> 的材质画一只灯笼', metadata: {},
    width: 1344, height: 768, reference_images: ['f1', 'f2'],
  })
  assert.deepEqual(result.edit, {
    mode: 'image_edit', model: 'minimax-h3-image', steps: 6,
    prompt: '以 <Picture 1> 的形制、<Picture 2> 的材质画一只灯笼', metadata: {},
    reference_images: ['f1', 'f2'],
  })
  // qwen 模型不受影响：不带 model/steps，引用仍是 <imageN>
  assert.equal('model' in result.qwenUnchanged, false)
  assert.equal('steps' in result.qwenUnchanged, false)
  assert.ok(result.qwenUnchanged.prompt.includes('<image1>'))
  // 换厂商重试：旧稿里的 <imageN> 也渲染成 <Picture N>
  assert.equal(result.pictureFromImageTag.prompt, '<Picture 1> 的形制')
})
test('image job body: v100-h3-image sends the selected id verbatim with the same H3 rules (Issue #131)', () => {
  const result = runInBackend(`
    const out = {
      t2i: client.buildImageJobBody({ prompt: 'P', size: '1024x1024', model: 'v100-h3-image', fileIds: [], isKeyframe: false, flux: false }),
      keyframe: client.buildImageJobBody({ prompt: '以 @参考图1 的形制', size: '1344x768', model: 'v100-h3-image', fileIds: ['f1'], isKeyframe: true, flux: false }),
      edit: client.buildImageJobBody({ prompt: '以 @参考图1 的形制', size: '1344x768', model: 'v100-h3-image', fileIds: ['f1'], isKeyframe: false, flux: false }),
      upper: client.buildImageJobBody({ prompt: 'P', size: '1024x1024', model: 'V100-H3-Image', fileIds: [], isKeyframe: false, flux: false }),
      h3Id: [client.h3ImageModelId('v100-h3-image'), client.h3ImageModelId('minimax-h3-image'), client.h3ImageModelId('qwen-image-2.1'), client.h3ImageModelId(null)],
    }
    process.stdout.write(JSON.stringify(out))
  `)
  assert.deepEqual(result.t2i, { mode: 'text_to_image', model: 'v100-h3-image', steps: 6, prompt: 'P', metadata: {}, width: 1024, height: 1024 })
  assert.deepEqual(result.keyframe, {
    mode: 'reference_to_image', model: 'v100-h3-image', steps: 6,
    prompt: '以 <Picture 1> 的形制', metadata: {},
    width: 1344, height: 768, reference_images: ['f1'],
  })
  assert.deepEqual(result.edit, {
    mode: 'image_edit', model: 'v100-h3-image', steps: 6,
    prompt: '以 <Picture 1> 的形制', metadata: {},
    reference_images: ['f1'],
  })
  assert.equal(result.upper.model, 'v100-h3-image')
  assert.deepEqual(result.h3Id, ['v100-h3-image', 'minimax-h3-image', null, null])
})

test('image job body: qwen-image-2.1-omni-uncensored carries the normalized model id and fixed 8 steps (Issue #132)', () => {
  const result = runInBackend(`
    const out = {
      t2i: client.buildImageJobBody({ prompt: 'P', size: '1024x1024', model: 'qwen-image-2.1-omni-uncensored', fileIds: [], isKeyframe: false, flux: false }),
      keyframe: client.buildImageJobBody({ prompt: '以 @参考图1 的形制', size: '768x1344', model: 'qwen-image-2.1-omni-uncensored', fileIds: ['f1'], isKeyframe: true, flux: false }),
      edit: client.buildImageJobBody({ prompt: '以 @参考图1 的形制', size: '1024x1024', model: 'qwen-image-2.1-omni-uncensored', fileIds: ['f1'], isKeyframe: false, flux: false }),
      upper: client.buildImageJobBody({ prompt: 'P', size: '1024x1024', model: ' Qwen-Image-2.1-Omni-Uncensored ', fileIds: [], isKeyframe: false, flux: false }),
      plainQwen: client.buildImageJobBody({ prompt: 'P', size: '1024x1024', model: 'qwen-image-2.1', fileIds: [], isKeyframe: false, flux: false }),
      unknown: client.buildImageJobBody({ prompt: 'P', size: '1024x1024', model: 'some-typo-model', fileIds: [], isKeyframe: false, flux: false }),
      noModel: client.buildImageJobBody({ prompt: 'P', size: '1024x1024', fileIds: [], isKeyframe: false, flux: false }),
      table: client.QWEN_QUEUE_MODELS,
    }
    process.stdout.write(JSON.stringify(out))
  `)
  assert.deepEqual(result.t2i, { mode: 'text_to_image', model: 'qwen-image-2.1-omni-uncensored', steps: 8, prompt: 'P', metadata: {}, width: 1024, height: 1024 })
  assert.deepEqual(result.keyframe, {
    mode: 'reference_to_image', model: 'qwen-image-2.1-omni-uncensored', steps: 8,
    prompt: '以 <image1> 的形制', metadata: {},
    width: 768, height: 1344, reference_images: ['f1'],
  })
  assert.deepEqual(result.edit, {
    mode: 'image_edit', model: 'qwen-image-2.1-omni-uncensored', steps: 8,
    prompt: '以 <image1> 的形制', metadata: {},
    reference_images: ['f1'],
  })
  // 大小写与首尾空白归一为小写规范 id
  assert.equal(result.upper.model, 'qwen-image-2.1-omni-uncensored')
  assert.equal(result.upper.steps, 8)
  // 缺省路由语义不变：qwen-image-2.1、未知模型名与未配置都不带 model/steps
  for (const key of ['plainQwen', 'unknown', 'noModel']) {
    assert.equal('model' in result[key], false, key)
    assert.equal('steps' in result[key], false, key)
  }
  assert.deepEqual(result.table, { 'qwen-image-2.1-omni-uncensored': { steps: 8, max_pixels: 1024 * 1024 } })
})

test('image job body: uncensored model caps oversized sizes to its 1024² worker limit, other models untouched (Issue #132)', () => {
  const result = runInBackend(`
    const out = {
      charT2i: client.buildImageJobBody({ prompt: 'P', size: '1920x1080', model: 'qwen-image-2.1-omni-uncensored', fileIds: [], isKeyframe: false, flux: false }),
      sceneKeyframe: client.buildImageJobBody({ prompt: 'P', size: '1080x1920', model: 'qwen-image-2.1-omni-uncensored', fileIds: ['f1'], isKeyframe: true, flux: false }),
      propSquare: client.buildImageJobBody({ prompt: 'P', size: '1024x1024', model: 'qwen-image-2.1-omni-uncensored', fileIds: [], isKeyframe: false, flux: false }),
      plainChar: client.buildImageJobBody({ prompt: 'P', size: '1920x1080', model: 'qwen-image-2.1', fileIds: [], isKeyframe: false, flux: false }),
      h3Char: client.buildImageJobBody({ prompt: 'P', size: '1920x1080', model: 'minimax-h3-image', fileIds: [], isKeyframe: false, flux: false }),
    }
    process.stdout.write(JSON.stringify(out))
  `)
  const LIMIT = 1024 * 1024
  // 角色定妆照 1920×1088 → 1344×768（1.03MP、32 对齐、带上限内的 model+steps）
  assert.deepEqual([result.charT2i.width, result.charT2i.height], [1344, 768])
  assert.ok(result.charT2i.width * result.charT2i.height <= LIMIT)
  assert.equal(result.charT2i.model, 'qwen-image-2.1-omni-uncensored')
  assert.equal(result.charT2i.steps, 8)
  // 场景 9:16 1088×1920 → 768×1344；画幅偏差 1.59% < 2%（#94 aspect_locked 完成校验）
  assert.deepEqual([result.sceneKeyframe.width, result.sceneKeyframe.height], [768, 1344])
  assert.ok(result.sceneKeyframe.width * result.sceneKeyframe.height <= LIMIT)
  const ratio = result.sceneKeyframe.width / result.sceneKeyframe.height
  assert.ok(Math.abs(ratio - 9 / 16) / (9 / 16) < 0.02)
  // 已在上限内：1024×1024 不变
  assert.deepEqual([result.propSquare.width, result.propSquare.height], [1024, 1024])
  // 表外模型不受上限影响：qwen-image-2.1 与 H3 保持 pickQwenSize 原结果（1920×1088）
  assert.deepEqual([result.plainChar.width, result.plainChar.height], [1920, 1088])
  assert.deepEqual([result.h3Char.width, result.h3Char.height], [1920, 1088])
  assert.equal(result.h3Char.model, 'minimax-h3-image')
  assert.equal(result.h3Char.steps, 6)
  assert.equal('model' in result.plainChar, false)
})
