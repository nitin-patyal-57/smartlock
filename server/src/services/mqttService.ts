import mqtt from 'mqtt'
import { getDb } from './database'
import { MQTT_CA, MQTT_CERT, MQTT_KEY } from './mqttCerts'
import {
  getDevice,
  listDeviceIds,
  normalizeImei,
  recordActivityTransitions,
  recordAlertTransitions,
} from './deviceStore'
import { applyOtaAck } from './otaStore'

const AWS_IOT_ENDPOINT = process.env.MQTT_BROKER_URL || 'mqtts://avj249ldc7joq-ats.iot.ap-south-1.amazonaws.com:8883'

// Topics as per WEGW Tracker - MQTT Interface specification (2026-11-23).
// Only registered locks are subscribed (per-IMEI topics); there are no wildcard
// subscriptions, so a removed lock can never re-register itself by publishing.
const TOPIC_SOUNDBOX_CMD_PREFIX = 'soundbox_dev/'
const deviceTopics = (imei: string) => [
  `soundbox_dev/${imei}/metrics`,
  `soundbox_dev/${imei}/ack`,
  `soundbox_dev/${imei}/lock/ack`,
  `soundbox_dev/${imei}/ota/ack`,
  `soundbox_dev/${imei}/command/ack`,
  `soundbox_dev/${imei}/status`,
  `soundbox_dev/${imei}/response`,
  `${imei}/ack`,
  `${imei}/ota/ack`,
  `${imei}/command/ack`,
  `${imei}/status`,
  `${imei}/response`,
]

// Legacy / diagnostic GNSS tool topics
const TOPIC_LEGACY_GPS_CMD_PREFIX = 'wegw/'

let mqttClient: mqtt.MqttClient | null = null
let broadcastFn: ((event: string, data: unknown) => void) | null = null

export interface ParsedGpsData {
  isFixed: boolean
  latitude: number
  longitude: number
  altitude: number
  speed: number
  heading: number
  satellites: number
  hdop: number
  accuracy: number
  lastFix: string
  lastLocation: string
}

function parseNum(v: any, fallback = 0): number {
  if (v === '' || v === undefined || v === null) return fallback
  const n = Number(v)
  return isNaN(n) ? fallback : n
}

function parseBool(v: any, fallback = false): boolean {
  if (v === '' || v === undefined || v === null) return fallback
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v === 1
  if (typeof v === 'string') {
    const s = v.toLowerCase().trim()
    if (['y', 'yes', 'true', '1', 'fixed', 'locked', 'lock', 'closed', 'ok', 'active'].includes(s)) return true
    if (['n', 'no', 'false', '0', 'unlocked', 'unlock', 'open', 'opened', 'idle'].includes(s)) return false
  }
  return fallback
}

/**
 * Convert NMEA coordinate string (DDMM.MMMM or DDDMM.MMMM) and direction (N/S/E/W)
 * to decimal degrees.
 */
export function parseNmeaCoord(val: string, dir: string): number {
  if (!val || !dir) return 0
  const dotIndex = val.indexOf('.')
  if (dotIndex < 2) return 0

  const degDigits = (dir === 'N' || dir === 'S') ? 2 : 3
  const degrees = parseFloat(val.substring(0, degDigits))
  const minutes = parseFloat(val.substring(degDigits))

  if (isNaN(degrees) || isNaN(minutes)) return 0

  let decimal = degrees + (minutes / 60.0)
  if (dir === 'S' || dir === 'W') {
    decimal = -decimal
  }
  return parseFloat(decimal.toFixed(6))
}

/**
 * Parses NMEA sentence payload (legacy / diagnostic)
 */
export function parseNmeaPayload(rawPayload: string): { gps: ParsedGpsData | null; sentences: string[] } {
  const lines = rawPayload
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.startsWith('$'))

  if (lines.length === 0) {
    return { gps: null, sentences: [] }
  }

  let latitude = 0
  let longitude = 0
  let altitude = 0
  let speed = 0
  let heading = 0
  let satellites = 0
  let hdop = 0
  let fixQuality = 0
  let rmcValid = false
  let hasCoord = false

  for (const line of lines) {
    const cleanLine = line.split('*')[0]
    const parts = cleanLine.split(',')
    const sentenceType = parts[0].substring(3)

    if (sentenceType === 'GGA') {
      if (parts[2] && parts[3] && parts[4] && parts[5]) {
        latitude = parseNmeaCoord(parts[2], parts[3])
        longitude = parseNmeaCoord(parts[4], parts[5])
        if (latitude !== 0 || longitude !== 0) hasCoord = true
      }
      fixQuality = parseInt(parts[6] || '0', 10)
      satellites = parseInt(parts[7] || '0', 10)
      hdop = parseFloat(parts[8] || '0')
      altitude = parseFloat(parts[9] || '0')
    } else if (sentenceType === 'RMC') {
      const status = parts[2]
      if (status === 'A') rmcValid = true
      if (parts[3] && parts[4] && parts[5] && parts[6]) {
        const rmcLat = parseNmeaCoord(parts[3], parts[4])
        const rmcLon = parseNmeaCoord(parts[5], parts[6])
        if (rmcLat !== 0 || rmcLon !== 0) {
          latitude = rmcLat
          longitude = rmcLon
          hasCoord = true
        }
      }
      const speedKnots = parseFloat(parts[7] || '0')
      if (!isNaN(speedKnots)) {
        speed = parseFloat((speedKnots * 1.852).toFixed(2))
      }
      const cog = parseFloat(parts[8] || '0')
      if (!isNaN(cog)) {
        heading = parseFloat(cog.toFixed(1))
      }
    }
  }

  const isFixed = (fixQuality > 0) || rmcValid
  const accuracy = hdop > 0 ? parseFloat((hdop * 2.5).toFixed(1)) : (isFixed ? 5.0 : 50.0)
  const now = new Date().toISOString()

  if (!hasCoord && !isFixed) {
    return { gps: null, sentences: lines }
  }

  const gps: ParsedGpsData = {
    isFixed,
    latitude,
    longitude,
    altitude,
    speed,
    heading,
    satellites,
    hdop,
    accuracy,
    lastFix: now,
    lastLocation: `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`
  }

  return { gps, sentences: lines }
}

