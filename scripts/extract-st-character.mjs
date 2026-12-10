#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { decodePngCharacterCard } from '../src/host/character-png.ts'

const args = process.argv.slice(2)
const input = args[0]
const output = args[1]

if (!input) {
  console.error('用法: node scripts/extract-st-character.mjs <card.png> [out.json]')
  process.exit(1)
}

try {
  const buf = readFileSync(input)
  const card = JSON.parse(decodePngCharacterCard(buf).jsonText)
  const out = output ?? (/\.png$/i.test(input) ? input.replace(/\.png$/i, '.json') : `${input}.json`)
  writeFileSync(out, JSON.stringify(card, null, 2))
  console.log(`已写入 ${out}`)
  console.log(`角色: ${card.data?.name ?? card.name ?? '(无名称)'} | spec: ${card.spec ?? 'v1'} | 在工作台「模块」页导入该 JSON 走完整转换链路`)
} catch (error) {
  console.error(`提取失败: ${error.message}`)
  process.exit(1)
}
