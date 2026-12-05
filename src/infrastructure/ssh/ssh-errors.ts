const messages = {
  INVALID_ARGUMENT: 'Invalid SSH operation argument.',
  CONNECTION_CONFLICT: 'Disconnect the existing hostId before changing its SSH configuration.',
  CONNECTION_FAILED: 'SSH connection could not be established.',
  CONNECTION_TIMEOUT: 'SSH connection timed out.',
  AUTHENTICATION_FAILED: 'SSH authentication failed.',
  HOST_KEY_MISMATCH: 'SSH host key did not match a trusted fingerprint.',
  NOT_CONNECTED: 'No ready SSH connection for this hostId.',
  CONNECTION_LOST: 'SSH connection closed.',
  SERVICE_DISPOSED: 'SSH service has been disposed.',
  EXEC_FAILED: 'The SSH server did not accept the exec channel.',
  EXEC_TIMEOUT: 'Local SSH command wait timed out.',
  EXIT_STATUS_MISSING: 'The SSH server closed the exec channel without exit information.',
  CHANNEL_FAILED: 'SSH exec channel failed.',
  ABORTED: 'Local SSH operation was cancelled.',
  OUTPUT_CALLBACK_FAILED: 'An SSH output callback failed.',
  TRANSFER_CALLBACK_FAILED: 'An SFTP progress callback failed.',
  TRANSFER_TIMEOUT: 'SFTP operation timed out.',
  TRANSFER_FAILED: 'SFTP transfer failed.',
  SFTP_FAILED: 'SFTP operation failed.',
  REMOTE_NOT_FOUND: 'The remote path does not exist.',
  PERMISSION_DENIED: 'Access to the file or directory was denied.',
} as const

export type SshErrorCode = keyof typeof messages

/** Messages intentionally omit SDK errors, raw commands, paths, and credentials. */
export class SshError extends Error {
  readonly code: SshErrorCode

  constructor(code: SshErrorCode) {
    super(messages[code])
    this.name = 'SshError'
    this.code = code
  }
}

export function requireInteger(value: number, min: number, max = 2_147_483_647): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new SshError('INVALID_ARGUMENT')
  }
  return value
}
