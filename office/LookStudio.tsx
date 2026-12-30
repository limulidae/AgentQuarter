import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_THEME,
  THEME_PRESETS,
  validateTheme,
  type BuildingShape,
  type OfficeTheme,
  type SavedThemePreset,
} from '../protocol/look';
import type { OfficeClient } from '../protocol/client';
import { Icon } from '../ui/Icon';
import type { Locale } from '../ui/i18n';
import { useT } from '../ui/locale';

/* ------------------------------------------------------------------ */
/* Theme / scenery studio                                              */
/* ------------------------------------------------------------------ */

function Swatches({
  value,
  options,
  onPick,
}: {
  value: string;
  options: string[];
  /** continuous=true while dragging the colour picker (debounced save). */
  onPick: (color: string, continuous?: boolean) => void;
}) {
  return (
    <span className="swatches">
      {options.map((color) => (
        <button
          key={color}
          type="button"
          className={value.toLowerCase() === color.toLowerCase() ? 'swatch active' : 'swatch'}
          style={{ background: color }}
          title={color}
          aria-label={color}
          onClick={() => onPick(color)}
        />
      ))}
      <input
        type="color"
        className="swatch-input"
        value={value}
        title="Custom color"
        onChange={(event) => onPick(event.target.value, true)}
      />
    </span>
  );
}

type SaveLook = (next: OfficeTheme) => Promise<unknown>;

function useLookSaver(saveLook: SaveLook, onError: (message: string) => void) {
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSave = useRef<OfficeTheme | null>(null);
  // Serialize saves (#33): a swatch click during a drag flush must not
  // race a second PATCH that could land out of order.
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const flushSave = useCallback(async () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const next = pendingSave.current;
    pendingSave.current = null;
    if (!next) return;
    saveChain.current = saveChain.current.then(async () => {
      try {
        await saveLook(next);
      } catch (error) {
        onError((error as Error).message);
      }
    });
    await saveChain.current;
  }, [onError, saveLook]);
  useEffect(
    () => () => {
      void flushSave();
    },
    [flushSave],
  );
  const queueSave = useCallback(
    (next: OfficeTheme, continuous: boolean) => {
      pendingSave.current = next;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      if (continuous) {
        saveTimer.current = setTimeout(() => void flushSave(), 600);
      } else {
        void flushSave();
      }
    },
    [flushSave],
  );
  const pendingTheme = useCallback(() => pendingSave.current, []);
  return { queueSave, pendingTheme, flushSave };
}

