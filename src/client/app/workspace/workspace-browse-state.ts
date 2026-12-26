import type { RuleDiagnosticTarget } from '../../data/rule-diagnostics-session.ts'
import { createRuleCanvasRegistry } from '../../data/rule-canvas-browse.ts'

export type WorkspaceSidebar = 'modules' | 'diagnostics' | 'rules' | 'library' | 'hidden'

export interface ConfigPageBrowse {
  filter: string
  viewFilter: string
  expanded?: string
  allModules?: boolean
  moduleFilter?: string
  moduleNavigation?: string
  rulesScroll?: number
  ruleCanvas: ReturnType<typeof createRuleCanvasRegistry>
  diagnosticTarget?: RuleDiagnosticTarget
  sidebar?: WorkspaceSidebar
  publish(): void
  subscribe(listener: () => void): () => void
  revision(): number
  diagnosticReturn?: RuleDiagnosticTarget
}

export function createWorkspaceBrowseState(): ConfigPageBrowse {
  const listeners = new Set<() => void>()
  let revision = 0
  return {
    filter: '', viewFilter: 'all',
    ruleCanvas: createRuleCanvasRegistry(),
    publish() { revision++; for (const listener of listeners) listener() },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    revision: () => revision,
  }
}
