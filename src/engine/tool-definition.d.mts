/** 非法定义抛 `TypeError` */
export function validateDefinition(def: unknown): void
export function delegateDependencyLookup(visible: readonly import('@deepseek-ai/dsh-tools').ToolDefinition[]): (name: string) => string | undefined

export function toolDependenciesReady(tools: unknown, definition: import('@deepseek-ai/dsh-tools').ToolDefinition, agent: unknown, toolStep: import('@deepseek-ai/dsh-tools').ToolStep): boolean