export function LookStudio({
  look: serverTheme,
  client,
  locale,
  onClose,
  onError,
  onNotice,
}: {
  look: OfficeTheme;
  client: OfficeClient;
  locale: Locale;
  onClose: () => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
}) {
  const t = useT();
  // Esc closes like every other drawer/picker (round 14 screenshot
  // pass: it stayed open over the page, including on phones).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const saveLook = useCallback((next: OfficeTheme) => client.request('look.set', next), [client]);
  // Saved designs are only needed here, so they are asked for here.
  const [designs, setDesigns] = useState<SavedThemePreset[]>([]);
  useEffect(() => {
    let live = true;
    client
      .request('look.designs', {})
      .then((answer) => live && setDesigns(answer.designs))
      .catch((error: Error) => onError(error.message));
    return () => {
      live = false;
    };
  }, [client, onError]);
  // Local preview while dragging a colour (#33): the picker fires
  // continuously, so preview locally and save once after a short pause
  // instead of rewriting state + audit + broadcast on every drag step.
  const [theme, setTheme] = useState<OfficeTheme>(serverTheme);
  const [pasteText, setPasteText] = useState('');
  const [designName, setDesignName] = useState('');
  const [signText, setSignText] = useState(serverTheme.roofSignText);
  const { queueSave, pendingTheme, flushSave } = useLookSaver(saveLook, onError);
  const save = useCallback(
    async (next: OfficeTheme) => {
      setTheme(next);
      queueSave(next, false);
    },
    [queueSave],
  );
  const patch = useCallback(
    (partial: Partial<OfficeTheme>, continuous = false) => {
      const next = { ...(pendingTheme() ?? theme), ...partial, presetId: 'custom' as const };
      setTheme(next);
      queueSave(next, continuous);
    },
    [pendingTheme, queueSave, theme],
  );
  const shapePatch = useCallback(
    (partial: Partial<BuildingShape>, continuous = false) => {
      const current = pendingTheme() ?? theme;
      patch({ shape: { ...current.shape, ...partial } }, continuous);
    },
    [patch, pendingTheme, theme],
  );
  const sliderRow = (
    label: string,
    value: number,
    min: number,
    max: number,
    step: number,
    apply: (next: number) => void,
  ) => (
    <div className="theme-row">
      <span>{label}</span>
      <span className="theme-slider">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-label={label}
          onChange={(event) => apply(Number(event.target.value))}
        />
        <strong>{step < 1 ? value.toFixed(2).replace(/0$/, '') : value}</strong>
      </span>
    </div>
  );
  const colorRow = (
    label: string,
    value: string,
    options: string[],
    apply: (color: string, continuous?: boolean) => void,
  ) => (
    <div className="theme-row">
      <span>{label}</span>
      <Swatches value={value} options={options} onPick={apply} />
    </div>
  );
  const segment = <T extends string>(
    label: string,
    value: T,
    options: { value: T; label: string }[],
    apply: (next: T) => void,
  ) => (
    <div className="theme-row">
      <span>{label}</span>
      <span className="segmented">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className={value === option.value ? 'segment active' : 'segment'}
            onClick={() => apply(option.value)}
          >
            {option.label}
          </button>
        ))}
      </span>
    </div>
  );
  return createPortal(
    <aside className="drawer theme-studio" aria-label={t.themeTitle}>
      <div className="drawer-head">
        <div>
          <h3>
            <Icon name="palette" /> {t.themeTitle}
          </h3>
          <p className="muted">{t.themeHint}</p>
        </div>
        <button
          type="button"
          className="ghost"
          onClick={() => {
            void flushSave();
            onClose();
          }}
        >
          ✕
        </button>
      </div>
      <h4>{t.themePresets}</h4>
      <div className="preset-grid">
        {THEME_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={theme.presetId === preset.id ? 'preset-card active' : 'preset-card'}
            onClick={() =>
              void save({ ...preset.theme, roofSignText: theme.roofSignText, shape: theme.shape })
            }
          >
            <span className="preset-swatches">
              {[
                preset.theme.frameColor,
                preset.theme.floorColor,
                preset.theme.glassTint,
                preset.theme.groundColor,
              ].map((color) => (
                <i key={color} style={{ background: color }} />
              ))}
            </span>
            <strong>{locale === 'zh-TW' ? preset.nameZh : preset.nameEn}</strong>
          </button>
        ))}
      </div>
      <h4>{t.themeShape}</h4>
      <p className="muted">{t.themeShapeHint}</p>
      {segment(
        t.shapeBase,
        theme.shape.base,
        [
          { value: 'plinth', label: t.basePlinth },
          { value: 'planet', label: t.basePlanet },
          { value: 'island', label: t.baseIsland },
          { value: 'hull', label: t.baseHull },
          { value: 'platform', label: t.basePlatform },
        ],
        (base) => shapePatch({ base }),
      )}
      {segment(
        t.shapeRoof,
        theme.shape.roof,
        [
          { value: 'pergola', label: t.roofPergola },
          { value: 'dome', label: t.roofDome },
          { value: 'castle', label: t.roofCastle },
          { value: 'spire', label: t.roofSpire },
          { value: 'sail', label: t.roofSail },
          { value: 'antenna', label: t.roofAntenna },
          { value: 'none', label: t.roofNone },
        ],
        (roof) => shapePatch({ roof }),
      )}
      {segment(
        t.shapePillars,
        theme.shape.pillars,
        [
          { value: 'wood', label: t.pillarsWood },
          { value: 'stone', label: t.pillarsStone },
          { value: 'metal', label: t.pillarsMetal },
          { value: 'none', label: t.pillarsNone },
        ],
        (pillars) => shapePatch({ pillars }),
      )}
      {sliderRow(t.shapeTowers, theme.shape.towers, 0, 4, 1, (towers) => shapePatch({ towers }))}
      {theme.shape.towers > 0 &&
        sliderRow(t.shapeTowerHeight, theme.shape.towerHeight, 0.6, 1.8, 0.05, (towerHeight) =>
          shapePatch({ towerHeight }, true),
        )}
      {sliderRow(t.shapeSpires, theme.shape.spires, 0, 6, 1, (spires) => shapePatch({ spires }))}
      <div className="theme-row">
        <span>{t.shapeRing}</span>
        <span className="segmented">
          <button
            type="button"
            className={theme.shape.ring ? 'segment active' : 'segment'}
            onClick={() => shapePatch({ ring: true })}
          >
            {t.ringOn}
          </button>
          <button
            type="button"
            className={!theme.shape.ring ? 'segment active' : 'segment'}
            onClick={() => shapePatch({ ring: false })}
          >
            {t.ringOff}
          </button>
        </span>
      </div>
      {theme.shape.ring &&
        sliderRow(t.shapeRingTilt, theme.shape.ringTilt, -40, 40, 1, (ringTilt) =>
          shapePatch({ ringTilt }, true),
        )}
      {colorRow(
        t.shapeBaseColor,
        theme.shape.baseColor,
        ['#2e6f9e', '#b9cfa4', '#7d6a55', '#6b4a2f', '#5a6472', '#c96f2e', '#e8a0b4'],
        (baseColor, continuous) => shapePatch({ baseColor }, continuous),
      )}
      {colorRow(
        t.shapeRoofColor,
        theme.shape.roofColor,
        ['#a8d8ea', '#9a958c', '#f2ead8', '#c8d2dc', '#a8763e', '#7c5cff', '#b5654d'],
        (roofColor, continuous) => shapePatch({ roofColor }, continuous),
      )}
      {theme.shape.ring &&
        colorRow(
          t.shapeRingColor,
          theme.shape.ringColor,
          ['#e8d9b0', '#ffd9ec', '#b8e6ff', '#c9b8ff', '#ffe5b4'],
          (ringColor, continuous) => shapePatch({ ringColor }, continuous),
        )}
      <h4>{t.themeMyDesigns}</h4>
      {designs.length === 0 && <p className="muted">{t.themeNoDesigns}</p>}
      <div className="preset-grid">
        {designs.map((preset) => (
          <span key={preset.id} className="preset-card saved-design">
            <button
              type="button"
              className="saved-design-apply"
              onClick={() => void save({ ...preset.theme })}
            >
              <span className="preset-swatches">
                {[
                  preset.theme.shape.baseColor,
                  preset.theme.shape.roofColor,
                  preset.theme.frameColor,
                  preset.theme.groundColor,
                ].map((color, i) => (
                  <i key={i} style={{ background: color }} />
                ))}
              </span>
              <strong>{preset.name}</strong>
            </button>
            <button
              type="button"
              className="ghost saved-design-delete"
              aria-label={`${t.themeDesignDeleted(preset.name)}`}
              onClick={() => {
                // #92: one press must not lose a saved design.
                if (!window.confirm(t.themeDesignDeleteConfirm(preset.name))) return;
                void client
                  .request('look.deleteDesign', { id: preset.id })
                  .then((answer) => {
                    setDesigns(answer.designs);
                    onNotice(t.themeDesignDeleted(preset.name));
                  })
                  .catch((error: Error) => onError(error.message));
              }}
            >
              ✕
            </button>
          </span>
        ))}
      </div>
      <div className="theme-row">
        <input
          value={designName}
          maxLength={60}
          placeholder={t.themeDesignName}
          aria-label={t.themeDesignName}
          onChange={(event) => setDesignName(event.target.value)}
        />
        <button
          type="button"
          className="ghost"
          disabled={!designName.trim()}
          onClick={() => {
            const name = designName.trim();
            const existing = designs.find((preset) => preset.name.toLowerCase() === name.toLowerCase());
            if (existing && !window.confirm(t.themeDesignReplaceConfirm(existing.name))) return;
            void flushSave()
              // #92: the server refuses a same-name replace without this
              // explicit confirm, which is only sent after the dialog above.
              .then(() => client.request('look.saveDesign', existing ? { name, replace: true } : { name }))
              .then((answer) => {
                setDesigns(answer.designs);
                setDesignName('');
                onNotice(t.themeDesignSaved(name));
              })
              .catch((error: Error) => onError(error.message));
          }}
        >
          {t.themeSaveDesign}
        </button>
      </div>
      <h4>{t.themeCustom}</h4>
      {segment(
        t.themeLighting,
        theme.lighting,
        [
          { value: 'day', label: t.lightDay },
          { value: 'sunset', label: t.lightSunset },
          { value: 'night', label: t.lightNight },
        ],
        (lighting) => patch({ lighting }),
      )}
      {colorRow(
        t.themeFrame,
        theme.frameColor,
        ['#31572c', '#2f3742', '#8a6f4d', '#e8e2d4', '#7c5cff', '#b5654d', '#1f6f8b'],
        (frameColor, continuous) => patch({ frameColor }, continuous),
      )}
      {segment(
        t.themeFloor,
        theme.floorMaterial,
        [
          { value: 'wood', label: t.floorWood },
          { value: 'concrete', label: t.floorConcrete },
          { value: 'carpet', label: t.floorCarpet },
        ],
        (floorMaterial) => patch({ floorMaterial }),
      )}
      {colorRow(
        '↳',
        theme.floorColor,
        ['#cfa878', '#a87f52', '#e8e2d4', '#9aa0a6', '#5b7a6b', '#3a4470', '#e8b4c8'],
        (floorColor, continuous) => patch({ floorColor, floorOverrides: {} }, continuous),
      )}
      {colorRow(
        t.themeGlass,
        theme.glassTint,
        ['#c4dde8', '#ffd9ec', '#b8e6ff', '#2a3560', '#d8f3dc', '#ffe5b4'],
        (glassTint, continuous) => patch({ glassTint }, continuous),
      )}
      {colorRow(
        t.themeGround,
        theme.groundColor,
        ['#b9cfa4', '#e8e6df', '#2a3560', '#f3d9e2', '#a8d8ea', '#8a8d8f'],
        (groundColor, continuous) => patch({ groundColor }, continuous),
      )}
      {colorRow(
        t.themeTrees,
        theme.treeColor,
        ['#4f772d', '#e88ca0', '#2e8b7a', '#7fb069', '#b5654d', '#5a8a3f'],
        (treeColor, continuous) => patch({ treeColor }, continuous),
      )}
      {segment(
        t.themeFurniture,
        theme.furniture,
        [
          { value: 'cozy', label: t.furnCozy },
          { value: 'modern', label: t.furnModern },
          { value: 'minimal', label: t.furnMinimal },
        ],
        (furniture) => patch({ furniture }),
      )}
      <div className="theme-row">
        <span>{t.themePlants}</span>
        <span className="segmented">
          {([0, 1, 2] as const).map((density) => (
            <button
              key={density}
              type="button"
              className={theme.plantDensity === density ? 'segment active' : 'segment'}
              onClick={() => patch({ plantDensity: density })}
            >
              {density === 0 ? t.plantsNone : density === 1 ? t.plantsNormal : t.plantsLush}
            </button>
          ))}
        </span>
      </div>
      <div className="theme-row">
        <span>{t.themePalette}</span>
        <span className="segmented">
          <button
            type="button"
            className={theme.accentPalette.length === 0 ? 'segment active' : 'segment'}
            onClick={() => patch({ accentPalette: [] })}
          >
            {t.paletteKeep}
          </button>
          {PALETTE_CHOICES.map((choice) => (
            <button
              key={choice.name}
              type="button"
              className={
                JSON.stringify(theme.accentPalette) === JSON.stringify(choice.colors)
                  ? 'segment palette-seg active'
                  : 'segment palette-seg'
              }
              title={choice.name}
              onClick={() => patch({ accentPalette: choice.colors })}
            >
              {choice.colors.slice(0, 4).map((color) => (
                <i key={color} style={{ background: color }} />
              ))}
            </button>
          ))}
        </span>
      </div>
      <h4>{t.themeRoofSign}</h4>
      <div className="theme-row">
        <span>{t.themeRoofText}</span>
        <input
          value={signText}
          maxLength={40}
          onChange={(event) => setSignText(event.target.value)}
          onBlur={() => signText !== theme.roofSignText && patch({ roofSignText: signText })}
        />
      </div>
      {colorRow(
        '↳',
        theme.roofSignColor,
        ['#31572c', '#2f3742', '#7c5cff', '#e88ca0', '#1f6f8b', '#b5654d'],
        (roofSignColor, continuous) => patch({ roofSignColor }, continuous),
      )}
      <div className="drawer-actions wrap">
        <button
          type="button"
          className="ghost"
          onClick={() => {
            if (window.confirm(t.themeResetConfirm)) void save({ ...DEFAULT_THEME });
          }}
        >
          {t.themeReset}
        </button>
        <button
          type="button"
          className="ghost"
          onClick={() => {
            // Round 35: clipboard is undefined on non-secure contexts
            // (plain-http tunnel) and writeText can reject — never
            // claim "copied" for a copy that did not happen.
            const write = navigator.clipboard?.writeText(JSON.stringify(theme, null, 2));
            if (!write) {
              onNotice(t.themeCopyFailed);
              return;
            }
            void write.then(
              () => onNotice(t.themeCopied),
              () => onNotice(t.themeCopyFailed),
            );
          }}
        >
          {t.themeExport}
        </button>
      </div>
      <label>
        {t.themeImport}
        <textarea rows={3} value={pasteText} onChange={(event) => setPasteText(event.target.value)} />
      </label>
      <button
        type="button"
        className="ghost"
        disabled={!pasteText.trim()}
        onClick={() => {
          try {
            const parsed: unknown = JSON.parse(pasteText);
            const valid = validateTheme(parsed);
            if ('error' in valid) throw new Error(valid.error);
            void save(valid.theme);
            onNotice(t.themeApplied);
          } catch (error) {
            onError((error as Error).message);
          }
        }}
      >
        {t.themeImportApply}
      </button>
    </aside>,
    document.body,
  );
}

const PALETTE_CHOICES = [
  { name: 'Pastel', colors: ['#e8b4c8', '#a8d8ea', '#b8e6b8', '#ffe5b4', '#d5c6e8', '#ffc8a8'] },
  { name: 'Neon', colors: ['#7c5cff', '#00d4ff', '#ff5ca8', '#5cff8a', '#ffd166', '#ff7a59'] },
  { name: 'Earth', colors: ['#b5654d', '#8a6f4d', '#5b7a6b', '#c9a86a', '#7d8f74', '#a26769'] },
];
