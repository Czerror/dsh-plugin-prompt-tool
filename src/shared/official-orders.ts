export type OfficialSectionOrderName =
  | 'HARNESS_IDENTITY'
  | 'DEPLOYMENT_PERSONA_PREFIX'
  | 'PLAN_POLICY'
  | 'TEAM_POLICY'
  | 'PTC_ONLY'
  | 'FILE_REFERENCE'
  | 'TOOL_BASH'
  | 'TOOL_PWSH'
  | 'TOOL_READ'
  | 'TOOL_WRITE'
  | 'TOOL_EDIT'
  | 'TOOL_APPLY_PATCH'
  | 'TOOL_GLOB'
  | 'TOOL_GREP'
  | 'TOOL_JOBS'
  | 'TOOL_PTY'
  | 'TOOL_PTY_PANEL'
  | 'TOOL_WEB_SEARCH'
  | 'TOOL_WEB_FETCH'
  | 'TOOL_LSP'
  | 'TOOL_SESSION_QUERY'
  | 'TOOL_GOAL'
  | 'TOOL_SCHEDULE'
  | 'TOOL_WORKFLOW'
  | 'TOOL_RALPH'
  | 'TOOL_SUBAGENT'
  | 'TOOL_REPORT'
  | 'TOOL_COMPUTER_USE'
  | 'MCP_SERVERS'
  | 'TOOLS_SDK'
  | 'DELIVERABLE_FILE_REFERENCES'
  | 'STRUCTURED_OUTPUT'
  | 'HARNESS_SOURCE'
  | 'WEB_SURFACE'
  | 'DEPLOYMENT_PERSONA_SUFFIX'

export type OfficialContextOrderName =
  | 'WORKING_DIRECTORY'
  | 'SANDBOX_POLICY'
  | 'APPROVAL_POLICY'
  | 'SUBAGENT_DELEGATION'
  | 'HARNESS_SOURCE'
  | 'WEB_SURFACE'
  | 'PLUGIN_CLIS'

export interface OfficialOrderGroup<Name extends string> {
  readonly id: string
  readonly names: readonly Name[]
}

export const OFFICIAL_SECTION_ORDER_GROUPS: readonly OfficialOrderGroup<OfficialSectionOrderName>[] = [
  { id: 'identity', names: ['HARNESS_IDENTITY', 'DEPLOYMENT_PERSONA_PREFIX'] },
  { id: 'policy', names: ['PLAN_POLICY', 'TEAM_POLICY', 'PTC_ONLY', 'FILE_REFERENCE'] },
  {
    id: 'tools',
    names: [
      'TOOL_BASH', 'TOOL_PWSH', 'TOOL_READ', 'TOOL_WRITE', 'TOOL_EDIT', 'TOOL_APPLY_PATCH', 'TOOL_GLOB', 'TOOL_GREP',
      'TOOL_JOBS', 'TOOL_PTY', 'TOOL_PTY_PANEL', 'TOOL_WEB_SEARCH', 'TOOL_WEB_FETCH', 'TOOL_LSP', 'TOOL_SESSION_QUERY',
      'TOOL_GOAL', 'TOOL_SCHEDULE', 'TOOL_WORKFLOW', 'TOOL_RALPH', 'TOOL_SUBAGENT', 'TOOL_REPORT',
      'TOOL_COMPUTER_USE', 'MCP_SERVERS',
    ],
  },
  { id: 'sdk', names: ['TOOLS_SDK'] },
  { id: 'deliverable', names: ['DELIVERABLE_FILE_REFERENCES', 'STRUCTURED_OUTPUT'] },
  { id: 'closing', names: ['HARNESS_SOURCE', 'WEB_SURFACE', 'DEPLOYMENT_PERSONA_SUFFIX'] },
]

export const OFFICIAL_CONTEXT_ORDER_GROUPS: readonly OfficialOrderGroup<OfficialContextOrderName>[] = [
  {
    id: 'runtime-policy',
    names: [
      'WORKING_DIRECTORY', 'SANDBOX_POLICY', 'APPROVAL_POLICY', 'SUBAGENT_DELEGATION',
      'HARNESS_SOURCE', 'WEB_SURFACE', 'PLUGIN_CLIS',
    ],
  },
]

export interface OfficialOrderSegment {
  readonly id: string
  readonly from: number
  readonly to: number
}

export interface OfficialOrdersView {
  readonly sections: readonly OfficialOrderSegment[]
  readonly contexts: readonly OfficialOrderSegment[]
}

export interface OfficialOrderLookup {
  getSectionOrder?: (name: OfficialSectionOrderName) => number
  getContextOrder?: (name: OfficialContextOrderName) => number
}

function segmentOf<Name extends string>(
  group: OfficialOrderGroup<Name>,
  lookup: (name: Name) => number | undefined,
): OfficialOrderSegment | undefined {
  const values: number[] = []
  for (const name of group.names) {
    const value = lookup(name)
    if (typeof value === 'number' && Number.isFinite(value)) values.push(value)
  }
  if (values.length === 0) return undefined
  return { id: group.id, from: Math.min(...values), to: Math.max(...values) }
}

export function readOfficialOrderSegments(lookup: OfficialOrderLookup): OfficialOrdersView | undefined {
  const sections: OfficialOrderSegment[] = []
  for (const group of OFFICIAL_SECTION_ORDER_GROUPS) {
    const segment = segmentOf(group, (name) => lookup.getSectionOrder?.(name))
    if (segment === undefined) return undefined
    sections.push(segment)
  }
  const contexts: OfficialOrderSegment[] = []
  for (const group of OFFICIAL_CONTEXT_ORDER_GROUPS) {
    const segment = segmentOf(group, (name) => lookup.getContextOrder?.(name))
    if (segment === undefined) return undefined
    contexts.push(segment)
  }
  return { sections, contexts }
}
