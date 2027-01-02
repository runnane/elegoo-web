import { describe, expect, it } from 'vitest';
import type { CanvasInfo } from '../../types.js';
import { fileMaterials, preflightStart, usableSlots } from '../start-preflight.js';

const tray = (tray_id: number, status: number, type: string, color: string) => ({
  tray_id,
  status,
  brand: 'Generic',
  filament_type: type,
  filament_name: type,
  filament_color: color,
  min_nozzle_temp: 190,
  max_nozzle_temp: 280,
});
/** The two shapes a CC2 without a usable CANVAS slot reports (GitHub #135). */
const noUsableSlot: [string, () => CanvasInfo, RegExp][] = [
  [
    'a disconnected CANVAS',
    () => {
      const c = canvas();
      c.canvas_list[0].connected = 0;
      return c;
    },
    /not connected/,
  ],
  [
    'every slot empty',
    () => {
      const c = canvas();
      for (const t of c.canvas_list[0].tray_list) t.status = 0;
      return c;
    },
    /every slot is empty/,
  ],
];
const canvas = (over: Partial<CanvasInfo> = {}): CanvasInfo => ({
  active_canvas_id: 0,
  active_tray_id: 2,
  auto_refill: true,
  canvas_list: [
    {
      canvas_id: 0,
      connected: 1,
      tray_list: [
        tray(0, 1, 'PLA', '#7C4C00'),
        tray(1, 0, 'PLA', '#898989'),
        tray(2, 2, 'ABS', '#FFFFFF'),
        tray(3, 1, 'PLA', '#F95D77'),
      ],
    },
  ],
  ...over,
});

