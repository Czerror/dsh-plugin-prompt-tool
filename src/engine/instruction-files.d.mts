export declare const PROJECT_INSTRUCTION_CANDIDATES: readonly string[]
export declare const USER_GLOBAL_INSTRUCTION_FILE: string
export declare function ancestorDirs(cwd: string): string[]
export declare function instructionPlan(cwd: string, markerDirs: ReadonlySet<string>): { root: string; dirs: string[] }
