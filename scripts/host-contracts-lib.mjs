import { readFileSync } from 'node:fs'
import semver from 'semver'
import ts from 'typescript'
import { HOST_CAPABILITY_PACKAGES } from '../engine/host-package.mjs'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

export const OFFICIAL_SCOPE = '@deepseek-ai/'

export const DSH_BASELINE = '0.2.3-alpha.4'

export function officialOrderContractProblems(officialSource, pluginSource) {
  const parse = (source, filename) => {
    const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true)
    if (file.parseDiagnostics.length > 0) throw new Error(filename + ': 无法解析档位声明')
    return file
  }
  const official = parse(officialSource, 'dsh-system-prompt.d.ts')
  const plugin = parse(pluginSource, 'official-orders.ts')
  const declaration = (file, name) => {
    const matches = file.statements.filter(ts.isVariableStatement)
      .flatMap((statement) => [...statement.declarationList.declarations])
      .filter((node) => ts.isIdentifier(node.name) && node.name.text === name)
    if (matches.length !== 1) throw new Error(name + ': 应有唯一档位声明')
    return matches[0]
  }
  const nameOf = (node) => {
    if (node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node))) return node.text
    throw new Error('档位声明包含非字面量键')
  }
  const unwrap = (node) => {
    while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node))) node = node.expression
    return node
  }
  const problems = []
  for (const [table, groups] of [
    ['SECTION_ORDERS', 'OFFICIAL_SECTION_ORDER_GROUPS'],
    ['CONTEXT_ORDERS', 'OFFICIAL_CONTEXT_ORDER_GROUPS'],
  ]) {
    const type = declaration(official, table).type
    if (!type || !ts.isTypeLiteralNode(type)) throw new Error(table + ': 应为档位键类型声明')
    const expected = new Set(type.members.map((member) => nameOf(member.name)))
    const array = unwrap(declaration(plugin, groups).initializer)
    if (!array || !ts.isArrayLiteralExpression(array)) throw new Error(groups + ': 应为分组数组')
    const names = array.elements.flatMap((group) => {
      if (!ts.isObjectLiteralExpression(group)) throw new Error(groups + ': 应为分组对象')
      const property = group.properties.find((entry) => entry.name && nameOf(entry.name) === 'names')
      const values = property && ts.isPropertyAssignment(property) ? unwrap(property.initializer) : undefined
      if (!values || !ts.isArrayLiteralExpression(values)) throw new Error(groups + ': 缺少 names 字面量数组')
      return values.elements.map((value) => {
        if (!ts.isStringLiteralLike(value)) throw new Error(groups + ': 档位名应为字符串字面量')
        return value.text
      })
    })
    const actual = new Set(names)
    const missing = [...expected].filter((name) => !actual.has(name)).sort()
    const extra = [...actual].filter((name) => !expected.has(name)).sort()
    if (missing.length > 0) problems.push(table + ': 插件分组缺少官方档位 ' + missing.join(', '))
    if (extra.length > 0) problems.push(table + ': 插件分组多出非官方档位 ' + extra.join(', '))
  }
  return problems
}

export function peerRangeAccepts(range, version) {
  if (typeof range !== 'string' || !semver.validRange(range) || !semver.valid(version)) return false
  return semver.satisfies(version, range, { includePrerelease: true })
}

export function isExactBaseline(version, expected) {
  if (typeof version !== 'string' || version !== expected) return false
  const parsed = semver.parse(version)
  return parsed !== null && version === `${parsed.version}${parsed.build.length > 0 ? `+${parsed.build.join('.')}` : ''}`
}

export function dependencyVersionProblems(name, section, version, selectedManifest = manifest, locked) {
  const range = selectedManifest[section]?.[name]
  const problems = []
  if (!peerRangeAccepts(range, version)) {
    problems.push(`安装版本 ${version} 不满足 ${section} 范围 ${range}`)
  }
  if (name.startsWith(`${OFFICIAL_SCOPE}dsh-`)) {
    const minimum = typeof range === 'string' && semver.validRange(range) ? semver.minVersion(range) : null
    if (minimum === null || semver.lt(minimum, DSH_BASELINE)) {
      problems.push(`声明范围必须保留最低宿主版本 ${DSH_BASELINE}`)
    }
  }
  if (locked !== undefined) {
    const lockedVersion = typeof locked.version === 'string' ? locked.version.split('(')[0] : undefined
    if (!isExactBaseline(version, lockedVersion)) problems.push(`安装版本 ${version} 不等于锁定版本 ${String(lockedVersion)}`)
    if (section !== 'peerDependencies' && locked.specifier !== range) {
      problems.push(`锁文件声明 ${String(locked.specifier)} 与 ${section} 范围 ${range} 不一致`)
    }
  }
  return problems
}

