export function isReservedInterpolationName(key: unknown): boolean

export function normalizeMacroSyntax(text: string): string

export function interpolateVariables(text: string, variables: Readonly<Record<string, unknown>>, session?: unknown, keep?: ReadonlySet<string>, sourceId?: string, literalKeys?: ReadonlySet<string>): string

export function stripUnresolvedRefs(text: string, keep?: ReadonlySet<string>): { text: string; stripped: string[] }
