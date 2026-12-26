import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ReadConfig, ReadFactory } from '../engine/read-limits.ts'
import type { DelegationLimits } from '../engine/delegation-limits.ts'

export type LimitContext = Partial<Pick<ToolExecution, 'name' | 'definition' | 'toolStep'>>
interface Owner { ctx: Context; active: boolean; installed(): boolean }
export interface ReadOwner extends Owner { kind: 'read'; config: ReadConfig; apply: ReadFactory }
export type LimitOwner = ReadOwner | (Owner & { kind: keyof DelegationLimits })

const owners = new WeakMap<ToolDefinition, LimitOwner>()
const depthCalls = new AsyncLocalStorage<{ owner: Owner; value: number }>()

export function officialToolLimitOwner(definition: ToolDefinition | undefined) {
  const owner = definition && owners.get(definition)
  return owner?.active && owner.installed() ? owner : undefined
}

export function rememberToolLimitProjection(projection: ToolDefinition, owner: LimitOwner) {
  owners.set(projection, owner)
}

export function withOfficialDepth<T>(owner: Owner, value: number, run: () => T): T {
  return depthCalls.run({ owner, value }, run)
}

export const currentOfficialDepth = () => depthCalls.getStore()
