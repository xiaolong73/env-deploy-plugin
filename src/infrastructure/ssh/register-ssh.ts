import { sshServiceKey, type SshService } from './ssh-service.ts'
import { Ssh2Service } from './ssh2-service.ts'

export { createSshService, SshError, sshServiceKey } from './index.ts'

interface SshPluginContext {
  provide(name: typeof sshServiceKey, service: SshService): () => void
  effect(setup: () => () => void): () => void
}

export function registerSshService(ctx: SshPluginContext, service = new Ssh2Service()): void {
  ctx.effect(() => () => service.dispose())
  ctx.provide(sshServiceKey, service)
}
