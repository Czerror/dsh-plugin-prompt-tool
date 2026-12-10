import type { Context } from '@deepseek-ai/cordis'
import { NS } from '../config.ts'

interface TuiSettingsSectionDeclaration {
  ns: string
  title: string
  descriptions?: { zh?: string }
  fields: readonly {
    path: readonly string[]
    label: string
    descriptions?: { zh?: string }
    kind: 'boolean'
  }[]
}

interface TuiSettingsSectionsLike {
  register(section: TuiSettingsSectionDeclaration): () => void
}

export function settingsNamespace(ctx: Context): string {
  const entry = (ctx.fiber as { entry?: { options?: { id?: string } } }).entry
  return entry?.options?.id ?? NS
}

export function registerTuiSettingsSection(ctx: Context, ns: string): void {
  const host = ctx as unknown as {
    inject(deps: readonly string[], callback: (child: Context & { tuiSettingsSections: TuiSettingsSectionsLike }) => void): unknown
  }
  host.inject(['tuiSettingsSections'], (sctx) => {
    sctx.effect(() => sctx.tuiSettingsSections.register({
      ns,
      title: 'Prompt tool',
      descriptions: { zh: '提示词工具' },
      fields: [{
        path: ['modulesEnabled'],
        label: 'Modules enabled',
        descriptions: { zh: '启用模块' },
        kind: 'boolean',
      }],
    }))
  })
}
