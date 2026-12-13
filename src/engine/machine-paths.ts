export const SENSITIVE_ENV_RE = /KEY|PASSWORD|SECRET|TOKEN/i

export const SAFE_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'USERNAME', 'COMPUTERNAME', 'OS', 'TEMP', 'TMP',
  'SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA', 'APPDATA',
  'DSH_HOME', 'DSH_WORKSPACE', 'DSH_SESSION_ID', 'CWD', 'WORKSPACE',
])

export function machinePaths(session: unknown, env: Record<string, string | undefined> | undefined = currentEnv()) {
  const cwd = (session as { header?: { cwd?: string } } | undefined)?.header?.cwd ?? currentCwd()
  return {
    DSH_HOME: env?.DSH_HOME ?? (env?.USERPROFILE ? `${env.USERPROFILE}\\.dsh` : ''),
    WORKSPACE: env?.DSH_WORKSPACE ?? cwd,
    CWD: cwd,
  }
}

const currentEnv = () => (typeof process === 'undefined' ? undefined : process.env)
const currentCwd = () => (typeof process === 'undefined' ? '' : process.cwd())
