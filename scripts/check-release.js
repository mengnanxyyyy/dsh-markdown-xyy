// scripts/check-release.js —— 发布门禁（零第三方依赖，Node 内置模块）
//
// 把 AGENTS.md 的人工约定转成机器可执行检查：
//   1. manifest/versions.json 合法 JSON + 基本 schema + 顶部条目完整
//   2. 双份 MANIFEST（plugin/host.js + plugin/src/client.core.js）版本一致，且与 manifest 顶部条目一致
//   3. plugin/client.js 与 plugin/src/client.core.js 逐字节一致（构建产物未漂移）
//   4. 全部 JS 通过 node --check（含 minify 产物）
//   5. 共享资产与内置主题存在且非空
//   6. 每个 CSS 文件括号/注释/字符串闭合
//   7. 内置主题必须同时含 body 与 body[data-ds-dark-theme]（深色挂载铁律）
//   8. panel.css 的 var(--mdvr-*) 一律带 fallback（原生模式铁律）
//   9. packageId 唯一（v1.0.0 起的条目）
//  10. minify 双半可在 /tmp 生成并通过语法检查（传输尺寸参考）
//  11. DSH 兼容基线：package.json 的 dshCompatibility ↔ 本机 DSH 运行时契约 ↔ 内置主题 CSS 三方比对
//      + README「版本与兼容性」表与 package.json 的版本一致性
//      + DSH bundling 的 cordis 是否仍落在声明的 peerDependencies 范围内
//      + engines.dsh（DSH 0.2.1 起安装/启动强制校验）覆盖声明基线且上界不放大版本
//      + 客户端隐式基座模块表仍含 react（dsh.client.external 留空的前提，11.8）
//      + 动态沙箱 ctx.get 免声明 / tool.view.cordis 只收 key:"self" 规则形状（11.9）
//      + host 服务 .d.ts 方法形状（fs.writeText 5 参 / shell 无 run / webServer WebRoute，11.10，warn 级）
//      （本机未装 DSH / 基线版本过期 / DSH 内部结构变化 → 警告；名单、槽位、版本表、engines.dsh 或 cordis peer 真的不一致 → 失败）
//  12. 主题消费面契约：死选择器（.token/.hljs）/ Shiki 变量映射完整性 / 对话流间距不覆盖产品旋钮
//      （v2.2.1 起反向契约：让位产品五档模型，且禁引用已删除的 data-turn-process-answer）/
//      字体不覆盖契约（v2.2.0 起主题不定义/不覆盖任何字体）/ 注释文档引用有效性 / 文件引用胶囊锚点 /
//      代码块不换行锚点（.md-code-block，v2.2.2 起）
//      —— 均为「曾静默失效」缺陷的回归防护
//  13. 跨平台 / Desktop 兼容契约：URL→文件路径必须 fileURLToPath（禁 URL.pathname）/ DSH home 由
//      包装器注入 / shell 服务只用 resolve()+execute().result()（禁 run）/ 禁 POSIX 硬编码兜底与
//      printf、mkdir -p 命令 / 主题 id 的 Windows 保留设备名守卫 / 诊断日志不用 /tmp /
//      用户主题目录缺失按空列表处理（首装不误报）/ 路径提示用真实绝对路径或 Windows %USERPROFILE% 兜底
//      —— 防 v2.1.3 修好的 Windows 原生与 DSH Desktop 路径问题回归
//
// 用法：node scripts/check-release.js
// 失败返回非零退出码并打印具体原因（file:line 式证据）。
// 环境变量 DSH_INSTALL_ROOT 可显式指定 DSH 安装根（跳过自动探测）。

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const os = require('os')

const root = path.join(__dirname, '..')
let failures = 0
let warnings = 0

function fail(msg) {
  failures++
  console.error('  ✗ ' + msg)
}
function warn(msg) {
  warnings++
  console.warn('  ⚠ ' + msg)
}
function ok(msg) {
  console.log('  ✓ ' + msg)
}

// ---------- CSS 结构校验（与 plugin 内 validateCss 同逻辑） ----------
function cssError(src) {
  let depth = 0
  let paren = 0
  let inComment = false
  let inStr = null
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i]
    const c2 = src[i + 1]
    if (inComment) {
      if (c === '*' && c2 === '/') { inComment = false; i += 2 } else i++
      continue
    }
    if (inStr !== null) {
      if (c === '\\') i += 2
      else if (c === inStr) { inStr = null; i++ } else i++
      continue
    }
    if (c === '/' && c2 === '*') { inComment = true; i += 2; continue }
    if (c === '"' || c === "'") { inStr = c; i++; continue }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth < 0) return '多余的 }'
    } else if (c === '(') paren++
    else if (c === ')') {
      paren--
      if (paren < 0) return '多余的 )'
    }
    i++
  }
  if (inComment) return '注释未闭合'
  if (inStr !== null) return '字符串未闭合'
  if (depth > 0) return '花括号未闭合'
  if (paren > 0) return '圆括号未闭合'
  return null
}

// 提取源码中 MANIFEST.version
function extractManifestVersion(file) {
  const src = fs.readFileSync(file, 'utf8')
  const m = src.match(/const MANIFEST = \{\s*version:\s*'([^']+)'/)
  return m ? m[1] : null
}

// ---------- DSH 安装探测与契约解析（第 11 项用） ----------

// 定位本机 DSH 安装根（该目录下 package.json 的 name === '@deepseek-ai/dsh'）。
// 依次尝试：DSH_INSTALL_ROOT → PATH 上的 dsh 可执行文件逐级上溯 → Node 全局 node_modules 布局。
// 全部失败返回 null（第 11 项降级为警告，不拦离线/未装 DSH 的贡献者）。
function findDshRoot() {
  const candidates = []
  if (process.env.DSH_INSTALL_ROOT) candidates.push(process.env.DSH_INSTALL_ROOT)
  try {
    const bin = execFileSync('sh', ['-c', 'command -v dsh'], { stdio: 'pipe' }).toString().trim()
    if (bin) {
      // nvm 等布局下 bin/dsh 是指向 lib/node_modules/@deepseek-ai/dsh/lib/bin.js 的软链
      let dir = path.dirname(fs.realpathSync(bin))
      for (let i = 0; i < 6 && dir !== path.dirname(dir); i++) {
        candidates.push(dir)
        dir = path.dirname(dir)
      }
    }
  } catch (e) { /* PATH 上没有 dsh */ }
  candidates.push(path.join(path.dirname(path.dirname(process.execPath)), 'lib', 'node_modules', '@deepseek-ai', 'dsh'))
  for (const c of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(c, 'package.json'), 'utf8'))
      // Desktop 0.4.x 的安装根是 @deepseek-ai/dsh-desktop-runtime，其 node_modules 下才是各 @deepseek-ai/* 包；
      // 纯 CLI / npm 布局仍是 @deepseek-ai/dsh。两者都视为有效安装根。
      if ((j.name === '@deepseek-ai/dsh' || j.name === '@deepseek-ai/dsh-desktop-runtime') && j.version) return c
    } catch (e) { /* 候选目录无效，试下一个 */ }
  }
  return null
}