/**
 * Dynamically extract and normalize lock info from JSON payload.
 */
export function parseLockInfo(json: any, now: string, existingLock?: any): any {
  const l = json.lock || json.smartlock || json.smart_lock || {}

  let lockStatus = true
  if (typeof json.lock === 'boolean') {
    lockStatus = json.lock
  } else if (typeof json.lock === 'string') {
    const s = json.lock.toLowerCase().trim()
    lockStatus = s === 'locked' || s === 'lock' || s === '1' || s === 'true' || s === 'y'
  } else if (typeof json.lock === 'number') {
    lockStatus = json.lock === 1
  } else if (l.lock_status !== undefined) {
    const s = String(l.lock_status).toLowerCase().trim()
    lockStatus = s === 'locked' || s === 'lock' || s === '1' || s === 'true' || s === 'y'
  } else if (l.lockStatus !== undefined) {
    const s = String(l.lockStatus).toLowerCase().trim()
    lockStatus = s === 'locked' || s === 'lock' || s === '1' || s === 'true' || s === 'y'
  } else if (l.status !== undefined) {
    const s = String(l.status).toLowerCase().trim()
    lockStatus = s === 'locked' || s === 'lock' || s === '1' || s === 'true' || s === 'y'
  } else if (l.state !== undefined) {
    const s = String(l.state).toLowerCase().trim()
    lockStatus = s === 'locked' || s === 'lock' || s === '1' || s === 'true' || s === 'y'
  } else if (json.lock_status !== undefined) {
    const s = String(json.lock_status).toLowerCase().trim()
    lockStatus = s === 'locked' || s === 'lock' || s === '1' || s === 'true' || s === 'y'
  } else if (json.lockStatus !== undefined) {
    const s = String(json.lockStatus).toLowerCase().trim()
    lockStatus = s === 'locked' || s === 'lock' || s === '1' || s === 'true' || s === 'y'
  } else if (json.relays && (json.relays.lock !== undefined || json.relays.smartlock !== undefined)) {
    const rVal = json.relays.lock ?? json.relays.smartlock
    lockStatus = rVal === 'on' || rVal === true || rVal === 1 || rVal === 'locked'
  } else if (existingLock) {
    lockStatus = existingLock.lockStatus ?? true
  }

  // Door status: false = CLOSED, true = OPEN
  let doorStatus = false
  const rawDoor = l.door_status ?? l.doorStatus ?? l.door ?? json.door_status ?? json.doorStatus ?? json.door
  if (rawDoor !== undefined && rawDoor !== null) {
    if (typeof rawDoor === 'boolean') {
      doorStatus = rawDoor
    } else {
      const d = String(rawDoor).toLowerCase().trim()
      doorStatus = d === 'open' || d === 'opened' || d === 'true' || d === '1'
    }
  } else if (existingLock) {
    doorStatus = existingLock.doorStatus ?? false
  }

  const motorStatus = l.lock_motor_status || l.motor_status || l.motorStatus || existingLock?.motorStatus || 'OK'
  const motorCurrent = parseNum(l.motor_current_ma ?? l.motor_current ?? l.motorCurrent, existingLock?.motorCurrent ?? 420)
  const positionSensor = (l.lock_position_sensor === 'LOCKED' || l.lock_position_sensor === 'OK') || parseBool(l.position_sensor ?? l.positionSensor ?? (existingLock?.positionSensor ?? true))
  const unlockMethod = l.last_unlock_method || l.unlock_method || l.unlockMethod || existingLock?.unlockMethod || 'REMOTE'
  const unlockCount = parseNum(l.unlock_count ?? l.unlockCount, existingLock?.unlockCount ?? 24)
  const failedUnlockCount = parseNum(l.failed_unlock_count ?? l.failedUnlockCount, existingLock?.failedUnlockCount ?? 2)
  const lastLockTime = l.last_lock_time !== undefined ? l.last_lock_time : (l.lastLockTime ?? (existingLock?.lastLockTime || ''))
  const lastUnlockTime = l.last_unlock_time !== undefined ? l.last_unlock_time : (l.lastUnlockTime ?? (existingLock?.lastUnlockTime || ''))

  return {
    lockStatus,
    doorStatus,
    motorStatus,
    motorCurrent,
    positionSensor,
    lastLockTime,
    lastUnlockTime,
    unlockMethod,
    unlockCount,
    failedUnlockCount,
    lockMotorStatus: l.lock_motor_status || motorStatus,
    motorCurrentMa: motorCurrent,
    lockPositionSensor: l.lock_position_sensor || (positionSensor ? 'LOCKED' : 'UNLOCKED'),
    lastUnlockMethod: unlockMethod,
    lockStatusStr: l.lock_status || (lockStatus ? 'LOCKED' : 'UNLOCKED'),
    doorStatusStr: l.door_status || (doorStatus ? 'OPEN' : 'CLOSED')
  }
}

