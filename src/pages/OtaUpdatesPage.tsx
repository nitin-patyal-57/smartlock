import { useState, useMemo, useEffect, useCallback } from 'react'
import {
  CloudUpload,
  CheckCircle2,
  Loader2,
  Search,
  Copy,
  Check,
  RefreshCw,
  Trash2,
  Hash,
  FileCode2,
  Terminal,
  Clock,
  Cpu,
  Wifi,
  WifiOff,
  X,
  Info,
  Send,
  Layers,
  ChevronRight,
  AlertCircle,
} from 'lucide-react'
import { useDevices } from '@/hooks/useDevices'
import { otaService } from '@/services/otaService'
import type { OtaJobRecord, OtaType, SmartLockDevice } from '@/types/smartlock'
import Card from '@/components/ui/Card'
import LoadingSpinner from '@/components/ui/LoadingSpinner'
import { cn, formatRelativeTime, formatTimeSafe, parseDateSafe } from '@/utils/helpers'

const OTA_ONLINE_THRESHOLD_MS = 15 * 60 * 1000 // 15-minute lastSeen threshold

function isOtaOnline(d: SmartLockDevice): boolean {
  if (!d?.lastSeen) return false
  const parsed = parseDateSafe(d.lastSeen)
  if (!parsed) return false
  const diffMs = Date.now() - parsed.getTime()
  return !isNaN(diffMs) && diffMs >= -120000 && diffMs <= OTA_ONLINE_THRESHOLD_MS
}

function hasCustomDeviceName(d: SmartLockDevice): boolean {
  return Boolean(
    d.deviceName &&
      !d.deviceName.toLowerCase().startsWith('smartlock-') &&
      d.deviceName !== d.deviceId
  )
}

function hasAckData(job: OtaJobRecord): boolean {
  return Boolean(
    job.ackedAt ||
      job.ackPayload !== undefined ||
      (Array.isArray(job.ackHistory) && job.ackHistory.length > 0)
  )
}

function formatMqttStatusBadge(status: OtaJobRecord['status']) {
  if (status === 'succeeded') {
    return {
      label: 'SUCCEEDED',
      classes:
        'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/40',
      dot: 'bg-emerald-500',
      spinning: false,
    }
  }
  if (status === 'failed') {
    return {
      label: 'FAILED',
      classes:
        'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/40',
      dot: 'bg-rose-500',
      spinning: false,
    }
  }
  return {
    label: 'IN_PROGRESS',
    classes:
      'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/40',
    dot: 'bg-amber-500',
    spinning: true,
  }
}

