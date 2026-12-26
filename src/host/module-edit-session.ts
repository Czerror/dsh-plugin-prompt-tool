import { ruleOrderFields } from '../shared/module-config-order.ts'
import { moduleDirectoryIdentity } from './module-install.ts'
import { namedRulesDirectory, revisionOf } from './module-write.ts'
import { snapshotInfo, type ModuleDefinitionSnapshot } from './module-snapshot.ts'

export function placementRevision(snapshot: ModuleDefinitionSnapshot): string {
  const { contents } = snapshotInfo(snapshot).projected
  return revisionOf(JSON.stringify(contents.map(rule => [rule.id, ruleOrderFields(rule)])))
}

export interface EditSnapshot {
  placement?: string
  revision: string
  identity: string
  members: Map<string, string>
}

const MAX_EDIT_MODULES = 32
const MAX_EDIT_MEMBERS = 65_536

export function snapshotIdentity(dir: string, settingsRevision: string, rulesDir = namedRulesDirectory(dir)) {
  return JSON.stringify([moduleDirectoryIdentity(dir), moduleDirectoryIdentity(rulesDir), settingsRevision])
}

export class RuleEditSession {
  private readonly snapshots = new Map<string, EditSnapshot>()
  private count = 0

  capture(snapshot: ModuleDefinitionSnapshot, placement?: string) {
    const { files } = snapshotInfo(snapshot)
    if (!files) return
    const identity = snapshotIdentity(snapshot.dir, files.settings.textRevision)
    const members = new Map<string, string>()
    for (const [id, body] of files.bodies) members.set(id, body.textRevision)
    const previous = this.current(snapshot.dir, identity)
    const entry = { identity, members, revision: snapshot.revision,
      placement: placement ?? (previous?.revision === snapshot.revision ? previous.placement : undefined) }
    this.remember(snapshot.dir, entry)
    return entry
  }

  current(dir: string, identity: string) {
    const current = this.snapshots.get(dir)
    return current?.identity === identity ? current : undefined
  }

  remember(dir: string, snapshot: EditSnapshot) {
    const discard = (key: string) => {
      const old = this.snapshots.get(key)
      if (old) this.count -= old.members.size
      this.snapshots.delete(key)
    }
    discard(dir)
    if (snapshot.members.size > MAX_EDIT_MEMBERS) return
    while (this.snapshots.size >= MAX_EDIT_MODULES || this.count + snapshot.members.size > MAX_EDIT_MEMBERS) {
      discard(this.snapshots.keys().next().value!)
    }
    this.snapshots.set(dir, snapshot)
    this.count += snapshot.members.size
  }
}
