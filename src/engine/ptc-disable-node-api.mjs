import { Context, symbols } from '@deepseek-ai/cordis'
import { importHostCapability } from './host-package.mjs'
import { observeProgramRuntimeInstance } from './tool-registry-root.mjs'

export const isPtcDisableNodeApiAction = action => action?.kind === 'host-control' && action.capability === 'ptc-disable-node-api'

export function validatePtcDisableNodeApi(action) {
  if (
    !action
    || action.capability !== 'ptc-disable-node-api'
    || typeof action.value !== 'boolean'
    || action.maxPerTurn !== undefined
    || (action.waterfallPosition !== undefined && action.waterfallPosition !== 'default')
  ) {
    throw new TypeError('ptc-disable-node-api requires boolean value and process calls, not Agent deliveries')
  }
}

function buildConfigKey(config) {
  return JSON.stringify({
    disableNodeApi: Boolean(config.disableNodeApi),
    executionMode: config.executionMode ?? 'persistent-in-memory',
    replScoped: config.replScoped ?? null,
    scriptPersistence: Boolean(config.scriptPersistence),
    timeoutMs: config.timeoutMs ?? null,
    maxTimeoutMs: config.maxTimeoutMs ?? null,
    maxOutputBytes: config.maxOutputBytes ?? null,
    maxOldGenerationSizeMb: config.maxOldGenerationSizeMb ?? null,
    maxMessageBytes: config.maxMessageBytes ?? null,
    maxPendingCalls: config.maxPendingCalls ?? null,
    stopGraceMs: config.stopGraceMs ?? null,
    graceMs: config.graceMs ?? null,
    launch: config.launch ?? null,
  })
}

