import { globSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, posix, resolve as resolvePath, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { UserConfig } from 'tsdown'
import { transform } from 'lightningcss'

const PLUGIN_ID = 'dsh-plugin-prompt-tool'

const CLIENT_EXTERNALS = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client',
  '@deepseek-ai/cordis',
]

const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'
const CSS_RUNTIME = '\0prompt-tool-styles'

const engineEntries = Object.fromEntries(globSync('src/engine/**/*.ts').map(file => [
  file.split(sep).slice(1).join('/').slice(0, -3), file,
]))

const engineAliases = {
  'conditions/operators': ['COMPOSITE_OPERATORS', 'anchor-match'],
  'conditions/scope': ['createScopePredicate', 'conditions/session'],
  'conditions/memory': ['createMemoryPredicate', 'conditions/manifest'],
  'dsh-home': ['resolveDshHome', 'path-safety'],
  'env-safety': ['SENSITIVE_ENV_RE, SAFE_ENV_KEYS', 'machine-paths'],
  'fixed-registration': ['isFixedRegistration', 'compile/execution-point'],
  'generation-recovery-coordinator': ['recoveryCoordinator', 'generation-recovery'],
  'generation-recovery-maintenance': ['recoveryCompactionOf', 'generation-recovery'],
  record: ['record', 'registry/definitions'],
  'source-kind': ['pluginKind, pluginOwner, isPluginKind', 'delivery'],
  strategies: ['bindResolver', 'actions/content'],
  'strategy-ids': ['CONTEXT_ACTIVATION_STRATEGY', 'registry/definitions'],
} as const

async function writeEngineExports() {
  const physical = ['rule-spec', 'schema', 'context-activation', 'actions/catalog', 'conditions/index', 'conditions/subject', 'host-control-catalog']
  for (const id of physical) {
    const file = `engine/${id}.mjs`
    await mkdir(dirname(file), { recursive: true })
    const target = posix.relative(posix.dirname(file), 'lib/' + file)
    await writeFile(file, `export * from '${target}'\n`)
  }
  for (const [id, [names, target]] of Object.entries(engineAliases)) {
    const file = `lib/engine/${id}`
    const relative = posix.relative(posix.dirname(file), 'lib/engine/' + target)
    const line = `export { ${names} } from '${relative.startsWith('.') ? relative : './' + relative}.mjs'\n`
    await writeFile(file + '.mjs', line)
    await writeFile(file + '.d.mts', line)
  }
}

const lib: UserConfig = {
  name: PLUGIN_ID,
  hooks: { 'build:done': writeEngineExports },
  entry: { index: 'src/index.ts', ...engineEntries },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  dts: true,
  clean: true,
  deps: {
    neverBundle: ['@deepseek-ai/cordis'],
    onlyBundle: [],
    dts: { neverBundle: [/^@deepseek-ai\//] },
  },
}

const client: UserConfig = {
  name: `${PLUGIN_ID}/client`,
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  // 宿主的 ModuleLoader 用 require 调用客户端 factory，并读取 module.exports。
  checks: { legacyCjs: false },
  platform: 'browser',
  dts: false,
  sourcemap: true,
  clean: true,
  deps: {
    neverBundle: CLIENT_EXTERNALS,
    alwaysBundle: (id: string) => (CLIENT_EXTERNALS.includes(id) ? undefined : true),
    onlyBundle: ['clsx'],
  },
  define: {
    'process.env': '{}',
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
  },
  plugins: [{
    name: 'dsh-css-modules-inline',
    resolveId(source: string, importer: string | undefined) {
      if (source === 'virtual:prompt-tool-styles') return CSS_RUNTIME
      if (!source.endsWith('.module.css')) return null
      const abs = importer !== undefined ? resolvePath(dirname(importer), source) : source
      return CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId: string) {
      if (virtualId === CSS_RUNTIME) return [
        `import { installClientStyles } from ${JSON.stringify(fileURLToPath(new URL('./src/client/styles.ts', import.meta.url)).replaceAll('\\', '/'))};`,
        'export const sheets = [];',
        'export function install() { return installClientStyles(sheets); }',
      ].join('\n')
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code, exports: cssExports } = transform({
        filename: fileId,
        code: source,
        cssModules: { pattern: 'pt_[hash]_[local]' },
        minify: true,
      })
      const classMap: Record<string, string> = {}
      for (const [local, exp] of Object.entries(cssExports ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        classMap[local] = exp.name
      }
      return [
        'import { sheets } from "virtual:prompt-tool-styles";',
        `sheets.push(${JSON.stringify(code.toString())});`,
        `export default ${JSON.stringify(classMap)};`,
      ].join('\n')
    },
  }],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

export default [lib, client]
