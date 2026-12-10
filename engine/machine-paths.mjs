/**
 * @param {object|undefined} session
 * @param {Record<string, string|undefined>|undefined} env
 * @returns {{ DSH_HOME: string, WORKSPACE: string, CWD: string }}
 */
export function machinePaths(session, env = currentEnv()) {
  const cwd = session?.header?.cwd ?? currentCwd()
  return {
    DSH_HOME: env?.DSH_HOME ?? (env?.USERPROFILE ? `${env.USERPROFILE}\\.dsh` : ''),
    WORKSPACE: env?.DSH_WORKSPACE ?? cwd,
    CWD: cwd,
  }
}

const currentEnv = () => (typeof process === 'undefined' ? undefined : process.env)
const currentCwd = () => (typeof process === 'undefined' ? '' : process.cwd())
