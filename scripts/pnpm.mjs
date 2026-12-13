import { closeSync, openSync, readSync } from 'node:fs'

function isNativeBinary(path) {
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(4)
    if (readSync(fd, head, 0, 4, 0) < 4) return false
    const magic = head.readUInt32BE(0)
    return magic === 0x7f454c46 || magic === 0xfeedface || magic === 0xfeedfacf
      || magic === 0xcafebabe || magic === 0xcffaedfe || (head[0] === 0x4d && head[1] === 0x5a)
  } finally {
    closeSync(fd)
  }
}

export function pnpmInvocation(path, args) {
  if (/\.exe$/i.test(path) || isNativeBinary(path)) return { command: path, args }
  return { command: process.execPath, args: [path, ...args] }
}
