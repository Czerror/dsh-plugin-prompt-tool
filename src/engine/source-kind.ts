const PLUGIN_KIND_PREFIX = 'plugin:'

export const pluginKind = (owner: string) => `${PLUGIN_KIND_PREFIX}${owner}`

export const pluginOwner = (kind: unknown) => typeof kind === 'string' && kind.startsWith(PLUGIN_KIND_PREFIX)
  ? kind.slice(PLUGIN_KIND_PREFIX.length)
  : undefined

export const isPluginKind = (kind: unknown) => kind === 'plugin'
  || (typeof kind === 'string' && kind.startsWith(PLUGIN_KIND_PREFIX))
