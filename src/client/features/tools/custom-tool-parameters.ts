export function patchToolParameter(
  spec: Record<string, unknown>,
  patch: { type?: string; required?: boolean; description?: string },
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...spec, ...patch }
  if (patch.required === false) delete next.required
  if (patch.type !== undefined) {
    const currentType = spec.type ?? (Array.isArray(spec.oneOf) ? 'oneOf' : undefined)
    if (currentType !== patch.type) {
      for (const key of ['properties', 'additionalProperties', 'items', 'oneOf', 'enum', 'const']) delete next[key]
    }
    if (patch.type === 'object') next.additionalProperties ??= true
    if (patch.type === 'array') next.items ??= { type: 'json' }
    if (patch.type === 'oneOf') {
      delete next.type
      next.oneOf ??= [{ type: 'string' }, { type: 'number' }]
    }
  }
  return next
}