export function registryPackageProblems(name, version, lock) {
  const resolution = lock.packages?.[`${name}@${version}`]?.resolution
  if (!resolution || typeof resolution.integrity !== 'string' || resolution.integrity.length === 0) {
    return [`${name}@${version}: 缺少 registry 锁定完整性记录`]
  }
  if (resolution.type !== undefined || (resolution.tarball !== undefined && !/^https?:\/\//.test(resolution.tarball))) {
    return [`${name}@${version}: 不能使用本地源码或 tarball 锁定输入`]
  }
  return []
}

export function enginesDshProblems(range, installedVersions) {
  if (range === undefined) return []
  const problems = []
  if (typeof range !== 'string' || !semver.validRange(range)) {
    problems.push(`engines.dsh 不是合法 SemVer 范围：${JSON.stringify(range)}`)
    return problems
  }
  for (const [name, version] of Object.entries(installedVersions)) {
    if (!peerRangeAccepts(range, version)) problems.push(`engines.dsh ${range} 不接受 ${name} 的安装版本 ${version}`)
  }
  const minimum = semver.minVersion(range)
  if (minimum === null || semver.lt(minimum, DSH_BASELINE)) {
    problems.push(`engines.dsh 的下限不得低于已验证的宿主基线 ${DSH_BASELINE}`)
  }
  return problems
}

export function isRepoLocalResolution(realPath, repoRoot) {
  if (typeof realPath !== 'string' || realPath.length === 0) return false
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return false
  const normalize = (value) => value.replaceAll('\\', '/').replace(/\/+$/, '')
  const root = `${normalize(repoRoot)}/node_modules/`
  return `${normalize(realPath)}/`.startsWith(root)
}

function packageNameOf(specifier) {
  const segments = specifier.split('/')
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]
}

export function moduleImportEdges(source, filename = 'source.ts') {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true)
  const constants = new Map()
  const edges = []
  const add = (specifier, typeOnly, hostCapability = false) => {
    if (typeof specifier !== 'string' || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return
    edges.push({ name: packageNameOf(specifier), specifier, typeOnly, ...(hostCapability ? { hostCapability: true } : {}) })
  }
  const collectConstants = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isStringLiteralLike(node.initializer)) {
      constants.set(node.name.text, node.initializer.text)
    }
    ts.forEachChild(node, collectConstants)
  }
  collectConstants(file)
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const clause = node.importClause
      const bindings = clause?.namedBindings
      const typeOnly = clause?.isTypeOnly === true || (clause?.name === undefined && bindings && ts.isNamedImports(bindings)
        && bindings.elements.length > 0 && bindings.elements.every((entry) => entry.isTypeOnly))
      add(node.moduleSpecifier.text, Boolean(typeOnly))
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const typeOnly = node.isTypeOnly || (node.exportClause && ts.isNamedExports(node.exportClause)
        && node.exportClause.elements.length > 0 && node.exportClause.elements.every((entry) => entry.isTypeOnly))
      add(node.moduleSpecifier.text, Boolean(typeOnly))
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      add(node.argument.literal.text, true)
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && ['require', 'importHostPackage', 'importHostCapability'].includes(node.expression.text)))) {
      const argument = node.arguments[0]
      const hostCapability = ts.isIdentifier(node.expression) && node.expression.text === 'importHostCapability'
      if (argument && ts.isStringLiteralLike(argument)) add(argument.text, false, hostCapability)
      else if (argument && ts.isIdentifier(argument)) add(constants.get(argument.text), false, hostCapability)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return edges
}

export function moduleImports(source) {
  return [...new Set(moduleImportEdges(source).map((edge) => edge.name))].sort()
}

export function officialImports(source) {
  return moduleImports(source).filter((name) => name.startsWith(OFFICIAL_SCOPE))
}

export function importContractProblems(edge, client, selectedManifest = manifest) {
  if (!edge.name.startsWith(OFFICIAL_SCOPE)) return []
  const { name, specifier, typeOnly } = edge
  if (edge.hostCapability && !client && !typeOnly) return HOST_CAPABILITY_PACKAGES.includes(name) ? []
    : [`${specifier}: 未登记的可选宿主能力；不能绕过依赖声明`]
  const dev = selectedManifest.devDependencies?.[name]
  if (client || typeOnly) {
    const problems = dev === undefined ? [`${specifier}: 类型或浏览器输入缺少 devDependencies 声明`] : []
    if (client && !typeOnly && name.startsWith(`${OFFICIAL_SCOPE}dsh-`)) {
      problems.push(`${specifier}: Client 禁止运行时加载 Harness 包；使用本地控件、公开服务或槽位`)
    }
    return problems
  }
  if (name === '@deepseek-ai/schemastery' && selectedManifest.dependencies?.[name] !== undefined) return []
  return selectedManifest.peerDependencies?.[name] !== undefined && dev !== undefined ? []
    : [`${specifier}: Host 运行时宿主包必须声明 peerDependencies 与 devDependencies，保证共享实例`]
}
