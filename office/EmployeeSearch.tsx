import { useState } from 'react';
import type { Office, OfficeEmployee } from '../protocol/v1';
import { useT } from '../ui/locale';

export function EmployeeSearch({
  office,
  onPick,
}: {
  office: Office;
  onPick: (employee: OfficeEmployee) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const q = query.trim().toLowerCase();
  const results = q
    ? office.employees
        .filter((e) => {
          const dept = office.departments.find((d) => d.id === e.departmentId);
          return `${e.name} ${e.title} ${dept?.name ?? ''}`.toLowerCase().includes(q);
        })
        .slice(0, 6)
    : [];
  const pick = (employee: OfficeEmployee) => {
    onPick(employee);
    setQuery('');
    setOpen(false);
  };
  return (
    <div className="employee-search">
      <input
        type="search"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' && results[0]) pick(results[0]);
          if (e.key === 'Escape') setOpen(false);
        }}
        placeholder={t.searchSeat}
        aria-label={t.searchSeat}
      />
      {open && results.length > 0 && (
        <ul className="search-results">
          {results.map((employee) => {
            const dept = office.departments.find((d) => d.id === employee.departmentId);
            return (
              <li key={employee.id}>
                <button onMouseDown={(e) => e.preventDefault()} onClick={() => pick(employee)}>
                  <span className={`dot ${employee.status}`} />
                  <strong>{employee.name}</strong>
                  <span>
                    {employee.title} · {dept?.name} {dept ? `${dept.floor}F` : ''}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
