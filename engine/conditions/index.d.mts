export interface StandingMount {
  presetId?: string
}

export type StandingMountFor = (ctx: unknown) => StandingMount | undefined

export function loadStandingMountFor(entry?: string): Promise<StandingMountFor | undefined>
