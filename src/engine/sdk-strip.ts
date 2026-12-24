import { parseSdk } from '../shared/sdk-declarations.ts'

export const SDK_SECTION_NAME = 'tools:sdk'

export function sdkToolNames(text: unknown): string[] {
  return typeof text === 'string' ? parseSdk(text)?.names() ?? [] : []
}

export function partitionSdkDeclarations(text: string, names: ReadonlySet<string>) {
  if (!names.size) return undefined
  const extensions = new Map<string, string>()
  const base = parseSdk(text)?.strip(names, extensions)
  return base !== undefined && extensions.size ? { base, extensions } : undefined
}

export function stripSdkDeclarations(text: string, names: ReadonlySet<string> | readonly string[]) {
  const strip = 'has' in names ? names : new Set(names)
  return strip.size ? parseSdk(text)?.strip(strip) ?? text : text
}
