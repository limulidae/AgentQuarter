import type { ServiceDef } from '../shared/services';
import { SERVICE_LOGOS, SERVICE_LOGO_KEY } from './serviceLogos';

/**
 * Per-service badge: the official brand logo (Simple Icons path,
 * brand color) when one exists, otherwise a unique letter monogram.
 * Logos identify compatible services only and do not imply
 * endorsement; trademarks belong to their respective owners.
 */
export function ServiceBadge({ def, size = 28 }: { def: ServiceDef; size?: number }) {
  const logo = SERVICE_LOGOS[SERVICE_LOGO_KEY[def.id] ?? ''];
  if (logo) {
    return (
      <span
        aria-hidden
        title={def.name}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: size,
          height: size,
          borderRadius: Math.round(size * 0.3),
          background: '#fff',
          flex: 'none',
          boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.12)',
        }}
      >
        <svg width={Math.round(size * 0.72)} height={Math.round(size * 0.72)} viewBox="0 0 24 24" aria-hidden>
          <path d={logo.path} fill={logo.hex} />
        </svg>
      </span>
    );
  }
  return (
    <span
      aria-hidden
      title={def.name}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.3),
        background: def.color,
        color: '#fff',
        fontSize: Math.round(size * 0.42),
        fontWeight: 800,
        letterSpacing: '-0.02em',
        lineHeight: 1,
        flex: 'none',
        boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.18)',
      }}
    >
      {def.monogram}
    </span>
  );
}
