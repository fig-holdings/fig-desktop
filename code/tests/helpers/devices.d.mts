export function fakeSshExecutable(dir: string, homesByHost: string | Record<string, string>, options?: { fail?: string }): Promise<string>
export function hostRecord(url: string, extra?: Record<string, unknown>): Record<string, unknown> & { schema: 1, pid: number, url: string }
export function openSettings(page: unknown, section?: string): Promise<unknown>
