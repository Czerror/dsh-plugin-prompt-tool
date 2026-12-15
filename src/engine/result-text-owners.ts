import type { ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { ResultTextPlan } from './result-text.ts'

type Render = ToolDefinition['output']['render']
interface Ownership {
  owner: string
  execute: ToolDefinition['execute']
  isActive(): boolean
  failures: WeakMap<ToolExecution, string>
  project?: ToolDefinition['projectContent']
  finalize?: ToolDefinition['finalizeContent']
}
interface ResultTextOwners {
  renderers: WeakMap<Render, Ownership>
  results: WeakMap<object, { render: Render; execute: ToolDefinition['execute']; args: unknown; text: string }>
  prepared: WeakMap<ToolExecution, { plans: readonly ResultTextPlan[]; definition: ToolDefinition; result: ToolExecutionResult }>
  handled: WeakSet<ToolExecution>
  mark: typeof mark
  project?(exec: ToolExecution, result: ToolExecutionResult, definition: ToolDefinition): void
  finalize?: ToolDefinition['finalizeContent']
}

export const resultTextOwners: ResultTextOwners = {
  renderers: new WeakMap(), results: new WeakMap(), prepared: new WeakMap(), handled: new WeakSet(), mark,
}

function mark(source: ToolDefinition, owner: string, isActive: () => boolean): ToolDefinition {
  const definition = Object.defineProperties({}, Object.getOwnPropertyDescriptors(source)) as { -readonly [K in keyof ToolDefinition]: ToolDefinition[K] }
  const original = definition.output.render
  const execute = definition.execute
  const failures = new WeakMap<ToolExecution, string>()
  if (owner === '@deepseek-ai/dsh-tool-fs' || owner === '@deepseek-ai/dsh-tool-str-replace-editor') {
    definition.execute = async function (args, exec) {
      try { return await Reflect.apply(execute, this, [args, exec]) }
      catch (error) {
        const failure = error as NodeJS.ErrnoException | undefined
        if (isActive() && failure?.code === 'FS_SANDBOX_DENIED') failures.set(exec, failure.message)
        throw error
      }
    }
  }
  const render: Render = function (this: ToolDefinition['output'], ...args) {
    const content = Reflect.apply(original, this, args)
    if (isActive() && args[1] !== null && typeof args[1] === 'object' && Array.isArray(content) && content.length === 1
      && content[0]?.type === 'text' && typeof content[0].text === 'string') {
      resultTextOwners.results.set(args[1], { render, execute: definition.execute, args: args[0], text: content[0].text })
    }
    return content
  }
  const ownership: Ownership = { owner, execute: definition.execute, isActive, failures }
  resultTextOwners.renderers.set(render, ownership)
  definition.output = { ...definition.output, render }
  const project = definition.projectContent
  definition.projectContent = function (exec, result) {
    if (isActive()) resultTextOwners.project?.(exec, result, definition)
    const content = project === undefined ? undefined : Reflect.apply(project, this, [exec, result])
    return content
  }
  ownership.project = definition.projectContent
  const finalize = definition.finalizeContent
  definition.finalizeContent = function (exec, result) {
    let content
    try { content = finalize === undefined ? undefined : Reflect.apply(finalize, this, [exec, result]) }
    catch (error) { resultTextOwners.prepared.delete(exec); throw error }
    if (content !== undefined) { resultTextOwners.prepared.delete(exec); return content }
    return resultTextOwners.finalize?.(exec, result)
  }
  ownership.finalize = definition.finalizeContent
  return definition
}