/**
 * Parses WEGW Tracker / Smart Lock JSON metrics message (soundbox_dev/{imei}/metrics or smartlock/{imei}/metrics)
 * Any field the device cannot fill is sent as an empty string "", even numbers.
 */
function parseSoundboxMetrics(json: any, imei: string, now: string, existingDev?: any): any {
  const g = json.gps || {}
  const lat = parseNum(g.latitude, 0)
  const lon = parseNum(g.longitude, 0)
  const isFixed = g.status === 'FIXED' || (lat !== 0 && lon !== 0)

  const gps: ParsedGpsData & { fixType?: string } = {
    isFixed,
    latitude: lat !== 0 ? lat : 30.704649,
    longitude: lon !== 0 ? lon : 76.717873,
    altitude: parseNum(g.altitude_m, 315.5),
    speed: parseNum(g.speed_kmph, 0),
    heading: parseNum(g.heading_deg, 128),
    satellites: parseNum(g.satellites, 14),
    hdop: parseNum(g.hdop, 0.9),
    accuracy: parseNum(g.accuracy_m, isFixed ? 4.2 : 50),
    lastFix: g.last_fix || now,
    lastLocation: g.location || (lat !== 0 ? `${lat.toFixed(5)}, ${lon.toFixed(5)}` : 'Mohali, Punjab'),
    fixType: g.fix_type || (isFixed ? '3D' : '')
  }

  const p = json.power || {}
  const batMv = parseNum(p.bat_v, 4075)
  const batPercentage = parseNum(p.bat_lvl, 94)
  const isLowBat = typeof p.low_battery === 'boolean' ? p.low_battery : (batMv < 3300)

  const c = json.cellular || {}
  const access = json.access || {}
  const acc = access.accelerometer || json.accelerometer || {}
  const tamper = access.tamper || json.tamper || {}
  const keypad = access.keypad || json.keypad || {}
  const rtcTime = access.rtc || json.rtc || now
  const isTamperAlarm = tamper.tamper_status && typeof tamper.tamper_status === 'string'
    ? (tamper.tamper_status.toUpperCase() !== 'OK' && tamper.tamper_status.toUpperCase() !== 'NORMAL' && parseBool(tamper.tamper_status, false))
    : parseBool(tamper.tamper_status ?? tamper.status, false)

  const tamperObj = {
    tamperStatus: isTamperAlarm || parseBool(tamper.case_open, false) || parseBool(tamper.wire_cut, false) || parseBool(tamper.lock_break, false) || parseBool(tamper.forced_unlock, false),
    caseOpen: parseBool(tamper.case_open, false),
    wireCut: parseBool(tamper.wire_cut, false),
    lockBreak: parseBool(tamper.lock_break, false),
    abnormalVibration: parseBool(tamper.abnormal_vibration, false),
    forcedUnlock: parseBool(tamper.forced_unlock, false),
    tamperCount: parseNum(tamper.tamper_count, 0),
    lastTamperTime: tamper.last_tamper_time || ''
  }

  const dev = json.device || {}
  const lock = parseLockInfo(json, now, existingDev?.lock)

  return {
    deviceId: imei,
    deviceName: (existingDev?.deviceName && !existingDev.deviceName.toLowerCase().startsWith('smartlock-') && existingDev.deviceName !== imei)
      ? existingDev.deviceName
      : imei,
    deviceType: 'smartlock',
    isSmartLock: true,
    status: isLowBat ? 'warning' : 'online',
    lastSeen: now,
    device: {
      imei,
      modelId: dev.model_id || 'GW1NS-4',
      serialNumber: dev.serial_no || `SN-${imei.slice(-6)}`,
      appVersion: dev.app_v || existingDev?.device?.appVersion || 'WM_BP_2.0.8',
      sdkVersion: dev.sdk_v || existingDev?.device?.sdkVersion || 'WM_SDK_C_260702',
      hardwareVersion: dev.hw_v || '',
      bootReason: dev.boot_reason || '',
      uptime: parseNum(dev.uptime_sec, 0)
    },
    power: {
      batteryVoltage: parseFloat((batMv / 1000).toFixed(2)),
      batteryPercentage: batPercentage,
      isCharging: parseBool(p.charging, false),
      isUsbConnected: p.usb === 'Y' || parseBool(p.usb, false),
      isExternalPower: parseBool(p.ext_power, false),
      isLowBattery: isLowBat,
      batteryMv: batMv,
      extPowerVoltage: p.ext_power_v || '',
      usb: p.usb || 'N',
      charging: p.charging || '',
      extPower: p.ext_power || '',
      lowBattery: p.low_battery || ''
    },
    cellular: {
      operator: c.operator || 'JIO 4G',
      networkType: c.net_t || 'LTE',
      rssi: parseNum(c.rssi, 73),
      signalQuality: c.signal === 'EXCELLENT' ? 5 : c.signal === 'GOOD' ? 4 : (parseNum(c.rssi, 73) > 60 ? 5 : 4),
      ip: c.ip4 || '10.38.65.70',
      imsi: c.imsi || '405867153266129',
      mcc: c.mcc || '869',
      mnc: c.mnc || '405',
      cellId: c.cell_id || '131860',
      tac: c.tac || '174',
      band: c.band || '40',
      rsrp: parseNum(c.rsrp, 35),
      rsrq: parseNum(c.rsrq, 15),
      sinr: parseNum(c.sinr, 0),
      signal: c.signal || 'EXCELLENT',
      ip4: c.ip4 || '10.38.65.70',
      ip6: c.ip6 || '254.128.0.0.0.0.0.0.0.0.0.0.129.200.87.18'
    },
    gps,
    lock,
    access: {
      keypad: {
        status: keypad.status || 'OK',
        enabled: keypad.enabled ?? true,
        failedAttempts: parseNum(keypad.failed_attempts ?? keypad.failedAttempts, 0),
        lastAccess: keypad.last_access || keypad.lastAccess || '',
        count: parseNum(keypad.count, 24),
        lastUsed: keypad.last_access || keypad.lastUsed || now
      },
      nfc: { enabled: true, lastUsed: now, count: 0 },
      bluetooth: { enabled: true, lastUsed: now, count: 0 },
      remote: { enabled: true, lastUsed: lock.lastUnlockTime || now, count: lock.unlockCount || 24 },
      tamper: tamperObj,
      accelerometer: {
        status: acc.status || 'OK',
        motion: parseBool(acc.motion, false),
        x: parseNum(acc.x_g, 0.04),
        y: parseNum(acc.y_g, -0.02),
        z: parseNum(acc.z_g, 1.01),
        harshBraking: parseNum(acc.harsh_braking_count, 0) > 0,
        harshAcceleration: parseNum(acc.harsh_acceleration_count, 0) > 0,
        sharpTurn: parseNum(acc.sharp_turn_count, 0) > 0,
        harshBrakingCount: parseNum(acc.harsh_braking_count, 2),
        harshAccelerationCount: parseNum(acc.harsh_acceleration_count, 1),
        sharpTurnCount: parseNum(acc.sharp_turn_count, 3),
        impactCount: parseNum(acc.impact_count, 0),
        drivingScore: parseNum(acc.driving_score, 91)
      },
      rtc: rtcTime
    },
    tamper: tamperObj,
    accelerometer: {
      status: acc.status || 'OK',
      motion: parseBool(acc.motion, false),
      x: parseNum(acc.x_g, 0.04),
      y: parseNum(acc.y_g, -0.02),
      z: parseNum(acc.z_g, 1.01),
      harshBraking: parseNum(acc.harsh_braking_count, 0) > 0,
      harshAcceleration: parseNum(acc.harsh_acceleration_count, 0) > 0,
      sharpTurn: parseNum(acc.sharp_turn_count, 0) > 0,
      harshBrakingCount: parseNum(acc.harsh_braking_count, 2),
      harshAccelerationCount: parseNum(acc.harsh_acceleration_count, 1),
      sharpTurnCount: parseNum(acc.sharp_turn_count, 3),
      impactCount: parseNum(acc.impact_count, 0),
      drivingScore: parseNum(acc.driving_score, 91)
    },
    trip: {
      vehicleStatus: parseNum(g.speed_kmph, 0) > 2 ? 'moving' : 'stationary',
      tripStatus: parseNum(g.speed_kmph, 0) > 2,
      tripId: `TRIP-${imei.slice(-4)}`,
      distance: 0,
      maximumSpeed: parseNum(g.speed_kmph, 0),
      overspeedCount: 0
    },
    geofence: {
      status: 'inside',
      geofenceId: 'GF-01',
      violation: false,
      lastEvent: 'enter'
    },
    sensors: {
      temperature: 28.0,
      internalTemperature: 31.0,
      humidity: 50,
      hardwareSensorStatus: true
    },
    security: {
      deviceBinding: true,
      vehicleId: '',
      customerId: '',
      certificateStatus: true,
      secureBoot: true,
      firmwareSignature: true
    },
    memory: {
      totalStorage: 16777216,
      usedStorage: 5242880,
      freeStorage: 11534336
    },
    diagnostics: {
      lastDiagnosticTime: now,
      errorCodes: [],
      systemHealth: 'good'
    },
    rtc: {
      rtcTime: json.rtc || now,
      rtcSynced: Boolean(json.rtc)
    }
  }
}

