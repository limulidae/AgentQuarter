import { useCallback, useEffect, useState } from 'react';
import { OFFICE_PATH, SPEC_PATH } from '../protocol/v1';
import { useT } from '../ui/locale';
import { deleteJson, getJson, postJson } from './api';

/**
 * Offices of your own: any page or program that speaks the office
 * protocol, let in with a key of its own. The key is shown once.
 */

interface OfficeRow {
  id: string;
  name: string;
  abilities: string[];
  createdAt: string;
  lastSeenAt: string | null;
  lastFrom: string | null;
  connected: boolean;
}

const REFRESH_MS = 5000;

export function OfficesPanel({ paired }: { paired: boolean }) {
  const t = useT();
  const [offices, setOffices] = useState<OfficeRow[] | null>(null);
  const [name, setName] = useState('');
  const [read, setRead] = useState(false);
  const [assign, setAssign] = useState(false);
  const [shown, setShown] = useState<{ name: string; key: string } | null>(null);
  const [copied, setCopied] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setOffices((await getJson<{ offices: OfficeRow[] }>('/api/offices')).offices);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }, []);
  useEffect(() => {
    if (paired) return;
    // An office that comes in must show here while the person watches.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [paired, refresh]);

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const abilities = [...(read ? ['read'] : []), ...(assign ? ['assign'] : [])];
      const made = await postJson<{ key: string; office: { name: string } }>('/api/offices', {
        name,
        abilities,
      });
      setShown({ name: made.office.name, key: made.key });
      setName('');
      setRead(false);
      setAssign(false);
      await refresh();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (office: OfficeRow) => {
    if (!window.confirm(t.officesRemoveConfirm(office.name))) return;
    setError('');
    try {
      await deleteJson(`/api/offices/${encodeURIComponent(office.id)}`);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
    await refresh();
  };
  const copy = (what: string, text: string) => {
    // The clipboard is missing on plain-http addresses; the text can
    // still be selected, so only say "copied" when it is true.
    void navigator.clipboard?.writeText(text).then(
      () => setCopied(what),
      () => setCopied(''),
    );
  };

  const address = location.origin;
  return (
    <section className="panel wide-panel" id="offices" aria-label={t.officesTitle}>
      <div className="card office-keys">
        <h3>{t.officesTitle}</h3>
        <p className="hint">{t.officesBody}</p>
        <p className="hint">
          {t.officesSpec}{' '}
          <a href={SPEC_PATH} download="agent-quarter-office-protocol.md">
            {t.officesSpecLink}
          </a>
        </p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {paired ? (
          <p className="hint">{t.pairedMasterOnlyNote}</p>
        ) : (
          <>
            {offices && offices.length > 0 && (
              <ul>
                {offices.map((office) => (
                  <li key={office.id}>
                    <span>
                      <strong>{office.name}</strong>{' '}
                      {office.connected && <span className="pill done">{t.officesOpen}</span>}
                      <br />
                      <small className="hint">
                        {[
                          t.officesCanSee,
                          office.abilities.includes('read') ? t.officesCanRead : '',
                          office.abilities.includes('assign') ? t.officesCanAssign : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                        {' · '}
                        {office.lastSeenAt
                          ? t.officesLastSeen(
                              new Date(office.lastSeenAt).toLocaleString(),
                              office.lastFrom === 'app' ? '' : (office.lastFrom ?? ''),
                            )
                          : t.officesNeverSeen}
                      </small>
                    </span>
                    <button type="button" className="danger" onClick={() => void remove(office)}>
                      {t.officesRemove}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {shown && (
              <div className="office-key-new office-key-shown" role="status">
                <strong>{t.officesKeyTitle(shown.name)}</strong>
                <span className="hint">{t.officesKeyOnce}</span>
                <span>{t.officesAddress}</span>
                <code>{address}</code>
                <span>{t.officesKey}</span>
                <code>{shown.key}</code>
                <span className="settings-toolbar">
                  <button type="button" onClick={() => copy('address', address)}>
                    {copied === 'address' ? t.officesCopied : t.officesCopyAddress}
                  </button>
                  <button type="button" className="primary" onClick={() => copy('key', shown.key)}>
                    {copied === 'key' ? t.officesCopied : t.officesCopyKey}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShown(null);
                      setCopied('');
                    }}
                  >
                    {t.close}
                  </button>
                </span>
              </div>
            )}
            <form
              className="office-key-new"
              onSubmit={(e) => {
                e.preventDefault();
                if (name.trim() && !busy) void create();
              }}
            >
              <label>
                {t.officesName}
                <input
                  value={name}
                  maxLength={60}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t.officesNamePlaceholder}
                />
              </label>
              <label className="check">
                <input type="checkbox" checked disabled readOnly />
                <span>{t.officesSeeLabel}</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={read} onChange={(e) => setRead(e.target.checked)} />
                <span>{t.officesReadLabel}</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={assign} onChange={(e) => setAssign(e.target.checked)} />
                <span>{t.officesAssignLabel}</span>
              </label>
              <button type="submit" className="primary" disabled={!name.trim() || busy}>
                {t.officesCreate}
              </button>
            </form>
            <p className="hint">{t.officesSocket(`${address.replace(/^http/, 'ws')}${OFFICE_PATH}`)}</p>
          </>
        )}
      </div>
    </section>
  );
}
