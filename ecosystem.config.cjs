/**
 * pm2 生产进程：前端走 release 产物（scripts/release.sh 生成到 ~/huobao-releases/current），
 * 由后端同源托管 UI + API，只有一个应用、一个端口（5679）。
 *
 * 启动/重启/查状态一律走 scripts/pm2.sh（env -i 清环境），否则 omp web 的 PORT/OMP_* 会泄漏进来。
 * 前端热加载开发（nuxt dev，:3013）不再是常驻服务：需要时在 frontend 里手工 `npm run dev`。
 * 密钥不放这里：AI 配置在 SQLite，本机私有配置见 ~/.config/huobao-drama-local/。
 */
module.exports = {
  apps: [
    {
      name: 'huobao-backend',
      cwd: './backend',
      script: 'npm',
      args: 'start',
      autorestart: true,
      env: {
        NODE_ENV: 'production',
        PORT: '5679',
        FRONTEND_DIST: `${process.env.HOME}/huobao-releases/current`,
        // ---- new-api 统一网关（playbook gateway-newapi-cliproxy-20261226 §3/§7，slice 4）----
        // 默认关（不设 = central 路径不变）。切流时取消注释并填网关地址/密钥（密钥也可放
        // ~/.config/huobao-drama-local/ 同目录的 env 文件，绝不入库）；回滚 = 改回 '0' 重启。
        // 已落盘 backend 的任务（sys_task.remote_state.backend）永远按记录的 backend 恢复，
        // 切回 central 后在途网关任务仍可查询/取消/取件（§10.3 双后端读保留）。
        // NEWAPI_GATEWAY: '1',
        // NEWAPI_BASE_URL: 'http://172.30.3.164:8400',
        // NEWAPI_API_KEY: '<gateway key, from .env-like secret store>',
        // 插件键与结构化状态路由须与网关部署/插件 manifest 一致（默认按模型分发到
        // joysort-*-image / joysort-h3-video，/v1/tasks/query/{task_id}）：
        // NEWAPI_IMAGE_PLUGIN: '<global override; unset = 按模型分发>',
        // NEWAPI_QWEN_IMAGE_PLUGIN: 'joysort-qwen-image',
        // NEWAPI_H3_IMAGE_PLUGIN: 'joysort-h3-image',
        // NEWAPI_SVG_PLUGIN: 'joysort-svg',
        // NEWAPI_VIDEO_PLUGIN: 'joysort-h3-video',
        // NEWAPI_QUERY_PATH: '/v1/tasks/query/{task_id}',
      },
    },
  ],
}
