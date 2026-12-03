import { getDb } from './database'
import { getDevice } from './deviceStore'

export type OtaType = 'APP_OTA' | 'DF_OTA'
export type OtaJobStatus =
  | 'pending'
  | 'sent'
  | 'acknowledged'
  | 'in_progress'
  | 'succeeded'
  | 'failed'

export interface OtaAckHistoryEntry {
  status: string
  timestamp: string
  payload: any
}

export interface OtaJobRecord {
  id: string
  jobId: string
  deviceId: string
  otaType: OtaType
  urlAddress: string
  fileSha256?: string
  version: string
  appVersion?: string
  sdkVersion?: string
  payload: Record<string, any>
  status: OtaJobStatus
  sentAt: string
  ackedAt?: string
  ackPayload?: any
  ackHistory?: OtaAckHistoryEntry[]
}

const MAX_OTA_JOBS = 500

function rowToOtaJob(row: any): OtaJobRecord | null {
  try {
    return {
      id: row.id,
      jobId: row.jobId,
      deviceId: row.deviceId,
      otaType: row.otaType as OtaType,
      urlAddress: row.urlAddress,
      fileSha256: row.fileSha256 || undefined,
      version: row.version,
      appVersion: row.appVersion || undefined,
      sdkVersion: row.sdkVersion || undefined,
      payload: row.payload ? JSON.parse(row.payload) : {},
      status: row.status as OtaJobStatus,
      sentAt: row.sentAt,
      ackedAt: row.ackedAt || undefined,
      ackPayload: row.ackPayload ? JSON.parse(row.ackPayload) : undefined,
      ackHistory: row.ackHistory ? JSON.parse(row.ackHistory) : [],
    }
  } catch {
    return null
  }
}

export function saveOtaJob(job: OtaJobRecord): OtaJobRecord {
  const db = getDb()
  db.prepare(`
    INSERT INTO ota_jobs (
      id, jobId, deviceId, otaType, urlAddress, fileSha256, version,
      appVersion, sdkVersion, payload, status, sentAt, ackedAt, ackPayload, ackHistory
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      ackedAt = excluded.ackedAt,
      ackPayload = excluded.ackPayload,
      ackHistory = excluded.ackHistory,
      payload = excluded.payload,
      version = excluded.version,
      appVersion = excluded.appVersion,
      sdkVersion = excluded.sdkVersion
  `).run(
    job.id,
    job.jobId,
    job.deviceId,
    job.otaType,
    job.urlAddress,
    job.fileSha256 || null,
    job.version,
    job.appVersion || null,
    job.sdkVersion || null,
    JSON.stringify(job.payload || {}),
    job.status,
    job.sentAt,
    job.ackedAt || null,
    job.ackPayload !== undefined ? JSON.stringify(job.ackPayload) : null,
    JSON.stringify(job.ackHistory || [])
  )

  // Retain at most 500 most recent jobs
  db.prepare(`
    DELETE FROM ota_jobs
    WHERE id NOT IN (
      SELECT id FROM ota_jobs ORDER BY sentAt DESC LIMIT ?
    )
  `).run(MAX_OTA_JOBS)

  return job
}

export function listOtaJobs(limit = 100): OtaJobRecord[] {
  const safeLimit = Math.max(1, Math.min(MAX_OTA_JOBS, Number(limit) || 100))
  const rows = getDb()
    .prepare('SELECT * FROM ota_jobs ORDER BY sentAt DESC LIMIT ?')
    .all(safeLimit)
  return rows.map(rowToOtaJob).filter(Boolean) as OtaJobRecord[]
}

export function clearOtaJobs(type?: string): number {
  const db = getDb()
  if (type === 'APP_OTA' || type === 'DF_OTA') {
    return db.prepare('DELETE FROM ota_jobs WHERE otaType = ?').run(type).changes
  }
  return db.prepare('DELETE FROM ota_jobs').run().changes
}

