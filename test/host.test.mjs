/**
 * 宿主契约测试：用真实的 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery`
 * 跑一遍 `apply()`。
 *
 * 其余测试都只碰纯逻辑，所以「宿主换了 API」这类问题只能在真实运行时上暴露。
 * 这里不启动完整 dsh，而是把宿主包借过来：
 *
 *   - 本包 `node_modules` 里有（装了 devDependency）就用那份；
 *   - 否则顺着 `dsh` 可执行文件找宿主自带的 `node_modules`；
 *   - 再退到 /opt/homebrew 的全局安装。
 *
 * 一个都找不到时整组用例跳过并打印原因——本地开发常见，但不该伪装成通过。
 *
 * 关键细节：宿主的插件行是 Loader 按包解析加载的，插件里写的是裸包名。本包自己
 * 没有 node_modules，所以这里把插件**复制**到临时目录、把宿主包**软链**进它的
 * `node_modules`——Node 会按真实路径解析软链，被链过去的 `dsh-tools` 于是仍能用
 * 宿主自己那份依赖。
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** 候选的宿主运行时根目录（`@deepseek-ai/*` 的上一层）。 */
function hostCandidates() {
  const roots = [path.join(root, 'node_modules')]
  try {
    const bin = execFileSync('which', ['dsh'], { encoding: 'utf-8' }).trim()
    if (bin !== '') {
      const real = execFileSync('readlink', ['-f', bin], { encoding: 'utf-8' }).trim()
      // /…/@deepseek-ai/dsh/lib/bin.js → /…/@deepseek-ai/dsh/node_modules
      roots.push(path.join(path.dirname(real), '..', 'node_modules'))
    }
  } catch {
    /* 没有 dsh 可执行文件 */
  }
  roots.push('/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules')
  return roots
}

/** 插件真正 import 的宿主包。 */
const HOST_PACKAGES = ['dsh-tools', 'schemastery']

/** 找到同时具备这些宿主包的根目录，找不到返回 undefined。 */
function findHost() {
  for (const candidate of hostCandidates()) {
    const complete = HOST_PACKAGES
      .every((name) => existsSync(path.join(candidate, '@deepseek-ai', name, 'package.json')))
    if (complete) return candidate
  }
  return undefined
}

const hostRoot = findHost()
const skip = hostRoot === undefined
  ? '找不到 dsh 宿主依赖（装一个 dsh，或把本机 dsh 的 node_modules 指给本包）'
  : false

/** 复制本包到临时目录，并把宿主包软链进去，返回可 import 的入口。 */
async function stagePlugin() {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-mem-host-'))
  for (const entry of await readdir(root)) {
    if (entry === 'node_modules' || entry === '.git' || entry === 'test') continue
    await cp(path.join(root, entry), path.join(dir, entry), { recursive: true })
  }
  const scope = path.join(dir, 'node_modules', '@deepseek-ai')
  await mkdir(scope, { recursive: true })
  for (const name of HOST_PACKAGES) {
    await symlink(path.join(hostRoot, '@deepseek-ai', name), path.join(scope, name), 'dir')
  }
  return { dir, entry: pathToFileURL(path.join(dir, 'index.js')).href }
}

/**
 * 一个够用的假 ctx：记录注册结果，不实现任何调度。
 * @param orderTable - 假宿主的章节排序表。
 */
function fakeContext(orderTable) {
  const sections = []
  const registeredTools = []
  const provided = []
  const effects = []
  const injected = []
  return {
    sections,
    registeredTools,
    provided,
    effects,
    injected,
    provide(name, value) {
      provided.push({ name, value })
      return () => {}
    },
    effect(body, label) {
      effects.push(label)
      return () => {}
    },
    inject(deps, callback) {
      injected.push({ deps, callback })
      return () => {}
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition)
        return () => {}
      },
      getSectionOrder(name) {
        return orderTable[name]
      },
    },
    // 真实 ctx 上 `tools` 是注册表服务，不是数组；记录另存一份，避免同名混淆。
    tools: {
      register(definition) {
        registeredTools.push(definition)
        return () => {}
      },
    },
  }
}

