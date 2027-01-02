/**
 * Decides which CANVAS tray a print will pull from, before it starts.
 *
 * Without a `slot_map` the printer picks a tray by itself, usually the last one used, and
 * can feed the wrong material at the wrong temperature. So with filament in a CANVAS, a start
 * has to end up on a named slot that holds the right material: the one the caller asked for,
 * or the only one loaded with what the file was sliced for. With no usable slot there is
 * nothing to choose, and a start that names none goes ahead.
 */

import type { CanvasInfo, CanvasTray } from '../types.js';

export interface SlotMapEntry {
  t: number;
  canvas_id: number;
  tray_id: number;
}

export interface PreflightRequest {
  /** 1-based slot number, as printed on the CANVAS. Shorthand for a single-filament file. */
  slot?: number;
  slotMap?: SlotMapEntry[];
  /** Material every mapped slot must hold. Overrides what the file says. */
  expectMaterial?: string;
  /** Material per tool index the file was sliced for, from `fileMaterials`. */
  fileMaterials?: Map<number, string>;
  /** The caller accepts whatever tray the printer picks, and any material. */
  skipCheck?: boolean;
}

export type PreflightResult =
  { ok: true; slotMap?: SlotMapEntry[]; summary: string } | { ok: false; error: string };

/**
 * Read the per-tool materials from a file detail reply (method 1046, `color_map`). A tool
 * without a readable material is kept with an empty one, because the file still uses it.
 */
export function fileMaterials(detail: Record<string, unknown>): Map<number, string> {
  const found = new Map<number, string>();
  if (!Array.isArray(detail.color_map)) return found;
  for (const entry of detail.color_map as ({ t?: unknown; name?: unknown } | null)[]) {
    if (typeof entry?.t === 'number') {
      found.set(entry.t, typeof entry.name === 'string' ? entry.name.trim() : '');
    }
  }
  return found;
}

/**
 * The loaded slots on connected units. A printer without a CANVAS can still report a
 * `canvas_list`, with its unit disconnected or every slot empty (GitHub #135), so this and
 * not the list's length says whether there is a slot to choose. The print dialog has the
 * same rule in `needsTrayMapping` (src/ui/tray-mapping.ts).
 */
export function usableSlots(canvas: CanvasInfo | null): { canvas_id: number; tray: CanvasTray }[] {
  return (canvas?.canvas_list ?? [])
    .filter((u) => u.connected)
    .flatMap((u) =>
      u.tray_list.filter((t) => t.status !== 0).map((t) => ({ canvas_id: u.canvas_id, tray: t })),
    );
}

const normalise = (material: string | undefined) => material?.trim().toUpperCase() || undefined;

/** Names that run straight on from the slot type Elegoo gives them (src/ui/filament-editor.ts). */
const TYPE_OF: Record<string, string> = { PAHT: 'PA', PCTG: 'PC' };

/** Whether a slot's name and type can be one material: `PA6-CF` is PA, but `PPS` is not PP. */
function agrees(name: string, type: string): boolean {
  if (name.startsWith(type) && !/^[A-Z]/.test(name.slice(type.length))) return true;
  const words = name.split(/[\s+_-]+/);
  return words.some((w) => TYPE_OF[w] === type || w.replace(/\d.*$/, '') === type);
}

/**
 * Whether a slot holds `material`. A slot has a family in `filament_type` (`PETG`) and the
 * product in `filament_name` (`PETG-CF`, `RAPID PETG`), and a slicer may write either.
 * `family` means the types agree but the name is another material or a fibre-filled one, and
 * `conflict` that the name agrees but the type is another material: good enough for a slot
 * the caller chose, not for choosing one.
 */
function holds(tray: CanvasTray, material: string): 'yes' | 'family' | 'conflict' | 'no' {
  const name = normalise(tray.filament_name);
  const type = normalise(tray.filament_type);
  if (name === material) return !type || agrees(name, type) ? 'yes' : 'conflict';
  if (type !== material) return 'no';
  if (!name) return 'yes';
  const words = name.split(/[\s+_-]+/);
  const filled = words.some((w) => /[CG]F\d*$|CARBON|GLASS|FIB(ER|RE)/.test(w));
  return words.includes(material) && !filled ? 'yes' : 'family';
}

const label = ({ filament_name: name, filament_type: type }: CanvasTray): string =>
  name && type && name !== type ? `${name} (type ${type})` : name || type || 'no material';

const describeTray = (tray: CanvasTray): string =>
  tray.status === 0 ? 'empty' : [label(tray), tray.filament_color].filter(Boolean).join(' ');

export function describeSlots(canvas: CanvasInfo): string {
  return canvas.canvas_list
    .filter((u) => u.connected)
    .flatMap((u) =>
      u.tray_list.map(
        (t) =>
          `${canvas.canvas_list.length > 1 ? `CANVAS ${u.canvas_id + 1} ` : ''}slot ${t.tray_id + 1}: ${describeTray(t)}`,
      ),
    )
    .join('; ');
}