// 从 dsh-client-ui-theme 的产物中提取权威 token 名单。
// 权威源 = 冻结数组 BUILTIN_INSPECT_TOKENS（客户端 Theme.listTokens 暴露的正是它）。
// 解析不出返回 null —— DSH 重构内部结构时降级为警告并要求人工复验，而非误报失败。
function extractDshTokens(dshRoot) {
  const p = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'lib', 'client.js')
  if (!fs.existsSync(p)) return null
  const src = fs.readFileSync(p, 'utf8')
  const start = src.indexOf('BUILTIN_INSPECT_TOKENS')
  if (start < 0) return null
  const end = src.indexOf(']);', start)
  if (end < 0) return null
  // 0.4.x 的压缩产物把字符串字面量改成反引号（name:`--dsw-...`），0.2.x 是双引号；单引号一并兼容。
  const names = [...src.slice(start, end).matchAll(/name:\s*[`'"](--dsw-[a-z0-9-]+)[`'"]/g)].map((m) => m[1])
  return names.length > 0 ? names : null
}

// 剥掉 CSS 注释（非换行字符替换为空格，保持行号不变）。
// 门禁只应分析**真实代码**：注释里提到的 token 名/选择器（例如说明文字里的
// 「--dsw-alias-link」或「.token.* 已删除」）不得被当成声明或死选择器。
function stripCssComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
}

// 主题 CSS 实际定义的 --dsw-* 名单（排序去重；已剥注释）
function extractThemeTokens(src) {
  return [...new Set(stripCssComments(src).match(/--dsw-(?:alias|specific)-[a-z0-9-]+/g) || [])].sort()
}

// 极简 semver 范围匹配（零依赖门禁，不引 semver 包）。
// 只支持本项目 peerDependencies 实际用到的两种形式：精确版本 与 ^X.Y.Z。
// 预发布后缀（-alpha.1）按数值部分比较，即对预发布略微宽松——作为守卫足够，且不会误判为通过。
// 无法解析的范围返回 null，调用方必须降级为警告，不得当作通过。
function satisfiesRange(version, range) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v).trim())
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
  }
  const v = parse(version)
  if (!v) return null
  const r = String(range).trim()
  const base = parse(r.startsWith('^') ? r.slice(1) : r)
  if (!base) return null
  if (!r.startsWith('^')) return v[0] === base[0] && v[1] === base[1] && v[2] === base[2]
  // ^X.Y.Z = 同主版本，且不低于 X.Y.Z
  if (v[0] !== base[0]) return false
  if (v[1] !== base[1]) return v[1] > base[1]
  return v[2] >= base[2]
}

// ---------- DSH 版本范围匹配（engines.dsh 用；零依赖，语义对齐 DSH 的 semver includePrerelease: true） ----------
// DSH 0.2.1 起在安装与 profile 启动时强制校验 engines.dsh（存在则只看它、忽略 @deepseek-ai/dsh* peer；
// 缺失才回退 peer 检查）。这里实现门禁侧的最小解析器，只支持空白分隔的比较器集合（>= / > / <= / < / =），
// 足够表达并核对本项目声明（>=0.1.6-alpha.2 <0.3.0-0）；解析失败返回 null，调用方必须降级为警告。
function parseVer(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v).trim())
  if (!m) return null
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] }
}

// semver 预发布比较：数字标识按数值、字母标识按 ASCII，数字恒低于字母；有预发布者 < 同版本正式版。
function cmpPre(a, b) {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const n = Math.max(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d < 0 ? -1 : 1
      continue
    }
    if (xn !== yn) return xn ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

function cmpVer(a, b) {
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] < b.nums[i] ? -1 : 1
  return cmpPre(a.pre, b.pre)
}

function satisfiesDshRange(version, range) {
  const v = parseVer(version)
  if (!v) return null
  const parts = String(range).trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return null
  for (const part of parts) {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(part)
    if (!m) return null
    const target = parseVer(m[2])
    if (!target) return null
    const c = cmpVer(v, target)
    const op = m[1] || '='
    if (op === '>=' && c < 0) return false
    if (op === '>' && c <= 0) return false
    if (op === '<=' && c > 0) return false
    if (op === '<' && c >= 0) return false
    if (op === '=' && c !== 0) return false
  }
  return true
}

// 从 README 的「版本与兼容性」表提取 [项目版本, DSH 版本]（均已去掉 v 前缀）。
// 锚定到指定标题后的前若干行，避免误抓文档里其他表格；解析不出返回 null。
function extractReadmeVersions(file, heading) {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const start = lines.findIndex((l) => l.trim().startsWith(heading))
  if (start < 0) return null
  for (let i = start + 1; i < Math.min(start + 12, lines.length); i++) {
    const cells = lines[i].split('|').map((c) => c.trim().replace(/\*/g, '').replace(/^v/, ''))
    if (cells.length >= 4 && /^\d+\.\d+\.\d+/.test(cells[1]) && /^\d+\.\d+\.\d+/.test(cells[2])) {
      return [cells[1], cells[2]]
    }
  }
  return null
}

console.log('[check-release] 开始发布门禁检查\n')

// ---------- 1. manifest/versions.json ----------
console.log('1) manifest/versions.json')
const manifestPath = path.join(root, 'manifest', 'versions.json')
let manifest = null
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  ok('JSON 可解析')
} catch (e) {
  fail('manifest/versions.json 解析失败: ' + e.message)
}
if (manifest) {
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    fail('entries 缺失或为空')
  } else {
    const top = manifest.entries[0]
    for (const k of ['version', 'packageId', 'name', 'palette', 'date', 'changes']) {
      if (top[k] === undefined) fail('顶部条目缺少字段: ' + k)
    }
    if (!Array.isArray(top.changes)) fail('顶部条目 changes 非数组')
    ok('顶部条目字段完整（' + top.version + '）')
  }
}

// ---------- 2. 双份 MANIFEST + 顶部条目一致性 ----------
console.log('\n2) MANIFEST 一致性')
const hostVersion = extractManifestVersion(path.join(root, 'plugin', 'host.js'))
const coreVersion = extractManifestVersion(path.join(root, 'plugin', 'src', 'client.core.js'))
const clientVersion = extractManifestVersion(path.join(root, 'plugin', 'client.js'))
if (!hostVersion || !coreVersion || !clientVersion) {
  fail('无法从源码提取 MANIFEST.version（host/core/client）')
} else {
  if (hostVersion !== coreVersion) fail(`host=${hostVersion} vs core=${coreVersion}`)
  if (coreVersion !== clientVersion) fail(`core=${coreVersion} vs client=${clientVersion}`)
  if (manifest && manifest.entries[0] && manifest.entries[0].version !== coreVersion) {
    fail(`manifest 顶部=${manifest.entries[0].version} vs 代码=${coreVersion}`)
  }
  if (failures === 0 || hostVersion === coreVersion) ok(`三处一致: v${coreVersion}`)
}

// ---------- 3. client 产物一致性 ----------
console.log('\n3) 构建产物一致性')
const coreSrc = fs.readFileSync(path.join(root, 'plugin', 'src', 'client.core.js'), 'utf8')
const clientArt = fs.readFileSync(path.join(root, 'plugin', 'client.js'), 'utf8')
if (coreSrc === clientArt) ok('plugin/client.js == plugin/src/client.core.js')
else fail('plugin/client.js 与源文件不一致 —— 运行 node scripts/build-client.js')

// ---------- 4. JS 语法 ----------
console.log('\n4) JS 语法检查')
for (const f of ['plugin/host.js', 'plugin/src/client.core.js', 'plugin/client.js', 'scripts/build-client.js', 'scripts/minify.js', 'scripts/check-release.js', 'scripts/build-installed.js', 'lib/index.mjs', 'client/client.js']) {
  try {
    execFileSync(process.execPath, ['--check', path.join(root, f)], { stdio: 'pipe' })
    ok(f)
  } catch (e) {
    fail(f + ' 语法错误: ' + (e.stderr ? e.stderr.toString().split('\n')[0] : e.message))
  }
}

