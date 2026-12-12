import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf-8'))

/**
 * 找到宿主自带的 `semver`。
 *
 * 这个包本身不依赖 semver，护栏用例却必须用真实实现来判范围——手写一个近似版
 * 恰好会把「预发布参与匹配」这类关键语义判错。所以优先用本包 node_modules 里的
 * 副本（装了 devDependency 时），否则顺着 `dsh` 可执行文件找到宿主的依赖目录，
 * 再退到几个常见安装位置。找不到就明确失败，而不是静默跳过护栏。
 */
async function loadSemver() {
  const anchors = [path.join(root, 'package.json')]
  const candidates = ['/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/package.json']
  try {
    const bin = execFileSync('which', ['dsh'], { encoding: 'utf-8' }).trim()
    if (bin !== '') candidates.push(path.join(path.dirname(bin), '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  } catch {
    /* 没有 dsh 可执行文件时只靠固定候选 */
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) anchors.push(candidate)
  }
  for (const anchor of anchors) {
    try {
      return createRequire(anchor)('semver')
    } catch {
      /* 换下一个锚点 */
    }
  }
  throw new Error('找不到 semver：装一个 devDependency（npm i -D semver）或用 dsh 自带的副本再跑测试。')
}

const semver = await loadSemver()

/** 宿主的语言文件名规则：`en`、`zh`、`pt-BR` 合法，`zh_CN`、`messages` 不合法。 */
const LANGUAGE_ID = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u
/** 宿主允许的图标体积上限。 */
const MAX_ICON_BYTES = 256 * 1024

/**
 * 建一个临时的 node_modules，把本包软链进去，让 Node 按 exports 真实解析。
 * 直接读 package.json 拼路径会漏掉"忘了写 exports"这类问题——宿主正是走包解析。
 */
async function createResolver() {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-mem-meta-'))
  await mkdir(path.join(dir, 'node_modules'), { recursive: true })
  await symlink(root, path.join(dir, 'node_modules', manifest.name), 'dir')
  await writeFile(path.join(dir, 'entry.mjs'), '', 'utf-8')
  return createRequire(path.join(dir, 'entry.mjs'))
}

async function readLocale(name) {
  const require = await createResolver()
  return JSON.parse(await readFile(require.resolve(`${manifest.name}/locale/${name}`), 'utf-8'))
}

test('英文语言文件能通过 exports 被宿主解析到', async () => {
  const require = await createResolver()
  const file = require.resolve(`${manifest.name}/locale/en.json`)
  assert.ok(file.endsWith(path.join('locale', 'en.json')))
})

test('图标能通过 exports 被宿主解析到', async () => {
  const require = await createResolver()
  const file = require.resolve(`${manifest.name}/icon`)
  assert.ok(file.endsWith('icon.svg'))
  const { size } = await stat(file)
  assert.ok(size > 0 && size <= MAX_ICON_BYTES, `图标体积 ${size} 超出宿主上限`)
  assert.match(await readFile(file, 'utf-8'), /^\s*<svg[\s>]/u)
})

test('locale 目录里只有合法语言 id 的文件', async () => {
  const entry = await readdir(path.join(root, 'locale'))
  assert.ok(entry.includes('en.json'), 'en.json 是宿主的入口，缺了整块元数据都不显示')
  for (const name of entry) {
    if (!name.endsWith('.json')) continue
    assert.match(name.slice(0, -5), LANGUAGE_ID, `${name} 不是合法语言 id`)
  }
})

test('每个语言文件都给出 title 与 description 且非空', async () => {
  for (const name of await readdir(path.join(root, 'locale'))) {
    if (!name.endsWith('.json')) continue
    const locale = await readLocale(name)
    const meta = locale.meta
    assert.equal(typeof meta, 'object', `${name} 缺少 meta`)
    for (const field of ['title', 'description']) {
      assert.equal(typeof meta[field], 'string', `${name} 的 meta.${field} 必须是字符串`)
      assert.notEqual(meta[field].trim(), '', `${name} 的 meta.${field} 不能为空`)
    }
    assert.ok(meta.title.length <= 24, `${name} 的标题在卡片上会被截断`)
    assert.ok(meta.description.length <= 200, `${name} 的说明过长，卡片放不下`)
  }
})

test('中英文覆盖同一组字段，标题确实覆盖了包名', async () => {
  const en = await readLocale('en.json')
  const zh = await readLocale('zh.json')
  assert.deepEqual(Object.keys(en.meta).sort(), Object.keys(zh.meta).sort())
  assert.notEqual(en.meta.title, manifest.name, '英文标题不能落回包名，否则列表里只有 dsh-memory')
  assert.notEqual(zh.meta.title, en.meta.title, '中文标题应当是译文而不是英文原文')
})

test('语言文件被 files 白名单收录，git 安装不会漏发', async () => {
  assert.ok(manifest.files.includes('locale/*.json'))
  assert.ok(manifest.files.includes('icon.svg'))
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
})

/**
 * 宿主（dsh-app-boot 的 evaluatePluginCompatibility）在启动时校验 engines.dsh：
 * 精确版本只匹配一个发布，rc 升级即整包被禁用；必须用带 ^ 的预发布范围。
 * includePrerelease 下 `^0.2.2-rc.1 || ^0.3.0-rc.1` 覆盖 0.2.2 全系预发布、0.2.x
 * 以及 0.3.x，止步于 0.4.0——插件在这两代宿主上的接口都已实测。
 */
const KNOWN_RUNTIME_VERSIONS = ['0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.5', '0.3.0-rc.1']

/** 声明覆盖到下一代的边界：0.4.0 起必须重新核对接口，不能默默被接受。 */
const NEXT_MAJOR_RUNTIME = '0.4.0'

test('engines.dsh 是范围声明且覆盖已发布的运行时', () => {
  const range = manifest.engines.dsh
  assert.equal(typeof range, 'string', 'engines.dsh 必须存在')
  assert.notEqual(range, '0.2.2-rc.1', '精确版本在 rc.2 上会让插件被宿主禁用')
  assert.match(range, /^[\^~><=]/, '必须是 semver 范围而不是精确版本')
  for (const runtime of KNOWN_RUNTIME_VERSIONS) {
    assert.ok(
      semver.satisfies(runtime, range, { includePrerelease: true }),
      `engines.dsh=${range} 不覆盖已发布运行时 ${runtime}`,
    )
  }
  assert.ok(
    !semver.satisfies(NEXT_MAJOR_RUNTIME, range, { includePrerelease: true }),
    `engines.dsh=${range} 不应默默接受未验证的 ${NEXT_MAJOR_RUNTIME}`,
  )
})

test('dsh peer 依赖同样使用范围声明', () => {
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (!name.startsWith('@deepseek-ai/dsh')) continue
    assert.match(range, /^[\^~]/, `${name} 用精确版本会在宿主升级后被判不兼容`)
    for (const runtime of KNOWN_RUNTIME_VERSIONS) {
      assert.ok(
        semver.satisfies(runtime, range, { includePrerelease: true }),
        `${name}=${range} 不覆盖运行时 ${runtime}`,
      )
    }
  }
})

/**
 * 0.3.0 换了 cordis 与 schemastery 的小版本线，peer 若只写单段范围，
 * 在新宿主上会被判不兼容；这里守住两段都在。
 */
test('cordis 与 schemastery 的 peer 范围跨过两条小版本线', () => {
  const expectations = [
    ['@deepseek-ai/cordis', ['4.1.0', '4.2.0']],
    ['@deepseek-ai/schemastery', ['3.19.0', '3.20.0']],
  ]
  for (const [name, versions] of expectations) {
    const range = manifest.peerDependencies[name]
    assert.equal(typeof range, 'string', `${name} 必须有 peer 范围`)
    for (const version of versions) {
      assert.ok(
        semver.satisfies(version, range, { includePrerelease: true }),
        `${name}=${range} 不覆盖 ${version}`,
      )
    }
  }
})
