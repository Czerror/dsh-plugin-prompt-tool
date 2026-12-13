export function hostResolutionBases(entry?: string, self?: string): string[]
export function resolveHostPackage(id: string, entry?: string, self?: string): string
export function importHostPackage(id: string, entry?: string, self?: string): Promise<unknown>
export const HOST_CAPABILITY_PACKAGES: readonly string[]
export function importHostCapability(id: string): Promise<unknown>
