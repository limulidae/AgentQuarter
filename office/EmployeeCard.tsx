import { useEffect, useState } from 'react';
import type { OfficeClient } from '../protocol/client';
import type { EmployeeDetails, Office, OfficeEmployee, Work } from '../protocol/v1';
import type { Messages } from '../ui/i18n';
import { useT } from '../ui/locale';
import { DayLine } from './DayLine';

export function statusLabel(t: Messages, status: OfficeEmployee['status']): string {
  return {
    idle: t.statusIdle,
    working: t.statusWorking,
    waiting: t.statusWaiting,
    error: t.statusError,
  }[status];
}

export function workLabel(t: Messages, state: Work['state']): string {
  return {
    queued: t.taskQueued,
    drafting: t.taskRunning,
    working: t.taskRunning,
    waiting_approval: t.taskAwaiting,
    needs_check: t.taskNeedsVerification,
    needs_you: t.taskNeedsAttention,
    done: t.taskDone,
    failed: t.taskFailed,
    closed: t.taskClosed,
  }[state];
}

/** Who this is and what they are on. Settings are on the management page. */
export function EmployeeCard({
  office,
  client,
  employee,
  settingsHref,
  onClose,
}: {
  office: Office;
  client: OfficeClient;
  employee: OfficeEmployee;
  settingsHref: string;
  onClose: () => void;
}) {
  const t = useT();
  const [details, setDetails] = useState<EmployeeDetails | null>(null);
  // Ask again with every new picture of the company, so an open card
  // follows the work as it goes.
  const { revision } = office;
  useEffect(() => {
    let wanted = true;
    client
      .request('employee.get', { employeeId: employee.id })
      .then((next) => wanted && setDetails(next))
      .catch(() => {
        /* the next picture asks again */
      });
    return () => {
      wanted = false;
    };
  }, [client, employee.id, revision]);
  const more = details?.employeeId === employee.id ? details : null;
  const dept = office.departments.find((d) => d.id === employee.departmentId);
  const manager = office.employees.find((e) => e.id === employee.managerId);
  const { work } = employee;
  const outwardPhase = work?.outward
    ? ` · ${work.state === 'drafting' || work.state === 'queued' || work.state === 'waiting_approval' ? t.phaseDraft : t.phaseExecute}`
    : '';
  return (
    <div className="card">
      <div className="row">
        <h3>
          {employee.name} · {employee.title}
        </h3>
        <button className="link" onClick={onClose}>
          {t.close}
        </button>
      </div>
      <p>
        {dept?.name}（{dept?.floor}F）· {t.manager}：{manager?.name ?? t.boss} · {t.status}：
        {statusLabel(t, employee.status)}
      </p>
      <DayLine today={employee.today} />
      {dept && dept.today.limit !== null && <DayLine today={dept.today} name={dept.name} />}
      <div className="employee-live">
        <p>
          {t.currentTask}：{work ? (work.title ?? t.confidentialHidden) : t.none}
        </p>
        {work && (
          <>
            <p>
              {t.taskPhase}：{workLabel(t, work.state)}
              {outwardPhase}
            </p>
            <p>
              {t.brainNow}：{work.brain ?? '—'}
            </p>
            <p>
              {t.taskStarted}：{new Date(work.startedAt).toLocaleString()}
            </p>
            {(work.round > 1 || work.state === 'needs_you') && (
              <p>
                {t.roundOf(work.round, work.maxRounds)}
                {more?.nextStep ? ` · ${t.roundNextStep(more.nextStep)}` : ''}
              </p>
            )}
          </>
        )}
        {more?.latestHidden ? (
          <p>
            <small>{t.confidentialHidden}</small>
          </p>
        ) : more?.latest ? (
          <>
            <p>
              <small>{t.latestWork}</small>
            </p>
            <div className="employee-preview">{more.latest.text}</div>
          </>
        ) : null}
        {more && more.conversations.length > 0 && (
          <div className="employee-conversations">
            <p>
              <small>{t.employeeConversations}</small>
            </p>
            {more.conversations.map((line) => (
              <p key={`${line.at}${line.to}`} className="conversation-line">
                <strong>
                  {line.from ?? t.threadBoss}
                  {line.to ? ` → ${line.to}` : ''}
                </strong>{' '}
                {line.text ?? t.confidentialHidden}
              </p>
            ))}
          </div>
        )}
        {more && more.routines.length > 0 && (
          <p>
            <small>
              {t.employeeRoutines}：
              {more.routines.map((r) => `${r.name}${r.enabled ? '' : ' (off)'}`).join(' · ')}
            </small>
          </p>
        )}
      </div>
      {more?.memory && (
        <div className="employee-session">
          <p>
            <small>{t.sessionLabel}</small>
          </p>
          <p>
            {more.memory.state === 'active'
              ? t.sessionActive(more.memory.runs)
              : more.memory.state === 'unsupported'
                ? t.sessionUnsupported
                : t.sessionNone}
            {more.memory.confidential ? ` ${t.sessionConfidential}` : ''}
          </p>
        </div>
      )}
      <p>
        {t.defaultModel}：{employee.brain ?? '—'}
      </p>
      {more?.brainProblem && <BrainProblem name={employee.name} problem={more.brainProblem} />}
      <p>
        <small>
          {t.fallback}：{more?.otherBrains.join(', ') || t.none}。
        </small>
      </p>
      <p>
        <a className="manage-link" href={settingsHref}>
          {t.changeInManage(employee.name)}
        </a>
      </p>
    </div>
  );
}

export function BrainProblem({
  name,
  problem,
}: {
  name: string;
  problem: NonNullable<EmployeeDetails['brainProblem']>;
}) {
  const t = useT();
  return (
    <p className="svc-account-warn" role="alert">
      {problem.kind === 'unavailable'
        ? t.brainUnavailableWarn(name, problem.name)
        : t.svcModelsMissing(name, problem.name, problem.suggestions.join(', '))}
    </p>
  );
}
