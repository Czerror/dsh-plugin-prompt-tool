export const PRE_STEP_COORDINATOR_SERVICE: string

export const DISCOVERY_SERVICE: string
export const SOUL_SELF_SERVICE: string
export const SOUL_MAINTENANCE_SERVICE: string

export const MANIFEST_CHECK_SERVICE: 'promptToolManifestCheck'
export const SESSION_ACTIVITIES_SERVICE: 'promptToolSessionActivities'

export function toolServiceName(engineModuleId: string): string
