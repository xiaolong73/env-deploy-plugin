import { homedir } from 'node:os'
import { join } from 'node:path'

export const sshConfigDirectory = () => {
  if (process.env.DSH_DEPLOY_SSH_CONFIG_DIR) return process.env.DSH_DEPLOY_SSH_CONFIG_DIR
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  return home ? join(home, '.dsh-deploy') : null
}

export function passwordFile() {
  const base = sshConfigDirectory()
  return base ? join(base, 'ssh-password') : null
}

export function trustFile() {
  const base = sshConfigDirectory()
  return base ? join(base, 'ssh-trust.json') : null
}

export function knownHostsFile() {
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  return home ? join(home, '.ssh', 'known_hosts') : null
}
