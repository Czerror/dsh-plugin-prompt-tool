import { after } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { isFixedRegistration } from '../../src/engine/compile/execution-point.ts'

export const idlePublication = { refresh() {}, schedulePublication() {} }

/** @typedef {import('../../src/shared/rules.ts').RuleDefinition} RuleDefinition */

/**
 * @param {import('../../src/host/prompt-configs.ts').PromptConfigSpec & Pick<RuleDefinition, 'layer'>} config
 * @returns {RuleDefinition}
 */
export function fixtureRule(config) {
  const { audience, modelScope, promotion, name, enabled, group, groupScope, exclusive, ...rest } = structuredClone(config)
  const layer = rest.layer ?? 'pre-step'
  const fixed = isFixedRegistration(rest, layer)
  const payload = { ...rest, layer, ...(fixed && audience ? { audience } : {}) }
  const rule = {
    id: rest.id, layer, ...(name === undefined ? {} : { name }), ...(enabled === undefined ? {} : { enabled }),
    ...(group === undefined ? {} : { group }), ...(groupScope === undefined ? {} : { groupScope }),
    ...(exclusive === undefined ? {} : { exclusive }), then: [{ id: 'inject', kind: 'inject-text', config: payload }],
  }
  if (fixed) return rule
  const gates = []
  if (audience !== undefined && audience !== null) gates.push({ scope: { audience } })
  if (modelScope !== undefined && modelScope !== 'all') gates.push({ scope: { modelScope } })
  if (promotion !== undefined && promotion !== 'none') gates.push({ phase: { promoted: true, ...(promotion === 'include-subagents' ? { includeSubagents: true } : {}) } })
  return gates.length === 0 ? rule : { ...rule, if: gates.length === 1 ? gates[0] : { all: gates } }
}

/** @param {string} prefix */
export function isolatedHome(prefix) {
  const home = mkdtempSync(join(tmpdir(), prefix))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return { home, moduleRoot: join(home, '.prompt-tool', 'modules') }
}

/** @param {string} prefix */
export function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * @typedef {object} FakeReqInit
 * @property {unknown} [body]
 * @property {string} [raw]
 * @property {string} [method]
 * @property {string} [remoteAddress]
 * @property {Record<string, string>} [headers]
 */

/** @typedef {Readable & { method: string, socket: { remoteAddress: string }, headers: Record<string, string> }} FakeReq */

/**
 * @param {FakeReqInit} [options]
 * @returns {FakeReq}
 */
export function fakeReq({ body, raw, method = 'POST', remoteAddress = '127.0.0.1', headers = {} } = {}) {
  const payload = raw ?? (body === undefined ? '' : JSON.stringify(body))
  const stream = Readable.from(payload.length === 0 ? [] : [Buffer.from(payload, 'utf8')])
  return Object.assign(stream, {
    method,
    socket: { remoteAddress },
    headers: {
      host: 'localhost',
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
      ...headers,
    },
  })
}

/** @typedef {{ writeHead: (code: number) => void, end: (payload?: string) => void, readonly status: number, readonly body: string }} FakeRes */

/** @returns {FakeRes} */
export function fakeRes() {
  let status = 0
  let body = ''
  return {
    writeHead(code) { status = code },
    end(payload) { body = payload ?? '' },
    get status() { return status },
    get body() { return body },
  }
}

/** @typedef {(req: FakeReq, res: FakeRes) => Promise<void>} BridgeHandler */

/** @typedef {{ kind?: string, path: string, handler: BridgeHandler }} BridgeRoute */

/** @returns {{ handlers: Map<string, BridgeHandler>, register: (route: BridgeRoute) => () => void }} */
export function handlerTable() {
  const handlers = new Map()
  return {
    handlers,
    register: ({ path, handler }) => { handlers.set(path, handler); return () => { handlers.delete(path) } },
  }
}

/**
 * @typedef {object} HostScope
 * @property {(event: string, listener: (...args: unknown[]) => unknown) => () => void} on
 * @property {{ list: () => unknown[], get: (id: string) => unknown }} agents
 * @property {(name: string) => unknown} get
 * @property {{ describe: () => unknown[] }} settings
 * @property {{ register: (route: BridgeRoute) => () => void }} webServer
 * @property {(fn: () => void | (() => void)) => void} effect
 */

/**
 * @typedef {object} HostContextOptions
 * @property {() => unknown} [get]
 * @property {(fn: () => void | (() => void)) => void} [effect]
 */

/** @param {HostContextOptions} [options] */
export function makeHostContext(options = {}) {
  /** @type {Map<string, BridgeHandler>} */
  const handlers = new Map()
  /** @type {HostScope} */
  const sctx = {
    on: () => () => {},
    agents: { list: () => [], get: () => undefined },
    get: options.get ?? (() => undefined),
    settings: { describe: () => [] },
    webServer: { register: ({ path, handler }) => { handlers.set(path, handler); return () => { handlers.delete(path) } } },
    effect: options.effect ?? ((fn) => fn()),
  }
  /** @type {{ inject: (deps: string[], cb: (scope: HostScope) => void) => void }} */
  const ctx = { inject: (_deps, cb) => cb(sctx) }
  return { ctx, handlers }
}
