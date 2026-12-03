import type { OtaDeployParams, OtaJobRecord, OtaType } from '@/types/smartlock'
import { config } from './config'
import { wsService } from './websocket'

const OTA_CACHE_KEY = 'smartlock_ota_jobs_cache'
const MAX_CACHE_JOBS = 500

function readCache(): OtaJobRecord[] {
  try {
    const raw = localStorage.getItem(OTA_CACHE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeCache(jobs: OtaJobRecord[]) {
  try {
    if (jobs.length === 0) {
      localStorage.removeItem(OTA_CACHE_KEY)
    } else {
      localStorage.setItem(OTA_CACHE_KEY, JSON.stringify(jobs.slice(0, MAX_CACHE_JOBS)))
    }
  } catch {
    // ignore storage quota errors
  }
}

export function upsertCachedOtaJob(job: OtaJobRecord): OtaJobRecord[] {
  const existing = readCache()
  const idx = existing.findIndex((j) => j.id === job.id)
  const next = idx >= 0 ? existing.slice() : [job, ...existing]
  if (idx >= 0) next[idx] = job
  next.sort((a, b) => new Date(b.sentAt).getTime() - new Date(a.sentAt).getTime())
  const trimmed = next.slice(0, MAX_CACHE_JOBS)
  writeCache(trimmed)
  return trimmed
}

export function clearCachedOtaJobs(type?: OtaType): OtaJobRecord[] {
  if (!type) {
    localStorage.removeItem(OTA_CACHE_KEY)
    return []
  }
  const filtered = readCache().filter((j) => j.otaType !== type)
  writeCache(filtered)
  return filtered
}

export const otaService = {
  async deployOta(params: OtaDeployParams): Promise<{
    jobId: string
    jobs: OtaJobRecord[]
    mqttConnected?: boolean
    mqttPublished?: boolean
  }> {
    const res = await fetch(`${config.apiBaseUrl}/api/ota/deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || `OTA deploy failed (${res.status})`)
    }
    const jobs: OtaJobRecord[] = Array.isArray(data.jobs) ? data.jobs : []
    jobs.forEach((j) => upsertCachedOtaJob(j))
    return {
      jobId: data.jobId,
      jobs,
      mqttConnected: data.mqttConnected,
      mqttPublished: data.mqttPublished,
    }
  },

  async computeHashFromUrl(url: string): Promise<{
    success: boolean
    sha256: string
    sizeBytes: number
    sizeKb: number
  }> {
    const res = await fetch(`${config.apiBaseUrl}/api/ota/compute-hash`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || `Hash computation failed (${res.status})`)
    }
    return data
  },

  async getOtaJobs(limit = 100): Promise<OtaJobRecord[]> {
    try {
      const res = await fetch(`${config.apiBaseUrl}/api/ota/jobs?limit=${encodeURIComponent(limit)}`)
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Failed to load OTA jobs (${res.status})`)
      }
      const jobs: OtaJobRecord[] = Array.isArray(data.jobs) ? data.jobs : []
      if (jobs.length === 0) {
        localStorage.removeItem(OTA_CACHE_KEY)
        return []
      }
      writeCache(jobs)
      return jobs
    } catch {
      return readCache().slice(0, limit)
    }
  },

  async clearOtaJobs(type?: OtaType): Promise<{ success: boolean; deleted: number }> {
    const qs = type ? `?type=${encodeURIComponent(type)}` : ''
    const res = await fetch(`${config.apiBaseUrl}/api/ota/jobs${qs}`, {
      method: 'DELETE',
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || `Failed to clear OTA jobs (${res.status})`)
    }
    clearCachedOtaJobs(type)
    return { success: true, deleted: data.deleted ?? 0 }
  },

  subscribeRealtime(handlers: {
    onDispatch?: (job: OtaJobRecord) => void
    onAck?: (job: OtaJobRecord) => void
    onCleared?: (info: { type?: OtaType | null }) => void
  }): () => void {
    const unsubs: (() => void)[] = []

    if (handlers.onDispatch) {
      unsubs.push(
        wsService.onEvent('ota_dispatch', (data) => {
          const job = (data?.job || data) as OtaJobRecord
          if (job?.id) {
            upsertCachedOtaJob(job)
            handlers.onDispatch?.(job)
          }
        })
      )
    }

    if (handlers.onAck) {
      unsubs.push(
        wsService.onEvent('ota_ack', (data) => {
          const job = (data?.job || data) as OtaJobRecord
          if (job?.id) {
            upsertCachedOtaJob(job)
            handlers.onAck?.(job)
          }
        })
      )
    }

    if (handlers.onCleared) {
      unsubs.push(
        wsService.onEvent('ota_cleared', (data) => {
          const t = data?.type as OtaType | undefined
          clearCachedOtaJobs(t || undefined)
          handlers.onCleared?.({ type: t || null })
        })
      )
    }

    return () => {
      unsubs.forEach((fn) => fn())
    }
  },
}