export function createPtcDisableNodeApi() {
  const sources = new Map()
  const installations = new Set()

  const desiredState = () => {
    let hasTrue = false
    let hasFalse = false
    for (const token of sources.values()) {
      if (token.hasTrue) hasTrue = true
      if (token.hasFalse) hasFalse = true
    }
    if (hasTrue && hasFalse) return { conflict: true, desired: undefined }
    if (hasTrue) return { conflict: false, desired: true }
    if (hasFalse) return { conflict: false, desired: false }
    return { conflict: false, desired: undefined }
  }

  const reconcileAll = () => {
    for (const installation of installations) installation.reconcile()
  }

  return {
    replace(source, actions) {
      if (typeof source !== 'string' || !source || !Array.isArray(actions)
        || actions.some(action => !action || action.capability !== 'ptc-disable-node-api'
          || typeof action.value !== 'boolean' || Object.keys(action).some(key => key !== 'capability' && key !== 'value'))) {
        throw new TypeError('ptc-disable-node-api requires explicit process capability/value; private facts are forbidden')
      }
      const token = {
        hasTrue: actions.some(action => action.value === true),
        hasFalse: actions.some(action => action.value === false),
      }
      sources.set(source, token)
      reconcileAll()
      return () => {
        if (sources.get(source) === token) {
          sources.delete(source)
          reconcileAll()
        }
      }
    },

    status() {
      const { conflict } = desiredState()
      if (conflict) {
        return { available: false, reason: 'conflicting ptc-disable-node-api values (both true and false declared)' }
      }
      if (installations.size === 0) {
        return { available: false, reason: 'verified official NodePtcRuntime unavailable' }
      }
      for (const installation of installations) {
        const current = installation.status()
        if (!current.available) return current
      }
      const [first] = installations
      return first.status()
    },

    async settled() {
      await Promise.allSettled([...installations].map(installation => installation.settled()))
    },

    async install(ctx, NodePtcRuntimeClass) {
      if (!ctx || typeof NodePtcRuntimeClass !== 'function') {
        throw new TypeError('ptc-disable-node-api install requires a Context and NodePtcRuntime class')
      }
      const root = ctx[Context.root]
      const managedFibers = new WeakSet()
      const retiring = new Set()
      let current
      let officialObserve
      let constructing = false
      let reconciling = false
      let disposed = false
      let lastError

      const unwrap = value => value?.[symbols.original] ?? value
      const isOfficialInstance = value => {
        const raw = unwrap(value)
        return raw != null && (Object.getPrototypeOf(raw) === NodePtcRuntimeClass.prototype || raw instanceof NodePtcRuntimeClass)
      }

      const findOfficialRuntime = () => {
        const targetIsolate = ctx[Context.isolate].ptcRuntime
        const matches = []
        for (const runtime of ctx.registry.values()) {
          for (const fiber of runtime.fibers) {
            if (fiber.uid === null || fiber.state !== 2 || managedFibers.has(fiber)) continue
            for (const provision of fiber.provisions) {
              if (provision.name === 'ptcRuntime' && provision.isolate === targetIsolate && isOfficialInstance(provision.value)) {
                matches.push({ fiber, instance: unwrap(provision.value) })
              }
            }
          }
        }
        if (matches.length !== 1) return undefined
        const [{ fiber, instance }] = matches
        const rawConfig = fiber.effectiveConfig ?? fiber.config
        if (rawConfig === null || typeof rawConfig !== 'object') return undefined
        const baseConfig = fiber.effectiveConfig !== undefined
          ? { ...fiber.effectiveConfig }
          : typeof NodePtcRuntimeClass.Config === 'function'
            ? NodePtcRuntimeClass.Config({ ...rawConfig })
            : { ...rawConfig }
        return {
          fiber,
          instance,
          targetIsolate,
          baseConfig,
          executionMode: baseConfig.executionMode ?? 'persistent-in-memory',
          baselineDisableNodeApi: Boolean(baseConfig.disableNodeApi),
        }
      }

      const retireCurrent = () => {
        if (current === undefined) return
        const prev = current
        current = undefined
        prev.releaseObserve()
        const task = Promise.resolve(prev.scope.dispose())
          .catch(error => {
            ctx.logger?.warn?.('ptc-disable-node-api: 释放旧受管运行时失败：%s', error?.message ?? error)
          })
          .finally(() => { retiring.delete(task) })
        retiring.add(task)
      }

      const reconcile = () => {
        if (disposed || reconciling) return
        reconciling = true
        try {
          const { conflict, desired } = desiredState()
          const official = findOfficialRuntime()
          if (official?.instance !== officialObserve?.instance) {
            officialObserve?.release()
            officialObserve = official === undefined
              ? undefined
              : { instance: official.instance, release: observeProgramRuntimeInstance(root, official.instance) }
          }
          if (
            conflict
            || official === undefined
            || (desired === true && official.executionMode === 'per-call')
            || desired === undefined
            || desired === official.baselineDisableNodeApi
          ) {
            retireCurrent()
            lastError = undefined
            return
          }
          const nextConfig = { ...official.baseConfig, disableNodeApi: desired }
          const configKey = buildConfigKey(nextConfig)
          if (
            current !== undefined
            && current.officialFiber === official.fiber
            && current.officialInstance === official.instance
            && current.configKey === configKey
            && current.scope.uid !== null
          ) {
            lastError = undefined
            return
          }
          retireCurrent()
          const isolatedCtx = official.fiber.ctx.isolate('ptcRuntime')
          const isolatedKey = isolatedCtx[Context.isolate].ptcRuntime
          let scope
          constructing = true
          try {
            scope = isolatedCtx.plugin(function ptcDisableNodeApiManaged() {})
            managedFibers.add(scope.ctx.fiber)
            const instance = new NodePtcRuntimeClass(scope.ctx, nextConfig)
            const releaseObserve = observeProgramRuntimeInstance(root, instance)
            current = {
              configKey,
              scope,
              instance,
              officialFiber: official.fiber,
              officialInstance: official.instance,
              targetIsolate: official.targetIsolate,
              isolatedKey,
              releaseObserve,
            }
            lastError = undefined
          } catch (error) {
            lastError = error
            if (scope !== undefined) {
              const task = Promise.resolve(scope.dispose())
                .catch(() => {})
                .finally(() => { retiring.delete(task) })
              retiring.add(task)
            }
          } finally {
            constructing = false
          }
        } finally {
          reconciling = false
        }
      }

      const selectRuntime = (caller, service) => {
        if (disposed || constructing || current === undefined || current.scope.uid === null) return service
        const callerIsolate = caller?.[Context.isolate]?.ptcRuntime
        if (callerIsolate !== current.targetIsolate || callerIsolate === current.isolatedKey || managedFibers.has(caller?.fiber)) {
          return service
        }
        if (unwrap(service) !== current.officialInstance) return service
        return current.instance
      }

      const offInternalGet = root.on('internal/get', (caller, name, _error, next) => {
        const service = next()
        if (name !== 'ptcRuntime' || service === undefined) return service
        const selected = selectRuntime(caller, service)
        return selected === service ? service : caller.reflect.trace(selected)
      }, { global: true })

      const reflect = root.reflect
      const reflectGetDescriptor = Object.getOwnPropertyDescriptor(reflect, 'get')
      const originalReflectGet = reflect.get
      const wrappedReflectGet = function (name, strict) {
        const result = Reflect.apply(originalReflectGet, this, [name, strict])
        if (name !== 'ptcRuntime' || result === undefined) return result
        const caller = this?.ctx ?? root
        const selected = selectRuntime(caller, result)
        return selected === result ? result : caller.reflect.trace(selected)
      }
      if (reflectGetDescriptor === undefined ? Object.isExtensible(reflect) : reflectGetDescriptor.configurable) {
        Object.defineProperty(reflect, 'get', { configurable: true, writable: true, value: wrappedReflectGet })
      }

      const listeners = ['internal/plugin', 'internal/status', 'internal/service'].map(event => root.on(event, () => {
        if (!constructing && !disposed) reconcile()
      }, { global: true }))
      listeners.push(root.on('internal/update', () => {
        queueMicrotask(() => {
          if (!constructing && !disposed) reconcile()
        })
      }, { global: true }))

      const installation = {
        reconcile,
        status() {
          const { conflict, desired } = desiredState()
          if (conflict) {
            return { available: false, reason: 'conflicting ptc-disable-node-api values (both true and false declared)' }
          }
          const official = findOfficialRuntime()
          if (official === undefined) {
            return { available: false, reason: 'verified official NodePtcRuntime unavailable' }
          }
          if (desired === true && official.executionMode === 'per-call') {
            return { available: false, reason: 'ptc-disable-node-api: true is incompatible with executionMode: per-call' }
          }
          if (lastError !== undefined) {
            return { available: false, reason: `failed to initialize managed NodePtcRuntime: ${lastError?.message ?? String(lastError)}` }
          }
          return {
            available: true,
            reason: current !== undefined ? 'verified managed NodePtcRuntime active' : 'verified official NodePtcRuntime active',
          }
        },
        async settled() {
          while (retiring.size > 0) await Promise.allSettled(retiring)
        },
        async dispose() {
          if (disposed) return installation.settled()
          disposed = true
          retireCurrent()
          officialObserve?.release()
          officialObserve = undefined
          offInternalGet()
          for (const off of listeners) off()
          if (reflect.get === wrappedReflectGet) {
            if (reflectGetDescriptor === undefined) delete reflect.get
            else Object.defineProperty(reflect, 'get', reflectGetDescriptor)
          }
          installations.delete(installation)
          await installation.settled()
        },
      }

      installations.add(installation)
      reconcile()
      return () => installation.dispose()
    },
  }
}

export const ptcDisableNodeApiState = globalThis[Symbol.for('prompt-tool:ptc-disable-node-api')] ??= createPtcDisableNodeApi()

export async function installPtcDisableNodeApi(ctx) {
  const { NodePtcRuntime } = await importHostCapability('@deepseek-ai/dsh-ptc-runtime-node')
  return ptcDisableNodeApiState.install(ctx, NodePtcRuntime)
}
