import { useEffect, useRef, type ReactNode } from 'react';
import { Icon } from './Icon';
import type { Locale, Messages } from './i18n';
import { useT } from './locale';

/**
 * The bar and the bottom navigation, the same on both pages: the office
 * is one page, everything that belongs to the backend is on the other
 * (/manage). A tab of the other page is an ordinary link.
 */

export type Place = 'office' | 'people' | 'tasks' | 'routines' | 'approvals' | 'models' | 'settings';

const PLACES: { id: Place; icon: string; label: (t: Messages) => string; short: (t: Messages) => string }[] =
  [
    { id: 'office', icon: 'building', label: (t) => t.tabOffice, short: (t) => t.tabOfficeShort },
    { id: 'people', icon: 'seat', label: (t) => t.tabPeople, short: (t) => t.tabPeopleShort },
    { id: 'tasks', icon: 'clipboard', label: (t) => t.tabTasks, short: (t) => t.tabTasksShort },
    { id: 'routines', icon: 'telescope', label: (t) => t.tabRoutines, short: (t) => t.tabRoutinesShort },
    { id: 'approvals', icon: 'hand', label: (t) => t.tabApprovals, short: (t) => t.tabApprovalsShort },
    { id: 'models', icon: 'brain', label: (t) => t.tabModels, short: (t) => t.tabModelsShort },
    { id: 'settings', icon: 'gear', label: (t) => t.tabSettings, short: (t) => t.tabSettingsShort },
  ];

/** On a phone the work comes before the setup. */
const BOTTOM: Place[] = ['office', 'people', 'tasks', 'approvals', 'models', 'routines', 'settings'];

export interface NavProps {
  current: Place;
  /** The address of a place on the other page, or null for one of this page. */
  hrefOf: (place: Place) => string | null;
  onPlace: (place: Place) => void;
  pending: number;
}

function NavItem({
  place,
  nav,
  children,
  label,
}: {
  place: Place;
  nav: NavProps;
  children: ReactNode;
  label?: string;
}) {
  const active = nav.current === place;
  const shared = {
    className: active ? 'active' : '',
    'aria-label': label,
    'aria-current': active ? ('page' as const) : undefined,
  };
  const href = nav.hrefOf(place);
  return href !== null && !active ? (
    <a {...shared} href={href}>
      {children}
    </a>
  ) : (
    <button {...shared} type="button" onClick={() => nav.onPlace(place)}>
      {children}
    </button>
  );
}

export function TopBar({
  nav,
  counts,
  live,
  dark,
  onDark,
  locale,
  onLocale,
  onDevices,
  onPalette,
  bell,
}: {
  nav: NavProps;
  counts: { departments: number; floors: number; employees: number; working: number };
  live: boolean;
  dark: boolean;
  onDark: (dark: boolean) => void;
  locale: Locale;
  onLocale: (next: Locale) => void;
  onDevices: () => void;
  onPalette: () => void;
  bell: ReactNode;
}) {
  const t = useT();
  const navRef = useRef<HTMLElement | null>(null);
  const { current } = nav;
  useEffect(() => {
    navRef.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <Icon name="building" size={22} />
        </span>
        <div className="brand-text">
          <h1>Agent Quarter</h1>
          <p>
            {t.subtitle(counts.departments, counts.floors, counts.employees)} ·{' '}
            {t.statWorking(counts.working)}
          </p>
        </div>
      </div>
      <nav ref={navRef}>
        {PLACES.map((place) => (
          <NavItem key={place.id} place={place.id} nav={nav}>
            {place.label(t)}
            {place.id === 'approvals' && nav.pending > 0 ? ` (${nav.pending})` : ''}
          </NavItem>
        ))}
      </nav>
      <div className="header-side">
        {/* Only when something actually waits: a bare "0" pill explains
            nothing, and the Approvals tab is right there. */}
        {nav.pending > 0 && <PendingPill nav={nav} />}
        <span className={`pill ${live ? 'done' : 'failed'}`} title="WebSocket">
          {live ? t.liveConnected : t.liveDisconnected}
        </span>
        {bell}
        <button
          type="button"
          className="ghost devices-btn"
          aria-label={t.devicesButton}
          title={t.devicesButton}
          onClick={onDevices}
        >
          <Icon name="phone" /> <span className="theme-label">{t.devicesButton}</span>
        </button>
        <button type="button" className="ghost palette-btn" onClick={onPalette}>
          {t.paletteOpen}
        </button>
        <button
          type="button"
          className="ghost"
          aria-pressed={dark}
          aria-label={dark ? t.themeToggleLight : t.themeToggleDark}
          onClick={() => onDark(!dark)}
        >
          <Icon name={dark ? 'sun' : 'moon'} />{' '}
          <span className="theme-label">{dark ? t.themeToggleLight : t.themeToggleDark}</span>
        </button>
        <select
          className="locale-select"
          aria-label="Language"
          value={locale}
          onChange={(e) => onLocale(e.target.value as Locale)}
        >
          <option value="en">English</option>
          <option value="zh-TW">繁體中文</option>
        </select>
      </div>
    </header>
  );
}

function PendingPill({ nav }: { nav: NavProps }) {
  const t = useT();
  const inside = (
    <>
      <span className="pending-full">
        <Icon name="clock" /> {t.statPending(nav.pending)}
      </span>
      <span className="pending-short">
        <Icon name="clock" /> {nav.pending}
      </span>
    </>
  );
  const shared = {
    className: 'stat-pill pending alert',
    'aria-label': t.statPending(nav.pending),
    title: t.statPending(nav.pending),
  };
  const href = nav.hrefOf('approvals');
  return href !== null ? (
    <a {...shared} href={href}>
      {inside}
    </a>
  ) : (
    <button {...shared} type="button" onClick={() => nav.onPlace('approvals')}>
      {inside}
    </button>
  );
}

export function BottomNav({ nav }: { nav: NavProps }) {
  const t = useT();
  return (
    <nav className="bottom-nav" aria-label="Primary">
      {BOTTOM.map((id) => PLACES.find((place) => place.id === id)!).map((place) => (
        <NavItem key={place.id} place={place.id} nav={nav} label={place.label(t)}>
          <Icon name={place.icon} size={21} />
          <span>{place.short(t)}</span>
          {place.id === 'approvals' && nav.pending > 0 && <span className="bottom-badge">{nav.pending}</span>}
        </NavItem>
      ))}
    </nav>
  );
}

export function ErrorBanner({ text, onClose }: { text: string; onClose: () => void }) {
  return (
    <p className="error banner" role="alert">
      {text}{' '}
      <button type="button" className="ghost small" onClick={onClose}>
        ✕
      </button>
    </p>
  );
}

export function Toast({ text, onClose }: { text: string; onClose: () => void }) {
  const t = useT();
  return (
    <div className="toast" role="status">
      <Icon name="check" size={18} />
      <span>{text}</span>
      <button type="button" className="ghost small" onClick={onClose} aria-label={t.close}>
        ✕
      </button>
    </div>
  );
}
