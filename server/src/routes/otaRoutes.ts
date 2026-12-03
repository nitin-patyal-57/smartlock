import { Router } from 'express'
import crypto from 'crypto'
import { publishOtaCommand, getMqttStatus } from '../services/mqttService'
import { clearOtaJobs, listOtaJobs, saveOtaJob, type OtaJobRecord, type OtaType } from '../services/otaStore'
import { broadcast } from '../services/websocket'
import { normalizeImei } from '../services/deviceStore'

export const otaRouter = Router()

function generateJobId(otaType: OtaType): string {
  const digits = Math.floor(100 + Math.random() * 900)
  return otaType === 'APP_OTA' ? `J_APP_${digits}` : `J_DF_${digits}`
}

otaRouter.post('/deploy', async (req, res) => {
  try {
    const {
      deviceIds,
      otaType,
      jobId,
      urlAddress,
      fileSha256,
      version,
      appVersion,
      sdkVersion,
    } = req.body ?? {}

    if (!Array.isArray(deviceIds) || deviceIds.length === 0) {
      res.status(400).json({ success: false, error: 'At least one target deviceId is required' })
      return
    }

    if (otaType !== 'APP_OTA' && otaType !== 'DF_OTA') {
      res.status(400).json({ success: false, error: 'otaType must be APP_OTA or DF_OTA' })
      return
    }

    const cleanUrl = String(urlAddress ?? '').trim()
    if (!cleanUrl || (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://'))) {
      res.status(400).json({ success: false, error: 'Valid HTTP/HTTPS urlAddress is required' })
      return
    }

    const targetAppVersion = String(
      otaType === 'APP_OTA' ? (appVersion || version || '') : (appVersion || '')
    ).trim()
    const targetSdkVersion = String(
      otaType === 'DF_OTA' ? (sdkVersion || version || '') : (sdkVersion || '')
    ).trim()

    if (otaType === 'APP_OTA' && !targetAppVersion) {
      res.status(400).json({ success: false, error: 'appVersion is required for APP_OTA' })
      return
    }

    if (otaType === 'DF_OTA' && !targetSdkVersion) {
      res.status(400).json({ success: false, error: 'sdkVersion is required for DF_OTA' })
      return
    }

    const finalJobId = String(jobId ?? '').trim() || generateJobId(otaType)
    const cleanSha256 = String(fileSha256 ?? '').trim()
    const finalVersion = otaType === 'APP_OTA' ? targetAppVersion : targetSdkVersion

    const downlinkPayload: Record<string, any> =
      otaType === 'APP_OTA'
        ? {
            ota_type: 'APP_OTA',
            jobId: finalJobId,
            url_address: cleanUrl,
            file_sha256: cleanSha256,
            app_v: targetAppVersion,
          }
        : {
            ota_type: 'DF_OTA',
            jobId: finalJobId,
            url_address: cleanUrl,
            sdk_v: targetSdkVersion,
            ...(targetAppVersion ? { app_v: targetAppVersion } : {}),
          }

    const sentAt = new Date().toISOString()
    const createdJobs: OtaJobRecord[] = []
    let anyPublished = false

    for (const rawId of deviceIds) {
      const deviceId = normalizeImei(rawId)
      const pubResult = await publishOtaCommand(deviceId, downlinkPayload)
      if (pubResult.published) anyPublished = true

      const record: OtaJobRecord = {
        id: `${otaType}_${finalJobId}_${deviceId}`,
        jobId: finalJobId,
        deviceId,
        otaType,
        urlAddress: cleanUrl,
        ...(otaType === 'APP_OTA' && cleanSha256 ? { fileSha256: cleanSha256 } : {}),
        version: finalVersion,
        ...(targetAppVersion ? { appVersion: targetAppVersion } : {}),
        ...(targetSdkVersion ? { sdkVersion: targetSdkVersion } : {}),
        payload: downlinkPayload,
        status: 'in_progress',
        sentAt,
        ackHistory: [],
      }

      saveOtaJob(record)
      createdJobs.push(record)
      broadcast('ota_dispatch', record)
    }

    res.json({
      success: true,
      jobId: finalJobId,
      jobs: createdJobs,
      mqttConnected: getMqttStatus().connected,
      mqttPublished: anyPublished,
    })
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message || 'Failed to deploy OTA job' })
  }
})

otaRouter.post('/compute-hash', async (req, res) => {
  const url = String(req.body?.url ?? '').trim()
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    res.status(400).json({ success: false, error: 'A valid HTTP or HTTPS firmware URL is required' })
    return
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20000)

  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) {
      res.status(400).json({
        success: false,
        error: `Failed to download binary: HTTP ${response.status} ${response.statusText}`,
      })
      return
    }

    const arrayBuf = await response.arrayBuffer()
    const buffer = Buffer.from(arrayBuf)
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')
    const sizeBytes = buffer.byteLength
    const sizeKb = Number((sizeBytes / 1024).toFixed(2))

    res.json({
      success: true,
      sha256,
      sizeBytes,
      sizeKb,
    })
  } catch (err: any) {
    const isTimeout = err?.name === 'AbortError'
    res.status(isTimeout ? 504 : 500).json({
      success: false,
      error: isTimeout
        ? 'Timed out after 20s downloading firmware binary for SHA-256 computation'
        : err?.message || 'Failed to compute SHA-256 hash',
    })
  } finally {
    clearTimeout(timeout)
  }
})

otaRouter.get('/jobs', (req, res) => {
  const limit = Number(req.query.limit) || 100
  const jobs = listOtaJobs(limit)
  res.json({ success: true, jobs })
})

otaRouter.delete('/jobs', (req, res) => {
  const typeParam = typeof req.query.type === 'string' ? req.query.type.trim().toUpperCase() : undefined
  if (typeParam && typeParam !== 'APP_OTA' && typeParam !== 'DF_OTA') {
    res.status(400).json({ success: false, error: 'type query must be APP_OTA or DF_OTA' })
    return
  }
  const deleted = clearOtaJobs(typeParam)
  broadcast('ota_cleared', { type: typeParam || null })
  res.json({ success: true, deleted })
})
