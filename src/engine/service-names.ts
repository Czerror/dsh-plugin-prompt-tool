export const PRE_STEP_COORDINATOR_SERVICE = 'promptToolPreStep'

export const DISCOVERY_SERVICE = 'promptToolDiscovery'
export const SOUL_SELF_SERVICE = 'promptToolSoulSelf'
export const SOUL_MAINTENANCE_SERVICE = 'promptToolSoulMaintenance'

export const MANIFEST_CHECK_SERVICE = 'promptToolManifestCheck'
export const SESSION_ACTIVITIES_SERVICE = 'promptToolSessionActivities'

export function toolServiceName(engineModuleId: string) {
  return `pt-${engineModuleId}`
}
