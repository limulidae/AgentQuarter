import { MAX_SAVED_PRESETS, themeFromState, validateTheme } from '../../protocol/look.js';
import type { OfficeTheme, SavedThemePreset } from '../../protocol/look.js';
import { newId } from '../dispatch.js';
import type { Store } from '../store.js';

/**
 * The company's look: colors, light and building. One place for the
 * /api/theme routes and the office protocol, so both check the same.
 */

type Refused = { error: string; status: 400 | 404 | 409 };

/** Merges into the current look; unknown and empty changes are refused. */
export function changeLook(store: Store, patch: unknown): { theme: OfficeTheme } | Refused {
  const result = validateTheme(patch ?? {}, { base: store.state.theme, strict: true });
  if ('error' in result) return { error: result.error, status: 400 };
  store.state.theme = result.theme;
  store.audit('theme.updated', `Office scenery changed (${result.theme.presetId})`);
  store.save();
  return { theme: result.theme };
}

/**
 * Keeps the current look by name. Replacing a saved design must be
 * explicit for every caller (#92); without it nothing changes.
 */
export function saveDesign(
  store: Store,
  rawName: string,
  replace: boolean,
): { design: SavedThemePreset } | Refused {
  const name = rawName.trim();
  const designs = store.state.themePresets ?? [];
  const existing = designs.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (existing && !replace) {
    return {
      error:
        `A saved design named "${existing.name}" already exists. ` +
        'Saving would replace it — confirm the replacement, or save under a different name. ' +
        'Nothing was changed.',
      status: 409,
    };
  }
  if (!existing && designs.length >= MAX_SAVED_PRESETS) {
    return {
      error: `You already have ${MAX_SAVED_PRESETS} saved designs. Delete one before saving another.`,
      status: 400,
    };
  }
  const design = {
    id: existing?.id ?? newId('design'),
    name,
    theme: themeFromState(store.state.theme),
  };
  store.state.themePresets = existing
    ? designs.map((p) => (p.id === existing.id ? design : p))
    : [...designs, design];
  store.audit('theme.preset_saved', `Office design saved as "${name}"`);
  store.save();
  return { design };
}

export function deleteDesign(store: Store, id: string): { ok: true } | Refused {
  const designs = store.state.themePresets ?? [];
  const target = designs.find((p) => p.id === id);
  if (!target) return { error: 'That saved design does not exist.', status: 404 };
  store.state.themePresets = designs.filter((p) => p.id !== id);
  store.audit('theme.preset_deleted', `Saved office design "${target.name}" deleted`);
  store.save();
  return { ok: true };
}
