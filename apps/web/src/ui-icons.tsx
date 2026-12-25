import React from 'react';

export type UiIconName =
  | 'grid' | 'calendar' | 'search' | 'user-plus' | 'list-todo' | 'history' | 'wallet'
  | 'message' | 'check-square' | 'handover' | 'moon' | 'tag' | 'chart' | 'bell'
  | 'panel-left-close' | 'panel-left-open' | 'panel-right-close' | 'panel-right-open';

const paths: Record<UiIconName, React.ReactNode> = {
  grid: <><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></>,
  calendar: <><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/></>,
  search: <><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></>,
  'user-plus': <><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6.2 6.5-6.2s6.5 2.6 6.5 6.2M19 8v6M16 11h6"/></>,
  'list-todo': <><rect x="4" y="4" width="16" height="16" rx="2"/><path d="m8 10 1.5 1.5L12 9M14 10h3M8 15h8"/></>,
  history: <><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></>,
  wallet: <><path d="M20 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V5"/><path d="M16 12h5v4h-5a2 2 0 0 1 0-4Z"/></>,
  message: <><path d="M21 15a3 3 0 0 1-3 3H9l-5 3V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3Z"/><path d="M8 8h8M8 12h5"/></>,
  'check-square': <><rect x="3" y="3" width="18" height="18" rx="3"/><path d="m7.5 12 3 3 6-6"/></>,
  handover: <><path d="M4 7h15M15 3l4 4-4 4M20 17H5M9 13l-4 4 4 4"/></>,
  moon: <><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5 8.5 8.5 0 1 0 20.5 14.5Z"/></>,
  tag: <><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L2.6 12.6V2.6h10l8 8a2 2 0 0 1 0 2.8Z"/><circle cx="7" cy="7" r="1.3"/></>,
  chart: <><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></>,
  bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4"/></>,
  'panel-left-close': <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M16 9l-3 3 3 3"/></>,
  'panel-left-open': <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M13 9l3 3-3 3"/></>,
  'panel-right-close': <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16M8 9l3 3-3 3"/></>,
  'panel-right-open': <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16M11 9l-3 3 3 3"/></>,
};

export function UiIcon({name, size = 18, className}:{name:UiIconName;size?:number;className?:string}) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" focusable="false">{paths[name]}</svg>;
}
