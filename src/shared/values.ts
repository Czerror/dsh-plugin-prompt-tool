export const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export const failureReason = (error: unknown): string => error instanceof Error ? error.message : String(error)
