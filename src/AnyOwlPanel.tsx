import { useCallback, useEffect, useState } from 'react';
import type { AnyOwlStatus } from '../shared/anyowl';
import { connectAnyOwl, disconnectAnyOwl, fetchAnyOwl, openAnyOwl } from './api';
import { Icon } from '../ui/Icon';
import type { Messages } from '../ui/i18n';
import { useLocaleName } from '../ui/locale';

/**
 * How the office stands with AnyOwl, the person's own program that
 * runs their signed-in AIs. One thing to know and one
 * thing to press at a time. What is allowed is decided on AnyOwl's
 * page, never here.
 */

interface View {
  tone: 'ok' | 'act' | 'busy';
  title: string;
  words: string;
  button?: { label: string; press: () => Promise<unknown> } | { label: string; href: string };
}

export function AnyOwlPanel({
  t,
  needed,
  onStatus,
}: {
  t: Messages;
  needed: boolean;
  onStatus?: (owl: AnyOwlStatus) => void;
}) {
  const locale = useLocaleName();
  const list = (names: string[]) =>
    locale === 'zh-TW' ? names.join('、') : new Intl.ListFormat(locale).format(names);
  const [owl, setOwl] = useState<AnyOwlStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const look = useCallback(() => {
    fetchAnyOwl()
      .then((next) => {
        setOwl(next);
        onStatus?.(next);
      })
      .catch(() => {
        /* The office itself does not answer: the page says so already. */
      });
  }, []);
  // The person answers on another page or installs a program, so the
  // office looks by itself instead of asking for a reload.
  const quick = owl !== null && owl.state !== 'ready';
  useEffect(() => {
    look();
    const timer = setInterval(
      () => {
        if (!document.hidden) look();
      },
      quick ? 2000 : 10_000,
    );
    window.addEventListener('focus', look);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', look);
    };
  }, [look, quick]);
  // onStatus is a plain reporter; a new identity must not re-poll.

  if (!owl || (!needed && (owl.state === 'missing' || owl.state === 'stopped' || owl.state === 'unlinked'))) {
    return null;
  }

  const press = async (what: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await what();
      setOwl(await fetchAnyOwl());
    } catch (err) {
      setError(err instanceof Error ? err.message : t.wizErrorGeneric);
    } finally {
      setBusy(false);
    }
  };
  const open = { label: t.owlOpen, press: openAnyOwl };
  const able = owl.ai.filter((ai) => ai.ready && !owl.missingCommands.includes(ai.name)).map((ai) => ai.name);
  const view = ((): View => {
    switch (owl.state) {
      case 'missing':
        return {
          tone: 'act',
          title: t.owlMissing,
          words: t.owlMissingWords,
          button: { label: t.owlGet, href: owl.installUrl },
        };
      case 'stopped':
        return {
          tone: 'act',
          title: t.owlStopped,
          words: t.owlStoppedWords + (owl.trouble ? ` ${t.owlTrouble(owl.trouble)}` : ''),
          button: { label: t.owlStart, press: connectAnyOwl },
        };
      case 'unlinked':
        return {
          tone: 'act',
          title: t.owlUnlinked,
          words: owl.refused ? t.owlRefused : t.owlUnlinkedWords,
          button: { label: t.owlConnect, press: connectAnyOwl },
        };
      case 'asking':
        return { tone: 'busy', title: t.owlAsking, words: t.owlAskingWords, button: open };
      case 'paused':
        return { tone: 'act', title: t.owlPaused, words: t.owlPausedWords, button: open };
      case 'no-ai':
        return { tone: 'act', title: t.owlNoAi, words: t.owlNoAiWords, button: open };
      case 'ready':
        return {
          tone: 'ok',
          title: t.owlReady,
          words: able.length ? t.owlReadyWords(list(able)) : '',
        };
    }
  })();

  const linked = owl.state === 'ready' || owl.state === 'paused' || owl.state === 'no-ai';
  return (
    <section className={`owl owl-${view.tone}`} aria-live="polite">
      <span className="owl-mark" aria-hidden>
        <Icon name={view.tone === 'ok' ? 'check' : view.tone === 'busy' ? 'clock' : 'key'} size={20} />
      </span>
      <div className="owl-text">
        <h3>{view.title}</h3>
        {view.words && <p>{view.words}</p>}
        {owl.asked && <p className="owl-code">{owl.asked.check}</p>}
        {linked && owl.ai.length > 0 && (
          <ul className="owl-ai">
            {owl.ai.map((ai) => (
              <li key={ai.id} className={ai.ready ? 'ready' : 'not-ready'}>
                <span aria-hidden>{ai.ready ? '✓' : '○'}</span>
                <strong>{ai.name}</strong>
                <span>{ai.ready ? t.owlAiReady : t.owlAiNotReady}</span>
              </li>
            ))}
          </ul>
        )}
        {owl.state === 'ready' && owl.running > 0 && <p>{t.owlRunning(owl.running)}</p>}
        {linked && owl.left === 0 && <p>{t.owlNoLeft}</p>}
        {linked && owl.commands === 'no' && <p>{t.owlNoCommands}</p>}
        {linked && owl.missingFolders.length > 0 && (
          <>
            <p>{t.owlFolders}</p>
            <ul className="owl-folders">
              {owl.missingFolders.map((folder) => (
                <li key={folder}>
                  <code>{folder}</code>
                </li>
              ))}
            </ul>
          </>
        )}
        {linked && owl.missingCommands.length > 0 && <p>{t.owlCommands(list(owl.missingCommands))}</p>}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="owl-press">
        {view.button &&
          ('href' in view.button ? (
            <a className="owl-link" href={view.button.href} target="_blank" rel="noreferrer">
              {view.button.label}
            </a>
          ) : (
            <PressButton button={view.button} busy={busy} onPress={press} primary />
          ))}
        {owl.state === 'ready' && owl.waiting > 0 && (
          <PressButton button={open} busy={busy} onPress={press} primary />
        )}
        {linked && owl.missingFolders.length + owl.missingCommands.length > 0 && (
          <PressButton
            button={{ label: t.owlAskMore, press: connectAnyOwl }}
            busy={busy}
            onPress={press}
            primary
          />
        )}
        {owl.state === 'ready' && (
          <PressButton
            button={{
              label: t.owlDisconnect,
              press: async () => {
                if (window.confirm(t.owlDisconnectConfirm)) await disconnectAnyOwl();
              },
            }}
            busy={busy}
            onPress={press}
          />
        )}
      </div>
      {owl.state === 'ready' && owl.waiting > 0 && (
        <p className="owl-waits">
          <Icon name="hand" size={18} /> {t.owlWaiting(owl.waiting)}
        </p>
      )}
    </section>
  );
}

function PressButton({
  button,
  busy,
  onPress,
  primary = false,
}: {
  button: { label: string; press: () => Promise<unknown> };
  busy: boolean;
  onPress: (what: () => Promise<unknown>) => Promise<void>;
  primary?: boolean;
}) {
  return (
    <button
      type="button"
      className={primary ? 'primary' : 'ghost'}
      disabled={busy}
      onClick={() => void onPress(button.press)}
    >
      {button.label}
    </button>
  );
}
