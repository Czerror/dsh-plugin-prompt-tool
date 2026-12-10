import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { parse } from 'yaml'
import {
  OFFICIAL_SCOPE,
  peerRangeAccepts,
  dependencyVersionProblems,
  registryPackageProblems,
  enginesDshProblems,
  isRepoLocalResolution,
  moduleImportEdges,
  importContractProblems,
  officialOrderContractProblems,
} from './host-contracts-lib.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const lock = parse(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'))
const lockedImporter = lock.importers?.['.'] ?? {}

const failures = []
const rows = []

const visited = new Set()
function verifyGraph(directory) {
  const actual = realpathSync(directory)
  if (visited.has(actual)) return
  visited.add(actual)
  const pkg = JSON.parse(readFileSync(join(actual, 'package.json'), 'utf8'))
  failures.push(...registryPackageProblems(pkg.name, pkg.version, lock))
  const resolver = createRequire(join(actual, 'package.json'))
  for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.peerDependencies })) {
    if (!name.startsWith(OFFICIAL_SCOPE) && name !== '@earendil-works/pi-ai') continue
    let path
    try {
      path = (resolver.resolve.paths(name) ?? []).map(base => join(base, name)).find(base => existsSync(join(base, 'package.json')))
      if (!path) throw new Error('missing package')
    } catch {
      if (!pkg.peerDependenciesMeta?.[name]?.optional) failures.push(`${pkg.name}: 无法解析 ${name}`)
      continue
    }
    const dependency = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    if (dependency.name !== name || !peerRangeAccepts(range, dependency.version)) failures.push(`${pkg.name}: ${name}@${dependency.version} 不满足 ${range}`)
    if (!isRepoLocalResolution(realpathSync(path), root)) failures.push(`${pkg.name}: ${name} 不在根安装图`)
    verifyGraph(path)
  }
}

function installedPackage(name) {
  const dir = join(root, 'node_modules', ...name.split('/'))
  const file = join(dir, 'package.json')
  if (!existsSync(file)) return undefined
  let version
  try {
    version = JSON.parse(readFileSync(file, 'utf8')).version
  } catch (error) {
    failures.push(`${name}: package.json 无法解析（${String(error?.message ?? error)}）`)
    return undefined
  }
  return { dir, version, name: JSON.parse(readFileSync(file, 'utf8')).name, realPath: realpathSync(dir) }
}

function shortTarget(target) {
  const relativeTarget = relative(root, target)
  return relativeTarget.startsWith('..') ? target : relativeTarget
}

for (const section of ['peerDependencies', 'devDependencies', 'dependencies']) {
  for (const [name, range] of Object.entries(manifest[section] ?? {})) {
    if (!name.startsWith(OFFICIAL_SCOPE)) continue
    const installed = installedPackage(name)
    if (installed === undefined) {
      failures.push(`${section}.${name}: 未安装（node_modules/${name} 缺失）`)
      rows.push({ name, section, range, version: '—', target: '未解析', status: '缺少安装' })
      continue
    }

    const locked = section === 'peerDependencies'
      ? lockedImporter.devDependencies?.[name] ?? lockedImporter.dependencies?.[name]
      : lockedImporter[section]?.[name] ?? lockedImporter.dependencies?.[name]
    const problems = dependencyVersionProblems(name, section, installed.version, manifest, locked)
    if (installed.name !== name) problems.push(`安装包名不匹配：${installed.name}`)
    if (locked === undefined) problems.push('锁文件缺少直接依赖记录')
    if (!isRepoLocalResolution(installed.realPath, root)) {
      problems.push(`解析目标在仓库 node_modules 之外（${installed.realPath}）`)
    }
    verifyGraph(installed.dir)
    if (problems.length > 0) failures.push(`${section}.${name}: ${problems.join('；')}`)
    rows.push({
      name,
      section,
      range,
      version: installed.version,
      target: shortTarget(installed.realPath),
      status: problems.length > 0 ? 'FAIL' : 'ok',
    })
  }
}

