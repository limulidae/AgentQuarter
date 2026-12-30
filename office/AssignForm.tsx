import { useEffect, useState } from 'react';
import { RequestError, type OfficeClient } from '../protocol/client';
import type { EmployeeDetails, Importance, Office } from '../protocol/v1';
import { Icon } from '../ui/Icon';
import type { Messages } from '../ui/i18n';
import { useT } from '../ui/locale';
import { DayWarnings } from './DayLine';
import { BrainProblem } from './EmployeeCard';

const importanceLabel = (t: Messages, id: Importance): string =>
  id === 'critical' ? t.tierCritical : id === 'important' ? t.tierImportant : t.tierRoutine;

/** Give somebody work. What it offers comes with the picture of the company. */
export function AssignForm({
  office,
  client,
  selectedEmployeeId,
}: {
  office: Office;
  client: OfficeClient;
  /** Employee clicked/searched in the office: the form follows them. */
  selectedEmployeeId: string | null;
}) {
  const t = useT();
  const { employees, choices } = office;
  const usualRounds = choices?.maxRounds ?? 5;
  const exists = (id: string | null): id is string => id !== null && employees.some((e) => e.id === id);
  const [text, setText] = useState('');
  // #73: start aimed at the already-selected employee, not the first in list.
  const [employeeId, setEmployeeId] = useState(() =>
    exists(selectedEmployeeId) ? selectedEmployeeId : (employees[0]?.id ?? ''),
  );
  const [brainId, setBrainId] = useState('');
  const [outward, setOutward] = useState(false);
  const [maxRounds, setMaxRounds] = useState(usualRounds);
  const [importance, setImportance] = useState<Importance>('routine');
  const [flow, setFlow] = useState<string[]>([]);
  const [confidential, setConfidential] = useState(false);
  const [message, setMessage] = useState('');
  const [limitReached, setLimitReached] = useState(false);
  const [busy, setBusy] = useState(false);
  // Clicking an employee in the office must aim the form at them —
  // otherwise the task silently goes to whoever was first in the list.
  const [prevSelected, setPrevSelected] = useState(selectedEmployeeId);
  if (selectedEmployeeId !== prevSelected) {
    setPrevSelected(selectedEmployeeId);
    if (exists(selectedEmployeeId)) setEmployeeId(selectedEmployeeId);
  }
  // Reconcile stale choices after deletions/imports instead of
  // submitting an id the backend no longer knows.
  const chosen = employees.find((e) => e.id === employeeId) ?? employees[0];
  const chosenBrain = choices?.brains.some((b) => b.id === brainId) ? brainId : '';
  const department = office.departments.find((d) => d.id === chosen?.departmentId);

  // Say before dispatch when this person's AI cannot be used as set.
  const [details, setDetails] = useState<EmployeeDetails | null>(null);
  const chosenId = chosen?.id;
  useEffect(() => {
    if (!chosenId) return;
    let wanted = true;
    client
      .request('employee.get', { employeeId: chosenId })
      .then((next) => wanted && setDetails(next))
      .catch(() => {
        /* only a warning is missing */
      });
    return () => {
      wanted = false;
    };
  }, [client, chosenId, chosen?.brain]);
  const problem = details?.employeeId === chosenId && !chosenBrain ? details?.brainProblem : null;

  const submit = async (overLimitOnce = false) => {
    if (busy || !chosen) return;
    if (!text.trim()) {
      setMessage(t.taskTitleRequired);
      return;
    }
    setBusy(true);
    try {
      await client.request('task.assign', {
        employeeId: chosen.id,
        text,
        outward,
        confidential,
        brainId: chosenBrain || null,
        thenEmployeeIds: flow.filter(exists),
        importance,
        maxRounds,
        ...(overLimitOnce ? { overLimitOnce } : {}),
      });
      setText('');
      setFlow([]);
      setLimitReached(false);
      setMessage(outward ? t.dispatchedApproval : t.dispatched);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
      // At the daily limit the boss may allow this one over it.
      setLimitReached(err instanceof RequestError && err.code === 'limit_reached');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <h3>{t.dispatch}</h3>
      <textarea
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t.taskPlaceholder}
        aria-label={t.taskPlaceholder}
      />
      <label>
        {t.employee}
        <select value={chosenId ?? ''} title={chosen?.title} onChange={(e) => setEmployeeId(e.target.value)}>
          {employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name} · {e.title}
            </option>
          ))}
        </select>
      </label>
      <div className="tier-picker">
        <span className="flow-label">{t.tierLabel}</span>
        <div className="chip-toggles" role="group" aria-label={t.tierLabel}>
          {(choices?.importance ?? []).map((choice) => (
            <button
              key={choice.id}
              type="button"
              className={importance === choice.id ? 'segment active' : 'segment'}
              aria-pressed={importance === choice.id}
              onClick={() => {
                setImportance(choice.id);
                setMaxRounds(choice.maxRounds);
              }}
            >
              {importanceLabel(t, choice.id)}
            </button>
          ))}
        </div>
        {importance !== 'routine' && <p className="hint">{t.tierHint}</p>}
      </div>
      <details className="more-options">
        <summary>
          {t.moreOptions}
          {(outward || confidential || brainId || flow.length > 0 || maxRounds !== usualRounds) && (
            <span className="badge">•</span>
          )}
        </summary>
        <label>
          {t.modelOverride}
          <select value={chosenBrain} onChange={(e) => setBrainId(e.target.value)}>
            <option value="">{t.defaultModel}</option>
            {(choices?.brains ?? []).map((brain) => (
              <option key={brain.id} value={brain.id}>
                {brain.name}
                {brain.internal ? ` (${t.internal})` : ''}
              </option>
            ))}
          </select>
        </label>
        <div className="chip-toggles">
          <button
            type="button"
            className={outward ? 'segment active' : 'segment'}
            aria-pressed={outward}
            onClick={() => setOutward(!outward)}
          >
            <Icon name="send" /> {t.outward}
          </button>
          <button
            type="button"
            className={confidential ? 'segment active' : 'segment'}
            aria-pressed={confidential}
            onClick={() => setConfidential(!confidential)}
          >
            <Icon name="lock" /> {t.confidential}
          </button>
        </div>
        <label>
          {t.maxRoundsLabel}
          <input
            type="number"
            min={1}
            max={20}
            step={1}
            value={maxRounds}
            onChange={(e) => {
              const next = Math.floor(Number(e.target.value));
              setMaxRounds(Number.isFinite(next) ? Math.min(20, Math.max(1, next)) : 5);
            }}
          />
        </label>
        <p className="hint">{t.maxRoundsHint}</p>
        <div className="flow-picker">
          <span className="flow-label">{t.flowLabel}</span>
          {flow.length > 0 && (
            <ol className="flow-chips">
              {flow.map((id, i) => {
                const person = employees.find((e) => e.id === id);
                if (!person) return null;
                return (
                  <li key={`${id}-${i}`} className="flow-chip">
                    {i + 2}. {person.name}
                    <button
                      type="button"
                      className="link"
                      aria-label={t.flowRemove(person.name)}
                      onClick={() => setFlow(flow.filter((_, j) => j !== i))}
                    >
                      ×
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
          <select
            value=""
            aria-label={t.flowLabel}
            onChange={(e) => {
              if (e.target.value) setFlow([...flow, e.target.value].slice(0, 7));
            }}
          >
            <option value="">{t.flowAdd}</option>
            {employees
              .filter((e) => e.id !== chosenId)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name} · {e.title}
                </option>
              ))}
          </select>
          <p className="hint">{t.flowHint}</p>
        </div>
      </details>
      {problem && chosen && <BrainProblem name={chosen.name} problem={problem} />}
      {chosen && <DayWarnings of={department ? [chosen, department] : [chosen]} />}
      <button className="primary" disabled={busy || !chosen} onClick={() => void submit()}>
        {t.dispatch}
      </button>
      {limitReached && (
        <button disabled={busy} onClick={() => void submit(true)}>
          {t.budgetOverrideOnce}
        </button>
      )}
      {message && (
        <p className="hint" role="status">
          {message}
        </p>
      )}
    </div>
  );
}