// ---------- 5. 资产与内置主题存在且非空 ----------
console.log('\n5) 资产与内置主题完整性')
// v1.12.0：template-strawberry.css 已删除（新建用户主题改取内置主题内容）
// v1.17.0：template.css（青瓷参考模板）已删除——新建起步取自所选内置主题，资产契约只剩 panel.css
const assets = ['panel.css']
for (const a of assets) {
  const p = path.join(root, 'plugin', 'assets', a)
  const st = fs.existsSync(p) ? fs.statSync(p) : null
  if (!st || st.size === 0) fail('plugin/assets/' + a + ' 缺失或为空')
  else ok('plugin/assets/' + a + ' (' + st.size + ' B)')
}
// v1.6.0：内置主题内聚到 plugin/assets/themes（随插件目录打包携带），旧布局 themes/ 兼容回退
const themeDir = path.join(root, 'plugin', 'assets', 'themes')
const themeDirFallback = path.join(root, 'themes')
const themeDirUsed = fs.existsSync(themeDir) ? themeDir : themeDirFallback
const themeSrc = (t) => {
  const p = path.join(themeDir, t)
  return fs.existsSync(p) ? p : path.join(themeDirFallback, t)
}
const themes = fs.existsSync(themeDirUsed)
  ? fs.readdirSync(themeDirUsed).filter((f) => f.endsWith('.css'))
  : []
if (themes.length === 0) fail(themeDirUsed + ' 下没有内置主题（plugin/assets/themes 或 themes/）')
else ok('内置主题 ' + themes.length + ' 个（' + themeDirUsed + '）: ' + themes.join(', '))

// ---------- 6. CSS 结构闭合 ----------
console.log('\n6) CSS 结构检查')
const cssFiles = assets.map((a) => path.join(root, 'plugin', 'assets', a))
  .concat(themes.map(themeSrc))
for (const f of cssFiles) {
  const src = fs.readFileSync(f, 'utf8')
  const err = cssError(src)
  if (err) fail(path.relative(root, f) + ': ' + err)
  else ok(path.relative(root, f))
}

// ---------- 7. 内置主题深色挂载铁律 ----------
console.log('\n7) 内置主题挂载选择器')
for (const t of themes) {
  const src = fs.readFileSync(themeSrc(t), 'utf8')
  const hasLight = /(^|[\n])\s*body\s*\{/.test(src)
  const hasDark = /body\[data-ds-dark-theme\]/.test(src)
  if (!hasLight || !hasDark) fail(t + ': 必须同时包含 body{...} 与 body[data-ds-dark-theme]{...}')
  else ok(t + ' 浅/深双档齐全')
}

// ---------- 8. panel.css 的 --mdvr-* 必须带 fallback ----------
console.log('\n8) panel.css fallback 铁律')
const panelSrc = fs.readFileSync(path.join(root, 'plugin', 'assets', 'panel.css'), 'utf8')
const mdvrUses = panelSrc.match(/var\(--mdvr-[a-z0-9-]+/g) || []
const noFallback = mdvrUses.filter((u) => {
  const idx = panelSrc.indexOf(u)
  return panelSrc.slice(idx + u.length, idx + u.length + 30).indexOf(',') < 0
})
if (noFallback.length > 0) fail('panel.css 存在无 fallback 的 var(--mdvr-*): ' + noFallback.join(', '))
else ok('panel.css 全部 ' + mdvrUses.length + ' 处 var(--mdvr-*) 带 fallback')

// ---------- 9. packageId 提示（v1.0.0 起；跨进程复用已知，重复即警告） ----------
console.log('\n9) packageId 唯一性')
if (manifest) {
  // Host 的 packageId 按进程分配、计数器随重启重置，持久镜像必然出现跨进程复用
  // （例：v1.4.0 与 v1.2.0 均记录 pkg-17），无法机械区分"误抄"与"合法复用"，
  // 因此一律降级为警告提示，不再判失败。
  const seen = new Map()
  let dup = 0
  for (const e of manifest.entries) {
    const v = String(e.version || '')
    const minor = v.split('.').map(Number)
    const modern = minor.length >= 3 && minor[0] >= 1
    if (!modern || !e.packageId) continue
    if (seen.has(e.packageId)) {
      warn(`packageId ${e.packageId} 在 ${seen.get(e.packageId)} 与 ${v} 重复（跨进程复用：Host 计数随重启重置，已知正常；如为同进程两条目则需人工核查）`)
      dup++
    } else {
      seen.set(e.packageId, v)
    }
  }
  if (dup > 0) warn(`另检测到历史条目 v0.1.0/v0.2.0 共用 pkg-1（已知遗留）`)
  else ok('v1.0.0+ 条目 packageId 无重复')
}

// ---------- 10. minify 产物 ----------
console.log('\n10) minify 产物')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdvr-check-'))
for (const [src, name] of [['plugin/host.js', 'host'], ['plugin/client.js', 'client']]) {
  const out = path.join(tmpDir, name + '.min.js')
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'minify.js'), path.join(root, src), out], { stdio: 'pipe' })
    execFileSync(process.execPath, ['--check', out], { stdio: 'pipe' })
    const size = fs.statSync(out).size
    if (size > 24000) warn(name + '.min.js 达 ' + size + ' B，接近 ~26KB 传输上限')
    else ok(name + '.min.js ' + size + ' B 语法通过')
  } catch (e) {
    fail(name + ' minify 失败: ' + (e.stderr ? e.stderr.toString().split('\n')[0] : e.message))
  }
}
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (e) { /* 忽略 */ }