const sourceFiles = globSync(['src/**/*', 'engine/**/*'], {
  cwd: root, exclude: ['**/node_modules/**', '**/lib/**', '**/dist/**'],
}).filter((file) => /\.(?:[cm]?[jt]s|tsx)$/.test(file)).map(file => join(root, file))
for (const file of sourceFiles) {
  const local = relative(root, file).replaceAll('\\', '/')
  for (const edge of moduleImportEdges(readFileSync(file, 'utf8'), file)) {
    for (const problem of importContractProblems(edge, local.startsWith('src/client/'), manifest)) {
      failures.push(`${local}: ${problem}`)
    }
  }
}

for (const name of manifest.dsh?.client?.inject ?? []) {
  if (manifest.devDependencies?.[name] === undefined) {
    failures.push(`dsh.client.inject: ${name} 缺少 devDependencies 声明`)
  }
}
for (const specifier of manifest.dsh?.client?.external ?? []) {
  if (specifier.startsWith(`${OFFICIAL_SCOPE}dsh-`)) {
    failures.push(`dsh.client.external: 禁止把 Harness 功能包 ${specifier} 作为运行时模块请求`)
  }
}

const dshVersions = {}
for (const [name] of Object.entries(manifest.devDependencies ?? {})) {
  if (!name.startsWith(`${OFFICIAL_SCOPE}dsh-`)) continue
  const installed = installedPackage(name)
  if (installed !== undefined) dshVersions[name] = installed.version
}
for (const problem of enginesDshProblems(manifest.engines?.dsh, dshVersions)) {
  failures.push(`engines.dsh: ${problem}`)
}

const promptPackage = installedPackage('@deepseek-ai/dsh-system-prompt')
if (promptPackage !== undefined) {
  try {
    const promptManifest = JSON.parse(readFileSync(join(promptPackage.dir, 'package.json'), 'utf8'))
    const typesFile = promptManifest.types
    if (typeof typesFile !== 'string') throw new Error('发布包缺少 types 入口')
    const officialSource = readFileSync(join(promptPackage.dir, typesFile), 'utf8')
    const pluginSource = readFileSync(join(root, 'src/shared/official-orders.ts'), 'utf8')
    for (const problem of officialOrderContractProblems(officialSource, pluginSource)) {
      failures.push(`official-orders: ${problem}`)
    }
    console.log(`官方档位来源：@deepseek-ai/dsh-system-prompt@${promptPackage.version} ${shortTarget(realpathSync(join(promptPackage.dir, typesFile)))}`)
  } catch (error) {
    failures.push(`official-orders: 无法验证发布类型（${String(error?.message ?? error)}）`)
  }
}

const width = (values) => values.reduce((max, value) => Math.max(max, value.length), 0)
const columns = ['包', '声明', '范围', '安装版本', '解析目标', '状态']
const nameWidth = width([columns[0], ...rows.map((row) => row.name)])
const sectionWidth = width([columns[1], ...rows.map((row) => row.section)])
const rangeWidth = width([columns[2], ...rows.map((row) => row.range)])
const versionWidth = width([columns[3], ...rows.map((row) => row.version)])
const targetWidth = width([columns[4], ...rows.map((row) => row.target)])
console.log(
  [columns[0].padEnd(nameWidth), columns[1].padEnd(sectionWidth), columns[2].padEnd(rangeWidth), columns[3].padEnd(versionWidth), columns[4].padEnd(targetWidth), columns[5]].join('  '),
)
for (const row of rows) {
  console.log(
    [row.name.padEnd(nameWidth), row.section.padEnd(sectionWidth), row.range.padEnd(rangeWidth), row.version.padEnd(versionWidth), row.target.padEnd(targetWidth), row.status].join('  '),
  )
}
console.log(`\n检查官方包 ${rows.length} 个；失败 ${failures.length} 项。`)
for (const failure of failures) console.error(`- ${failure}`)
if (failures.length > 0) process.exitCode = 1
