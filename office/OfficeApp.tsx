import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OfficeClient } from '../protocol/client';
import type { Office, OfficeEmployee, ProtocolProblem, TaskCard } from '../protocol/v1';
import { Icon } from '../ui/Icon';
import type { Messages } from '../ui/i18n';
import { LocaleContext, LocaleNameContext } from '../ui/locale';
import { NotificationCenter, type NoticeSource } from '../ui/NotificationCenter';
import { useDark, useLanguage, useNotice } from '../ui/page';
import { Palette, type PaletteItem } from '../ui/Palette';
import { BottomNav, ErrorBanner, Toast, TopBar, type NavProps, type Place } from '../ui/TopBar';
import { AssignForm } from './AssignForm';
import { EmployeeCard, workLabel } from './EmployeeCard';
import { EmployeeSearch } from './EmployeeSearch';
import { takeSessionKey } from './session';

/**
 * The office that comes with Agent Quarter. It knows the company only
 * through the office protocol (protocol/SPEC.md), like any other office:
 * tests/office-boundary.test.ts fails when something in this folder
 * reaches for the backend. Settings, approvals and sign-in are on the
 * backend's own page, /manage, and this page links there.
 */

// three.js is most of the bundle; load the 3D world as its own chunk so
// first paint does not wait on it.
const loadOffice3D = () => import('./Office3D');
const Office3D = lazy(loadOffice3D);
const loadLookStudio = () => import('./LookStudio');
const LookStudio = lazy(() => loadLookStudio().then((m) => ({ default: m.LookStudio })));

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The office's own places, and what the address may point at. */
function targetFromHash(): { employeeId?: string; look?: boolean } {
  const [what, id] = location.hash.slice(1).split('/');
  if (what === 'employee' && id) return { employeeId: decodeURIComponent(id) };
  return what === 'look' ? { look: true } : {};
}

export default function OfficeApp() {
  const [error, setError] = useState('');
  const [notice, setNotice] = useNotice();
  const [dark, setDark] = useDark();
  const { locale, t, switchLocale } = useLanguage((m) => m.docTitle, setError);
  const [client, setClient] = useState<OfficeClient | null>(null);
  const [office, setOffice] = useState<Office | null>(null);
  const [live, setLive] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const [manage, setManage] = useState('/manage');

  useEffect(() => {
    const next = new OfficeClient({
      address: location.origin,
      key: takeSessionKey(),
      client: { name: 'Agent Quarter 3D office' },
      onWelcome: (welcome) => setManage(welcome.manage),
      onOffice: (picture) => {
        setOffice(picture);
        setUnreachable(false);
      },
      onLive: setLive,
      onUnreachable: () => setUnreachable(true),
      onRefused: (problem: ProtocolProblem) => {
        if (problem.code === 'unauthorized') {
          // Signing in is the backend's business. A pairing link that
          // was opened here goes along.
          localStorage.removeItem('aq-known-authed');
          location.replace(`/manage${location.search}`);
        } else {
          setError(problem.message);
        }
      },
    });
    // The connection lives exactly as long as this page.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setClient(next);
    return () => next.close();
  }, []);

  // A company that is not set up yet starts on the management page.
  const ready = office?.company.ready;
  useEffect(() => {
    if (ready === false && !localStorage.getItem('aq-setup-skipped')) location.replace(manage);
    if (ready !== undefined) localStorage.setItem('aq-known-authed', '1');
  }, [ready, manage]);

  if (!office || !client) return <Waiting t={t} problem={error || (unreachable ? t.connectError : '')} />;
  return (
    <LocaleContext.Provider value={t}>
      <LocaleNameContext.Provider value={locale}>
        <OfficePage
          office={office}
          client={client}
          live={live}
          manage={manage}
          t={t}
          locale={locale}
          switchLocale={switchLocale}
          dark={dark}
          setDark={setDark}
          error={error}
          setError={setError}
          notice={notice}
          setNotice={setNotice}
        />
      </LocaleNameContext.Provider>
    </LocaleContext.Provider>
  );
}

/** First paint resembles what replaces it. */
function Waiting({ t, problem }: { t: Messages; problem: string }) {
  return (
    <div className="loading" role="status" aria-label={t.loading}>
      <div className="skeleton-shell" aria-hidden="true">
        <div className="skeleton-bar wide" />
        <div className="skeleton-row">
          <div className="skeleton-card" />
          <div className="skeleton-card" />
          <div className="skeleton-card" />
          <div className="skeleton-card" />
        </div>
        <div className="skeleton-stage">
          <span className="skeleton-building" />
        </div>
      </div>
      <p className="loading-text">{t.loading}</p>
      {problem && <p className="error">{problem}</p>}
    </div>
  );
}

