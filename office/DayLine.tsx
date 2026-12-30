import type { DayUse } from '../protocol/v1';
import { useT } from '../ui/locale';

/** Share of the limit from which the line turns amber. */
const WARN = 0.8;

const levelOf = ({ given, limit }: DayUse): 'ok' | 'warning' | 'full' =>
  limit === null ? 'ok' : given >= limit ? 'full' : given >= Math.ceil(limit * WARN) ? 'warning' : 'ok';

/** "Today: 8/10 tasks (estimated)", with a small bar where there is a limit. */
export function DayLine({ today, name = '' }: { today: DayUse; name?: string }) {
  const t = useT();
  const { given, limit } = today;
  if (limit === null && given === 0) return null;
  const level = levelOf(today);
  return (
    <p className={`budget-line${level === 'ok' ? '' : ` budget-${level}`}`}>
      {name ? `${name} · ` : ''}
      {limit === null ? t.budgetUsageUnlimited(given) : t.budgetUsage(given, limit)}
      {limit !== null && (
        <span className={`budget-bar ${level}`} aria-hidden="true">
          <span style={{ width: `${Math.min(100, Math.round((given / limit) * 100))}%` }} />
        </span>
      )}
    </p>
  );
}

/** Says when the daily limit of the person or the department is near or reached. */
export function DayWarnings({ of }: { of: { name: string; today: DayUse }[] }) {
  const t = useT();
  return (
    <>
      {of.map(({ name, today }) => {
        const level = levelOf(today);
        if (level === 'ok' || today.limit === null) return null;
        return (
          <p key={name} className={`hint budget-${level}`} role="alert">
            {level === 'full'
              ? t.budgetFull(name, today.given, today.limit)
              : t.budgetWarning(name, today.given, today.limit)}
          </p>
        );
      })}
    </>
  );
}
