import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const version = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version
const changelog = readFileSync(new URL('CHANGELOG.md', root), 'utf8')
const sections = []
let body
let fence
for (const line of changelog.split(/\r?\n/)) {
  const heading = !fence && /^ {0,3}##(?:[ \t]+|$)(.*)$/.exec(line)
  if (heading) {
    body = heading[1].startsWith(`[${version}]`) ? [] : undefined
    if (body) sections.push(body)
    continue
  }
  body?.push(line)
  const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (!marker) continue
  const [, run, rest] = marker
  if (fence) {
    if (run.startsWith(fence) && /^[ \t]*$/.test(rest)) fence = undefined
  } else if (run.startsWith('~') || !rest.includes('`')) {
    fence = run
  }
}
const notes = sections[0]?.join('\n').trim()
if (sections.length !== 1 || !notes) {
  process.stderr.write(`release-notes: CHANGELOG 须有且仅有一个非空的 ${version} 版本段\n`)
  process.exit(1)
}
process.stdout.write(`${notes}\n`)
