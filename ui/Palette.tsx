import { useEffect, useRef, useState } from 'react';
import { useT } from './locale';

export interface PaletteItem {
  kind: string;
  label: string;
  detail: string;
  run: () => void;
}

/** The ⌘K list. Each page says what is in it. */
export function Palette({
  itemsFor,
  onClose,
  onQuery,
  placeholder,
}: {
  itemsFor: (query: string) => PaletteItem[];
  onClose: () => void;
  /** Hears every change, for a search that needs the backend. */
  onQuery?: (query: string) => void;
  placeholder?: string;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const items = itemsFor(query).slice(0, 14);
  const runActive = () => items[Math.min(active, items.length - 1)]?.run();
  const hint = placeholder ?? t.svcPalettePlaceholder;
  return (
    <div className="palette-overlay" onClick={onClose}>
      <div
        className="palette-card"
        role="dialog"
        aria-modal="true"
        aria-label={t.paletteOpen}
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="palette-input"
          value={query}
          placeholder={hint}
          aria-label={hint}
          onChange={(e) => {
            setQuery(e.target.value);
            onQuery?.(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Escape') onClose();
            else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, items.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === 'Enter') runActive();
          }}
        />
        <div className="palette-list" role="listbox">
          {items.length === 0 && <p className="hint">{t.svcPaletteEmpty}</p>}
          {items.map((item, i) => (
            <button
              key={`${item.kind}-${item.label}-${i}`}
              type="button"
              role="option"
              aria-selected={i === active}
              className={i === active ? 'palette-item active' : 'palette-item'}
              onMouseEnter={() => setActive(i)}
              onClick={item.run}
            >
              <span className="palette-kind">{item.kind}</span>
              <strong>{item.label}</strong>
              <small>{item.detail}</small>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
