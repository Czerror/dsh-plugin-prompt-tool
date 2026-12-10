import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const sourceRoot = join(root, 'node_modules', 'yaml')
const targetRoot = join(root, 'engine', 'vendor', 'yaml')

const packagePath = join(sourceRoot, 'package.json')
if (!existsSync(packagePath)) {
  console.error('sync-yaml-vendor: node_modules/yaml not found — run `pnpm install` first.')
  process.exit(1)
}

const sourcePackage = JSON.parse(readFileSync(packagePath, 'utf8'))
const version = typeof sourcePackage.version === 'string' ? sourcePackage.version : 'unknown'

rmSync(targetRoot, { recursive: true, force: true })
mkdirSync(targetRoot, { recursive: true })
cpSync(join(sourceRoot, 'browser', 'index.js'), join(targetRoot, 'index.js'))
cpSync(join(sourceRoot, 'browser', 'dist'), join(targetRoot, 'dist'), { recursive: true })
cpSync(join(sourceRoot, 'LICENSE'), join(targetRoot, 'LICENSE'))
writeFileSync(
  join(targetRoot, 'package.json'),
  JSON.stringify(
    {
      name: 'yaml-vendor',
      version,
      private: true,
      type: 'module',
      description: 'Vendored ESM build of npm `yaml` for the generated agent preset runtime (zero external dependency).',
      source: 'https://www.npmjs.com/package/yaml',
      vendoredFrom: 'node_modules/yaml/browser (ESM dist)',
      license: typeof sourcePackage.license === 'string' ? sourcePackage.license : 'ISC',
      repository: typeof sourcePackage.repository === 'string' ? sourcePackage.repository : 'github:eemeli/yaml',
    },
    null,
    2,
  ) + '\n',
  'utf8',
)
console.log(`sync-yaml-vendor: engine/vendor/yaml refreshed from npm yaml@${version}`)