export function normalizeAckStatus(rawStatus: unknown): OtaJobStatus {
  const normalized = String(rawStatus ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_')

  if (['SUCCEEDED', 'SUCCESS', 'DONE', 'COMPLETED', 'OK'].includes(normalized)) {
    return 'succeeded'
  }
  if (normalized === 'FAILED' || normalized.includes('FAIL') || normalized.includes('ERROR')) {
    return 'failed'
  }
  return 'in_progress'
}

export function normalizeOtaType(rawType: unknown): OtaType | undefined {
  const s = String(rawType ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_')
  if (s === 'APP_OTA' || s === 'APP') return 'APP_OTA'
  if (s === 'DF_OTA' || s === 'DFOTA' || s === 'DF') return 'DF_OTA'
  return undefined
}

function matchesDevice(jobDeviceId: string, ackDeviceId: string): boolean {
  if (!ackDeviceId) return false
  if (jobDeviceId === ackDeviceId) return true
  if (ackDeviceId.length >= 4 && jobDeviceId.endsWith(ackDeviceId)) return true
  if (jobDeviceId.length >= 4 && ackDeviceId.endsWith(jobDeviceId)) return true
  return false
}

function matchesType(jobType: OtaType, ackType?: OtaType): boolean {
  return !ackType || jobType === ackType
}

/**
 * Match incoming MQTT ACK to a stored OTA job in 4 stages:
 * 1) Exact jobId + deviceId (or suffix) + otaType
 * 2) Most recent active job (sent | in_progress | pending) for deviceId + otaType
 * 3) Most recent job (any status) for deviceId + otaType
 * 4) Match by jobId + otaType
 */
export function matchOtaJobForAck(params: {
  deviceId?: string
  jobId?: string
  otaType?: OtaType
}): OtaJobRecord | null {
  const jobs = listOtaJobs(MAX_OTA_JOBS)
  if (jobs.length === 0) return null

  const ackDeviceId = String(params.deviceId || '').trim()
  const ackJobId = String(params.jobId || '').trim()
  const ackType = params.otaType

  // Stage 1: Exact jobId + deviceId (or suffix) + otaType
  if (ackJobId && ackDeviceId) {
    const exact = jobs.find(
      (j) =>
        j.jobId === ackJobId &&
        matchesDevice(j.deviceId, ackDeviceId) &&
        matchesType(j.otaType, ackType)
    )
    if (exact) return exact
  }

  // Stage 2: Most recent active job (sent | in_progress | pending) for deviceId + otaType
  if (ackDeviceId) {
    const active = jobs.find(
      (j) =>
        (j.status === 'sent' || j.status === 'in_progress' || j.status === 'pending') &&
        matchesDevice(j.deviceId, ackDeviceId) &&
        matchesType(j.otaType, ackType)
    )
    if (active) return active
  }

  // Stage 3: Most recent job (any status) for deviceId + otaType
  if (ackDeviceId) {
    const anyForDevice = jobs.find(
      (j) => matchesDevice(j.deviceId, ackDeviceId) && matchesType(j.otaType, ackType)
    )
    if (anyForDevice) return anyForDevice
  }

  // Stage 4: Match by jobId + otaType
  if (ackJobId) {
    const byJob = jobs.find(
      (j) => j.jobId === ackJobId && matchesType(j.otaType, ackType)
    )
    if (byJob) return byJob
  }

  return null
}

/**
 * Record an incoming ACK onto a matched OTA job, update device firmware version
 * in SQLite if succeeded, and return the updated job + updated device (if any).
 */
export function applyOtaAck(
  deviceIdFromTopic: string,
  ack: Record<string, any>,
  now: string
): { job: OtaJobRecord; updatedDevice?: any } | null {
  const ackDeviceId = String(ack.deviceId || ack.imei || ack.device_id || deviceIdFromTopic || '').trim()
  const ackJobId = String(ack.jobId || ack.job_id || '').trim()
  const ackType = normalizeOtaType(ack.ota_type ?? ack.otaType ?? ack.type)

  const matched = matchOtaJobForAck({
    deviceId: ackDeviceId,
    jobId: ackJobId,
    otaType: ackType,
  })
  if (!matched) return null

  const rawStatus = ack.status ?? ack.ota_status ?? ack.otaStatus ?? ack.state ?? ack.result
  const nextStatus = normalizeAckStatus(rawStatus)

  const history: OtaAckHistoryEntry[] = Array.isArray(matched.ackHistory)
    ? [...matched.ackHistory]
    : []
  history.push({
    status: nextStatus,
    timestamp: now,
    payload: ack,
  })

  const updatedJob: OtaJobRecord = {
    ...matched,
    status: nextStatus,
    ackedAt: now,
    ackPayload: ack,
    ackHistory: history,
  }

  saveOtaJob(updatedJob)

  let updatedDevice: any = undefined
  if (nextStatus === 'succeeded') {
    updatedDevice = updateDeviceFirmwareVersions(matched.deviceId, {
      appVersion:
        ack.app_v ||
        ack.appVersion ||
        (matched.otaType === 'APP_OTA' ? matched.appVersion || matched.version : matched.appVersion),
      sdkVersion:
        ack.sdk_v ||
        ack.sdkVersion ||
        (matched.otaType === 'DF_OTA' ? matched.sdkVersion || matched.version : undefined),
    }, now)
  }

  return { job: updatedJob, updatedDevice }
}

function updateDeviceFirmwareVersions(
  deviceId: string,
  versions: { appVersion?: string; sdkVersion?: string },
  now: string
): any | undefined {
  const db = getDb()
  const row = db.prepare('SELECT * FROM devices WHERE deviceId = ?').get(deviceId) as any
  if (!row) return undefined
  try {
    const parsed = JSON.parse(row.data)
    if (!parsed.device) parsed.device = { imei: deviceId }
    if (versions.appVersion) parsed.device.appVersion = versions.appVersion
    if (versions.sdkVersion) parsed.device.sdkVersion = versions.sdkVersion

    db.prepare('UPDATE devices SET data = ?, updatedAt = ? WHERE deviceId = ?')
      .run(JSON.stringify(parsed), now, deviceId)

    return getDevice(deviceId) ?? parsed
  } catch {
    return undefined
  }
}
