import { validateWorkbenchSessionId } from '../domain/workbench-session.js'

export function createWorkbenchService(request) {
  const path = (id) => `/workbench-sessions/${encodeURIComponent(validateWorkbenchSessionId(id))}`
  return {
    async read(id, signal) {
      const { snapshot } = await request(path(id), { signal })
      return snapshot
    },
    async update(id, patch, signal) {
      const { snapshot } = await request(path(id), { method: 'PATCH', body: { patch }, signal })
      return snapshot
    },
  }
}
