// memory-worker 专用：把继承的全局工具全部从 schema 里隐藏。
//
// 为什么不用 qq-tool-restrict 的 deny 名单：
//   qq-tool-restrict 是给 QQ 会话用的“黑名单 + 执行期白名单”，它保留 QQ MCP 工具；
//   memory-worker 只需要输出 JSON，任何工具都是噪音。DSH 的 tools.restrict()
//   支持 allow 掩码，`allow: []` 是显式“一个都不允许”，比维护 118 个工具名稳定。
//
// 注意：restrict 只作用于 agent 继承的全局工具；preset 自己注册的 scoped 工具
// 仍然可见。memory-worker 的 persona/qq-tool-restrict 都不注册工具，所以结果应为 0。
export const name = 'memory-worker-tool-restrict'

export const inject = ['tools']

export function apply(ctx) {
  // 允许空数组：DSH 只拒绝 `{}`（allow/deny 都未定义），显式 `allow: []` 合法。
  ctx.tools.restrict({ allow: [] })
}
