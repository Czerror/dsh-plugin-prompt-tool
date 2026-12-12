import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const version = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version
const changelog = readFileSync(new URL('CHANGELOG.md', root), 'utf8')
const sections = changelog.split(/^ {0,3}##(?:[ \t]+|$)/m).slice(1)
  .filter(section => section.startsWith(`[${version}]`))
const notes = sections[0]?.split(/\r?\n/).slice(1).join('\n').trim()
if (sections.length !== 1 || !notes) {
  process.stderr.write(`release-notes: CHANGELOG 须有且仅有一个非空的 ${version} 版本段\n`)
  process.exit(1)
}
process.stdout.write(`${notes}\n`)