function OfficePage({
  office,
  client,
  live,
  manage,
  t,
  locale,
  switchLocale,
  dark,
  setDark,
  error,
  setError,
  notice,
  setNotice,
}: {
  office: Office;
  client: OfficeClient;
  live: boolean;
  manage: string;
  t: Messages;
  locale: 'en' | 'zh-TW';
  switchLocale: (next: 'en' | 'zh-TW') => void;
  dark: boolean;
  setDark: (dark: boolean) => void;
  error: string;
  setError: (message: string) => void;
  notice: string;
  setNotice: (message: string) => void;
}) {
  const [target] = useState(targetFromHash);
  const [selectedId, setSelectedId] = useState<string | null>(target.employeeId ?? null);
  const deptOf = (e: OfficeEmployee) => office.departments.find((d) => d.id === e.departmentId);
  const [floor, setFloor] = useState<number | 'all'>(() => {
    const aimed = office.employees.find((e) => e.id === target.employeeId);
    return (aimed && deptOf(aimed)?.floor) ?? 'all';
  });
  const [walk, setWalk] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [lookOpen, setLookOpen] = useState(target.look === true);
  const [lookOpening, setLookOpening] = useState(false);
  const [worldReady, setWorldReady] = useState(false);
  useEffect(() => {
    let wanted = true;
    void loadOffice3D().then(() => {
      if (wanted) setWorldReady(true);
    });
    return () => {
      wanted = false;
    };
  }, []);
  useEffect(() => {
    // The address said its part; a reload should not say it again.
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key.toLowerCase() === 'j') {
        e.preventDefault();
        location.href = `${manage}#architect`;
      }
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [manage]);

  const floors = useMemo(
    () => [...new Set(office.departments.map((d) => d.floor))].sort((a, b) => a - b),
    [office.departments],
  );
  const selected = office.employees.find((e) => e.id === selectedId) ?? null;
  const go = (place: string) => {
    location.href = `${manage}#${place}`;
  };
  const jumpTo = (employee: OfficeEmployee) => {
    setSelectedId(employee.id);
    const dept = deptOf(employee);
    if (dept) setFloor(dept.floor);
  };
  // Esc takes back an opening that is still loading; a late chunk must
  // not pop the drawer open over whatever the person does by then.
  const lookAsked = useRef(0);
  const openLook = () => {
    const asked = ++lookAsked.current;
    setLookOpening(true);
    loadLookStudio()
      .then(() => {
        if (lookAsked.current === asked) setLookOpen(true);
      })
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setLookOpening(false));
  };
  useEffect(() => {
    if (!lookOpening) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      lookAsked.current += 1;
      setLookOpening(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lookOpening]);
  const nav: NavProps = {
    current: 'office',
    hrefOf: (place: Place) => (place === 'office' ? null : `${manage}#${place}`),
    onPlace: () => undefined,
    pending: office.counts.waitingForOwner,
  };
  const notices = useMemo<NoticeSource>(
    () => ({
      list: () => client.request('notices.list', {}),
      read: (id) => client.request('notices.read', { id }),
      readAll: () => client.request('notices.read', { all: true }),
    }),
    [client],
  );
  const inFloor = (f: number) => office.employees.filter((e) => deptOf(e)?.floor === f);
  const count = (people: OfficeEmployee[], status: OfficeEmployee['status']) =>
    people.filter((e) => e.status === status).length;

  return (
    <div className="app">
      <TopBar
        nav={nav}
        counts={{
          departments: office.departments.length,
          floors: floors.length,
          employees: office.counts.employees,
          working: office.counts.working,
        }}
        live={live}
        dark={dark}
        onDark={setDark}
        locale={locale}
        onLocale={switchLocale}
        onDevices={() => go('devices')}
        onPalette={() => setPaletteOpen(true)}
        bell={
          <NotificationCenter
            source={notices}
            refreshKey={`${live}:${office.revision}`}
            onOpenTask={(taskId) => go(`tasks/${encodeURIComponent(taskId)}`)}
            onOpenApprovals={() => go('approvals')}
            onOpenDevices={() => go('devices')}
          />
        }
      />
      {error && <ErrorBanner text={error} onClose={() => setError('')} />}
      {notice && <Toast text={notice} onClose={() => setNotice('')} />}
      {!office.company.saving && (
        <p className="error banner" role="alert">
          {t.saveErrorBanner}
        </p>
      )}
      {office.company.demo && (
        <div className="demo-banner">
          <span>
            <Icon name="mask" /> {t.demoBanner}
          </span>
          <a className="button-like primary small" href={`${manage}#models`}>
            {t.demoBannerAction}
          </a>
        </div>
      )}
      <BottomNav nav={nav} />
      <main className="office-layout">
        <section className="office-main">
          <div className="floor-cards">
            <button
              className={`floor-card whole${floor === 'all' ? ' active' : ''}`}
              onClick={() => setFloor('all')}
            >
              <span className="floor-card-title">
                <Icon name="building" /> {t.allFloors}
              </span>
              <span className="floor-card-meta">
                {t.statFloors(floors.length)} · {t.statDepartments(office.departments.length)} ·{' '}
                {t.floorWorking(office.counts.working)}
              </span>
              <span className="floor-card-dots">
                {office.departments.map((d) => (
                  <span key={d.id} className="dept-dot" style={{ background: d.color }} title={d.name} />
                ))}
              </span>
            </button>
            {floors.map((f) => {
              const departments = office.departments.filter((d) => d.floor === f);
              const waiting = count(inFloor(f), 'waiting');
              const names = departments.map((d) => d.name).join(' · ');
              return (
                <button
                  key={f}
                  className={`floor-card${floor === f ? ' active' : ''}`}
                  onClick={() => setFloor(f)}
                >
                  <span className="floor-card-title">
                    {f}F{waiting > 0 && <span className="badge">{waiting}</span>}
                  </span>
                  <span className="floor-card-meta" title={names}>
                    {names}
                  </span>
                  <span className="floor-card-meta">
                    {t.floorWorking(count(inFloor(f), 'working'))}
                    {waiting > 0 ? ` · ${t.floorWaiting(waiting)}` : ''}
                  </span>
                  <span className="floor-card-dots">
                    {departments.map((d) => (
                      <span key={d.id} className="dept-dot" style={{ background: d.color }} title={d.name} />
                    ))}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="office-tools">
            <EmployeeSearch office={office} onPick={jumpTo} />
            <button
              type="button"
              className="primary walk-open"
              disabled={!worldReady}
              title={worldReady ? undefined : t.loadingOffice}
              onClick={() => {
                if (floor === 'all') setFloor(floors[0] ?? 1);
                setWalk(true);
              }}
            >
              <Icon name="walk" /> {t.walkInside}
            </button>
            <a className="button-like primary arch-open" href={`${manage}#architect`}>
              <Icon name="sparkles" /> {t.archOpen}
            </a>
            <button
              type="button"
              className="ghost theme-open"
              disabled={lookOpening}
              aria-busy={lookOpening}
              onClick={openLook}
            >
              <Icon name="palette" /> {lookOpening ? t.openingPanel : t.themeStudio}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={!worldReady}
              title={worldReady ? undefined : t.loadingOffice}
              onClick={() => window.dispatchEvent(new CustomEvent('aq-snapshot'))}
            >
              <Icon name="camera" /> {t.shareSnapshot}
            </button>
            <span className="hint office-hint-desktop">{t.officeHint}</span>
            <span className="hint office-hint-touch">{t.officeGestureHint}</span>
          </div>
          <Suspense
            fallback={
              <div className="office3d office-loading" role="status" aria-label={t.loadingOffice}>
                <span className="office-loading-mark" aria-hidden="true" />
                <span>{t.loadingOffice}</span>
              </div>
            }
          >
            <Office3D
              office={office}
              floor={floor}
              selectedId={selectedId}
              onSelect={setSelectedId}
              walk={walk}
              dark={dark}
              locale={locale}
              floors={floors}
              onWalkFloor={setFloor}
              onExitWalk={() => setWalk(false)}
              walkLabels={{
                exit: t.walkExit,
                hint: t.walkHint,
                hintTouch: t.walkHintTouch,
                near: t.walkNear,
                nearTouch: t.walkNearTouch,
              }}
            />
          </Suspense>
          <div className="dept-strip" aria-label={t.departments(office.departments.length, floors.length)}>
            {office.departments
              .filter((d) => floor === 'all' || d.floor === floor)
              .map((d) => {
                const members = office.employees.filter((e) => e.departmentId === d.id);
                const working = count(members, 'working');
                return (
                  <button
                    key={d.id}
                    className="dept-chip"
                    style={{ borderTopColor: d.color }}
                    title={d.description}
                    onClick={() => setFloor(d.floor)}
                  >
                    <span className="dept-chip-name">
                      <span className="dept-dot" style={{ background: d.color }} /> {d.name}
                      <span className="floor-badge">{d.floor}F</span>
                    </span>
                    <span className="dept-chip-meta">
                      {members.map((m) => m.name).join(' · ') || t.none}
                      {working > 0 ? ` · ${t.floorWorking(working)}` : ''}
                    </span>
                  </button>
                );
              })}
          </div>
        </section>
        <aside className="side">
          {selected ? (
            <EmployeeCard
              office={office}
              client={client}
              employee={selected}
              settingsHref={`${manage}#people/${encodeURIComponent(selected.id)}`}
              onClose={() => setSelectedId(null)}
            />
          ) : (
            <div className="card">
              <h3>{t.boss}</h3>
              <p>{t.bossHint}</p>
              <p>
                {t.pendingCount(office.counts.waitingForOwner)} · {t.runningCount(office.counts.running)}
              </p>
            </div>
          )}
          <AssignForm office={office} client={client} selectedEmployeeId={selectedId} />
        </aside>
      </main>
      {lookOpen && (
        <Suspense fallback={null}>
          <LookStudio
            look={office.look}
            client={client}
            locale={locale}
            onClose={() => setLookOpen(false)}
            onError={setError}
            onNotice={setNotice}
          />
        </Suspense>
      )}
      {paletteOpen && (
        <OfficePalette
          office={office}
          client={client}
          t={t}
          manage={manage}
          onClose={() => setPaletteOpen(false)}
          onEmployee={jumpTo}
          onFloor={setFloor}
          actions={[
            [t.themeStudio, openLook],
            [dark ? t.paletteLightMode : t.paletteDarkMode, () => setDark(!dark)],
            [t.paletteLanguage, () => switchLocale(locale === 'zh-TW' ? 'en' : 'zh-TW')],
          ]}
        />
      )}
    </div>
  );
}

/** Find a person, a department, a task or a page, and go there. */
function OfficePalette({
  office,
  client,
  t,
  manage,
  onClose,
  onEmployee,
  onFloor,
  actions,
}: {
  office: Office;
  client: OfficeClient;
  t: Messages;
  manage: string;
  onClose: () => void;
  onEmployee: (employee: OfficeEmployee) => void;
  onFloor: (floor: number) => void;
  actions: [string, () => void][];
}) {
  const [found, setFound] = useState<{ query: string; tasks: TaskCard[] }>({ query: '', tasks: [] });
  const [asked, setAsked] = useState('');
  useEffect(() => {
    if (asked.length < 2) return;
    let wanted = true;
    const timer = setTimeout(() => {
      client
        .request('task.find', { text: asked, limit: 8 })
        .then((answer) => wanted && setFound({ query: asked, tasks: answer.tasks }))
        .catch(() => {
          /* the other matches still show */
        });
    }, 200);
    return () => {
      wanted = false;
      clearTimeout(timer);
    };
  }, [client, asked]);

  const itemsFor = useCallback(
    (raw: string): PaletteItem[] => {
      const query = raw.trim();
      const match = (text: string) => !query || text.toLowerCase().includes(query.toLowerCase());
      const here = (run: () => void) => () => {
        run();
        onClose();
      };
      const there = (place: string) => () => {
        location.href = `${manage}#${place}`;
      };
      const places: [string, string][] = [
        [t.newTask.replace(/^[+＋]\s*/, ''), 'new-task'],
        [t.newRoutine, 'new-routine'],
        [t.svcAddService.replace(/^[+＋]\s*/, ''), 'add-service'],
        [t.archPalette, 'architect'],
      ];
      const pages: [string, string][] = [
        [t.tabPeople, 'people'],
        [t.tabTasks, 'tasks'],
        [t.tabRoutines, 'routines'],
        [t.tabApprovals, 'approvals'],
        [t.tabModels, 'models'],
        [t.tabSettings, 'settings'],
      ];
      return [
        ...[
          ...places.map(([label, place]): [string, () => void] => [label, there(place)]),
          ...actions.map(([label, run]): [string, () => void] => [label, here(run)]),
        ]
          .filter(([label]) => match(label))
          .map(([label, run]) => ({ kind: t.paletteAction, label, detail: '', run })),
        ...pages
          .filter(([label]) => match(label))
          .map(([label, place]) => ({ kind: t.palettePage, label, detail: '', run: there(place) })),
        ...office.employees
          .filter((e) => match(`${e.name} ${e.title}`))
          .map((e) => ({
            kind: t.paletteEmployee,
            label: e.name,
            detail: e.title,
            run: here(() => onEmployee(e)),
          })),
        ...office.departments
          .filter((d) => match(d.name))
          .map((d) => ({
            kind: t.paletteDept,
            label: d.name,
            detail: `${d.floor}F`,
            run: here(() => onFloor(d.floor)),
          })),
        ...(found.query === query ? found.tasks : []).map((task) => ({
          kind: t.paletteTask,
          label: task.title ?? t.confidentialHidden,
          detail: workLabel(t, task.state),
          run: there(`tasks/${encodeURIComponent(task.taskId)}`),
        })),
      ];
    },
    [office, found, t, manage, actions, onClose, onEmployee, onFloor],
  );
  return (
    <Palette
      itemsFor={itemsFor}
      onClose={onClose}
      onQuery={(raw) => setAsked(raw.trim())}
      placeholder={t.officePalettePlaceholder}
    />
  );
}
