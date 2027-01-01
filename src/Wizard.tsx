import { useEffect, useRef, useState } from 'react';
import { ANYOWL_AI, aiAvailable, whyUnavailable, type AnyOwlStatus } from '../shared/anyowl';
import { AnyOwlPanel } from './AnyOwlPanel';
import {
  SERVICES,
  filterCatalog,
  sortServicesByStatus,
  type ServiceCategory,
  type ServiceId,
} from '../shared/services';
import { getJson, postJson, type SetupStatus } from './api';
import { Icon } from '../ui/Icon';
import { ServiceBadge } from './ServiceBadge';
import { useLocaleName, useT } from '../ui/locale';
import { categoryLabel, statusText, useServices } from './servicesLite';

/**
 * First-run setup wizard. Opened on demand, so it ships as a lazy
 * chunk instead of weighing down first paint for every returning user.
 */

type TemplateId = 'solo' | 'small-business' | 'newsroom' | 'software' | 'blank';

const TEMPLATE_PREVIEW: Record<string, { floors: number; people: number; accent: string }> = {
  solo: { floors: 1, people: 3, accent: '#63b08a' },
  'small-business': { floors: 2, people: 4, accent: '#e5b84f' },
  newsroom: { floors: 2, people: 4, accent: '#e07856' },
  software: { floors: 3, people: 4, accent: '#5b8dd9' },
  blank: { floors: 1, people: 1, accent: '#9db08f' },
};

function OfficeIllustration({
  template = 'software',
  companyName = '',
  celebrate = false,
}: {
  template?: string;
  companyName?: string;
  celebrate?: boolean;
}) {
  const preview = TEMPLATE_PREVIEW[template] ?? TEMPLATE_PREVIEW.software;
  const floorRows = Array.from({ length: preview.floors }, (_, i) => i);
  // Company-name sign (#57): text sits ON the sign pill, truncated with an
  // ellipsis and shrunk when needed so long or CJK names stay inside it.
  const signNameRaw = companyName.trim();
  const signName = signNameRaw.length > 14 ? `${signNameRaw.slice(0, 13)}…` : signNameRaw;
  const signTextWidth = [...signName].reduce(
    (width, ch) => width + ((ch.codePointAt(0) ?? 0) > 0x2e7f ? 13 : 7.5),
    0,
  );
  const signWidth = Math.min(190, Math.max(64, signTextWidth + 28));
  const signFontSize = signTextWidth + 28 > 190 ? Math.max(10, (13 * 162) / signTextWidth) : 13;
  return (
    <svg className="wiz-art" viewBox="0 0 320 190" role="img" aria-label="Agent Quarter office">
      <defs>
        <linearGradient id="wizSky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#dff0e2" />
          <stop offset="1" stopColor="#fdf6e3" />
        </linearGradient>
      </defs>
      <rect width="320" height="190" rx="18" fill="url(#wizSky)" />
      <circle cx="272" cy="34" r="16" fill="#ffd98a" />
      <ellipse cx="160" cy="176" rx="140" ry="12" fill="#cfe3c8" />
      {floorRows.map((f) => (
        <g key={f}>
          <rect x="62" y={140 - f * 40} width="196" height="9" rx="3" fill="#b98a5e" />
          <rect x="66" y={108 - f * 40} width="188" height="32" rx="4" fill="#ffffff" opacity="0.55" />
          {Array.from({ length: preview.people }, (_, i) => i).map((i) => {
            const x = 86 + i * 46;
            const y = 140 - f * 40;
            const shirts = ['#e07856', '#5b8dd9', '#63b08a', '#e5b84f'];
            const hairs = ['#4a3226', '#222222', '#8a5a2b', '#c94f4f'];
            return (
              <g key={i} className="wiz-person" style={{ animationDelay: `${(i + f) * 0.18}s` }}>
                <rect x={x - 13} y={y - 8} width="26" height="5" rx="2" fill="#d9b48c" />
                <rect x={x - 7} y={y - 20} width="14" height="13" rx="5" fill={shirts[(i + f) % 4]} />
                <circle cx={x} cy={y - 27} r="7.5" fill="#f6cfa8" />
                <path d={`M ${x - 7.5} ${y - 27} a 7.5 7.5 0 0 1 15 0 z`} fill={hairs[(i + f) % 4]} />
                <rect x={x + 8} y={y - 19} width="11" height="8" rx="1.5" fill="#33526b" />
              </g>
            );
          })}
        </g>
      ))}
      <rect x="56" y="24" width="8" height="125" rx="3" fill="#8a6844" />
      <rect x="256" y="24" width="8" height="125" rx="3" fill="#8a6844" />
      {/* Roof sits above the top floor's heads, not through them. */}
      <path d="M48 26 L160 4 L272 26 L258 26 L160 12 L62 26 Z" fill={preview.accent} />
      {signName && (
        <g>
          <title>{signNameRaw}</title>
          <rect x={160 - signWidth / 2} y="6" width={signWidth} height="24" rx="12" fill={preview.accent} />
          <text
            x="160"
            y="18"
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={signFontSize}
            fontWeight="700"
            fill="#ffffff"
          >
            {signName}
          </text>
        </g>
      )}
      {celebrate &&
        [70, 110, 150, 195, 235].map((x, i) => (
          <g key={x} className={`wiz-confetti c${i}`}>
            <rect
              x={x}
              y={18 + (i % 3) * 10}
              width="7"
              height="11"
              rx="2"
              fill={['#e07856', '#5b8dd9', '#63b08a', '#e5b84f', '#b56576'][i]}
            />
          </g>
        ))}
      <circle cx="38" cy="150" r="15" fill="#7fb069" />
      <rect x="35" y="160" width="6" height="16" fill="#8a6844" />
      <circle cx="288" cy="146" r="18" fill="#95c184" />
      <rect x="285" y="158" width="6" height="18" fill="#8a6844" />
    </svg>
  );
}