export default function OtaUpdatesPage() {
  const { devices, loading: devicesLoading } = useDevices()

  // Top Tab Switcher: Deploy Batch OTA vs ACK Monitor & History
  const [activeTab, setActiveTab] = useState<'deploy' | 'history'>('deploy')

  // Left panel (device selection)
  const [deviceSearch, setDeviceSearch] = useState('')
  const [deviceFilter, setDeviceFilter] = useState<'all' | 'online' | 'offline'>('all')
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<string[]>([])

  // Right panel (OTA configuration form)
  const [otaType, setOtaType] = useState<OtaType>('APP_OTA')
  const [jobIdInput, setJobIdInput] = useState('')
  const [urlAddress, setUrlAddress] = useState('')
  const [appVersion, setAppVersion] = useState('')
  const [sdkVersion, setSdkVersion] = useState('')
  const [fileSha256, setFileSha256] = useState('')

  const [computingHash, setComputingHash] = useState(false)
  const [hashInfo, setHashInfo] = useState<string | null>(null)
  const [deploying, setDeploying] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [deployNotice, setDeployNotice] = useState<string | null>(null)
  const [copiedPreview, setCopiedPreview] = useState(false)

  // ACK Monitor & History tab
  const [jobs, setJobs] = useState<OtaJobRecord[]>([])
  const [jobsLoading, setJobsLoading] = useState(true)
  const [historyFilter, setHistoryFilter] = useState<'ALL' | OtaType>('ALL')
  const [clearingHistory, setClearingHistory] = useState(false)
  const [selectedAckJob, setSelectedAckJob] = useState<OtaJobRecord | null>(null)
  const [copiedModalJson, setCopiedModalJson] = useState<'ack' | 'downlink' | null>(null)

  const deviceMap = useMemo(() => {
    const map = new Map<string, SmartLockDevice>()
    devices.forEach((d) => map.set(d.deviceId, d))
    return map
  }, [devices])

  const loadJobs = useCallback(async () => {
    setJobsLoading(true)
    try {
      const list = await otaService.getOtaJobs(100)
      setJobs(list)
    } finally {
      setJobsLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    otaService
      .getOtaJobs(100)
      .then((list) => {
        if (active) setJobs(list)
      })
      .finally(() => {
        if (active) setJobsLoading(false)
      })
    const unsub = otaService.subscribeRealtime({
      onDispatch: (job) => {
        setJobs((prev) => {
          const idx = prev.findIndex((j) => j.id === job.id)
          const next = idx >= 0 ? prev.slice() : [job, ...prev]
          if (idx >= 0) next[idx] = job
          return next
        })
      },
      onAck: (updatedJob) => {
        setJobs((prev) => {
          const idx = prev.findIndex((j) => j.id === updatedJob.id)
          const next = idx >= 0 ? prev.slice() : [updatedJob, ...prev]
          if (idx >= 0) next[idx] = updatedJob
          return next
        })
        setSelectedAckJob((curr) => (curr && curr.id === updatedJob.id ? updatedJob : curr))
      },
      onCleared: ({ type }) => {
        setJobs((prev) => (type ? prev.filter((j) => j.otaType !== type) : []))
        setSelectedAckJob(null)
      },
    })
    return () => {
      active = false
      unsub()
    }
  }, [])

  // Filtered target devices
  const filteredDevices = useMemo(() => {
    const q = deviceSearch.trim().toLowerCase()
    return devices.filter((d) => {
      const online = isOtaOnline(d)
      if (deviceFilter === 'online' && !online) return false
      if (deviceFilter === 'offline' && online) return false
      if (!q) return true
      return (
        d.deviceId.toLowerCase().includes(q) ||
        (d.deviceName && d.deviceName.toLowerCase().includes(q)) ||
        (d.device?.modelId && d.device.modelId.toLowerCase().includes(q)) ||
        (d.device?.appVersion && d.device.appVersion.toLowerCase().includes(q)) ||
        (d.device?.sdkVersion && d.device.sdkVersion.toLowerCase().includes(q))
      )
    })
  }, [devices, deviceSearch, deviceFilter])

  const onlineDevicesCount = useMemo(
    () => devices.filter((d) => isOtaOnline(d)).length,
    [devices]
  )

  const toggleSelectDevice = (deviceId: string) => {
    setSelectedDeviceIds((prev) =>
      prev.includes(deviceId) ? prev.filter((id) => id !== deviceId) : [...prev, deviceId]
    )
  }

  const handleSelectAllFiltered = () => {
    const ids = filteredDevices.map((d) => d.deviceId)
    setSelectedDeviceIds((prev) => Array.from(new Set([...prev, ...ids])))
  }

  const handleSelectAllOnline = () => {
    const ids = devices.filter((d) => isOtaOnline(d)).map((d) => d.deviceId)
    setSelectedDeviceIds(ids)
  }

  const handleClearSelection = () => {
    setSelectedDeviceIds([])
  }

  const allFilteredSelected =
    filteredDevices.length > 0 &&
    filteredDevices.every((d) => selectedDeviceIds.includes(d.deviceId))

  const handleToggleAllFilteredCheckbox = () => {
    if (allFilteredSelected) {
      const filteredSet = new Set(filteredDevices.map((d) => d.deviceId))
      setSelectedDeviceIds((prev) => prev.filter((id) => !filteredSet.has(id)))
    } else {
      handleSelectAllFiltered()
    }
  }

  // Live MQTT downlink JSON preview
  const previewPayload = useMemo(() => {
    const autoPreviewJobId =
      jobIdInput.trim() || (otaType === 'APP_OTA' ? 'J_APP_<random>' : 'J_DF_<random>')
    if (otaType === 'APP_OTA') {
      return {
        ota_type: 'APP_OTA',
        jobId: autoPreviewJobId,
        url_address: urlAddress.trim() || 'https://firmware.example.com/app_update.bin',
        file_sha256: fileSha256.trim() || '',
        app_v: appVersion.trim() || 'WM_BP_2.1.0',
      }
    }
    return {
      ota_type: 'DF_OTA',
      jobId: autoPreviewJobId,
      url_address: urlAddress.trim() || 'https://firmware.example.com/dfota_delta.bin',
      sdk_v: sdkVersion.trim() || 'WM_SDK_C_260801',
      ...(appVersion.trim() ? { app_v: appVersion.trim() } : {}),
    }
  }, [otaType, jobIdInput, urlAddress, fileSha256, appVersion, sdkVersion])

  const handleCopyPreview = () => {
    navigator.clipboard.writeText(JSON.stringify(previewPayload, null, 2))
    setCopiedPreview(true)
    setTimeout(() => setCopiedPreview(false), 1800)
  }

  const handleComputeHash = async () => {
    const cleanUrl = urlAddress.trim()
    if (!cleanUrl || (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://'))) {
      setFormError('Enter a valid HTTP/HTTPS firmware URL before computing SHA-256.')
      return
    }
    setFormError(null)
    setHashInfo(null)
    setComputingHash(true)
    try {
      const res = await otaService.computeHashFromUrl(cleanUrl)
      setFileSha256(res.sha256)
      setHashInfo(`SHA-256 computed (${res.sizeKb} KB / ${res.sizeBytes.toLocaleString()} bytes)`)
    } catch (err: any) {
      setFormError(err?.message || 'Failed to compute SHA-256 hash from URL.')
    } finally {
      setComputingHash(false)
    }
  }

  const handleDeploy = async (e: React.FormEvent) => {
    e.preventDefault()
    setFormError(null)
    setDeployNotice(null)

    if (selectedDeviceIds.length === 0) {
      setFormError('Please select at least one target device from the list.')
      return
    }
    const cleanUrl = urlAddress.trim()
    if (!cleanUrl || (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://'))) {
      setFormError('Please enter a valid HTTP/HTTPS firmware download URL.')
      return
    }
    if (otaType === 'APP_OTA' && !appVersion.trim()) {
      setFormError('Target App Version (app_v) is required for APP_OTA.')
      return
    }
    if (otaType === 'DF_OTA' && !sdkVersion.trim()) {
      setFormError('Target SDK Version (sdk_v) is required for DF_OTA.')
      return
    }

    setDeploying(true)
    try {
      const targetVersion = otaType === 'APP_OTA' ? appVersion.trim() : sdkVersion.trim()
      const result = await otaService.deployOta({
        deviceIds: selectedDeviceIds,
        otaType,
        jobId: jobIdInput.trim() || undefined,
        urlAddress: cleanUrl,
        fileSha256: otaType === 'APP_OTA' ? fileSha256.trim() || undefined : undefined,
        version: targetVersion,
        appVersion: appVersion.trim() || undefined,
        sdkVersion: otaType === 'DF_OTA' ? sdkVersion.trim() : undefined,
      })

      setJobs((prev) => {
        const nextMap = new Map(prev.map((j) => [j.id, j]))
        result.jobs.forEach((j) => nextMap.set(j.id, j))
        return Array.from(nextMap.values()).sort(
          (a, b) => new Date(b.sentAt).getTime() - new Date(a.sentAt).getTime()
        )
      })

      setDeployNotice(
        `Dispatched ${otaType} job ${result.jobId} to ${result.jobs.length} device(s)${
          result.mqttConnected === false ? ' (MQTT broker currently offline)' : ''
        }.`
      )
      setActiveTab('history')
    } catch (err: any) {
      setFormError(err?.message || 'Failed to deploy OTA job.')
    } finally {
      setDeploying(false)
    }
  }

  const handleClearHistory = async () => {
    const targetType = historyFilter === 'ALL' ? undefined : historyFilter
    const scopeLabel = targetType ? `${targetType} jobs` : 'ALL OTA & DFOTA job records'
    if (!window.confirm(`Clear ${scopeLabel} from history?`)) return

    setClearingHistory(true)
    try {
      await otaService.clearOtaJobs(targetType)
      setJobs((prev) => (targetType ? prev.filter((j) => j.otaType !== targetType) : []))
      setSelectedAckJob(null)
    } catch (err: any) {
      window.alert(err?.message || 'Failed to clear OTA history')
    } finally {
      setClearingHistory(false)
    }
  }

  const filteredJobs = useMemo(() => {
    if (historyFilter === 'ALL') return jobs
    return jobs.filter((j) => j.otaType === historyFilter)
  }, [jobs, historyFilter])

  const appOtaCount = useMemo(() => jobs.filter((j) => j.otaType === 'APP_OTA').length, [jobs])
  const dfOtaCount = useMemo(() => jobs.filter((j) => j.otaType === 'DF_OTA').length, [jobs])

  if (devicesLoading) {
    return <LoadingSpinner message="Loading registered smart locks..." className="min-h-[60vh]" />
  }

  return (
    <div className="space-y-6">
      {/* Header & Tab Switcher */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-black text-slate-900 dark:text-white tracking-tight flex items-center gap-2.5">
            <span>OTA &amp; DFOTA Firmware Updates</span>
          </h1>
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400 mt-0.5">
            Batch deploy APP_OTA / DF_OTA updates over AWS IoT Core MQTT and monitor real-time device ACKs
          </p>
        </div>

        {/* Top Tab Switcher */}
        <div className="inline-flex rounded-xl bg-white dark:bg-[#0d1629] p-1 border border-slate-200 dark:border-slate-800 shadow-xs">
          <button
            type="button"
            onClick={() => setActiveTab('deploy')}
            className={cn(
              'flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-bold transition cursor-pointer',
              activeTab === 'deploy'
                ? 'bg-gradient-to-r from-emerald-500 to-teal-600 text-white shadow-sm shadow-emerald-500/25'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
            )}
          >
            <CloudUpload className="h-4 w-4" />
            <span>Deploy Batch OTA</span>
            <span
              className={cn(
                'ml-0.5 rounded-full px-2 py-0.5 text-[10px] font-black',
                activeTab === 'deploy'
                  ? 'bg-white/20 text-white'
                  : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
              )}
            >
              {selectedDeviceIds.length}/{devices.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('history')}
            className={cn(
              'flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-bold transition cursor-pointer',
              activeTab === 'history'
                ? 'bg-gradient-to-r from-emerald-500 to-teal-600 text-white shadow-sm shadow-emerald-500/25'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
            )}
          >
            <Terminal className="h-4 w-4" />
            <span>ACK Monitor &amp; History</span>
            <span
              className={cn(
                'ml-0.5 rounded-full px-2 py-0.5 text-[10px] font-black',
                activeTab === 'history'
                  ? 'bg-white/20 text-white'
                  : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
              )}
            >
              {jobs.length}
            </span>
          </button>
        </div>
      </div>

      {/* Dispatch Notification Banner */}
      {deployNotice && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-bold text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>{deployNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setDeployNotice(null)}
            className="rounded-lg p-1 hover:bg-emerald-100 dark:hover:bg-emerald-500/20 transition cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {activeTab === 'deploy' ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left 7 Cols: Device Target Selector */}
          <div className="lg:col-span-7 space-y-4">
            <Card padding="md">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-4">
                <div>
                  <h2 className="text-base font-black text-slate-900 dark:text-white">
                    Target Devices
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                    {selectedDeviceIds.length} selected &middot; {onlineDevicesCount} online (15m window)
                  </p>
                </div>

                {/* Filter Pills */}
                <div className="flex items-center gap-1.5">
                  {(['all', 'online', 'offline'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setDeviceFilter(f)}
                      className={cn(
                        'rounded-full px-3 py-1 text-xs font-bold capitalize transition cursor-pointer border',
                        deviceFilter === f
                          ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                          : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 dark:bg-slate-800/70 dark:text-slate-300 dark:border-slate-700 dark:hover:bg-slate-800'
                      )}
                    >
                      {f === 'all'
                        ? `All (${devices.length})`
                        : f === 'online'
                        ? `Online (${onlineDevicesCount})`
                        : `Offline (${devices.length - onlineDevicesCount})`}
                    </button>
                  ))}
                </div>
              </div>

              {/* Search & Bulk Buttons */}
              <div className="space-y-3 mb-4">
                <div className="relative">
                  <Search className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={deviceSearch}
                    onChange={(e) => setDeviceSearch(e.target.value)}
                    placeholder="Search by IMEI, Device Name, App Version, or SDK Version..."
                    className="w-full rounded-xl border border-slate-300 bg-white py-2.5 pl-10 pr-4 text-xs font-semibold text-slate-900 placeholder-slate-400 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-slate-800/70 dark:text-white dark:placeholder-slate-500"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleSelectAllFiltered}
                    disabled={filteredDevices.length === 0}
                    className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 transition cursor-pointer"
                  >
                    Select All Filtered
                  </button>
                  <button
                    type="button"
                    onClick={handleSelectAllOnline}
                    disabled={onlineDevicesCount === 0}
                    className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25 transition cursor-pointer"
                  >
                    Select All Online
                  </button>
                  <button
                    type="button"
                    onClick={handleClearSelection}
                    disabled={selectedDeviceIds.length === 0}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50 dark:border-slate-700 dark:bg-transparent dark:text-slate-400 dark:hover:bg-rose-950/30 dark:hover:text-rose-400 transition cursor-pointer"
                  >
                    Clear Selection
                  </button>
                </div>
              </div>

              {/* Device Selection Table */}
              <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-800/60">
                      <th className="w-10 px-3 py-3">
                        <input
                          type="checkbox"
                          checked={allFilteredSelected}
                          onChange={handleToggleAllFilteredCheckbox}
                          aria-label="Select all filtered devices"
                          className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 dark:border-slate-600 dark:bg-slate-700 cursor-pointer"
                        />
                      </th>
                      <th className="px-3 py-3 font-bold text-slate-700 dark:text-slate-300">
                        Device ID / Name
                      </th>
                      <th className="px-3 py-3 font-bold text-slate-700 dark:text-slate-300">
                        MQTT Link
                      </th>
                      <th className="px-3 py-3 font-bold text-slate-700 dark:text-slate-300">
                        Current App / SDK
                      </th>
                      <th className="px-3 py-3 font-bold text-slate-700 dark:text-slate-300">
                        Last Seen
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {filteredDevices.length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          className="px-4 py-10 text-center text-xs font-medium text-slate-500 dark:text-slate-400"
                        >
                          {devices.length === 0
                            ? 'No smart locks registered yet. Add a lock on the Smart Locks page first.'
                            : 'No smart locks match the current search or online filter.'}
                        </td>
                      </tr>
                    ) : (
                      filteredDevices.map((d) => {
                        const checked = selectedDeviceIds.includes(d.deviceId)
                        const online = isOtaOnline(d)
                        const custom = hasCustomDeviceName(d)
                        return (
                          <tr
                            key={d.deviceId}
                            onClick={() => toggleSelectDevice(d.deviceId)}
                            className={cn(
                              'cursor-pointer transition',
                              checked
                                ? 'bg-emerald-50/70 dark:bg-emerald-500/10'
                                : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                            )}
                          >
                            <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleSelectDevice(d.deviceId)}
                                className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 dark:border-slate-600 dark:bg-slate-700 cursor-pointer"
                              />
                            </td>
                            <td className="px-3 py-3">
                              <p className="font-mono font-bold text-slate-900 dark:text-white">
                                {custom ? d.deviceName : d.deviceId}
                              </p>
                              {custom && (
                                <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                                  IMEI: {d.deviceId}
                                </p>
                              )}
                            </td>
                            <td className="px-3 py-3">
                              <span
                                className={cn(
                                  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-bold border',
                                  online
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
                                    : 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-500/15 dark:text-rose-400 dark:border-rose-500/30'
                                )}
                              >
                                {online ? (
                                  <Wifi className="h-3 w-3" />
                                ) : (
                                  <WifiOff className="h-3 w-3" />
                                )}
                                <span>{online ? 'Online' : 'Offline'}</span>
                              </span>
                            </td>
                            <td className="px-3 py-3 font-mono text-[11px]">
                              <div className="text-slate-800 dark:text-slate-200 font-semibold">
                                App: {d.device?.appVersion || 'N/A'}
                              </div>
                              <div className="text-slate-500 dark:text-slate-400">
                                SDK: {d.device?.sdkVersion || 'N/A'}
                              </div>
                            </td>
                            <td className="px-3 py-3 text-slate-600 dark:text-slate-400">
                              <div className="font-semibold text-slate-800 dark:text-slate-200">
                                {d.lastSeen ? formatRelativeTime(d.lastSeen) : 'Never'}
                              </div>
                              {d.lastSeen && (
                                <div className="font-mono text-[10px] text-slate-400">
                                  {formatTimeSafe(d.lastSeen, 'HH:mm:ss')}
                                </div>
                              )}
                            </td>
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>

          {/* Right 5 Cols: OTA / DFOTA Configuration Form */}
          <div className="lg:col-span-5">
            <Card padding="md">
              <form onSubmit={handleDeploy} className="space-y-4">
                <div>
                  <h2 className="text-base font-black text-slate-900 dark:text-white">
                    Firmware Package Configuration
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                    Select update mode and configure MQTT downlink payload
                  </p>
                </div>

                {/* Mode Cards: APP_OTA vs DF_OTA */}
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setOtaType('APP_OTA')
                      setFormError(null)
                    }}
                    className={cn(
                      'rounded-xl border p-3.5 text-left transition cursor-pointer',
                      otaType === 'APP_OTA'
                        ? 'border-emerald-500 bg-emerald-50/80 ring-2 ring-emerald-500/20 dark:border-emerald-400 dark:bg-emerald-500/15'
                        : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-[#070b14] dark:hover:border-slate-700'
                    )}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-black text-slate-900 dark:text-white">
                        APP_OTA
                      </span>
                      <FileCode2
                        className={cn(
                          'h-4 w-4',
                          otaType === 'APP_OTA'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-slate-400'
                        )}
                      />
                    </div>
                    <p className="mt-1 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      Application binary + SHA-256 verification
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setOtaType('DF_OTA')
                      setFormError(null)
                    }}
                    className={cn(
                      'rounded-xl border p-3.5 text-left transition cursor-pointer',
                      otaType === 'DF_OTA'
                        ? 'border-indigo-500 bg-indigo-50/80 ring-2 ring-indigo-500/20 dark:border-indigo-400 dark:bg-indigo-500/15'
                        : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-[#070b14] dark:hover:border-slate-700'
                    )}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-black text-slate-900 dark:text-white">
                        DF_OTA
                      </span>
                      <Layers
                        className={cn(
                          'h-4 w-4',
                          otaType === 'DF_OTA'
                            ? 'text-indigo-600 dark:text-indigo-400'
                            : 'text-slate-400'
                        )}
                      />
                    </div>
                    <p className="mt-1 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      Delta SDK firmware package
                    </p>
                  </button>
                </div>

                {/* Auto Job ID Notice + Optional Override */}
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-bold text-slate-700 dark:text-slate-300">
                      Job ID
                    </label>
                    <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-mono font-bold text-slate-600 dark:text-slate-300">
                      <Info className="h-3 w-3 text-emerald-500" />
                      Auto: {otaType === 'APP_OTA' ? 'J_APP_xxx' : 'J_DF_xxx'}
                    </span>
                  </div>
                  <input
                    type="text"
                    value={jobIdInput}
                    onChange={(e) => setJobIdInput(e.target.value)}
                    placeholder={`Leave blank to auto-generate (${
                      otaType === 'APP_OTA' ? 'J_APP_xxx' : 'J_DF_xxx'
                    })`}
                    className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-mono font-semibold text-slate-900 placeholder-slate-400 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:placeholder-slate-500"
                  />
                </div>

                {/* Firmware Binary URL (url_address) */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">
                    Firmware URL (<code className="font-mono">url_address</code>) <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="url"
                    required
                    value={urlAddress}
                    onChange={(e) => setUrlAddress(e.target.value)}
                    placeholder="https://bucket.s3.amazonaws.com/firmware.bin"
                    className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-mono font-semibold text-slate-900 placeholder-slate-400 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:placeholder-slate-500"
                  />
                </div>

                {/* Version Inputs */}
                {otaType === 'DF_OTA' && (
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">
                      Target SDK Version (<code className="font-mono">sdk_v</code>) <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="text"
                      required
                      value={sdkVersion}
                      onChange={(e) => setSdkVersion(e.target.value)}
                      placeholder="e.g. WM_SDK_C_260801"
                      className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-mono font-semibold text-slate-900 placeholder-slate-400 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:placeholder-slate-500"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">
                    Target App Version (<code className="font-mono">app_v</code>){' '}
                    {otaType === 'APP_OTA' ? (
                      <span className="text-rose-500">*</span>
                    ) : (
                      <span className="text-slate-400 font-normal">(Optional)</span>
                    )}
                  </label>
                  <input
                    type="text"
                    required={otaType === 'APP_OTA'}
                    value={appVersion}
                    onChange={(e) => setAppVersion(e.target.value)}
                    placeholder="e.g. WM_BP_2.1.0"
                    className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-mono font-semibold text-slate-900 placeholder-slate-400 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:placeholder-slate-500"
                  />
                </div>

                {/* SHA-256 Input + Compute Button (APP_OTA only) */}
                {otaType === 'APP_OTA' && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-xs font-bold text-slate-700 dark:text-slate-300">
                        File SHA-256 (<code className="font-mono">file_sha256</code>)
                      </label>
                      <button
                        type="button"
                        onClick={handleComputeHash}
                        disabled={computingHash || !urlAddress.trim()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 border border-slate-200 hover:border-emerald-300 px-2.5 py-1 text-[11px] font-bold transition disabled:opacity-50 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-emerald-500/20 dark:hover:text-emerald-300 cursor-pointer"
                      >
                        {computingHash ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Hash className="h-3 w-3" />
                        )}
                        <span>{computingHash ? 'Computing...' : 'Compute SHA-256 from URL'}</span>
                      </button>
                    </div>
                    <input
                      type="text"
                      value={fileSha256}
                      onChange={(e) => setFileSha256(e.target.value)}
                      placeholder="64-character hex SHA-256 checksum"
                      className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-mono font-semibold text-slate-900 placeholder-slate-400 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:placeholder-slate-500"
                    />
                    {hashInfo && (
                      <p className="mt-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                        {hashInfo}
                      </p>
                    )}
                  </div>
                )}

                {/* Live Dark JSON Payload Preview */}
                <div className="rounded-2xl bg-[#070b14] border border-slate-800 p-3.5 text-slate-200">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                      <Terminal className="h-3.5 w-3.5 text-emerald-400" />
                      MQTT Downlink Payload Preview
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyPreview}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 px-2 py-1 text-[11px] font-semibold text-slate-200 transition cursor-pointer"
                    >
                      {copiedPreview ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" />
                          <span className="text-emerald-400">Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="overflow-x-auto text-[11px] font-mono leading-relaxed text-emerald-300">
                    {JSON.stringify(previewPayload, null, 2)}
                  </pre>
                </div>

                {/* Validation / Error Banner */}
                {formError && (
                  <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
                    <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{formError}</span>
                  </div>
                )}

                {/* Deploy Button */}
                <button
                  type="submit"
                  disabled={deploying || selectedDeviceIds.length === 0}
                  className={cn(
                    'w-full flex items-center justify-center gap-2 rounded-xl py-3 px-4 text-xs font-black text-white shadow-lg transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed',
                    otaType === 'APP_OTA'
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-400 hover:to-teal-500 shadow-emerald-500/25'
                      : 'bg-gradient-to-r from-indigo-500 to-violet-600 hover:from-indigo-400 hover:to-violet-500 shadow-indigo-500/25'
                  )}
                >
                  {deploying ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Dispatching {otaType}...</span>
                    </>
                  ) : (
                    <>
                      <Send className="h-4 w-4" />
                      <span>
                        Deploy {otaType} to {selectedDeviceIds.length} Device
                        {selectedDeviceIds.length === 1 ? '' : 's'}
                      </span>
                    </>
                  )}
                </button>
              </form>
            </Card>
          </div>
        </div>
      ) : (
        /* Tab 2: ACK Monitor & History */
        <Card padding="md">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between mb-4">
            {/* Filter Pills */}
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  { key: 'ALL', label: `All (${jobs.length})` },
                  { key: 'APP_OTA', label: `APP_OTA (${appOtaCount})` },
                  { key: 'DF_OTA', label: `DF_OTA (${dfOtaCount})` },
                ] as const
              ).map((pill) => (
                <button
                  key={pill.key}
                  type="button"
                  onClick={() => setHistoryFilter(pill.key)}
                  className={cn(
                    'rounded-full px-3.5 py-1.5 text-xs font-bold transition border cursor-pointer',
                    historyFilter === pill.key
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-600 text-white border-transparent shadow-sm shadow-emerald-500/25'
                      : 'bg-white text-slate-700 border-slate-200 hover:border-slate-400 dark:bg-[#070b14] dark:text-slate-300 dark:border-slate-800 dark:hover:border-slate-700'
                  )}
                >
                  {pill.label}
                </button>
              ))}
            </div>

            {/* Refresh & Clear History Buttons */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={loadJobs}
                disabled={jobsLoading}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 transition cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', jobsLoading && 'animate-spin')} />
                <span>Refresh</span>
              </button>

              <button
                type="button"
                onClick={handleClearHistory}
                disabled={clearingHistory || filteredJobs.length === 0}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs font-bold text-rose-700 hover:bg-rose-100 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25 transition cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Clear History</span>
              </button>
            </div>
          </div>

          {/* 5-Column ACK Monitor Table */}
          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-800/60">
                  <th className="px-4 py-3 font-bold text-slate-700 dark:text-slate-300">Job ID</th>
                  <th className="px-4 py-3 font-bold text-slate-700 dark:text-slate-300">
                    Target Device
                  </th>
                  <th className="px-4 py-3 font-bold text-slate-700 dark:text-slate-300">
                    Type &amp; Version
                  </th>
                  <th className="px-4 py-3 font-bold text-slate-700 dark:text-slate-300">
                    MQTT Status
                  </th>
                  <th className="px-4 py-3 font-bold text-slate-700 dark:text-slate-300">
                    Dispatched Time
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {jobsLoading && jobs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-12 text-center">
                      <LoadingSpinner message="Loading OTA job history..." />
                    </td>
                  </tr>
                ) : filteredJobs.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-4 py-12 text-center text-xs font-medium text-slate-500 dark:text-slate-400"
                    >
                      No OTA or DFOTA jobs dispatched yet. Switch to &quot;Deploy Batch OTA&quot; to dispatch a firmware update.
                    </td>
                  </tr>
                ) : (
                  filteredJobs.map((job) => {
                    const ackReady = hasAckData(job)
                    const badge = formatMqttStatusBadge(job.status)
                    const dev = deviceMap.get(job.deviceId)
                    const showCustomName = dev && hasCustomDeviceName(dev)

                    return (
                      <tr
                        key={job.id}
                        className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition"
                      >
                        {/* 1. Job ID */}
                        <td className="px-4 py-3.5">
                          {ackReady ? (
                            <button
                              type="button"
                              onClick={() => setSelectedAckJob(job)}
                              title="Click to inspect MQTT ACK payload & timeline"
                              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-mono text-xs font-bold text-emerald-700 hover:bg-emerald-100 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300 dark:hover:bg-emerald-500/25 transition cursor-pointer"
                            >
                              <span>{job.jobId}</span>
                              <ChevronRight className="h-3.5 w-3.5" />
                            </button>
                          ) : (
                            <span className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-100 px-2.5 py-1 font-mono text-xs font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                              {job.jobId}
                            </span>
                          )}
                        </td>

                        {/* 2. Target Device */}
                        <td className="px-4 py-3.5">
                          <div className="font-mono font-bold text-slate-900 dark:text-white">
                            {showCustomName ? dev.deviceName : job.deviceId}
                          </div>
                          {showCustomName && (
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              IMEI: {job.deviceId}
                            </div>
                          )}
                        </td>

                        {/* 3. Type & Version */}
                        <td className="px-4 py-3.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={cn(
                                'rounded-md px-2 py-0.5 text-[10px] font-black tracking-wide border',
                                job.otaType === 'APP_OTA'
                                  ? 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/30'
                                  : 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/30'
                              )}
                            >
                              {job.otaType}
                            </span>
                            <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                              {job.version}
                            </span>
                          </div>
                          {job.otaType === 'DF_OTA' && job.appVersion && (
                            <div className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              app_v: {job.appVersion}
                            </div>
                          )}
                        </td>

                        {/* 4. MQTT Status */}
                        <td className="px-4 py-3.5">
                          <span
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-black tracking-wide',
                              badge.classes
                            )}
                          >
                            {badge.spinning ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <span className={cn('h-1.5 w-1.5 rounded-full', badge.dot)} />
                            )}
                            <span>{badge.label}</span>
                          </span>
                        </td>

                        {/* 5. Dispatched Time */}
                        <td className="px-4 py-3.5">
                          <div className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                            {formatTimeSafe(job.sentAt, 'yyyy-MM-dd HH:mm:ss')}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {formatRelativeTime(job.sentAt)}
                          </div>
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* ACK Payload & Progression Timeline Modal */}
      {selectedAckJob && (
        <div className="fixed inset-0 z-[2000] flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm animate-fade-in">
          <div className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-3xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#0d1629] p-6 shadow-2xl text-slate-900 dark:text-slate-100">
            <button
              type="button"
              onClick={() => setSelectedAckJob(null)}
              className="absolute right-4 top-4 rounded-xl p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-white transition cursor-pointer"
            >
              <X className="h-5 w-5" />
            </button>

            {/* Modal Header */}
            <div className="flex items-start gap-3.5 pr-8">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 dark:bg-emerald-500/15 dark:border-emerald-500/30 dark:text-emerald-400">
                <Cpu className="h-5 w-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-black tracking-tight text-slate-900 dark:text-white">
                    MQTT ACK Details &amp; Timeline
                  </h2>
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-black',
                      formatMqttStatusBadge(selectedAckJob.status).classes
                    )}
                  >
                    {formatMqttStatusBadge(selectedAckJob.status).label}
                  </span>
                </div>
                <p className="mt-0.5 font-mono text-xs text-slate-500 dark:text-slate-400">
                  Job ID: <strong className="text-slate-800 dark:text-slate-200">{selectedAckJob.jobId}</strong> &middot;{' '}
                  {selectedAckJob.otaType} ({selectedAckJob.version})
                </p>
              </div>
            </div>

            {/* Device & Job Summary */}
            <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-2xl border border-slate-200 bg-slate-50 p-4 text-xs dark:border-slate-800 dark:bg-[#070b14]">
              <div>
                <span className="text-slate-500 dark:text-slate-400 font-semibold block">Target IMEI</span>
                <span className="font-mono font-bold text-slate-900 dark:text-white">
                  {selectedAckJob.deviceId}
                </span>
              </div>
              <div>
                <span className="text-slate-500 dark:text-slate-400 font-semibold block">Dispatched At</span>
                <span className="font-mono font-bold text-slate-900 dark:text-white">
                  {formatTimeSafe(selectedAckJob.sentAt, 'yyyy-MM-dd HH:mm:ss')}
                </span>
              </div>
              <div>
                <span className="text-slate-500 dark:text-slate-400 font-semibold block">Last ACK Received</span>
                <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
                  {selectedAckJob.ackedAt
                    ? formatTimeSafe(selectedAckJob.ackedAt, 'yyyy-MM-dd HH:mm:ss')
                    : 'N/A'}
                </span>
              </div>
              <div>
                <span className="text-slate-500 dark:text-slate-400 font-semibold block">Firmware URL</span>
                <span className="font-mono font-bold text-slate-700 dark:text-slate-300 break-all">
                  {selectedAckJob.urlAddress}
                </span>
              </div>
            </div>

            {/* Step-by-Step ACK Progression Timeline */}
            <div className="mt-5">
              <h3 className="text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-3 flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5 text-emerald-500" />
                ACK Progression Timeline ({selectedAckJob.ackHistory?.length || 0})
              </h3>
              {selectedAckJob.ackHistory && selectedAckJob.ackHistory.length > 0 ? (
                <div className="space-y-2.5 max-h-56 overflow-y-auto pr-1">
                  {selectedAckJob.ackHistory.map((entry, idx) => {
                    const b = formatMqttStatusBadge(entry.status as any)
                    return (
                      <div
                        key={`${entry.timestamp}-${idx}`}
                        className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-[#070b14]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[10px] font-bold text-slate-400">
                              #{idx + 1}
                            </span>
                            <span
                              className={cn(
                                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-black',
                                b.classes
                              )}
                            >
                              {entry.status.toUpperCase()}
                            </span>
                          </div>
                          <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {formatTimeSafe(entry.timestamp, 'yyyy-MM-dd HH:mm:ss')}
                          </span>
                        </div>
                        <pre className="mt-2 overflow-x-auto text-[11px] font-mono text-slate-700 dark:text-slate-300">
                          {JSON.stringify(entry.payload)}
                        </pre>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="text-xs text-slate-500 dark:text-slate-400">No timeline entries recorded.</p>
              )}
            </div>

            {/* Latest Acknowledgment JSON */}
            <div className="mt-5 rounded-2xl bg-[#070b14] border border-slate-800 p-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-400">
                  Latest Acknowledgment JSON
                </span>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(
                      JSON.stringify(selectedAckJob.ackPayload ?? {}, null, 2)
                    )
                    setCopiedModalJson('ack')
                    setTimeout(() => setCopiedModalJson(null), 1500)
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-200 hover:bg-slate-700 transition cursor-pointer"
                >
                  {copiedModalJson === 'ack' ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{copiedModalJson === 'ack' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <pre className="overflow-x-auto text-[11px] font-mono text-emerald-300">
                {JSON.stringify(selectedAckJob.ackPayload ?? {}, null, 2)}
              </pre>
            </div>

            {/* Dispatched Downlink Payload */}
            <div className="mt-4 rounded-2xl bg-[#070b14] border border-slate-800 p-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-sky-400">
                  Dispatched Downlink Payload
                </span>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(
                      JSON.stringify(selectedAckJob.payload ?? {}, null, 2)
                    )
                    setCopiedModalJson('downlink')
                    setTimeout(() => setCopiedModalJson(null), 1500)
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-2 py-1 text-[11px] font-semibold text-slate-200 hover:bg-slate-700 transition cursor-pointer"
                >
                  {copiedModalJson === 'downlink' ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{copiedModalJson === 'downlink' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <pre className="overflow-x-auto text-[11px] font-mono text-sky-300">
                {JSON.stringify(selectedAckJob.payload ?? {}, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
