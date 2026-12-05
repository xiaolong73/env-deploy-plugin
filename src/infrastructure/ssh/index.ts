import type { SshService } from './ssh-service.ts'
import { Ssh2Service } from './ssh2-service.ts'

export { SshError } from './ssh-errors.ts'
export type { SshErrorCode } from './ssh-errors.ts'
export { sshServiceKey, type SshService } from './ssh-service.ts'
export type * from './ssh-types.ts'

export function createSshService(): SshService {
  return new Ssh2Service()
}