export function preflightStart(canvas: CanvasInfo | null, req: PreflightRequest): PreflightResult {
  const units = canvas?.canvas_list.filter((u) => u.connected) ?? [];
  const usable = usableSlots(canvas);
  const named = req.slot !== undefined || !!req.slotMap?.length;
  if (usable.length === 0 && !named && !req.expectMaterial) {
    // With skipCheck the slots may have failed to read, so this cannot say there are none.
    if (!canvas && req.skipCheck) {
      return { ok: true, summary: 'no CANVAS slot could be read, the printer chooses' };
    }
    const why = units.length
      ? 'every slot is empty'
      : canvas?.canvas_list.length
        ? 'the CANVAS is not connected'
        : 'none reported';
    return {
      ok: true,
      summary: `no CANVAS slot was usable (${why}), the printer uses what is loaded`,
    };
  }
  if (canvas?.canvas_list.length && units.length === 0) {
    return {
      ok: false,
      error:
        'The CANVAS is not connected, so a slot or material cannot be checked. If there is one, check its cable. Otherwise name neither, to print from the external spool.',
    };
  }
  if (!canvas || units.length === 0) {
    if (req.slot !== undefined || req.expectMaterial) {
      return {
        ok: false,
        error: 'No CANVAS slots were reported, so a slot or material cannot be checked.',
      };
    }
    return {
      ok: true,
      slotMap: req.slotMap,
      summary: 'slot map not checked, no CANVAS reported',
    };
  }
  if (req.skipCheck && req.expectMaterial) {
    return { ok: false, error: 'Pass either expect_material or skip_slot_check, not both.' };
  }
  const loaded = `Slots now: ${describeSlots(canvas)}.`;
  if (req.slot !== undefined && req.slotMap?.length) {
    return { ok: false, error: 'Pass either slot or config.slot_map, not both.' };
  }
  if (req.slot !== undefined && units.length > 1) {
    return {
      ok: false,
      error: `Several CANVAS units are connected: use config.slot_map. ${loaded}`,
    };
  }
  const wanted = (t: number) =>
    req.skipCheck ? undefined : normalise(req.expectMaterial ?? req.fileMaterials?.get(t));
  // A single-filament file still names its tool, and it is not always T0.
  const [firstTool = 0] = req.fileMaterials?.size === 1 ? req.fileMaterials.keys() : [];
  let slotMap =
    req.slot !== undefined
      ? [{ t: firstTool, canvas_id: units[0].canvas_id, tray_id: req.slot - 1 }]
      : req.slotMap;
  if (!slotMap?.length) {
    if (usable.length === 0) {
      return {
        ok: false,
        error:
          'Every CANVAS slot is empty, so expect_material cannot be checked. Leave it out to print from filament loaded without the CANVAS.',
      };
    }
    if (req.skipCheck) {
      return { ok: true, summary: 'no slot given, the printer chooses' };
    }
    const material = wanted(firstTool);
    if (!material || (req.fileMaterials?.size ?? 0) > 1) {
      return { ok: false, error: `Say which slot to print from (slot: 1-4). ${loaded}` };
    }
    const matches = usable
      .filter(({ tray }) => holds(tray, material) === 'yes')
      .map(({ canvas_id, tray }) => ({ t: firstTool, canvas_id, tray_id: tray.tray_id }));
    if (matches.length !== 1) {
      const count = matches.length === 0 ? 'No slot holds' : `${matches.length} slots hold`;
      return { ok: false, error: `${count} ${material}. Say which slot to print from. ${loaded}` };
    }
    slotMap = matches;
  }
  // A tool left out of the map is one the printer places by itself.
  const mapped = new Set(slotMap.map((entry) => entry.t));
  const missing = [...(req.fileMaterials?.keys() ?? [])].filter((t) => !mapped.has(t));
  if (missing.length && !req.skipCheck) {
    return {
      ok: false,
      error: `The file also uses ${missing.map((t) => `T${t}`).join(', ')}: map every tool in config.slot_map. ${loaded}`,
    };
  }
  const parts: string[] = [];
  for (const entry of slotMap) {
    const tray = units
      .find((u) => u.canvas_id === entry.canvas_id)
      ?.tray_list.find((t) => t.tray_id === entry.tray_id);
    const name = `slot ${entry.tray_id + 1}`;
    if (!tray) return { ok: false, error: `There is no ${name}. ${loaded}` };
    if (tray.status === 0) return { ok: false, error: `${name} is empty. ${loaded}` };
    const want = wanted(entry.t);
    const match = want ? holds(tray, want) : 'unchecked';
    // A material the caller spelled out has to be that one, not only its family.
    if (match === 'no' || (match === 'family' && req.expectMaterial)) {
      return {
        ok: false,
        error: `${name} is set to ${label(tray)}, not ${want}. ${loaded}`,
      };
    }
    const note = {
      yes: '',
      family: `, the file says ${want}`,
      conflict: ', its name and type disagree',
      unchecked: ', material not checked',
    };
    parts.push(`T${entry.t} from ${name} (${describeTray(tray)}${note[match]})`);
  }
  return { ok: true, slotMap, summary: parts.join(', ') };
}