test('apply() 在真实宿主包上完成注册', { skip }, async () => {
  const { dir, entry } = await stagePlugin()
  let dataDir
  try {
    const plugin = await import(entry)
    dataDir = await mkdtemp(path.join(tmpdir(), 'dsh-mem-store-'))
    const ctx = fakeContext({ TOOL_SESSION_QUERY: 2300 })
    const service = plugin.apply(ctx, { dataDir })

    // 服务：既能 ctx.get('memory')，也能被其他插件复用。
    assert.deepEqual(ctx.provided.map((record) => record.name), ['memory'])
    assert.equal(ctx.provided[0].value, service)

    // 提示词章节：名字稳定，档位取自宿主表，并带退役通知（0.3 会用到）。
    assert.equal(ctx.sections.length, 1)
    const section = ctx.sections[0]
    assert.equal(section.name, 'tool:memory')
    assert.equal(section.order, 2300, '应取宿主给出的 TOOL_SESSION_QUERY 档位')
    assert.equal(typeof section.retirement, 'string')
    assert.ok(section.retirement.trim().length > 0, '0.3 拒绝空白退役通知')
    assert.ok(section.text.includes('memory_recall'))

    // 三个工具：名字、必填参数、输出契约都要能被宿主接受。
    assert.deepEqual(ctx.registeredTools.map((tool) => tool.name), ['memory_recall', 'memory_update', 'memory_profile'])
    for (const tool of ctx.registeredTools) {
      assert.equal(typeof tool.execute, 'function', `${tool.name} 缺少 execute`)
      assert.equal(tool.parameters.type, 'object')
      assert.equal(typeof tool.output.render, 'function', `${tool.name} 缺少输出渲染`)
    }
    const update = ctx.registeredTools.find((tool) => tool.name === 'memory_update')
    assert.ok((update.parameters.required ?? []).includes('action'), 'action 必须是必填参数')

    // 设置页路由：只在宿主提供 connection 时才装。
    assert.deepEqual(ctx.injected.map((record) => record.deps), [['connection']])
  } finally {
    if (dataDir !== undefined) await rm(dataDir, { recursive: true, force: true })
    await rm(dir, { recursive: true, force: true })
  }
})

test('三个工具在真实宿主上跑通并渲染成文本块', { skip }, async () => {
  const { dir, entry } = await stagePlugin()
  let dataDir
  try {
    const plugin = await import(entry)
    dataDir = await mkdtemp(path.join(tmpdir(), 'dsh-mem-tools-'))
    const ctx = fakeContext({ TOOL_SESSION_QUERY: 2300 })
    plugin.apply(ctx, { dataDir })
    const byName = new Map(ctx.registeredTools.map((tool) => [tool.name, tool]))

    const written = await byName.get('memory_update').execute(
      { action: 'add', text: '偏好：中文技术回答先给结论', scope: 'demo' },
      {},
    )
    assert.equal(written.status, 'accepted')
    assert.match(written.id, /^mem_/u)

    // 中文二元组检索要能命中刚写进去的那条。
    const recalled = await byName.get('memory_recall').execute({ query: '中文技术回答' }, {})
    assert.ok(recalled.hits.length >= 1, '刚写入的条目检索不到')
    assert.equal(recalled.hits[0].id, written.id)

    const profiled = await byName.get('memory_profile').execute({}, {})
    assert.equal(profiled.available, true)
    assert.equal(profiled.store.records, 1)

    for (const tool of ctx.registeredTools) {
      const value = tool.name === 'memory_recall'
        ? await tool.execute({ query: '中文技术回答' }, {})
        : tool.name === 'memory_profile'
          ? await tool.execute({}, {})
          : await tool.execute({ action: 'delete', id: written.id }, {})
      const blocks = tool.output.render({}, value)
      assert.ok(Array.isArray(blocks) && blocks.length > 0, `${tool.name} 渲染出空内容`)
      assert.equal(blocks[0].type, 'text')
      assert.doesNotThrow(() => JSON.parse(blocks[0].text), `${tool.name} 渲染的不是 JSON`)
    }
  } finally {
    if (dataDir !== undefined) await rm(dataDir, { recursive: true, force: true })
    await rm(dir, { recursive: true, force: true })
  }
})