// ---------- 11. DSH 兼容基线（声明 ↔ 本机 DSH 运行时契约 ↔ 内置主题 CSS） ----------
console.log('\n11) DSH 兼容基线')
// 声明源 = package.json 的 dshCompatibility。刻意不复用 `dsh` 字段：那是 DSH 自身的
// bundle / client 登记位，由 profile boot 与 patch 机制消费，塞入额外键有被误读的风险。
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const baseline = pkg.dshCompatibility
if (!baseline || !baseline.verifiedAgainst || !Array.isArray(baseline.themeTokens) || !Array.isArray(baseline.slots)) {
  fail('package.json 缺少 dshCompatibility 基线（需 verifiedAgainst + themeTokens + slots）')
} else {
  ok(`声明基线 DSH ${baseline.verifiedAgainst}（复验于 ${baseline.verifiedDate || '未记日期'}）`)
  const declaredTokens = [...new Set(baseline.themeTokens)].sort()
  const declaredSet = new Set(declaredTokens)

  // 11.1 内置主题 CSS 必须全量、无增补地覆盖声明名单（不依赖本机 DSH，永远检查）
  for (const t of themes) {
    const used = extractThemeTokens(fs.readFileSync(themeSrc(t), 'utf8'))
    const missing = declaredTokens.filter((n) => !used.includes(n))
    const extra = used.filter((n) => !declaredSet.has(n))
    if (missing.length || extra.length) {
      fail(`${t}: 主题 token 名单 ≠ 声明基线（缺 [${missing.join(', ')}] / 多 [${extra.join(', ')}]）`)
    } else {
      ok(`${t} 全量覆盖声明基线 ${declaredTokens.length} 个 token`)
    }
  }

  // 11.2 README 版本表：新增的声明点必须与 package.json 同步，否则又是一个静默漂移面
  for (const [file, heading] of [['README.md', '## 版本与兼容性'], ['README.en.md', '## Versions & compatibility']]) {
    const p = path.join(root, file)
    if (!fs.existsSync(p)) {
      warn(file + ' 缺失，跳过版本表核对')
      continue
    }
    const got = extractReadmeVersions(p, heading)
    if (!got) {
      fail(`${file}: 标题「${heading}」下未找到形如 | v项目版本 | DSH版本 | 的表格行`)
      continue
    }
    const [projVer, dshVer] = got
    if (projVer !== pkg.version) fail(`${file} 版本表项目版本=${projVer} vs package.json=${pkg.version}`)
    else if (dshVer !== baseline.verifiedAgainst) fail(`${file} 版本表 DSH=${dshVer} vs dshCompatibility.verifiedAgainst=${baseline.verifiedAgainst}`)
    else ok(`${file} 版本表与 package.json 一致（v${projVer} / DSH ${dshVer}）`)
  }

  // 11.7 engines.dsh（v2.1.2 起，对齐 DSH 0.2.1 的第三方插件兼容机制）
  //      DSH 0.2.1 起在安装与 profile 启动时强制校验插件声明的 DSH 版本范围：
  //      有 engines.dsh 则**只**看它（忽略 @deepseek-ai/dsh* peer），缺失才回退 peer 检查。
  //      本项目未声明 DSH peer，所以 engines.dsh 是唯一能表达兼容面的字段；漏声明 = 新机制下「无声明」。
  //      判定：范围可解析 + 覆盖声明基线 + 上界排除下一大版本的预发布（防止大版契约漂移被静默放行）。
  {
    const enginesDsh = (pkg.engines || {}).dsh
    if (!enginesDsh) {
      fail('package.json 缺少 engines.dsh —— DSH 0.2.1+ 无声明可依（本项目也没有 @deepseek-ai/dsh* peer 可回退）')
    } else {
      const covers = satisfiesDshRange(baseline.verifiedAgainst, enginesDsh)
      if (covers === null) {
        warn(`engines.dsh "${enginesDsh}" 无法用门禁极简解析器解析 —— 请人工核对`)
      } else if (!covers) {
        fail(`engines.dsh "${enginesDsh}" 不覆盖声明基线 ${baseline.verifiedAgainst} —— 该 DSH 版本会被判为不兼容`)
      } else {
        ok(`engines.dsh "${enginesDsh}" 覆盖声明基线 ${baseline.verifiedAgainst}`)
      }
      // 上界守卫：0.x 阶段次版本号即破坏性边界（0.2 → 0.3、0.4 → 0.5），探测下一个次版本的首个预发布不得被放行；
      // 1.0 之后按主版本探测（如 1.2.3 → 2.0.0-rc.1）。
      const verParts = String(baseline.verifiedAgainst).split('.').map(Number)
      const major = verParts[0]
      const probe = major === 0 ? `0.${verParts[1] + 1}.0-rc.1` : `${major + 1}.0.0-rc.1`
      const leaks = satisfiesDshRange(probe, enginesDsh)
      if (leaks === true) {
        const upper = major === 0 ? `0.${verParts[1] + 1}.0-0` : `${major + 1}.0.0-0`
        fail(`engines.dsh "${enginesDsh}" 放行了下一个破坏性版本预发布 ${probe} —— 契约漂移会被静默放行（上界建议 <${upper}）`)
      } else if (leaks === null) {
        warn(`无法验证 engines.dsh 上界（探测 ${probe}）—— 请人工核对`)
      } else {
        ok(`engines.dsh 上界排除下一大版本预发布（${probe} 不匹配）`)
      }
    }
  }

  const dshRoot = findDshRoot()
  if (!dshRoot) {
    warn('未检测到本机 DSH 安装 —— 跳过运行时契约比对（可用 DSH_INSTALL_ROOT 指定安装根）')
  } else {
    let dshVersion = null
    try { dshVersion = JSON.parse(fs.readFileSync(path.join(dshRoot, 'package.json'), 'utf8')).version } catch (e) { /* 下面统一告警 */ }
    if (!dshVersion) {
      warn('无法读取本机 DSH 版本：' + dshRoot)
    } else if (dshVersion !== baseline.verifiedAgainst) {
      warn(`本机 DSH ${dshVersion} ≠ 声明基线 ${baseline.verifiedAgainst} —— 声明已过期，复验后更新 dshCompatibility`)
    } else {
      ok(`本机 DSH 版本与基线一致: ${dshVersion}`)
    }

    // 11.3 L0 token 名单：DSH 权威表 ↔ 声明基线（不一致即失败，这是最易静默漂移的契约）
    const dshTokens = extractDshTokens(dshRoot)
    if (!dshTokens) {
      warn('无法从本机 DSH 解析 BUILTIN_INSPECT_TOKENS —— 内部结构可能已变，请人工核对 token 名单')
    } else {
      const dshSet = new Set(dshTokens)
      const onlyDeclared = declaredTokens.filter((t) => !dshSet.has(t))
      const onlyDsh = dshTokens.filter((t) => !declaredSet.has(t))
      if (onlyDeclared.length || onlyDsh.length) {
        fail(`L0 token 名单与 DSH 不一致：声明多出 [${onlyDeclared.join(', ')}] / DSH 新增 [${onlyDsh.join(', ')}]`)
      } else {
        ok(`L0 token 名单与 DSH 权威表逐名一致（${dshTokens.length} 个）`)
      }
    }

    // 11.4 槽位契约（.d.ts 文本存在性；槽位消失 = 插件注册落空）
    const slotFiles = {
      'settings.section': {
        dts: ['dsh-client-ui-settings', 'lib', 'types', 'client', 'contract', 'slots.d.ts'],
        src: ['dsh-client-ui-settings', 'src', 'client', 'contract', 'slots.ts'],
      },
      'tool.view.cordis': {
        dts: ['dsh-client-ui-cordis', 'lib', 'types', 'client', 'slots.d.ts'],
        src: ['dsh-client-ui-cordis', 'src', 'client', 'slots.ts'],
      },
    }
    for (const slot of baseline.slots) {
      const entry = slotFiles[slot]
      if (!entry) {
        warn(`声明了未知槽位 ${slot}（门禁无对应契约文件，请补充核对方式）`)
        continue
      }
      // 0.2.x 包内带 lib/types/*.d.ts；0.4.x 改为发布 TS 源码（src/...），找不到 .d.ts 时回退到源码声明处。
      let p = path.join(dshRoot, 'node_modules', '@deepseek-ai', ...entry.dts)
      if (!fs.existsSync(p)) p = path.join(dshRoot, 'node_modules', '@deepseek-ai', ...entry.src)
      if (!fs.existsSync(p)) {
        warn(`槽位契约文件缺失，无法核对 ${slot}: ${entry.dts.join('/')} / ${entry.src.join('/')}`)
        continue
      }
      const src = fs.readFileSync(p, 'utf8')
      if (src.includes(`'${slot}'`) || src.includes(`"${slot}"`)) ok(`槽位契约在: ${slot}`)
      else fail(`DSH 已不再声明槽位 ${slot}（${path.relative(root, p)}）—— 插件注册会落空`)
    }

    // 11.5 深色挂载标记（产品是否仍按该属性切深色档）
    const attr = baseline.darkAttribute || 'data-ds-dark-theme'
    const themeCli = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'lib', 'client.js')
    if (fs.existsSync(themeCli)) {
      if (fs.readFileSync(themeCli, 'utf8').includes(`[${attr}]`)) ok(`深色标记仍是产品用法: body[${attr}]`)
      else fail(`DSH 主题产物中已无 [${attr}] —— 内置主题的深色档选择器会失效`)
    } else {
      warn('未找到 dsh-client-ui-theme 产物，跳过深色标记核对')
    }

    // 11.6 cordis 版本：DSH 实际 bundling 的 cordis 是否仍落在我们声明的 peer 范围内。
    // 这条防的是「DSH 换 cordis 大版而插件声明静默失效」——peer 范围本身不会被 npm 在此处校验。
    const cordisPkg = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'cordis', 'package.json')
    const peerRange = (pkg.peerDependencies || {})['@deepseek-ai/cordis']
    if (!fs.existsSync(cordisPkg)) {
      warn('未找到 DSH bundling 的 @deepseek-ai/cordis，跳过 cordis 版本核对')
    } else if (!peerRange) {
      fail('package.json 未声明 @deepseek-ai/cordis 的 peerDependencies 范围')
    } else {
      let cordisVer = null
      try { cordisVer = JSON.parse(fs.readFileSync(cordisPkg, 'utf8')).version } catch (e) { /* 下面统一告警 */ }
      const fits = cordisVer ? satisfiesRange(cordisVer, peerRange) : null
      if (fits === null) {
        warn(`无法解析 cordis 版本或 peer 范围（cordis=${cordisVer} peer=${peerRange}）—— 请人工核对`)
      } else if (!fits) {
        fail(`DSH bundling 的 cordis ${cordisVer} 不满足 peerDependencies "${peerRange}" —— 插件声明已与运行时脱节`)
      } else if (baseline.cordis && baseline.cordis !== cordisVer) {
        warn(`DSH bundling 的 cordis ${cordisVer} ≠ 基线记录 ${baseline.cordis}（仍在 ${peerRange} 内）—— 复验后更新 dshCompatibility.cordis`)
      } else {
        ok(`cordis ${cordisVer} 满足 peer "${peerRange}" 且与基线一致`)
      }
    }

    // 11.8 客户端隐式基座模块表必须仍含 react（fail）
    //      这是 package.json 里 dsh.client.external 留空「正确」的唯一前提：基座之外的模块请求
    //      必须走 external 声明，缺声明时客户端半 require('react') 会直接抛「未命中模块表」。
    //      0.4.x 起 React 由 immediately row `dsh-client-ui-react` 的 provides 表提供（lib/client.js）；
    //      0.2.x 则在 dsh-web-frontend 入口 chunk 的 staticModules 种子里。两处都查，解析不出 → warn。
    {
      let checked = false
      const reactProvider = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-react', 'lib', 'client.js')
      let providerSrc = null
      try { if (fs.existsSync(reactProvider)) providerSrc = fs.readFileSync(reactProvider, 'utf8') } catch (e) { /* 降级到旧入口检查 */ }
      if (providerSrc) {
        checked = true
        const hasReact = /['"`]react['"`]\s*:/.test(providerSrc)
        const hasJsx = /['"`]react\/jsx-runtime['"`]\s*:/.test(providerSrc)
        if (providerSrc.includes('provides') && hasReact && hasJsx) {
          ok('客户端 React 提供方仍提供 react + react/jsx-runtime（dsh.client.external 留空仍正确）')
        } else {
          fail('客户端 React 提供方不再提供 react + react/jsx-runtime —— dsh.client.external 留空失效，客户端半 require("react") 会拿不到模块')
        }
      }
      if (!checked) {
        const assetsDir = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'assets')
        let src = null
        try {
          const entries = fs.readdirSync(assetsDir).filter((f) => /^index-.*\.js$/.test(f))
          let best = null
          for (const f of entries) {
            const size = fs.statSync(path.join(assetsDir, f)).size
            if (!best || size > best.size) best = { f, size }
          }
          if (best) src = fs.readFileSync(path.join(assetsDir, best.f), 'utf8')
        } catch (e) { /* 下面统一降级 */ }
        if (!src) {
          warn('无法读取 React 提供方或 dsh-web-frontend 入口 chunk —— 跳过 11.8（客户端基座模块表）')
        } else if (/react:[A-Za-z0-9_$]+\s*,\s*"react\/jsx-runtime":/.test(src)) {
          ok('客户端基座模块表仍含 react + react/jsx-runtime（dsh.client.external 留空仍正确）')
        } else if (/"react-dom":/.test(src)) {
          fail('客户端基座模块表已不含 react —— dsh.client.external 留空失效，客户端半 require("react") 会拿不到模块')
        } else {
          warn('无法在入口 chunk 中定位客户端基座模块表 —— 内部结构可能已变，请人工核对 react 仍在基座')
        }
      }
    }

    // 11.9 动态插件沙箱规则：ctx.get(name) 免声明 / ctx.<svc> 需 inject（fail）
    //      本项目**全量**使用 ctx.get(...)，`dsh.client.inject: []` 的正确性完全建立在这条规则上。
    //      规则若翻转（例如 ctx.get 也要声明），插件不会编译失败，而是**静默拿不到服务** —— 必须门禁守住。
    //      另核对 tool.view.cordis 仍只接受 key:"self"（我们的注册依赖这个唯一值）。
    {
      const clientRunner = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-cordis-client-runner', 'lib', 'client.js')
      const hostGuard = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-cordis-host-runner', 'lib', 'types', 'guard.js')
      const anchors = [
        [clientRunner, 'Object.keys(ctx.fiber.inject)', '客户端 Guard 读取 fiber.inject 声明'],
        [clientRunner, 'ctx.get(name)', '客户端 Guard 的 ctx.get 免声明路径'],
        [clientRunner, 'only accepts key', 'tool.view.cordis 只接受 key:"self"'],
        [hostGuard, 'readService(name, false)', 'Host Guard 的 ctx.get 免声明路径'],
      ]
      for (const [file, needle, label] of anchors) {
        if (!fs.existsSync(file)) {
          warn(`Guard 产物缺失，无法核对（${label}）：${path.basename(file)}`)
        } else if (fs.readFileSync(file, 'utf8').includes(needle)) {
          ok(`动态沙箱规则在: ${label}`)
        } else {
          fail(`动态沙箱规则疑似变更（缺 "${needle}"）—— ${label}；本项目全量 ctx.get，规则翻转会静默拿不到服务`)
        }
      }
    }

    // 11.10 host 服务方法形状（.d.ts 静态判定，warn 级）
    //      ⚠️ 修正旧口径：方法名与参数个数**可以**从 .d.ts 静态判定，判不了的只是
    //      「运行时实现是否与 .d.ts 一致」—— 那部分仍靠 cordis_inspect_query 人工复验（见 manualCoverage）。
    //      这里提前拦掉声明漂移，不与人工复验冲突，也不假装已经覆盖运行时。
    {
      const checks = [
        ['dsh-fs', /abstract writeText\(\s*target:\s*FsTarget,\s*content:\s*string,\s*expected\?:/, 'fs.writeText 5 参签名'],
        ['dsh-shell', /abstract resolve\(/, 'shell.resolve(request)'],
        ['dsh-shell', /abstract execute\(/, 'shell.execute(spec)'],
        ['dsh-host-webserver', /interface WebRoute\b/, 'webServer WebRoute 形状'],
      ]
      for (const [pkgName, re, label] of checks) {
        let p = path.join(dshRoot, 'node_modules', '@deepseek-ai', pkgName, 'lib', 'types', 'index.d.ts')
        if (!fs.existsSync(p)) p = path.join(dshRoot, 'node_modules', '@deepseek-ai', pkgName, 'src', 'index.ts')
        if (!fs.existsSync(p)) { warn(`未找到 ${pkgName} 的类型声明（lib/types/index.d.ts 或 src/index.ts）—— 跳过核对（${label}）`); continue }
        if (re.test(fs.readFileSync(p, 'utf8'))) ok(`host 服务形状在: ${label}`)
        else warn(`host 服务形状疑似变化（${label}）—— 请人工核对 ${path.relative(root, p)}`)
      }
      // shell 服务仍不得有 run()（v2.1.3 修掉的死分支，本项目只用 resolve() + execute().result()）
      let shellTypes = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-shell', 'lib', 'types', 'index.d.ts')
      if (!fs.existsSync(shellTypes)) shellTypes = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-shell', 'src', 'index.ts')
      if (fs.existsSync(shellTypes)) {
        if (/\brun\s*\(/.test(fs.readFileSync(shellTypes, 'utf8'))) warn('dsh-shell 的 .d.ts 出现 run( —— 请人工核对（本项目只用 resolve() + execute().result()）')
        else ok('dsh-shell 仍无 run() 成员（只用 resolve() + execute().result()）')
      }
    }

    // 说明：hostServices / clientServices 的**运行时实现**是否与 .d.ts 一致无法静态判定，
    // 列为 manualCoverage —— 靠 cordis_inspect_query（Host/Client 的 Service.listService）人工复验；
    // 11.10 只静态核对 .d.ts 形状，不假装覆盖运行时。
  }
}

// ---------- 12. 主题消费面契约（与 DSH 0.1.7 实测对齐；防 v2.0.2 修好的问题回归） ----------
console.log('\n12) 主题消费面契约')
// 本节的每一项都对应一个「曾经静默失效」的真实缺陷：
//   12.1 死选择器（DSH 无 Prism/hljs，.token.*/.hljs-* 永不命中）
//   12.2 Shiki 变量映射完整性（唯一能接管代码着色的入口）
//   12.3 对话流间距不得用 flex gap（会与产品 margin-top 叠加，方向相反）
//   12.4 字体不覆盖契约（v2.2.0 起主题不定义、不覆盖任何字体 —— 字体全部交给产品与用户设置）
//        ⚠️ 这一项是**反向**契约：旧的 12.4「必须覆盖 --dsw-font-family / --ds-font-family-code」
//           与 12.7「必须在 body 组合角色变量」在 v2.2.0 随字体覆盖一起删除，编号不复用（见下方 12.7 占位）
//   12.5 主题注释里的文档引用必须真实存在（防死链）
//   12.6 文件引用胶囊锚点（产品真实类名 .fileMention 无下划线；带下划线的 _fileMention_ 零命中，v2.1.1 死规则教训）
//   12.7 [已废弃 v2.2.0] 字体 token 的 body 组合 —— 前提（主题覆盖字体）已不存在，编号保留不复用
{
  const dshRoot2 = findDshRoot()

  // 12.1 主题 CSS 内不得存在 .token.* / .hljs-* 选择器
  //      ⚠️ 必须**剥注释后再判**：说明文字里提到这些选择器不得误报为死规则
  for (const t of themes) {
    const lines = stripCssComments(fs.readFileSync(themeSrc(t), 'utf8')).split('\n')
    const dead = []
    lines.forEach((line, i) => {
      if (/\.token\.|\.hljs-/.test(line)) dead.push(i + 1)
    })
    if (dead.length) fail(`${t}: 存在 .token.*/.hljs-* 选择器（DSH 无 Prism/hljs，永不命中）: 行 ${dead.join(', ')}`)
    else ok(`${t} 无 .token.*/.hljs-* 死选择器`)
  }

  // 12.2 每个主题必须定义 DSH 实际提供的全部 --shiki-token-*
  let shikiNames = null
  if (dshRoot2) {
    const p = path.join(dshRoot2, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'lib', 'client.js')
    if (fs.existsSync(p)) {
      shikiNames = [...new Set([...fs.readFileSync(p, 'utf8').matchAll(/(--shiki-token-[a-z-]+)/g)].map((m) => m[1]))].sort()
    }
  }
  if (!shikiNames || shikiNames.length === 0) {
    warn('无法从本机 DSH 提取 --shiki-token-* 名单，跳过 12.2')
  } else {
    for (const t of themes) {
      const code = stripCssComments(fs.readFileSync(themeSrc(t), 'utf8'))
      // ⚠️ 必须**浅/深两档各自**声明：只在一档声明会让另一档落回产品默认色。
      // 主题的结构是 body{…}（浅）与 body[data-ds-dark-theme]{…}（深），块内无嵌套花括号。
      const light = (code.match(/(?:^|\n)body\s*\{([\s\S]*?)\n\}/) || [])[1] || ''
      const dark = (code.match(/body\[data-ds-dark-theme\]\s*\{([\s\S]*?)\n\}/) || [])[1] || ''
      const declared = (n) => new RegExp(n.replace(/-/g, '\\-') + '\\s*:')
      const missingLight = shikiNames.filter((n) => !declared(n).test(light))
      const missingDark = shikiNames.filter((n) => !declared(n).test(dark))
      if (missingLight.length || missingDark.length) {
        fail(`${t}: Shiki 映射未成对 —— 浅色档缺 [${missingLight.join(', ')}] / 深色档缺 [${missingDark.join(', ')}]`)
      } else {
        ok(`${t} 覆盖全部 ${shikiNames.length} 个 --shiki-token-*（浅/深成对）`)
      }
    }
  }

  // 12.3 对话流间距：主题**不得**覆盖 --dsh-chat-flow-gap（v2.2.1 起整体让位产品五档模型）
  //      历史：v2.0.2–v2.2.0 覆盖 5px 把产品间距收紧。DSH 0.2.2-rc.1 起产品自带五档
  //      （基线 4px / response 12px / turn-process 16px / steering 起始 calc(44px + 字体增量) /
  //      running→pending-steering 0px），且直接声明恒胜继承 —— 单档继承覆盖只剩
  //      「基线 5px 比产品 4px 更松」的副作用，故改为**反向**契约。
  //      同时禁止引用 0.2.2 已删除的 [data-turn-process-answer]（原「紧凑答案」节点，无等价新属性）。
  //      flex gap 的禁令保留：产品该列间距是兄弟元素 margin-top，gap 会叠加而非替代。
  //      ⚠️ 分析前剥注释：这段历史写在主题注释里，不得误报为声明/锚点。
  for (const t of themes) {
    const code = stripCssComments(fs.readFileSync(themeSrc(t), 'utf8'))
    const block = code.match(/\[data-chat-flow\][^{]*\{[^}]*\}/)
    const flexGap = block ? /(^|\s)gap\s*:/.test(block[0]) : false
    const knobDecl = /--dsh-chat-flow-gap\s*:/.test(code)
    const deadAttr = /data-turn-process-answer/.test(code)
    if (flexGap) {
      fail(`${t}: [data-chat-flow] 用了 flex gap —— 会与产品 margin-top 叠加（间距变大），绝不能写`)
    } else if (knobDecl) {
      fail(`${t}: 覆盖了 --dsh-chat-flow-gap —— 0.2.2 起应让位产品五档间距模型（门禁 12.3 反向契约）`)
    } else if (deadAttr) {
      fail(`${t}: 引用了 DSH 0.2.2 已删除的 data-turn-process-answer（死锚点，无等价新属性）`)
    } else {
      ok(`${t} 对话流间距交还产品五档模型（不覆盖旋钮、无死锚点）`)
    }
  }

  // 12.4 字体不覆盖契约（v2.2.0 起主题完全不碰字体）
  //      为什么反过来查：产品的字体 token 与用户字体设置都由产品在 body 上声明，
  //      主题只要写 font-family（元素级也算）就会盖住用户在设置里选的字体；而主题一旦覆盖
  //      --dsw-font-family / --ds-font-family-code，就得跟着产品字体模型的每次变化改
  //      （v2.1.2 就是被 DSH 0.2.1 的字体模型改动逼着补的一次）。故 v2.2.0 全量删除，禁止再引入：
  //        · font-family 声明（含 !important、元素级、::marker）
  //        · --mdvr-sans / --mdvr-mono / --mdvr-math-font 定义或引用
  //        · 产品字体 token --dsw-font-family / --ds-font-family-code 声明
  //        · font: 简写里带字体栈（var(...) 或带引号的字体名）
  const forbiddenFont = [
    [/font-family\s*:/, 'font-family 声明'],
    [/--mdvr-(?:sans|mono|math-font)\b/, '--mdvr-* 字体变量'],
    [/--dsw-font-family\s*:|--ds-font-family-code\s*:/, '产品字体 token 声明'],
    [/^\s*font\s*:[^;]*(?:var\(|"|')/, 'font: 简写里带字体栈'],
  ]
  for (const t of themes) {
    const code = stripCssComments(fs.readFileSync(themeSrc(t), 'utf8'))
    const hits = []
    code.split('\n').forEach((line, i) => {
      for (const [re, label] of forbiddenFont) if (re.test(line)) hits.push(`行 ${i + 1} ${label}`)
    })
    if (hits.length) fail(`${t}: 主题禁止覆盖字体（字体交给产品与用户设置）—— ${hits.join('；')}`)
    else ok(`${t} 不覆盖任何字体（font-family / --mdvr-* 字体变量 / 产品字体 token 均无）`)
  }

  // 12.5 主题注释里引用的 docs/*.md 必须存在
  //      这一项刻意用**原始文本**——引用本来就写在注释里，剥注释反而查不到
  for (const t of themes) {
    const src = fs.readFileSync(themeSrc(t), 'utf8')
    const refs = [...new Set([...src.matchAll(/docs\/[A-Za-z0-9._/-]+\.md/g)].map((m) => m[0]))]
    const dead = refs.filter((r) => !fs.existsSync(path.join(root, r)))
    if (dead.length) fail(`${t}: 注释引用了不存在的文档 [${dead.join(', ')}]`)
    else if (refs.length) ok(`${t} 注释文档引用 ${refs.length} 处全部有效`)
  }

  // 12.6 文件引用胶囊锚点：产品真实类名是 .fileMention（CSS Modules :local，无下划线）。
  //      带下划线的 [class*="_fileMention_"] 在产品产物里零命中 —— v2.0.2→v2.1.1 曾是死规则。
  //      判的是**真实代码**（剥注释后）：注释里解释这段历史时提到 _fileMention_ 不得误报。
  for (const t of themes) {
    const lines = stripCssComments(fs.readFileSync(themeSrc(t), 'utf8')).split('\n')
    const bad = []
    const good = []
    lines.forEach((line, i) => {
      if (line.includes('_fileMention_')) bad.push(i + 1)
      if (/\[class\*="fileMention"\]/.test(line)) good.push(i + 1)
    })
    if (bad.length) fail(`${t}: 存在死锚点 [class*="_fileMention_"]（产品类名无下划线，永不命中）: 行 ${bad.join(', ')}`)
    else if (good.length === 0) fail(`${t}: 缺少文件引用胶囊规则 [class*="fileMention"] —— 胶囊回退产品默认链接色`)
    else ok(`${t} 文件引用胶囊锚点有效（${good.length} 处 [class*="fileMention"]）`)
  }

  // 12.8 代码块「不自动换行」锚点（v2.2.2 起）
  //      产品代码块自带 white-space:pre-wrap + word-break:break-all（0.2.1 → 0.2.2 逐字节未变），
  //      主题必须用产品的稳定全局类名 .md-code-block 把换行压回 pre —— 只挂在
  //      旧的 [class*="_markdown_"] pre code 上时，文件预览/工具卡片等非 markdown 容器里的代码块会回落到产品换行。
  //      判两层：① 该锚点下有「以 pre 为目标」的规则；② 有「以 code/span 为目标」的规则。两层都要 white-space:pre !important。
  //      ⚠️ 取目标前必须先剥掉属性选择器与 .md-code-block 字面量 ——
  //         'data-code-block-banner'、'.md-code-block' 里都含 'code'，直接对整条选择器测 /code/ 会误判。
  for (const t of themes) {
    const css = stripCssComments(fs.readFileSync(themeSrc(t), 'utf8'))
    const rules = (css.match(/\.md-code-block[^{]*\{[^}]*\}/g) || []).map((r) => {
      const k = r.indexOf('{')
      const sel = r.slice(0, k)
      const cleaned = sel.replace(/\[[^\]]*\]/g, ' ').replace(/\.md-code-block/g, ' ')
      return {
        pre: /\bpre\b/.test(cleaned),
        code: /\b(code|span)\b/.test(cleaned),
        // ⚠️ 必须连写 white-space: pre !important：只测 /!important/ 会被同规则里别的声明蒙混过关（2026-11-15 实测踩到）
        strong: /white-space:\s*pre\s*!important/.test(r.slice(k)),
      }
    })
    const okPre = rules.some((x) => x.strong && x.pre && !x.code)
    const okCode = rules.some((x) => x.strong && x.code)
    // 视图层：文件只读（[data-read]）/ diff（[data-diff]）两套视图不在 _markdown_ 容器里、也不带 md-code-block
    const viewOk = /(\[data-read\]|\[data-diff\])[^{]*:where\(pre\)\s*\{[^}]*white-space:\s*pre\s*!important/.test(css)
    if (!okPre) {
      fail(`${t}: .md-code-block 的 pre 缺少 white-space:pre !important —— 代码块会按产品默认（pre-wrap + break-all）自动换行`)
    } else if (!okCode) {
      fail(`${t}: .md-code-block 的 code/span 缺少 white-space:pre !important —— 行内 token 仍会换行`)
    } else if (!viewOk) {
      fail(`${t}: 缺少 [data-read]/[data-diff] 视图的 white-space:pre !important —— 文件只读/diff 视图的代码块仍会换行`)
    } else {
      ok(`${t} 代码块不换行锚点在（md-code-block 两层 + data-read/data-diff 视图 + 行号态变量）`)
    }
  }

  // 12.9 Markdown 容器作用域兼容（v2.4.0 起）
  //      DSH 0.4.0-rc.2 起 CSS Modules 把 .markdown 编译成 `<hash>_markdown`，旧写法 `[class*="_markdown_"]`
  //      不再命中；同时旧版仍保留 `_markdown_<hash>_<n>`。主题必须同时覆盖三种形态：旧中缀、新结尾、
  //      新类名后随其它类名的空格分隔形态，并且不能匹配 markdownPreview / markdownPayload。
  for (const t of themes) {
    const code = stripCssComments(fs.readFileSync(themeSrc(t), 'utf8'))
    const hasLegacy = /\[class\*="_markdown_"\]/.test(code)
    const hasSuffix = /\[class\$="_markdown"\]/.test(code)
    const hasSpace = /\[class\*="_markdown "\]/.test(code)
    if (!hasLegacy || !hasSuffix || !hasSpace) {
      fail(`${t}: Markdown 容器选择器缺少新旧类名兼容形态（需同时包含 [class*="_markdown_"] / [class$="_markdown"] / [class*="_markdown "]）`)
    } else {
      ok(`${t} Markdown 容器选择器同时兼容旧 _markdown_ 前缀与新 <hash>_markdown 结尾`)
    }
  }

  // 12.7 [已废弃 v2.2.0] 字体 token 的 body 组合契约
  //      v2.1.2 曾要求：两个产品字体 token 必须声明在首个 body 块内，且值拼上用户字体角色变量
  //      （--dsh-font-family-text / -code），否则 DSH 0.2.1 的 body 级直接声明会压过主题的 :root 覆盖。
  //      v2.2.0 起主题不再覆盖字体 → 该前提消失，契约作废；编号保留、不复用（12.4 已改为反向契约）。
}

// ---------- 13. 跨平台 / Desktop 兼容契约（防 v2.1.3 修好的 Windows 路径问题回归） ----------
console.log('\n13) 跨平台 / Desktop 兼容契约')
// 本节每一项都对应一个「Windows 原生 / DSH Desktop 下必坏」的真实缺陷：
//   13.1 URL→路径必须 fileURLToPath（URL.pathname 在 Windows 给出 /C:/…，空格/中文保留 %xx 编码）
//   13.2 用户主题目录必须优先用注入的 __MDVR_DSH_HOME__（不能依赖 $HOME 或 workspaceRoot 的 POSIX 形态）
//   13.3 shell 服务只能 resolve() + execute().result()（0.2.x 没有 run()，旧写法曾静默失效）
//   13.4 不得保留本机 POSIX 硬编码兜底（换机器会指到不存在的目录）
//   13.5 不得使用 POSIX 专属 shell 命令（printf / mkdir -p 在 PowerShell 下失败）
//   13.6 主题 id 必须有 Windows 保留设备名守卫（con/nul/com1… 无法作为 Windows 文件名）
//   13.7 诊断日志不得写 /tmp（Windows 没有 /tmp）
//   13.8 用户主题目录不存在时 themes.user.list 必须返回空列表（首装 / 还没建目录时不得误报失败，
//        否则客户端显示「读取用户主题失败」而实际上只是 0 个主题）
//   13.9 用户主题路径提示按真实绝对路径显示（Host 返回 dir）；未知时 Windows 必须用 %USERPROFILE%
//        形式兜底，不能只写 ~/.dsh（Windows 用户按该提示找不到目录）
{
  const hostSrc = fs.readFileSync(path.join(root, 'plugin', 'host.js'), 'utf8')
  const buildSrc = fs.readFileSync(path.join(root, 'scripts', 'build-installed.js'), 'utf8')
  const clientSrc = fs.readFileSync(path.join(root, 'plugin', 'src', 'client.core.js'), 'utf8')
  const libPath = path.join(root, 'lib', 'index.mjs')
  const libSrc = fs.existsSync(libPath) ? fs.readFileSync(libPath, 'utf8') : ''

  // 13.1 URL → 文件系统路径：必须 fileURLToPath，且生成器/产物都不得再用 URL.pathname
  const pathnameUse = /new URL\([^)]*import\.meta\.url\)\s*\.pathname/
  if (!libSrc) {
    fail('lib/index.mjs 缺失（常驻安装产物未生成，先跑 node scripts/build-installed.js）')
  } else if (pathnameUse.test(libSrc) || pathnameUse.test(buildSrc)) {
    fail('生成器/产物用 URL.pathname 当文件路径 —— Windows 盘符、空格、中文路径下包内资产全部读不到（应 fileURLToPath）')
  } else if (!/fileURLToPath/.test(libSrc) || !/fileURLToPath/.test(buildSrc)) {
    fail('生成器/产物缺少 fileURLToPath（v2.1.3 跨平台契约）')
  } else {
    ok('URL → 文件路径走 fileURLToPath（Windows 盘符 / 空格 / 中文安全）')
  }

  // 13.2 用户主题目录：包装器注入 DSH home，host 侧优先使用
  if (!/__MDVR_DSH_HOME__/.test(buildSrc)) fail('生成器未注入 __MDVR_DSH_HOME__（Windows 下用户主题目录无法定位）')
  else if (!/__MDVR_DSH_HOME__/.test(hostSrc)) fail('host.js 未使用 __MDVR_DSH_HOME__（Windows 下用户主题目录无法定位）')
  else ok('用户主题目录优先用注入的 DSH home（不依赖 $HOME / POSIX workspaceRoot）')

  // 13.3 shell 服务调用形态（DSH 0.2.x：resolve() + execute().result()，无 run()）
  if (/shellSvc\.run\(|shell\.run\(/.test(hostSrc)) {
    fail('host.js 调用了 shell.run() —— DSH 0.2.x 的 shell 服务没有 run()，该探测分支会静默失效')
  } else if (!/shellSvc\.execute\(/.test(hostSrc) || !/handle\.result\(\)/.test(hostSrc)) {
    fail('host.js 缺少 shell 探测的 execute().result()（用户主题目录解析会失去 shell 回退）')
  } else {
    ok('shell 探测走 resolve() + execute().result()（无 run() 死代码）')
  }

  // 13.4 硬编码本机 POSIX 兜底
  if (/(?:FALLBACK_USER_THEMES_DIR|FALLBACK_PROJECT_DIR)\s*=\s*'\/home\//.test(hostSrc)) {
    fail('host.js 仍硬编码本机 POSIX 路径兜底（换机器 / Windows 会指到不存在的目录）')
  } else {
    ok('无硬编码 /home/<user> 兜底')
  }

  // 13.5 POSIX 专属 shell 命令（printf / mkdir -p）
  if (/command:\s*'printf\s|command:\s*'mkdir\s+-p/.test(hostSrc)) {
    fail('host.js 使用 POSIX 专属 shell 命令（printf / mkdir -p 在 Windows PowerShell 下失败）')
  } else {
    ok('无 POSIX 专属 shell 命令（目录创建交给 fs.writeText 的原子写）')
  }

  // 13.6 Windows 保留设备名守卫（Host / Client 双端一致）
  if (!/WINDOWS_RESERVED_NAMES/.test(hostSrc) || !/WINDOWS_RESERVED_NAMES_CLIENT/.test(clientSrc)) {
    fail('主题 id 缺少 Windows 保留设备名守卫（con/nul/com1… 在 Windows 无法作为文件名；双端需一致）')
  } else {
    ok('主题 id 含 Windows 保留名守卫（Host / Client 双端）')
  }

  // 13.8 用户主题目录缺失 ≠ 读取失败：list 必须 stat 先行、缺失返回空列表
  {
    const start = hostSrc.indexOf("registerRpc('themes.user.list'")
    const end = start >= 0 ? hostSrc.indexOf("registerRpc('themes.user.get'", start) : -1
    const listBlock = start >= 0 && end > start ? hostSrc.slice(start, end) : ''
    if (!listBlock) {
      fail('找不到 themes.user.list 处理器（门禁锚点失效，检查 registerRpc 写法）')
    } else if (!/fsSvc\.stat\(/.test(listBlock)) {
      fail('themes.user.list 未先 fs.stat 判断目录是否存在 —— 首装目录还没创建时 listDir 抛 ENOENT，客户端会误报「读取用户主题失败」')
    } else if (!/ok:\s*true,\s*themes:\s*\[\]/.test(listBlock)) {
      fail('themes.user.list 缺少「目录缺失 → 返回空列表 {ok:true,themes:[]}」分支（首装会误报读取失败）')
    } else {
      ok('用户主题目录缺失按空列表处理（首装不误报读取失败）')
    }
  }

  // 13.9 用户主题路径提示：Host 返回真实目录，Client 用真实路径 / Windows 兜底
  {
    const listStart = hostSrc.indexOf("registerRpc('themes.user.list'")
    const listEnd = listStart >= 0 ? hostSrc.indexOf("registerRpc('themes.user.get'", listStart) : -1
    const listBlock = listStart >= 0 && listEnd > listStart ? hostSrc.slice(listStart, listEnd) : ''
    if (!/dir:\s*dirPath/.test(listBlock)) {
      fail('themes.user.list 未返回真实目录 dir —— 设置页无法显示 Windows 全路径（只能写 ~/.dsh）')
    } else if (!/listRes\.dir/.test(clientSrc)) {
      fail('客户端未使用 Host 返回的用户主题真实目录（Windows 用户会看到 ~/.dsh 提示）')
    } else if (!/USERPROFILE/.test(clientSrc)) {
      fail('客户端缺少 Windows 路径兜底提示（应为 %USERPROFILE%\\.dsh\\web-themes-xyy）')
    } else {
      ok('用户主题路径按真实绝对路径显示（Windows 有 %USERPROFILE% 兜底）')
    }
  }

  // 13.7 诊断日志写系统临时目录（Windows 无 /tmp）
  const tmpLiteral = /'\/tmp\/mdvr-hostboot\.log'/
  if (tmpLiteral.test(buildSrc) || tmpLiteral.test(libSrc)) {
    fail('诊断日志仍写 /tmp/mdvr-hostboot.log（Windows 无 /tmp，日志静默丢失）')
  } else if (!/tmpdir\(\)/.test(buildSrc) || !/tmpdir\(\)/.test(libSrc)) {
    warn('生成器/产物未用 os.tmpdir() 写诊断日志')
  } else {
    ok('诊断日志写 os.tmpdir()（Windows 可用）')
  }
}

// ---------- 汇总 ----------
console.log('\n[check-release] 完成: ' + (failures === 0 ? '全部通过' : failures + ' 项失败') + (warnings ? '，' + warnings + ' 项警告' : ''))
process.exit(failures === 0 ? 0 : 1)