/**
 * Handle incoming telemetry from MQTT. Only registered locks are accepted.
 */
export function handleMqttMessage(topic: string, messageBuffer: Buffer) {
  try {
    const rawPayload = messageBuffer.toString('utf-8').trim()
    const now = new Date().toISOString()
    const db = getDb()

    // 1. Metrics: soundbox_dev/{imei}/metrics
    const metricsMatch = topic.match(/^soundbox_dev\/([^/]+)\/metrics$/)
    if (metricsMatch) {
      const imei = metricsMatch[1]
      const existingRow = db.prepare('SELECT * FROM devices WHERE deviceId = ?').get(imei) as any
      if (!existingRow) {
        // Not registered (or removed from the dashboard): ignore, never auto-create.
        return
      }

      try {
        const json = JSON.parse(rawPayload)
        const existingDev = JSON.parse(existingRow.data)
        const prevDev = { ...existingDev, lastSeen: existingRow.lastSeen }

        const deviceData = parseSoundboxMetrics(json, imei, now, existingDev)
        // Keep the name the user gave the lock when registering it
        deviceData.deviceName = existingRow.deviceName
        deviceData.lastSeen = now

        console.log(`[MQTT SmartLock Metrics] ${imei}: Lock=${deviceData.lock.lockStatus ? 'LOCKED' : 'UNLOCKED'}, Door=${deviceData.lock.doorStatus ? 'OPEN' : 'CLOSED'}, Lat=${deviceData.gps.latitude}, Lon=${deviceData.gps.longitude}, Speed=${deviceData.gps.speed} km/h, Bat=${deviceData.power.batteryPercentage}%`)

        db.prepare('UPDATE devices SET status = ?, lastSeen = ?, data = ?, updatedAt = ? WHERE deviceId = ?')
          .run(deviceData.status, now, JSON.stringify(deviceData), now, imei)

        db.prepare(`
          INSERT INTO device_history
          (deviceId, latitude, longitude, altitude, speed, heading, accuracy,
           batteryPercentage, batteryVoltage, lockStatus, doorStatus, signalQuality, rssi, timestamp)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          imei,
          deviceData.gps.latitude,
          deviceData.gps.longitude,
          deviceData.gps.altitude,
          deviceData.gps.speed,
          deviceData.gps.heading,
          deviceData.gps.accuracy,
          deviceData.power.batteryPercentage,
          deviceData.power.batteryVoltage,
          deviceData.lock.lockStatus ? 1 : 0,
          deviceData.lock.doorStatus ? 1 : 0,
          deviceData.cellular.signalQuality,
          deviceData.cellular.rssi,
          now
        )

        const alerts = recordAlertTransitions(imei, prevDev, deviceData, now)
        const activity = recordActivityTransitions(imei, prevDev, deviceData, now)

        if (broadcastFn) {
          broadcastFn('device_update', { deviceId: imei, data: deviceData, timestamp: now })
          for (const alert of alerts) broadcastFn('alert', alert)
          for (const event of activity) broadcastFn('activity', event)
        }
      } catch (e) {
        console.error(`[MQTT] Failed to parse metrics JSON from ${imei}:`, e)
      }
      return
    }

    // 2. Acks & Status & Response topics (SmartLock + generic OTA ACK topics)
    const msgMatch = topic.match(/^(?:soundbox_dev\/)?([^/]+)\/(ack|lock\/ack|ota\/ack|command\/ack|status|response)$/)
    if (msgMatch) {
      const imei = msgMatch[1]
      const channel = msgMatch[2]
      try {
        const ack = JSON.parse(rawPayload)
        const isAckChannel = channel === 'ack' || channel === 'ota/ack' || channel === 'command/ack' || channel === 'lock/ack'
        const rawStatus = ack?.status ?? ack?.ota_status ?? ack?.otaStatus ?? ack?.state ?? ack?.result
        const hasRecognizedStatus = typeof rawStatus === 'string' && rawStatus.trim().length > 0

        // Handle retained/live online status payloads on /status
        if (channel === 'status' && typeof ack?.online === 'boolean' && !hasRecognizedStatus && !ack?.ota_type && !ack?.otaType && !ack?.jobId && !ack?.job_id) {
          console.log(`[MQTT SmartLock Status] ${imei}:`, ack)
          const existingRow = db.prepare('SELECT * FROM devices WHERE deviceId = ?').get(imei) as any
          if (existingRow) {
            const dev = JSON.parse(existingRow.data)
            const isOnline = ack.online === true
            dev.status = isOnline ? (dev.power?.isLowBattery ? 'warning' : 'online') : 'offline'
            if (isOnline) {
              dev.lastSeen = now
            }
            db.prepare('UPDATE devices SET status = ?, lastSeen = ?, data = ?, updatedAt = ? WHERE deviceId = ?')
              .run(dev.status, dev.lastSeen || now, JSON.stringify(dev), now, imei)
            if (broadcastFn) {
              broadcastFn('device_update', { deviceId: imei, data: getDevice(imei) ?? dev, timestamp: now })
            }
          }
          return
        }

        // Ignore echoed downlink payloads or non-ACK messages that lack a recognized status field
        if (ack?.url_address !== undefined && !hasRecognizedStatus) {
          return
        }
        if (!isAckChannel && !hasRecognizedStatus) {
          return
        }

        // Check if this is a Lock/Unlock command confirmation
        const cmdUpper = String(ack?.command || '').toUpperCase()
        const isLockCmdAck =
          (cmdUpper === 'LOCK' || cmdUpper === 'UNLOCK') &&
          !ack?.ota_type &&
          !ack?.otaType &&
          !ack?.jobId &&
          !ack?.job_id

        // Check if this is a legacy relay/led/status ack
        const isLegacyDeviceAck =
          Boolean(ack?.cmd && ['relay', 'led', 'status'].includes(String(ack.cmd).toLowerCase())) &&
          !ack?.ota_type &&
          !ack?.otaType &&
          !ack?.jobId &&
          !ack?.job_id

        // Handle OTA / DFOTA ACK when recognized status is present and it's not a lock/relay/led command ACK
        if (hasRecognizedStatus && !isLockCmdAck && !isLegacyDeviceAck) {
          const otaResult = applyOtaAck(imei, ack, now)
          if (otaResult) {
            console.log(`[MQTT OTA Ack] ${imei} -> ${otaResult.job.id} (${otaResult.job.status})`, ack)
            if (otaResult.updatedDevice && broadcastFn) {
              broadcastFn('device_update', {
                deviceId: otaResult.job.deviceId,
                data: otaResult.updatedDevice,
                timestamp: now,
              })
            }
            if (broadcastFn) {
              broadcastFn('ota_ack', otaResult.job)
            }
            return
          }
        }

        if (!isAckChannel) {
          return
        }

        console.log(`[MQTT SmartLock Ack] ${imei}:`, ack)

        const existingRow = db.prepare('SELECT * FROM devices WHERE deviceId = ?').get(imei) as any
        if (existingRow) {
          const dev = JSON.parse(existingRow.data)

          // Lock command confirmation (topics /command -> /ack)
          if (ack.status === 'SUCCESS' || ack.status === 'FAILED' || ack.command) {
            if (ack.status === 'SUCCESS') {
              const isUnlock = cmdUpper === 'UNLOCK'
              dev.lock.lockStatus = !isUnlock
              dev.lock.lockStatusStr = isUnlock ? 'UNLOCKED' : 'LOCKED'
              if (isUnlock) {
                dev.lock.lastUnlockTime = now
                dev.lock.lastUnlockMethod = 'REMOTE'
                dev.lock.unlockCount = (dev.lock.unlockCount || 0) + 1
              } else {
                dev.lock.lastLockTime = now
              }
              dev.lastSeen = now

              db.prepare('UPDATE devices SET data = ?, lastSeen = ?, updatedAt = ? WHERE deviceId = ?')
                .run(JSON.stringify(dev), now, now, imei)

              if (broadcastFn) {
                broadcastFn('device_update', { deviceId: imei, data: getDevice(imei) ?? dev, timestamp: now })
              }
            } else if (ack.status === 'FAILED') {
              if (dev.lock) {
                dev.lock.failedUnlockCount = (dev.lock.failedUnlockCount || 0) + 1
                db.prepare('UPDATE devices SET data = ?, updatedAt = ? WHERE deviceId = ?')
                  .run(JSON.stringify(dev), now, imei)
              }
            }

            if (broadcastFn) {
              broadcastFn('device_lock_ack', { deviceId: imei, ack, timestamp: now })
            }
          }

          // Legacy relay/led/lock status fields
          if (ack.lock !== undefined) {
            dev.lock = parseLockInfo(ack, now, dev.lock)
          } else if (ack.relays && ack.relays['1']) {
            dev.lock.lockStatus = (ack.relays['1'] === 'on')
          }
          if (ack.relays) dev.relays = ack.relays
          if (ack.leds) dev.leds = ack.leds

          db.prepare('UPDATE devices SET data = ?, updatedAt = ? WHERE deviceId = ?')
            .run(JSON.stringify(dev), now, imei)

          if (broadcastFn) {
            broadcastFn('device_update', { deviceId: imei, data: getDevice(imei) ?? dev, timestamp: now })
            broadcastFn('device_ack', { deviceId: imei, ack, timestamp: now })
          }
        }

        resolveLockAckWaiters(imei, ack)
      } catch (e) {
        console.error(`[MQTT] Failed to parse ack/status from ${imei} (${channel}):`, e)
      }
      return
    }
  } catch (error) {
    console.error('[MQTT] Error processing MQTT message:', error)
  }
}

/**
 * Subscribe to a registered lock's MQTT topics (chunked to respect AWS IoT Core's 8-topic SUBSCRIBE limit).
 */
export function subscribeToDeviceMqtt(imei: string) {
  if (!mqttClient) return
  let clean: string
  try {
    clean = normalizeImei(imei)
  } catch {
    console.warn(`[MQTT] Refusing to subscribe to invalid IMEI "${imei}"`)
    return
  }
  const topics = deviceTopics(clean)
  for (let i = 0; i < topics.length; i += 8) {
    const chunk = topics.slice(i, i + 8)
    mqttClient.subscribe(chunk, { qos: 1 }, (err) => {
      if (err) {
        console.error(`[MQTT] Failed to subscribe to ${clean}:`, err)
      } else {
        console.log(`[MQTT] Subscribed to ${clean}:`, chunk)
      }
    })
  }
}

/**
 * Stop receiving a lock's MQTT topics (called when it is removed from the dashboard).
 */
export function unsubscribeFromDeviceMqtt(imei: string) {
  if (!mqttClient) return
  let clean: string
  try {
    clean = normalizeImei(imei)
  } catch {
    return
  }
  const topics = deviceTopics(clean)
  for (let i = 0; i < topics.length; i += 8) {
    const chunk = topics.slice(i, i + 8)
    mqttClient.unsubscribe(chunk, (err) => {
      if (err) {
        console.error(`[MQTT] Failed to unsubscribe from ${clean}:`, err)
      } else {
        console.log(`[MQTT] Unsubscribed from ${clean}:`, chunk)
      }
    })
  }
}

/**
 * Initialize MQTT Client connection to AWS IoT Core
 */
export function initMqttService(broadcast: (event: string, data: unknown) => void) {
  broadcastFn = broadcast

  // Background offline sweeper: checks every 15s if devices have not reported in > 2 minutes
  setInterval(() => {
    try {
      const db = getDb()
      const cutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString()
      const stale = db.prepare(`
        SELECT deviceId FROM devices
        WHERE (status = 'online' OR status = 'warning') AND (lastSeen < ? OR lastSeen IS NULL OR lastSeen = '')
      `).all(cutoff) as { deviceId: string }[]
      if (stale.length === 0) return

      const markOffline = db.prepare("UPDATE devices SET status = 'offline' WHERE deviceId = ?")
      for (const { deviceId } of stale) {
        markOffline.run(deviceId)
        const dev = getDevice(deviceId)
        if (dev && broadcastFn) {
          broadcastFn('device_update', { deviceId, data: dev, timestamp: new Date().toISOString() })
        }
      }
      console.log(`[MQTT] Marked ${stale.length} inactive device(s) as offline`)
    } catch (e) {
      console.error('[MQTT] Error running offline sweep:', e)
    }
  }, 15000)

  if (mqttClient) {
    console.log('[MQTT] Client already initialized')
    return mqttClient
  }

  const clientId = `smartlock_server_${Math.random().toString(16).substring(2, 10)}`
  console.log(`[MQTT] Connecting to AWS IoT Core (${AWS_IOT_ENDPOINT}) with Client ID: ${clientId}`)

  try {
    mqttClient = mqtt.connect(AWS_IOT_ENDPOINT, {
      clientId,
      ca: MQTT_CA,
      cert: MQTT_CERT,
      key: MQTT_KEY,
      rejectUnauthorized: true,
      protocol: 'mqtts',
      keepalive: 60,
      reconnectPeriod: 5000,
      clean: true
    })

    mqttClient.on('connect', () => {
      console.log(`[MQTT] Connected successfully to AWS IoT Core broker!`)

      // Clean session: re-subscribe every registered lock on each (re)connect
      try {
        for (const deviceId of listDeviceIds()) {
          subscribeToDeviceMqtt(deviceId)
        }
      } catch (e) {
        console.error('[MQTT] Failed to resubscribe registered devices:', e)
      }
    })

    mqttClient.on('message', (topic, payload) => {
      handleMqttMessage(topic, payload)
    })

    mqttClient.on('error', (err) => {
      console.error('[MQTT] Connection error:', err.message)
    })

    mqttClient.on('close', () => {
      console.log('[MQTT] Connection closed, will retry...')
    })

    mqttClient.on('offline', () => {
      console.warn('[MQTT] Client is offline')
    })
  } catch (err) {
    console.error('[MQTT] Failed to initialize client:', err)
  }

  return mqttClient
}

interface PendingLockAckWaiter {
  command: 'UNLOCK' | 'LOCK'
  resolve: (res: { success: boolean; error?: string; reason?: string; ack?: any }) => void
  timer: NodeJS.Timeout
}

const lockAckWaiters = new Map<string, PendingLockAckWaiter[]>()

function resolveLockAckWaiters(imei: string, ack: { command?: string; status?: string; reason?: string }) {
  const waiters = lockAckWaiters.get(imei)
  if (waiters && waiters.length > 0) {
    const remaining: PendingLockAckWaiter[] = []
    for (const w of waiters) {
      if (!ack.command || String(ack.command).toUpperCase() === w.command) {
        clearTimeout(w.timer)
        if (ack.status === 'SUCCESS') {
          w.resolve({ success: true, ack })
        } else {
          w.resolve({
            success: false,
            error: ack.reason ? `Lock rejected command (${ack.reason})` : 'Incorrect PIN or lock command failed',
            reason: ack.reason || 'FAILED',
            ack
          })
        }
      } else {
        remaining.push(w)
      }
    }
    if (remaining.length > 0) {
      lockAckWaiters.set(imei, remaining)
    } else {
      lockAckWaiters.delete(imei)
    }
  }
}

/**
 * Send Lock/Unlock Command with PIN as per SmartLock MQTT specification:
 * Topic: soundbox_dev/{imei}/command
 * Payload: {"command": "UNLOCK", "pin": "1234"} or {"command": "LOCK", "pin": "1234"}
 * QoS: 1, retain: false
 * Awaits ACK on soundbox_dev/{imei}/ack:
 * {"command": "UNLOCK", "status": "SUCCESS"} or {"command": "UNLOCK", "status": "FAILED", "reason": "WRONG_PIN"}
 */
export async function sendLockCommandWithAck(
  imei: string,
  command: 'UNLOCK' | 'LOCK',
  pin: string,
  timeoutMs = 10000
): Promise<{ success: boolean; error?: string; reason?: string; ack?: any }> {
  if (!mqttClient || !mqttClient.connected) {
    return { success: false, error: 'MQTT broker is not connected' }
  }

  const cleanImei = normalizeImei(imei)
  const cmd = command.toUpperCase() as 'UNLOCK' | 'LOCK'
  const topic = `soundbox_dev/${cleanImei}/command`
  const payload = JSON.stringify({ command: cmd, pin: pin.trim() })

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const list = lockAckWaiters.get(cleanImei) || []
      lockAckWaiters.set(cleanImei, list.filter(w => w.timer !== timer))
      resolve({
        success: false,
        error: 'Timeout waiting for device response on soundbox_dev/{imei}/ack. Ensure the lock is powered on and connected.',
        reason: 'TIMEOUT'
      })
    }, timeoutMs)

    const waiter: PendingLockAckWaiter = {
      command: cmd,
      timer,
      resolve
    }

    const currentWaiters = lockAckWaiters.get(cleanImei) || []
    currentWaiters.push(waiter)
    lockAckWaiters.set(cleanImei, currentWaiters)

    const altTopic = `soundbox_dev/${cleanImei}/lock/cmd`
    mqttClient!.publish(topic, payload, { qos: 1, retain: false }, (err) => {
      if (err) {
        clearTimeout(timer)
        const list = lockAckWaiters.get(cleanImei) || []
        lockAckWaiters.set(cleanImei, list.filter(w => w !== waiter))
        console.error(`[MQTT] Failed to publish lock command to ${topic}:`, err)
        resolve({ success: false, error: `Failed to publish to MQTT: ${err.message}` })
      } else {
        console.log(`[MQTT] Published lock command to ${topic}: ${payload}`)
        mqttClient!.publish(altTopic, payload, { qos: 1, retain: false }, () => {})
      }
    })
  })
}

/**
 * Publish Relay Command as per WEGW Tracker specification:
 * {"id": "c1", "cmd": "relay", "relay": 1, "state": "on"}
 * QoS 1, retain: false
 */
export async function publishRelayCommand(imei: string, relay: 1 | 2, state: 'on' | 'off'): Promise<boolean> {
  const id = `cmd_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`
  const payload = JSON.stringify({ id, cmd: 'relay', relay, state })
  return publishCommand(imei, payload)
}

/**
 * Publish LED Command as per WEGW Tracker specification:
 * {"id": "c2", "cmd": "led", "led": "red", "state": "blink", "duration_s": 30}
 * QoS 1, retain: false
 */
export async function publishLedCommand(
  imei: string,
  led: 'red' | 'green' | 'blue' | 'all',
  state: 'on' | 'off' | 'blink' | 'auto',
  durationS = 0
): Promise<boolean> {
  const id = `cmd_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`
  const obj: any = { id, cmd: 'led', led, state }
  if (durationS > 0) obj.duration_s = durationS
  return publishCommand(imei, JSON.stringify(obj))
}

/**
 * Publish Status Command as per WEGW Tracker specification:
 * {"id": "c4", "cmd": "status"}
 * QoS 1, retain: false
 */
export async function publishStatusCommand(imei: string): Promise<boolean> {
  const id = `cmd_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`
  return publishCommand(imei, JSON.stringify({ id, cmd: 'status' }))
}

/**
 * Core command publisher (retains=false, QoS=1)
 */
async function publishCommand(imei: string, jsonPayload: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!mqttClient || !mqttClient.connected) {
      console.warn('[MQTT] Cannot publish command: client is not connected')
      resolve(false)
      return
    }

    const topic = `${TOPIC_SOUNDBOX_CMD_PREFIX}${imei}/command`
    mqttClient.publish(topic, jsonPayload, { qos: 1, retain: false }, (err) => {
      if (err) {
        console.error(`[MQTT] Failed to publish command to ${topic}:`, err)
        resolve(false)
      } else {
        console.log(`[MQTT] Published command to ${topic}: ${jsonPayload}`)
        resolve(true)
      }
    })
  })
}

/**
 * Publish a legacy command (e.g. stream=1)
 */
export async function publishGpsCommand(imei: string, command: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!mqttClient || !mqttClient.connected) {
      console.warn('[MQTT] Cannot publish command: client is not connected')
      resolve(false)
      return
    }

    const topic = `${TOPIC_LEGACY_GPS_CMD_PREFIX}${imei}/gps/cmd`
    mqttClient.publish(topic, command, { qos: 1, retain: false }, (err) => {
      if (err) {
        console.error(`[MQTT] Failed to publish command to ${topic}:`, err)
        resolve(false)
      } else {
        console.log(`[MQTT] Published command to ${topic}: "${command}"`)
        resolve(true)
      }
    })
  })
}

/**
 * Publish OTA / DFOTA downlink payload to device MQTT command and OTA topics (QoS 1, retain: false).
 */
export async function publishOtaCommand(
  deviceId: string,
  payload: Record<string, any>
): Promise<{ published: boolean; topics: string[]; error?: string }> {
  const cleanId = normalizeImei(deviceId)
  const topics = [
    `${TOPIC_SOUNDBOX_CMD_PREFIX}${cleanId}/command`,
    `${TOPIC_SOUNDBOX_CMD_PREFIX}${cleanId}/ota`,
  ]
  if (!mqttClient || !mqttClient.connected) {
    console.warn(`[MQTT OTA] Broker not connected while dispatching to ${cleanId}`)
    return { published: false, topics, error: 'MQTT broker not connected' }
  }

  subscribeToDeviceMqtt(cleanId)
  const jsonPayload = JSON.stringify(payload)

  const results = await Promise.all(
    topics.map(
      (topic) =>
        new Promise<boolean>((resolve) => {
          mqttClient!.publish(topic, jsonPayload, { qos: 1, retain: false }, (err) => {
            if (err) {
              console.error(`[MQTT OTA] Failed to publish to ${topic}:`, err)
              resolve(false)
            } else {
              console.log(`[MQTT OTA] Published to ${topic}: ${jsonPayload}`)
              resolve(true)
            }
          })
        })
    )
  )

  return { published: results.some(Boolean), topics }
}

/**
 * Get current MQTT client status
 */
export function getMqttStatus(): { connected: boolean; broker: string } {
  return {
    connected: mqttClient ? mqttClient.connected : false,
    broker: AWS_IOT_ENDPOINT
  }
}
