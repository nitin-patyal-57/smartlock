import React, { useState, useEffect, useMemo } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Menu, Bell, ChevronDown, User, Settings, LogOut, AlertTriangle, AlertCircle, Info, CheckCheck, Clock, Wifi } from 'lucide-react'
import { cn } from '@/utils/helpers'
import { useAlerts } from '@/hooks/useDevices'
import { useAuth } from '@/context/AuthContext'
import { formatDistanceToNow } from 'date-fns'

interface HeaderProps {
  onMenuClick: () => void
}

const routeTitles: Record<string, string> = {
  '/': 'Overview',
  '/locks': 'Smart Locks',
  '/map': 'Live Map',
  '/history': 'History',
  '/battery-history': 'Battery History',
  '/lock-activity': 'Lock Activity',
  '/alerts': 'Alerts',
  '/ota': 'OTA Updates',
  '/settings': 'Settings',
}

export const Header = React.memo(function Header({ onMenuClick }: HeaderProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const { alerts, acknowledgeAllAlerts } = useAlerts()
  const { user, logout } = useAuth()
  const [showDropdown, setShowDropdown] = useState(false)
  const [showNotifications, setShowNotifications] = useState(false)
  const [currentTime, setCurrentTime] = useState(() => new Date())

  const unacknowledgedAlerts = useMemo(
    () => alerts.filter(a => !a.acknowledged).sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()),
    [alerts]
  )
  const unacknowledgedCount = unacknowledgedAlerts.length

  const pageTitle = routeTitles[location.pathname] || (location.pathname.startsWith('/locks/') ? 'Smart Lock Overview' : 'Overview')

  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(new Date()), 1000)
    return () => clearInterval(timer)
  }, [])

  const formattedDate = useMemo(() => currentTime.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }), [currentTime])

  const formattedTime = useMemo(() => currentTime.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }), [currentTime])

  return (
    <header className="sticky top-0 z-30 bg-white/90 dark:bg-[#070b15]/90 backdrop-blur-xl border-b border-slate-200 dark:border-slate-800">
      <div className="flex items-center justify-between h-16 px-4 md:px-6 lg:px-8">
        <div className="flex items-center gap-4">
          <button
            onClick={onMenuClick}
            className="p-2 rounded-lg text-slate-500 hover:text-slate-700 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800 lg:hidden transition-colors"
          >
            <Menu className="w-5 h-5" />
          </button>
          <div>
            <h1 className="text-xl font-black text-slate-900 dark:text-white tracking-tight">
              {pageTitle}
            </h1>
            <p className="hidden md:block text-xs font-semibold text-slate-500 dark:text-slate-400">
              {formattedDate} &middot; {formattedTime}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {/* Live Clock Badge */}
          <div className="hidden sm:flex items-center gap-1.5 rounded-full bg-slate-100 dark:bg-[#101b33] px-3.5 py-1 text-xs font-bold text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700/80 shadow-xs">
            <Clock className="h-3 w-3 text-emerald-500 dark:text-emerald-400 animate-pulse" />
            <span className="font-mono text-[11px] font-bold">{formattedTime}</span>
          </div>

          {/* Live MQTT Status Badge */}
          <div className="hidden md:flex items-center gap-1.5 rounded-full bg-emerald-50 dark:bg-emerald-500/25 px-3.5 py-1 text-xs font-black text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-500/40 shadow-xs shadow-emerald-500/20">
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-90" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
            </span>
            <Wifi className="h-3 w-3" />
            <span>MQTT LIVE</span>
          </div>

          <div className="relative">
            <button
              onClick={() => setShowNotifications(!showNotifications)}
              className="relative p-2 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-white dark:hover:bg-slate-800 transition-colors"
            >
              <Bell className="w-5 h-5" />
              {unacknowledgedCount > 0 && (
                <span className="absolute top-1 right-1 flex items-center justify-center w-4 h-4 text-[10px] font-bold text-white bg-red-500 rounded-full ring-2 ring-white dark:ring-slate-900">
                  {unacknowledgedCount}
                </span>
              )}
            </button>

            {showNotifications && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setShowNotifications(false)}
                />
                <div className="absolute right-0 top-full mt-2 w-80 max-h-96 overflow-y-auto bg-white dark:bg-slate-800 rounded-xl shadow-xl border border-slate-200 dark:border-slate-700 z-50">
                  <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 dark:border-slate-700">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Notifications</h3>
                    <div className="flex items-center gap-2">
                      {unacknowledgedCount > 0 && (
                        <button
                          onClick={() => {
                            acknowledgeAllAlerts()
                          }}
                          className="flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-emerald-600 dark:text-slate-400 dark:hover:text-emerald-400 transition-colors"
                          title="Mark all as read"
                        >
                          <CheckCheck className="h-3.5 w-3.5" />
                          Read all
                        </button>
                      )}
                      {unacknowledgedCount > 0 && (
                        <span className="text-xs font-medium text-red-600 dark:text-red-400">
                          {unacknowledgedCount} new
                        </span>
                      )}
                    </div>
                  </div>
                  {unacknowledgedAlerts.length === 0 ? (
                    <div className="px-4 py-8 text-center">
                      <Bell className="mx-auto h-8 w-8 text-slate-300 dark:text-slate-600" />
                      <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">No new notifications</p>
                    </div>
                  ) : (
                    <>
                      {unacknowledgedAlerts.slice(0, 5).map(alert => (
                        <button
                          key={alert.id}
                          onClick={() => {
                            setShowNotifications(false)
                            navigate(`/locks/${alert.deviceId}`)
                          }}
                          className="w-full px-4 py-3 text-left hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors border-b border-slate-100 dark:border-slate-700 last:border-0"
                        >
                          <div className="flex items-start gap-3">
                            <div className="mt-0.5 flex-shrink-0">
                              {alert.severity === 'critical' && <AlertTriangle className="h-4 w-4 text-red-500" />}
                              {alert.severity === 'warning' && <AlertCircle className="h-4 w-4 text-amber-500" />}
                              {alert.severity === 'info' && <Info className="h-4 w-4 text-blue-500" />}
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className="text-sm text-slate-900 dark:text-white truncate">{alert.message}</p>
                              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                                {alert.deviceId} &middot; {formatDistanceToNow(new Date(alert.timestamp), { addSuffix: true })}
                              </p>
                            </div>
                          </div>
                        </button>
                      ))}
                      <button
                        onClick={() => {
                          setShowNotifications(false)
                          navigate('/alerts')
                        }}
                        className="w-full px-4 py-3 text-sm font-medium text-primary-600 hover:bg-slate-50 dark:text-primary-400 dark:hover:bg-slate-700 transition-colors text-center"
                      >
                        View all alerts
                      </button>
                    </>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="relative">
            <button
              onClick={() => setShowDropdown(!showDropdown)}
              className={cn(
                'flex items-center gap-2 p-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100/90',
                'dark:border-slate-700/60 dark:bg-[#0d1629]/60 dark:hover:bg-slate-800/80 transition-colors cursor-pointer shadow-xs'
              )}
            >
              <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-gradient-to-br from-emerald-400 to-teal-500 text-[#070b14] text-sm font-black shadow-md shadow-emerald-500/20">
                W
              </div>
              <div className="hidden md:block text-left text-xs leading-tight pr-1">
                <p className="font-bold text-slate-900 dark:text-slate-200">{user?.name || 'Administrator'}</p>
                <p className="text-[10px] text-emerald-600 dark:text-emerald-400 font-mono font-semibold truncate max-w-[130px]">{user?.email || 'admin@walnutmedical.in'}</p>
              </div>
              <ChevronDown className="hidden md:block w-3.5 h-3.5 text-slate-400" />
            </button>

            {showDropdown && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setShowDropdown(false)}
                />
                <div className="absolute right-0 top-full mt-2 w-56 py-2 bg-white dark:bg-[#0d1629] rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700/80 z-50 animate-fade-in">
                  <div className="px-4 py-2.5 border-b border-slate-100 dark:border-slate-800">
                    <p className="text-xs font-black text-slate-900 dark:text-slate-100">{user?.name || 'Walnut Administrator'}</p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate">{user?.email || 'admin@walnutmedical.in'}</p>
                    <span className="mt-1.5 inline-block px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30">
                      System Admin
                    </span>
                  </div>

                  <button
                    onClick={() => {
                      setShowDropdown(false)
                      navigate('/settings')
                    }}
                    className="flex items-center gap-3 w-full px-4 py-2.5 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/80 transition-colors cursor-pointer"
                  >
                    <Settings className="w-4 h-4 text-slate-400" />
                    <span>Settings & Config</span>
                  </button>

                  <div className="my-1 border-t border-slate-100 dark:border-slate-800" />

                  <button
                    onClick={() => {
                      setShowDropdown(false)
                      logout()
                    }}
                    className="flex items-center gap-3 w-full px-4 py-2.5 text-xs font-bold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                  >
                    <LogOut className="w-4 h-4" />
                    <span>Sign Out</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </header>
  )
})