describe('preflightStart', () => {
  it('turns a 1-based slot into the slot map and says what it will feed', () => {
    const r = preflightStart(canvas(), { slot: 3, expectMaterial: 'abs' });
    expect(r).toEqual({
      ok: true,
      slotMap: [{ t: 0, canvas_id: 0, tray_id: 2 }],
      summary: 'T0 from slot 3 (ABS #FFFFFF)',
    });
  });

  it.each([
    ['no slot named', {}, /Say which slot/],
    ['an empty slot', { slot: 2 }, /slot 2 is empty/],
    ['the wrong material', { slot: 4, expectMaterial: 'ABS' }, /slot 4 is set to PLA, not ABS/],
    ['a material two slots hold', { expectMaterial: 'PLA' }, /2 slots hold/],
    [
      'a material check that is also skipped',
      { expectMaterial: 'PLA', skipCheck: true },
      /not both/,
    ],
    ['a tray that is not there', { slotMap: [{ t: 0, canvas_id: 1, tray_id: 0 }] }, /There is no/],
    ['both forms', { slot: 1, slotMap: [{ t: 0, canvas_id: 0, tray_id: 0 }] }, /not both/],
  ])('refuses %s', (_name, req, error) => {
    const r = preflightStart(canvas(), req);
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(error) });
  });

  describe('with the material the file was sliced for', () => {
    const file = (...names: string[]) =>
      fileMaterials({ color_map: names.map((name, t) => ({ t, name, color: '#000000' })) });

    it('uses the only slot that holds it', () => {
      expect(preflightStart(canvas(), { fileMaterials: file('ABS') })).toMatchObject({
        ok: true,
        slotMap: [{ t: 0, canvas_id: 0, tray_id: 2 }],
      });
    });

    it.each([
      ['two slots hold it', { fileMaterials: file('PLA') }, /2 slots hold PLA/],
      ['no slot holds it', { fileMaterials: file('PETG') }, /No slot holds PETG/],
      ['the named slot holds another', { slot: 1, fileMaterials: file('ABS') }, /PLA, not ABS/],
      ['the file has several filaments', { fileMaterials: file('ABS', 'PLA') }, /Say which slot/],
    ])('refuses when %s', (_name, req, error) => {
      const r = preflightStart(canvas(), req);
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(error) });
    });

    it('matches a fibre-filled file by slot name, which the slot type leaves out', () => {
      const loaded = canvas();
      Object.assign(loaded.canvas_list[0].tray_list[0], {
        filament_type: 'PETG',
        filament_name: 'PETG-CF',
      });
      Object.assign(loaded.canvas_list[0].tray_list[3], {
        filament_type: 'PETG',
        filament_name: 'PETG',
      });
      const file = { fileMaterials: new Map([[0, 'PETG-CF']]) };
      expect(preflightStart(loaded, file)).toMatchObject({
        ok: true,
        slotMap: [{ t: 0, canvas_id: 0, tray_id: 0 }],
      });
      expect(preflightStart(loaded, { ...file, slot: 4 })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/slot 4 is set to PETG, not PETG-CF/),
      });
    });

    // [file, slot type, slot name, picked when no slot is named, accepted when it is]
    it.each([
      ['PLA', 'PLA', 'PLA Basic', true, true],
      ['PLA', 'PLA', 'RAPID PLA+', true, true],
      ['PLA', 'PLA', '', true, true],
      ['TPU', 'TPU', 'TPU 95A', true, true],
      ['PETG', 'PETG', 'PETG-CF', false, true],
      ['PETG', 'PETG', 'PETG Carbon Fiber', false, true],
      ['PETG', 'PETG', 'Glass-Fibre PETG', false, true],
      ['PETG', 'PETG', 'PETG CarbonFiber', false, true],
      ['PETG', 'PETG', 'PETG-rCF08', false, true],
      ['PC', 'PC', 'PC/ABS', false, true],
      ['PETG', 'PETG', 'Overture Black', false, true],
      ['PA', 'PA', 'PA6-CF', false, true],
      ['PC', 'PC', 'PCTG', false, true],
      ['PETG-CF', 'PETG', 'PETG-GF', false, false],
      ['PETG', 'PLA', 'PLA', false, false],
      ['PA6-CF', 'PA', 'PA6-CF', true, true],
      ['PCTG', 'PC', 'PCTG', true, true],
      ['ABS', '', 'ABS', true, true],
      ['PAHT-CF', 'PA', 'PAHT-CF', true, true],
      ['PA12', 'PA', 'PA12', true, true],
      ['RAPID TPU 95A', 'TPU', 'RAPID TPU 95A', true, true],
      ['RAPID PLA+', 'PLA', 'RAPID PLA+', true, true],
      ['PETG-CF', 'PETG-CF', 'PETG-CF', true, true],
    ])('a %s file with a slot of type %s named "%s"', (name, type, slotName, picked, accepted) => {
      const loaded = canvas();
      loaded.canvas_list[0].tray_list = [
        { ...tray(0, 1, type, '#000000'), filament_name: slotName },
      ];
      const fileMaterials = file(name);
      expect(preflightStart(loaded, { fileMaterials }).ok).toBe(picked);
      expect(preflightStart(loaded, { slot: 1, fileMaterials }).ok).toBe(accepted);
      // Spelled out by the caller, it has to be that material.
      expect(preflightStart(loaded, { slot: 1, expectMaterial: name }).ok).toBe(picked);
    });

    it('prefers the plain slot over a fibre-filled one, and says when it is given the other', () => {
      const loaded = canvas();
      loaded.canvas_list[0].tray_list = [
        { ...tray(0, 1, 'PETG', '#111111'), filament_name: 'PETG-CF' },
        tray(1, 1, 'PETG', '#222222'),
      ];
      const fileMaterials = file('PETG');
      expect(preflightStart(loaded, { fileMaterials })).toMatchObject({
        slotMap: [{ t: 0, canvas_id: 0, tray_id: 1 }],
      });
      expect(preflightStart(loaded, { slot: 1, fileMaterials })).toMatchObject({
        summary: 'T0 from slot 1 (PETG-CF (type PETG) #111111, the file says PETG)',
      });
    });

    it('names the type too when the slot name hides it', () => {
      const loaded = canvas();
      loaded.canvas_list[0].tray_list[0].filament_name = 'Overture Brown';
      expect(preflightStart(loaded, { slot: 1, expectMaterial: 'ABS' })).toMatchObject({
        error: expect.stringMatching(/set to Overture Brown \(type PLA\), not ABS/),
      });
    });

    // [slot type, slot name, which is also what the file says]
    it.each([
      ['PLA', 'ABS'],
      ['PP', 'PPS'],
      ['PP', 'PPS-CF'],
      ['PP', 'PPA-CF'],
      ['PET', 'PETG'],
      ['PETG-CF', 'PETG'],
    ])('does not pick a slot of type %s named "%s" by itself', (type, name) => {
      const loaded = canvas();
      loaded.canvas_list[0].tray_list = [{ ...tray(0, 1, type, '#000000'), filament_name: name }];
      const fileMaterials = file(name);
      expect(preflightStart(loaded, { fileMaterials }).ok).toBe(false);
      expect(preflightStart(loaded, { slot: 1, fileMaterials })).toMatchObject({
        ok: true,
        summary: expect.stringMatching(/name and type disagree/),
      });
    });

    it('does not pick a slot whose name contradicts its type, but takes it when named', () => {
      const loaded = canvas();
      loaded.canvas_list[0].tray_list = [
        { ...tray(0, 1, 'PLA', '#111111'), filament_name: 'ABS' },
        tray(1, 1, 'PETG', '#222222'),
      ];
      const fileMaterials = file('ABS');
      expect(preflightStart(loaded, { fileMaterials })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/No slot holds ABS.*slot 1: ABS \(type PLA\)/),
      });
      const summary = 'T0 from slot 1 (ABS (type PLA) #111111, its name and type disagree)';
      for (const req of [{ fileMaterials }, { expectMaterial: 'ABS' }]) {
        expect(preflightStart(loaded, { slot: 1, ...req })).toMatchObject({ ok: true, summary });
      }
      // One that agrees with itself is still the only match.
      loaded.canvas_list[0].tray_list[1] = tray(1, 1, 'ABS', '#222222');
      expect(preflightStart(loaded, { fileMaterials })).toMatchObject({
        slotMap: [{ t: 0, canvas_id: 0, tray_id: 1 }],
      });
    });

    it('checks each tool of a map against its own material', () => {
      const slotMap = [
        { t: 0, canvas_id: 0, tray_id: 2 },
        { t: 1, canvas_id: 0, tray_id: 0 },
      ];
      expect(preflightStart(canvas(), { slotMap, fileMaterials: file('ABS', 'PLA') }).ok).toBe(
        true,
      );
      expect(preflightStart(canvas(), { slotMap, fileMaterials: file('PLA', 'ABS') }).ok).toBe(
        false,
      );
    });

    it('refuses a map that leaves out a tool the file uses', () => {
      const fileMaterials = file('ABS', 'PLA');
      const missing = { ok: false, error: expect.stringMatching(/also uses T1/) };
      expect(preflightStart(canvas(), { slot: 3, fileMaterials })).toMatchObject(missing);
      const slotMap = [{ t: 0, canvas_id: 0, tray_id: 2 }];
      expect(preflightStart(canvas(), { slotMap, fileMaterials })).toMatchObject(missing);
    });

    it('compares nothing with skipCheck, but still not from an empty slot', () => {
      const fileMaterials = file('Some brand ABS', 'PLA');
      expect(preflightStart(canvas(), { slot: 1, fileMaterials, skipCheck: true }).ok).toBe(true);
      expect(preflightStart(canvas(), { slot: 2, fileMaterials, skipCheck: true }).ok).toBe(false);
    });

    it('lets expect_material override the file, and says so when nothing was checked', () => {
      const over = { slot: 1, expectMaterial: 'PLA', fileMaterials: file('ABS') };
      expect(preflightStart(canvas(), over).ok).toBe(true);
      expect(preflightStart(canvas(), { slot: 1 })).toMatchObject({
        summary: expect.stringContaining('material not checked'),
      });
    });

    it('ignores a color_map it cannot read', () => {
      expect(fileMaterials({}).size).toBe(0);
      expect(fileMaterials({ color_map: [null, { t: '0', name: 'ABS' }] }).size).toBe(0);
    });

    it('counts a tool whose material is blank as one the file uses', () => {
      const fileMaterials = file('ABS', ' ');
      expect(preflightStart(canvas(), { slot: 3, fileMaterials })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/also uses T1/),
      });
    });
  });

  it('checks every entry of a multi-filament map', () => {
    const slotMap = [
      { t: 0, canvas_id: 0, tray_id: 0 },
      { t: 1, canvas_id: 0, tray_id: 1 },
    ];
    expect(preflightStart(canvas(), { slotMap }).ok).toBe(false);
  });

  it('lets the printer choose only when told to', () => {
    expect(preflightStart(canvas(), { skipCheck: true })).toMatchObject({ ok: true });
  });

  describe.each(noUsableSlot)('with %s', (_name, reported, why) => {
    it.each([
      ['plainly', {}],
      [
        'with a file of several filaments',
        {
          fileMaterials: new Map([
            [0, 'PLA'],
            [1, 'ABS'],
          ]),
        },
      ],
      ['with skipCheck', { skipCheck: true }],
    ])('starts %s, without a slot map, and says no slot was usable', (_how, req) => {
      const r = preflightStart(reported(), req);
      expect(r).toEqual({ ok: true, summary: expect.stringMatching(why) });
      expect(r).toMatchObject({ summary: expect.stringMatching(/^no CANVAS slot was usable/) });
    });

    it.each([
      ['a named slot', { slot: 3 }],
      ['a named slot with skipCheck', { slot: 3, skipCheck: true }],
      ['a slot map', { slotMap: [{ t: 0, canvas_id: 0, tray_id: 2 }] }],
      ['expect_material', { expectMaterial: 'ABS' }],
    ])('refuses %s', (_what, req) => {
      expect(preflightStart(reported(), req).ok).toBe(false);
    });
  });

  it('counts only loaded slots on connected units as usable', () => {
    const mixed = canvas();
    const [unit] = mixed.canvas_list;
    mixed.canvas_list = [
      { ...unit, connected: 0 },
      { ...unit, canvas_id: 1 },
    ];
    expect(usableSlots(mixed).map((s) => [s.canvas_id, s.tray.tray_id])).toEqual([
      [1, 0],
      [1, 2],
      [1, 3],
    ]);
    expect(preflightStart(mixed, {}).ok).toBe(false);
  });

  it('without a CANVAS, starts plainly but will not vouch for a slot', () => {
    expect(preflightStart(null, {})).toMatchObject({ ok: true });
    expect(preflightStart(null, { slot: 1 }).ok).toBe(false);
    expect(preflightStart(canvas({ canvas_list: [] }), { expectMaterial: 'PLA' }).ok).toBe(false);
  });
});
