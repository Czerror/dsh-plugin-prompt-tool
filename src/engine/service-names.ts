export const PRE_STEP_COORDINATOR_SERVICE = 'promptToolPreStep'

export const DISCOVERY_SERVICE = 'promptToolDiscovery'
export const MEMORY_CONTEXT_SERVICE = 'promptToolMemoryContext'
export const MEMORY_MAINTENANCE_SERVICE = 'promptToolMemoryMaintenance'

export const MANIFEST_CHECK_SERVICE = 'promptToolManifestCheck'
export const SESSION_ACTIVITIES_SERVICE = 'promptToolSessionActivities'

export function toolServiceName(engineModuleId: string) {
  return `pt-${engineModuleId}`
}