export function SetupWizard({
  setup,
  hasCompany: hasCompanyProp,
  existingInstall: existingInstallProp,
  onClose,
  onMounted,
  onDone,
  canSample,
  onSampleTask,
}: {
  setup: SetupStatus | null;
  hasCompany: boolean;
  existingInstall: boolean;
  onClose: () => void;
  /** Fired once mounted so the opener can clear its Opening… state. */
  onMounted?: () => void;
  onDone: () => Promise<void>;
  canSample?: boolean;
  onSampleTask?: () => Promise<void>;
}) {
  // Changing services on an existing setup must never flow into the
  // create-company template step. Freeze the mode at open (#41): adding a
  // service mid-wizard makes the install "configured", but a first-time
  // user must still reach the company step in this same run.
  const [frozen] = useState(() => ({
    changeMode: Boolean(setup?.configured && !setup.demo),
    hasCompany: hasCompanyProp,
    existingInstall: existingInstallProp,
  }));
  const changeMode = frozen.changeMode;
  const hasCompany = frozen.hasCompany;
  const existingInstall = frozen.existingInstall;
  const t = useT();
  useEffect(() => {
    onMounted?.();
    // Mount signal only; a new callback identity must not re-fire it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const locale = useLocaleName();
  const { report } = useServices();
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem('aq-wizard') ?? '{}') as Record<string, string>;
    } catch {
      return {};
    }
  })();
  const totalSteps = changeMode || hasCompany ? 3 : 5;
  const [step, setStep] = useState(changeMode ? 2 : Math.min(Number(saved.step ?? 1) || 1, totalSteps));
  const [selected, setSelected] = useState<ServiceId[]>(() => {
    try {
      const parsed = JSON.parse(saved.selected ?? '[]') as ServiceId[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const [fields, setFields] = useState<
    Record<string, { apiKey: string; baseUrl: string; model: string; internal: boolean }>
  >({});
  const [defaultBrain, setDefaultBrain] = useState(saved.defaultBrain ?? '');
  const [companyName, setCompanyName] = useState(saved.companyName ?? '');
  const [template, setTemplate] = useState<TemplateId>((saved.template as TemplateId) || 'small-business');
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [messageOk, setMessageOk] = useState(false);
  const [svcQuery, setSvcQuery] = useState('');
  const [svcCategory, setSvcCategory] = useState<ServiceCategory | 'all'>('all');
  const [showAllSvc, setShowAllSvc] = useState(false);
  const [showOther, setShowOther] = useState(false);
  const [owl, setOwl] = useState<AnyOwlStatus | null>(null);
  const [describeText, setDescribeText] = useState('');
  const [describePlan, setDescribePlan] = useState<{
    id: string;
    reply: string;
    preview: { index: number; kind: string; params: Record<string, string> }[];
  } | null>(null);

  // Pre-tick services already joined / installed.
  useEffect(() => {
    if (!report || selected.length > 0) return;
    const pre = report.services
      .filter((s) => ['verified', 'joined-unverified', 'test-failed', 'installed'].includes(s.status))
      .map((s) => s.id as ServiceId);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (pre.length > 0) setSelected(pre);
    if (!defaultBrain && report.defaultBrainModelId !== 'mock') setDefaultBrain(report.defaultBrainModelId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report]);

  const persist = (patch: Record<string, string>) => {
    localStorage.setItem(
      'aq-wizard',
      JSON.stringify({
        step: String(step),
        selected: JSON.stringify(selected),
        defaultBrain,
        companyName,
        template,
        ...patch,
      }),
    );
  };
  const go = (next: number) => {
    setStep(next);
    setMessage('');
    persist({ step: String(next) });
  };
  const infoFor = (id: ServiceId) => report?.services.find((s) => s.id === id);
  const isJoined = (id: ServiceId) =>
    ['verified', 'joined-unverified', 'test-failed'].includes(infoFor(id)?.status ?? '');
  const toggle = (id: ServiceId) => {
    // Already-joined services are locked on: unchecking here used to
    // silently keep them connected on Save. Removing one is done on
    // the AI service page, where the consequences are spelled out.
    if (isJoined(id)) return;
    const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];
    setSelected(next);
    persist({ selected: JSON.stringify(next) });
  };
  const field = (id: ServiceId) => {
    if (fields[id]) return fields[id];
    // Start from the saved service info, not catalog defaults (#46):
    // re-running the wizard must not reset a chosen model/address.
    const info = infoFor(id);
    const def = SERVICES.find((s) => s.id === id);
    return {
      apiKey: '',
      baseUrl: info?.baseUrl ?? def?.baseUrl ?? '',
      model: info?.model ?? def?.defaultModel ?? '',
      internal: Boolean(info?.internal),
    };
  };
  const setField = (
    id: ServiceId,
    patch: Partial<{ apiKey: string; baseUrl: string; model: string; internal: boolean }>,
  ) => setFields((prev) => ({ ...prev, [id]: { ...field(id), ...patch } }));
  // Locked already-joined services count as selected even if a stale
  // saved selection omitted them, so Save/default-brain see reality.
  const joinedIds = SERVICES.map((def) => def.id).filter((id) => id !== 'demo' && isJoined(id));
  // Setup is: connect to AnyOwl, see its AIs. Every ready AI there
  // joins by itself — no ticking. Other ways stay behind a link.
  const owlIds = SERVICES.filter(
    (def) =>
      ANYOWL_AI[def.adapter] !== undefined &&
      owl?.ai.some((ai) => ai.id === ANYOWL_AI[def.adapter] && ai.ready),
  ).map((def) => def.id);
  const realSelected = [...new Set([...selected, ...joinedIds, ...owlIds])].filter((id) => {
    // A saved selection may name an AI that cannot be used any more.
    const def = SERVICES.find((s) => s.id === id);
    return id !== 'demo' && def !== undefined && aiAvailable(def.adapter);
  });

  const testOne = async (id: ServiceId) => {
    setBusy(true);
    setMessage('');
    try {
      const f = field(id);
      const res = await postJson<{ ok: boolean; message: string }>('/api/services/test', {
        id,
        apiKey: f.apiKey.trim(),
        baseUrl: f.baseUrl.trim(),
        model: f.model.trim(),
        internal: f.internal,
      });
      setMessageOk(res.ok);
      setMessage(res.message);
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };

  const saveServices = async () => {
    if (selected.length === 0 && realSelected.length === 0) {
      setMessageOk(false);
      return setMessage(t.wizNonePicked);
    }
    setBusy(true);
    setMessage('');
    try {
      // Connect every ticked service. Demo only counts when it is the
      // only choice — real services always win over pretend answers.
      for (const id of realSelected) {
        const def = SERVICES.find((s) => s.id === id)!;
        const f = field(id);
        const info = infoFor(id);
        const alreadyJoined = ['verified', 'joined-unverified', 'test-failed'].includes(info?.status ?? '');
        // Already added and untouched in this wizard: do not reconnect
        // (reconnecting with catalog defaults reset the model, #46).
        const untouched =
          alreadyJoined &&
          !f.apiKey.trim() &&
          f.baseUrl.trim() === (info?.baseUrl ?? def.baseUrl ?? '') &&
          f.model.trim() === (info?.model ?? def.defaultModel ?? '') &&
          f.internal === Boolean(info?.internal);
        if (untouched) continue;
        await postJson('/api/services/connect', {
          id,
          ...(def.kind === 'api'
            ? {
                apiKey: f.apiKey.trim(),
                baseUrl: f.baseUrl.trim(),
                model: f.model.trim(),
                ...(def.id === 'custom' ? { internal: f.internal } : {}),
              }
            : def.id === 'opencode'
              ? { model: f.model.trim(), internal: f.internal }
              : {}),
        });
      }
      if (realSelected.length === 0) {
        if (
          (existingInstall || hasCompany || (report?.joinedCount ?? 0) > 0) &&
          !window.confirm(t.svcDemoConfirm)
        ) {
          setBusy(false);
          return;
        }
        await postJson('/api/services/connect', { id: 'demo' });
      } else if (infoFor('demo')?.status === 'demo') {
        // Picking real services in the wizard means use them: demo off.
        await postJson('/api/services/disconnect', { id: 'demo' });
      }
      await onDone();
      const firstBrain =
        realSelected.length > 0
          ? (SERVICES.find((s) => s.id === realSelected[0])?.modelId ?? 'mock')
          : 'mock';
      if (
        !defaultBrain ||
        !realSelected.some((id) => SERVICES.find((s) => s.id === id)?.modelId === defaultBrain)
      ) {
        setDefaultBrain(firstBrain);
        persist({ defaultBrain: firstBrain });
      }
      go(3);
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };

  const saveDefault = async () => {
    setBusy(true);
    setMessage('');
    try {
      if (defaultBrain) await postJson('/api/services/default-brain', { modelId: defaultBrain });
      await onDone();
      if (changeMode || hasCompany) {
        localStorage.removeItem('aq-wizard');
        onClose();
        return;
      }
      go(4);
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };

  const createCompany = async () => {
    setBusy(true);
    setMessage('');
    try {
      await postJson('/api/setup/apply-template', {
        companyName: companyName.trim(),
        template,
        confirmReplace: hasCompany ? confirmReplace : undefined,
      });
      go(5);
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const describeCompany = async () => {
    const text = describeText.trim();
    if (!text || busy) return;
    if (realSelected.length === 0) {
      setMessageOk(false);
      setMessage(t.wizDescribeNoAi);
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      // Start from a blank office, then let the architect propose
      // the org chart on top of it. Nothing applies without approval.
      await postJson('/api/setup/apply-template', {
        companyName: companyName.trim(),
        template: 'blank',
        confirmReplace: hasCompany ? confirmReplace : undefined,
      });
      setMessageOk(true);
      setMessage(t.wizDescribePlanning);
      type ChatRes = {
        jobId?: string;
        status?: string;
        demo?: boolean;
        noBrain?: boolean;
        reply?: string | null;
        plan?: {
          id: string;
          preview: { index: number; kind: string; params: Record<string, string> }[];
        } | null;
        error?: string;
      };
      let res = await postJson<ChatRes>('/api/architect/chat', {
        message:
          `Design the org chart for my new company. ${text} ` +
          'Create the departments, employees, and titles that fit. Keep it small and practical.',
      });
      const deadline = Date.now() + 300_000;
      while (res.jobId && res.status !== 'done') {
        if (Date.now() > deadline) throw new Error(t.wizDescribePlanning);
        await new Promise((r) => setTimeout(r, 1500));
        res = await getJson<ChatRes>(`/api/architect/chat/${encodeURIComponent(res.jobId)}`);
        if (res.status === 'error') throw new Error(res.error ?? t.wizErrorGeneric);
      }
      if (res.demo || res.noBrain || !res.plan) {
        setMessageOk(false);
        setMessage(t.wizDescribeNoAi);
        return;
      }
      setDescribePlan({ id: res.plan.id, reply: res.reply ?? '', preview: res.plan.preview });
      setMessage('');
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const decideDescribe = async (approve: boolean) => {
    if (!describePlan || busy) return;
    setBusy(true);
    try {
      if (approve) {
        await postJson('/api/architect/apply', {
          planId: describePlan.id,
          selected: describePlan.preview.map((op) => op.index),
        });
      } else {
        await postJson('/api/architect/reject', { planId: describePlan.id }).catch(() => undefined);
      }
      setDescribePlan(null);
      go(5);
    } catch (err) {
      setMessageOk(false);
      setMessage(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const finish = async () => {
    localStorage.removeItem('aq-wizard');
    await onDone();
    onClose();
  };
  const skip = async () => {
    if (!setup?.configured && !existingInstall) {
      // True first run only: skipping enables real demo mode server-side.
      // On an existing install closing/skipping changes nothing (#22).
      try {
        await postJson('/api/setup/save', { provider: 'demo', fromSkip: true });
        await onDone();
      } catch {
        /* offline: still close */
      }
    }
    localStorage.setItem('aq-setup-skipped', '1');
    onClose();
  };
  // Dialog behaviour: Esc closes exactly like the ✕ (skip semantics),
  // focus lands inside the card on open, and the page behind cannot
  // scroll while the modal wizard is up.
  const cardRef = useRef<HTMLDivElement | null>(null);
  const skipRef = useRef(skip);
  useEffect(() => {
    skipRef.current = skip;
  });
  useEffect(() => {
    cardRef.current?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) void skipRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  const templates: {
    id: TemplateId;
    icon: string;
    name: string;
    desc: string;
    departments: number;
    employees: number;
  }[] = [
    { id: 'solo', icon: 'sprout', name: t.tplSolo, desc: t.tplSoloDesc, departments: 1, employees: 3 },
    {
      id: 'small-business',
      icon: 'store',
      name: t.tplSmall,
      desc: t.tplSmallDesc,
      departments: 5,
      employees: 8,
    },
    { id: 'newsroom', icon: 'news', name: t.tplNews, desc: t.tplNewsDesc, departments: 4, employees: 8 },
    {
      id: 'software',
      icon: 'code',
      name: t.tplSoftware,
      desc: t.tplSoftwareDesc,
      departments: 4,
      employees: 8,
    },
    { id: 'blank', icon: 'square', name: t.tplBlank, desc: t.tplBlankDesc, departments: 1, employees: 1 },
  ];

  return (
    <div
      className="wiz-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t.wizStep(Math.min(step, totalSteps), totalSteps)}
    >
      <div className="wiz-card" ref={cardRef} tabIndex={-1}>
        <div className="wiz-head">
          <span className="wiz-logo">
            <Icon name="building" size={18} /> Agent Quarter
          </span>
          <span className="hint">{t.wizStep(Math.min(step, totalSteps), totalSteps)}</span>
          <button className="link" onClick={() => void skip()} aria-label={t.close}>
            ✕
          </button>
        </div>
        <div className="wiz-progress">
          {Array.from({ length: totalSteps }, (_, i) => i + 1).map((n) => (
            <span key={n} className={n <= step ? 'on' : ''} />
          ))}
        </div>

        {step === 1 && (
          <div className="wiz-body center">
            <OfficeIllustration />
            <h2>{t.wizWelcomeTitle}</h2>
            <p>{t.wizWelcomeBody}</p>
            <ol className="wiz-points">
              {t.wizWelcomePoints.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ol>
            <button className="primary big" onClick={() => go(2)}>
              {t.wizStart}
            </button>
            <button className="link" onClick={() => void skip()}>
              {existingInstall ? t.wizSkipExisting : t.wizSkip}
            </button>
          </div>
        )}

        {step === 2 && (
          <div className="wiz-body">
            <h2>{t.wizAddTitle}</h2>
            <p className="hint">{t.wizAddBody}</p>
            <AnyOwlPanel t={t} needed onStatus={setOwl} />
            <button type="button" className="link" onClick={() => setShowOther((v) => !v)}>
              {t.wizOtherWays} {showOther ? '▴' : '▾'}
            </button>
            {showOther && <p className="hint">{t.wizOtherWaysHint}</p>}
            {showOther && (
              <>
                <input
                  className="svc-search"
                  type="search"
                  value={svcQuery}
                  placeholder={t.svcSearchPlaceholder}
                  aria-label={t.svcSearchPlaceholder}
                  onChange={(e) => setSvcQuery(e.target.value)}
                />
                <div className="svc-chips">
                  {(['all', 'subscription', 'api', 'own', 'demo'] as (ServiceCategory | 'all')[]).map(
                    (cat) => (
                      <button
                        key={cat}
                        type="button"
                        className={svcCategory === cat ? 'chip active' : 'chip'}
                        onClick={() => setSvcCategory(cat)}
                      >
                        {categoryLabel(t, cat)}
                      </button>
                    ),
                  )}
                </div>
                <div className="wiz-services">
                  {(() => {
                    const sorted = sortServicesByStatus(
                      filterCatalog(SERVICES, svcQuery, svcCategory),
                      (id) => infoFor(id as ServiceId)?.status,
                    );
                    const exploring = showAllSvc || svcQuery.trim() !== '' || svcCategory !== 'all';
                    const visible = exploring
                      ? sorted
                      : sorted.filter(
                          (def) => aiAvailable(def.adapter) && infoFor(def.id)?.status !== 'not-installed',
                        );
                    return visible;
                  })().map((def) => {
                    const info = infoFor(def.id);
                    const joined = isJoined(def.id);
                    const unavailable = !aiAvailable(def.adapter);
                    const on = !unavailable && (selected.includes(def.id) || joined);
                    const f = field(def.id);
                    return (
                      <div key={def.id} className={`wiz-service${on ? ' active' : ''}`}>
                        <label className="check wiz-service-head">
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={joined || unavailable}
                            title={joined ? t.wizAlreadyAdded : undefined}
                            onChange={() => toggle(def.id)}
                          />
                          <span className="wiz-provider-icon">
                            <ServiceBadge def={def} />
                          </span>
                          <strong>{locale === 'zh-TW' && def.nameZh ? def.nameZh : def.name}</strong>
                          <span className="pill">{statusText(t, info, def)}</span>
                        </label>
                        <p className="hint">{locale === 'zh-TW' ? def.descZh : def.descEn}</p>
                        {unavailable && (
                          <p className="hint">{whyUnavailable(def.adapter, locale === 'zh-TW')}</p>
                        )}
                        {info?.status === 'not-installed' && (
                          <p className="hint">
                            <Icon name="alert" size={13} /> {locale === 'zh-TW' ? def.howZh : def.howEn}
                          </p>
                        )}
                        {joined && <p className="hint">{t.wizAlreadyAdded}</p>}
                        {on && (def.kind === 'api' || def.id === 'opencode') && (
                          <div className="svc-form">
                            {def.kind === 'api' && (
                              <label>
                                {def.id === 'custom' ? t.wizKeyOptional : t.svcKeyLabel}
                                <input
                                  type="password"
                                  autoComplete="off"
                                  value={f.apiKey}
                                  onChange={(e) => setField(def.id, { apiKey: e.target.value })}
                                  placeholder={
                                    info?.keyMasked ? t.wizKeySaved(info.keyMasked) : t.wizKeyPlaceholder
                                  }
                                />
                              </label>
                            )}
                            {def.keyUrl && (
                              <p className="hint">
                                <a href={def.keyUrl} target="_blank" rel="noreferrer">
                                  {t.wizKeyWhere}
                                </a>{' '}
                                {t.wizKeyPrivacy}
                              </p>
                            )}
                            {def.id === 'custom' && (
                              <label>
                                {t.svcAddressLabel}
                                <input
                                  value={f.baseUrl}
                                  onChange={(e) => setField(def.id, { baseUrl: e.target.value })}
                                  placeholder="http://localhost:11434/v1"
                                />
                              </label>
                            )}
                            <label>
                              {def.id === 'opencode' ? t.svcCliModelLabel : t.svcModelLabel}
                              <input
                                value={f.model}
                                onChange={(e) => setField(def.id, { model: e.target.value })}
                                list={`wiz-models-${def.id}`}
                              />
                              <datalist id={`wiz-models-${def.id}`}>
                                {(def.modelSuggestions ?? []).filter(Boolean).map((m) => (
                                  <option key={m} value={m} />
                                ))}
                              </datalist>
                            </label>
                            {def.id === 'opencode' && <p className="hint">{t.svcCliModelHint}</p>}
                            {(def.id === 'custom' || def.id === 'opencode') && (
                              <>
                                <label className="check">
                                  <input
                                    type="checkbox"
                                    checked={f.internal}
                                    onChange={(e) => setField(def.id, { internal: e.target.checked })}
                                  />{' '}
                                  {t.svcInternalOwn}
                                </label>
                                <p className="hint">{t.svcInternalOwnHint}</p>
                              </>
                            )}
                            <button type="button" disabled={busy} onClick={() => void testOne(def.id)}>
                              {busy ? t.svcTesting : t.svcTest}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                {!svcQuery.trim() && svcCategory === 'all' && (
                  <button type="button" className="link" onClick={() => setShowAllSvc((v) => !v)}>
                    {showAllSvc
                      ? t.svcShowInstalledOnly
                      : t.svcShowAll(
                          SERVICES.filter(
                            (def) => !aiAvailable(def.adapter) || infoFor(def.id)?.status === 'not-installed',
                          ).length,
                        )}
                  </button>
                )}
              </>
            )}
            <div className="wiz-actions">
              {message && (
                <p className={`wiz-message ${messageOk ? 'success' : 'error'}`} role="alert">
                  {message}
                </p>
              )}
              {!changeMode && <button onClick={() => go(1)}>{t.wizBack}</button>}
              <button className="primary" disabled={busy} onClick={() => void saveServices()}>
                {t.wizSaveContinue}
              </button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="wiz-body">
            <h2>{t.wizDefaultTitle}</h2>
            <p className="hint">{t.wizDefaultBody}</p>
            <div className="wiz-providers">
              {(realSelected.length > 0 ? realSelected : (['demo'] as ServiceId[])).map((id) => {
                const def = SERVICES.find((s) => s.id === id)!;
                return (
                  <button
                    key={id}
                    className={`wiz-provider${defaultBrain === def.modelId ? ' active' : ''}`}
                    onClick={() => {
                      setDefaultBrain(def.modelId);
                      persist({ defaultBrain: def.modelId });
                    }}
                  >
                    <span className="wiz-provider-icon">
                      <ServiceBadge def={def} />
                    </span>
                    {locale === 'zh-TW' && def.nameZh ? def.nameZh : def.name}
                  </button>
                );
              })}
            </div>
            <div className="wiz-actions">
              {message && (
                <p className={`wiz-message ${messageOk ? 'success' : 'error'}`} role="alert">
                  {message}
                </p>
              )}
              <button onClick={() => go(2)}>{t.wizBack}</button>
              <button className="primary" disabled={busy} onClick={() => void saveDefault()}>
                {t.wizSaveContinue}
              </button>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="wiz-body">
            <h2>{t.wizCompanyTitle}</h2>
            <p className="hint">{t.wizCompanyBody}</p>
            <label>
              {t.wizCompanyLabel}
              <input
                value={companyName}
                onChange={(e) => {
                  setCompanyName(e.target.value);
                  persist({ companyName: e.target.value });
                }}
                placeholder={t.wizCompanyPlaceholder}
              />
            </label>
            <h3>{t.wizTemplateTitle}</h3>
            <p className="hint">{t.wizTemplateHint}</p>
            <figure className="wiz-preview">
              <OfficeIllustration template={template} companyName={companyName} />
              <figcaption>
                <strong>{t.wizPreviewTitle}</strong> · {t.wizPreviewHint}
              </figcaption>
            </figure>
            <div className="wiz-templates">
              {templates.map((tpl) => (
                <button
                  key={tpl.id}
                  className={`wiz-template${template === tpl.id ? ' active' : ''}`}
                  onClick={() => {
                    setTemplate(tpl.id);
                    persist({ template: tpl.id });
                  }}
                >
                  <span className="wiz-provider-icon">
                    <Icon name={tpl.icon} size={22} />
                  </span>
                  <strong>{tpl.name}</strong>
                  <small>{tpl.desc}</small>
                  <small>{t.tplCounts(tpl.departments, tpl.employees)}</small>
                </button>
              ))}
            </div>
            <div className="wiz-describe">
              <h3>{t.wizDescribeTitle}</h3>
              <p className="hint">{t.wizDescribeHint}</p>
              <textarea
                value={describeText}
                onChange={(e) => setDescribeText(e.target.value)}
                placeholder={t.wizDescribePlaceholder}
                rows={2}
                aria-label={t.wizDescribeTitle}
              />
              <button
                type="button"
                disabled={busy || !describeText.trim() || (hasCompany && !confirmReplace)}
                onClick={() => void describeCompany()}
              >
                {t.wizDescribeButton}
              </button>
              {describePlan && (
                <div className="wiz-describe-plan">
                  {describePlan.reply && <p>{describePlan.reply}</p>}
                  <ul>
                    {describePlan.preview.map((op) => (
                      <li key={op.index}>
                        {op.kind}: {Object.values(op.params).filter(Boolean).join(' · ')}
                      </li>
                    ))}
                  </ul>
                  <div className="wiz-actions">
                    <button type="button" disabled={busy} onClick={() => void decideDescribe(false)}>
                      {t.wizDescribeReject}
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => void decideDescribe(true)}
                    >
                      {t.wizDescribeApprove}
                    </button>
                  </div>
                </div>
              )}
            </div>
            {hasCompany && (
              <>
                <p className="error">{t.wizReplaceWarning}</p>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={confirmReplace}
                    onChange={(e) => setConfirmReplace(e.target.checked)}
                  />{' '}
                  {t.wizReplaceConfirm}
                </label>
              </>
            )}
            <div className="wiz-actions">
              {message && (
                <p className="wiz-message error" role="alert">
                  {message}
                </p>
              )}
              <button onClick={() => go(3)}>{t.wizBack}</button>
              <button
                className="primary"
                disabled={busy || (hasCompany && !confirmReplace)}
                onClick={() => void createCompany()}
              >
                {t.wizCreateCompany}
              </button>
            </div>
          </div>
        )}

        {step >= 5 && (
          <div className="wiz-body center">
            <OfficeIllustration template={template} companyName={companyName} celebrate />
            <h2>{t.wizDoneTitle}</h2>
            <p>{t.wizDoneBody}</p>
            {canSample && onSampleTask && (
              <button
                className="primary big wiz-sample"
                onClick={() => {
                  localStorage.removeItem('aq-wizard');
                  void onSampleTask();
                }}
              >
                <Icon name="sparkle" size={18} /> {t.wizSampleTask}
              </button>
            )}
            <button className={canSample ? 'ghost big' : 'primary big'} onClick={() => void finish()}>
              {t.wizDoneButton}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
