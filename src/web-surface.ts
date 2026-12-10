import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'

const WEB_APP_BUNDLE = '@deepseek-ai/dsh-web-app'

interface ProfileManifest {
  dsh?: { profile?: { bundles?: string[] } }
}

export function resolveProfileDir(ctx: Context): string | undefined {
  const baseUrl = ctx.baseUrl
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) return undefined
  try {
    return fileURLToPath(new URL('.', baseUrl))
  } catch {
    return undefined
  }
}

function readManifest(packagePath: string, warn: (message: string) => void): ProfileManifest | undefined {
  try {
    return JSON.parse(readFileSync(packagePath, 'utf8')) as ProfileManifest
  } catch (error) {
    warn(`prompt-tool: cannot read profile manifest ${packagePath}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

export function ensureWebSurface(ctx: Context, warn: (message: string) => void): void {
  if (ctx.get('webServer') !== undefined) return
  const notify = (message: string): void => {
    process.stderr.write(message + '\n')
    warn(message)
  }
  const profileDir = resolveProfileDir(ctx)
  if (profileDir === undefined) {
    notify(`prompt-tool: Web 服务未就绪，无法定位当前 profile；请通过官方 plugin_manager 检查或安装 ${WEB_APP_BUNDLE}`)
    return
  }
  const profileName = basename(profileDir)
  if (profileName === 'dsh-tui') return
  const manifest = readManifest(join(profileDir, 'package.json'), notify)
  const bundles = manifest?.dsh?.profile?.bundles
  const declared = Array.isArray(bundles) && bundles.includes(WEB_APP_BUNDLE)
  notify(`prompt-tool: profile "${profileName}" 的 Web 服务未就绪${declared ? '（已声明 Web bundle）' : ''}；请通过官方 plugin_manager 检查或安装 ${WEB_APP_BUNDLE}`)
}

export function scheduleWebSurfaceRepair(ctx: Context, warn: (message: string) => void): void {
  ctx.effect(() => {
    let cancelled = false
    const timer = setTimeout(() => {
      if (cancelled) return
      ensureWebSurface(ctx, warn)
    }, 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, 'prompt-tool: deferred web surface diagnosis')
}
