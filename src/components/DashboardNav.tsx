import React from 'react';
import {
  Activity,
  AudioLines,
  BookOpen,
  HardDrive,
  History,
  Mic,
  Moon,
  RefreshCw,
  Settings,
  Sun,
} from 'lucide-react';
import type { DashboardSection } from '../types';

export interface NavItemSpec {
  id: DashboardSection;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}

export const DASHBOARD_NAV_ITEMS: readonly NavItemSpec[] = [
  { id: 'tts', label: 'Text-to-Speech', shortLabel: 'Speech', icon: AudioLines },
  { id: 'reader', label: 'PDF Reader', shortLabel: 'PDF', icon: BookOpen },
  { id: 'voices', label: 'Voice Library', shortLabel: 'Voices', icon: Mic },
  { id: 'audio', label: 'Audio Library', shortLabel: 'Audio', icon: HardDrive },
  { id: 'history', label: 'Generation History', shortLabel: 'History', icon: History },
  { id: 'performance', label: 'Performance', shortLabel: 'Metrics', icon: Activity },
  { id: 'settings', label: 'Settings', shortLabel: 'Settings', icon: Settings },
];

interface DashboardNavProps {
  activeSection: DashboardSection;
  onSelectSection: (section: DashboardSection) => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  piperAvailable: boolean;
  isOnline: boolean;
  retryingConnection?: boolean;
  onRetryConnection: () => void;
  historyCount?: number;
  cachedAudioCount?: number;
  voicesCount?: number;
  activeDocumentTitle?: string | null;
}

export function DashboardNav({
  activeSection,
  onSelectSection,
  theme,
  onToggleTheme,
  piperAvailable,
  isOnline,
  retryingConnection = false,
  onRetryConnection,
  historyCount = 0,
  cachedAudioCount = 0,
  voicesCount = 0,
  activeDocumentTitle,
}: DashboardNavProps) {
  const getCountBadge = (id: DashboardSection): number | null => {
    if (id === 'voices' && voicesCount > 0) return voicesCount;
    if (id === 'audio' && cachedAudioCount > 0) return cachedAudioCount;
    if (id === 'history' && historyCount > 0) return historyCount;
    return null;
  };

  return (
    <>
      {/* Desktop Vertical Rail */}
      <aside
        aria-label="Primary sections"
        className="hidden md:flex md:w-56 lg:w-60 shrink-0 flex-col justify-between border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950"
      >
        <div className="flex flex-col gap-5 p-4">
          <div className="flex items-center justify-between px-2">
            <div>
              <span className="font-display text-base font-semibold tracking-tight text-slate-950 dark:text-white">
                Piper Studio
              </span>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Offline Speech &amp; PDF
              </p>
            </div>
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>

          <nav aria-label="Dashboard sections" className="space-y-1">
            {DASHBOARD_NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeSection === item.id;
              const badge = getCountBadge(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectSection(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
                    isActive
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-950 dark:text-slate-400 dark:hover:bg-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {badge !== null && (
                    <span
                      className={`font-mono text-[11px] tabular-nums ${
                        isActive
                          ? 'text-slate-300 dark:text-slate-700'
                          : 'text-slate-400 dark:text-slate-500'
                      }`}
                    >
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {activeDocumentTitle && (
            <div className="border-t border-slate-100 pt-3 px-2 dark:border-slate-900">
              <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400 dark:text-slate-500">
                Active Document
              </div>
              <button
                type="button"
                onClick={() => onSelectSection('reader')}
                title={activeDocumentTitle}
                className="mt-1 block w-full truncate text-left text-xs font-medium text-slate-700 hover:text-blue-600 dark:text-slate-300 dark:hover:text-blue-400"
              >
                {activeDocumentTitle}
              </button>
            </div>
          )}
        </div>

        {/* Footer System Status */}
        <div className="border-t border-slate-200 p-3 dark:border-slate-800">
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  piperAvailable ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-slate-800 dark:text-slate-200">
                  {piperAvailable ? 'Piper Engine Ready' : 'Piper Unavailable'}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  {isOnline ? 'Local CPU · Offline Safe' : 'Offline Mode'}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onRetryConnection}
              disabled={retryingConnection}
              aria-label="Check local Piper server status"
              title="Refresh Piper status"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${retryingConnection ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Compact Header & Scrollable Section Tabs */}
      <div className="flex shrink-0 flex-col border-b border-slate-200 bg-white md:hidden dark:border-slate-800 dark:bg-slate-950">
        <div className="flex items-center justify-between px-3 py-2">
          <div className="flex items-center gap-2">
            <span className="font-display text-sm font-semibold tracking-tight text-slate-950 dark:text-white">
              Piper Studio
            </span>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                piperAvailable
                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                  : 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  piperAvailable ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
              />
              {piperAvailable ? 'Ready' : 'Offline'}
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onRetryConnection}
              disabled={retryingConnection}
              aria-label="Refresh local Piper server status"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`h-4 w-4 ${retryingConnection ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <nav
          aria-label="Mobile dashboard sections"
          className="flex gap-1 overflow-x-auto px-3 pb-2"
        >
          {DASHBOARD_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectSection(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  isActive
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-900'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.shortLabel}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </>
  );
}
