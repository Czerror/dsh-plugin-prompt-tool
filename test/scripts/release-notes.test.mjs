import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const heading = '## [1.2.3]'
const example = '````md\n```\n## 示例\n`````\n后续正文'
for (const [name, changelog, expected] of [
  ['短围栏不能提前结束示例', `${heading}\n${example}\n## 附录\n其他内容`, `${example}\n`],
  ['波浪线围栏内的版本不计重复', `~~~md\r\n${heading}\r\n~~~\r\n${heading}\r\n正文`, '正文\n'],
  ['普通二级标题截断正文', `${heading}\n正文\n## 附录\n其他内容`, '正文\n'],
  ['单个带日期版本', `${heading} - 2030-01-01\n\n- 条目\n`, '- 条目\n'],
  ['末尾版本无尾换行', `## [Unreleased]\n待发布\n${heading}\n末尾`, '末尾\n'],
  ['只取中间版本', `## [1.2.30]\n新\n${heading}\n中\n## [1.2.2]\n旧`, '中\n'],
  ['CRLF 保留下级标题与段间空行', `${heading}\r\n### 修复\r\n\r\n- A\r\n`, '### 修复\n\n- A\n'],
  ['行内标记与无分隔符的井号保留', `${heading}\nA ## B\n##C`, 'A ## B\n##C\n'],
  ['缺少目标版本', '## [1.2.30]\n其他\n### [1.2.3]\n下级', null],
  ['重复版本即使一段为空也拒绝', `${heading}\n内容\n${heading}\n`, null],
  ['空白正文', `${heading}\n \t\n`, null],
  ['附录不能充当空版本正文', `${heading}\n\n## 附录\n其他内容`, null],
]) {
  test(`release-notes CLI：${name}`, t => {
    const cwd = mkdtempSync(join(tmpdir(), 'pt-release-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    mkdirSync(join(cwd, 'scripts'))
    const script = 'scripts/release-notes.mjs'
    copyFileSync(new URL(`../../${script}`, import.meta.url), join(cwd, script))
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '1.2.3' }))
    writeFileSync(join(cwd, 'CHANGELOG.md'), changelog)

    const result = spawnSync(process.execPath, [script], { cwd, encoding: 'utf8', timeout: 5000 })
    assert.ifError(result.error)
    assert.equal(result.status, expected === null ? 1 : 0, result.stderr)
    assert.equal(result.stdout, expected ?? '')
    if (expected === null) assert.match(result.stderr, /1\.2\.3/)
    else assert.equal(result.stderr, '')
  })
}
