import type { Office } from '../protocol/v1.js';

/**
 * Everything the 3D world is actually built from, as one comparable
 * string. A new picture of the company arrives with every change (a
 * theme colour drag, a finished task…); rebuilding the whole Three.js
 * world — every pod, label sprite and canvas texture — for a change
 * the office cannot show is the office's biggest recurring cost. When
 * this signature is unchanged, the existing world is already correct
 * and the rebuild is skipped.
 */
export function officeWorldSignature(
  office: Office,
  floor: number | 'all',
  selectedId: string | null,
  locale: 'en' | 'zh-TW' = 'en',
): string {
  return JSON.stringify([
    floor,
    selectedId,
    locale,
    office.company.name,
    office.look,
    office.departments.map((d) => [d.id, d.name, d.floor, d.color, d.description, d.confidential]),
    office.employees.map((e) => [
      e.id,
      e.name,
      e.title,
      e.departmentId,
      e.managerId,
      e.lead,
      e.status,
      e.color,
      e.brain,
      // Nameplates + desk monitors show the current work (its title is
      // masked for confidential work in the renderer).
      e.work && [
        e.work.title,
        e.work.state,
        e.work.confidential,
        e.work.brain,
        e.work.round,
        e.work.maxRounds,
      ],
      // Floor signs carry the pending-approval count.
      e.waitingForOwner,
    ]),
  ]);
}
