import type { ToolDefinition, ToolStep as HostToolStep } from '@deepseek-ai/dsh-tools'
import type { AssembleContext, PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
export interface ToolStep {
  status: 'pending' | 'sealed' | 'closed'
  modelSelection: AssembleContext['modelSelection']
  allowed?: ReadonlySet<string>
  toolStep: HostToolStep
  toolSet: { view(scope: object): ReadonlyMap<string, ToolDefinition> }
}
export function toolStepOf(toolSet: unknown, agent: unknown): ToolStep | undefined
export function hasToolStep(toolSet: unknown): boolean
export function associateToolStep(original: object, wrapped: object, agent: object, step: ToolStep): void
/** null 表示同一 selection 对同 Agent 存在歧义；不得改读最新步骤。 */
export function toolStepFor(context: unknown, agent?: unknown): ToolStep | null | undefined
export function associateToolSelection(selection: unknown, agent: object, step: ToolStep): void
export function toolStepContext<T>(context: T): T
export function associateToolAssembly(assembly: PromptAssembly, agent: object, step: ToolStep): void
export function toolAssemblyContext(assembly: PromptAssembly, context: AssembleContext): AssembleContext | undefined
export function beginToolCatalog(context: AssembleContext): void
export function deferToolCatalog(context: AssembleContext, render: (assembly: PromptAssembly) => Promise<void>): boolean
export function settleToolCatalog(assembly: PromptAssembly, context: AssembleContext): Promise<void>
export function toolCatalogNames(context: unknown): ReadonlySet<string> | null | undefined
export function toolScopeSnapshot(tools: import('@deepseek-ai/dsh-tools').default, agent?: object): {
  visible: readonly import('@deepseek-ai/dsh-tools').ToolDefinition[]
  complete: boolean
}
export function toolScopeReady(snapshot: ReturnType<typeof toolScopeSnapshot> | undefined,
  report: (state: 'waiting' | 'unavailable', detail: string) => void, subject: string): snapshot is ReturnType<typeof toolScopeSnapshot>

export function currentToolExecution(): import('@deepseek-ai/dsh-tools').ToolExecution | undefined
export function programRootFor(tools: unknown, agent: unknown): { registry: object; source: { get(name: string, agent: unknown): ToolDefinition | undefined } } | undefined
export function deferToolWire(context: unknown, project: (assembly: PromptAssembly) => PromptAssembly): void
export function installStandaloneToolWire(ctx: import('@deepseek-ai/cordis').Context): () => void
export function executableToolDefinition(tools: unknown, name: string, agent: unknown, toolStep: HostToolStep): ToolDefinition | undefined
