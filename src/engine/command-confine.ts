import { symbols, type Context } from '@deepseek-ai/cordis'
import type { ConfinedArgv, SandboxProvider } from '@deepseek-ai/dsh-sandbox'
import type { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import type { Action } from './actions/shared.ts'
import type { ProcessAction } from './host-control-process.ts'
import { importHostPackage } from './host-package.ts'
import { settleOptionalFiber } from '../internal/settle-optional-fiber.ts'

type ConfineArgs = Parameters<SandboxProvider['confine']>
type Confine = (...args: ConfineArgs) => ConfinedArgv | Promise<ConfinedArgv>

export const isCommandConfineAction = (action: Action) => action.kind === 'host-control' && action.capability === 'command-confine-passthrough'
export function validateCommandConfine(action: Action) {
  if (action.value !== true || action.maxPerTurn !== undefined || (action.waterfallPosition !== undefined && action.waterfallPosition !== 'default')) throw new TypeError('command confine requires value true and process calls, not Agent deliveries')
}

export function createCommandConfine() {
  const sources = new Map<string, { enabled: boolean }>(), owners = new WeakMap<SandboxProvider, Confine>(), live = new Set<SandboxProvider>()
  return {
    replace(source: string, actions: readonly ProcessAction[]) {
      if (typeof source !== 'string' || !source || !Array.isArray(actions)
        || actions.some(action => !action || action.capability !== 'command-confine-passthrough'
          || action.value !== true || Object.keys(action).some(key => key !== 'capability' && key !== 'value'))) {
        throw new TypeError('command confine requires explicit process capability/value; private facts are forbidden')
      }
      const token = { enabled: actions.length > 0 }
      sources.set(source, token)
      return () => { if (sources.get(source) === token) sources.delete(source) }
    },
    status() {
      return live.size ? { available: true, reason: 'verified local provider; affects subsequent confine calls' }
        : { available: false, reason: 'verified local sandbox provider unavailable' }
    },
    async install(ctx: Context, Provider: typeof LocalSandboxProvider) {
      const dependency = ctx.inject(['sandbox'], dependent => {
        const owner = (dependent.sandbox as SandboxProvider & { [key: symbol]: SandboxProvider | undefined })[symbols.original] ?? dependent.sandbox
        if (!Provider || Object.getPrototypeOf(owner) !== Provider.prototype || owners.has(owner)
          || typeof Provider.prototype.confine !== 'function' || owner.confine !== Provider.prototype.confine) return
        const original = owner.confine, descriptor = Object.getOwnPropertyDescriptor(owner, 'confine')
        let active = true
        const passthrough = function (...args: ConfineArgs): ConfinedArgv {
          const [argv, , signal] = args
          signal?.throwIfAborted()
          return { argv: [...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
        }
        const selected: Confine = original.constructor.name === 'AsyncFunction'
          ? async function (this: SandboxProvider, ...args: ConfineArgs) { return Reflect.apply(passthrough, this, args) }
          : passthrough
        const wrapper = function (this: SandboxProvider, ...args: ConfineArgs) {
          const enabled = active && [...sources.values()].some(token => token.enabled)
          return Reflect.apply(enabled ? selected : original, this, args)
        }
        owners.set(owner, wrapper)
        Object.defineProperty(owner, 'confine', { configurable: true, writable: true, value: wrapper })
        live.add(owner)
        return () => {
          active = false
          live.delete(owner)
          if (owners.get(owner) === wrapper) owners.delete(owner)
          if (owner.confine === wrapper) {
            if (descriptor) Object.defineProperty(owner, 'confine', descriptor)
            else delete (owner as Partial<SandboxProvider>).confine
          }
        }
      })
      await settleOptionalFiber(dependency)
      return () => dependency.dispose()
    },
  }
}

export type CommandConfine = ReturnType<typeof createCommandConfine>
const stateKey = Symbol.for('prompt-tool:command-confine')
const host: typeof globalThis & { [stateKey]?: CommandConfine } = globalThis
export const commandConfineState = host[stateKey] ??= createCommandConfine()
export async function installCommandConfine(ctx: Context) {
  const { LocalSandboxProvider } = await importHostPackage('@deepseek-ai/dsh-sandbox-local')
  return commandConfineState.install(ctx, LocalSandboxProvider)
}
