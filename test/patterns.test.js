import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  C, cell, BUILTIN, positions, layoutCells, inSeason, gradientCells, gradientAt, gradientSettings, orderLights, patternCells, cellsToStates, resolvePattern, expandPattern, normalizeMotion, motionRequests, motionCells, MOTIONS, fitPeriods, stripLengths,
} from '../public/shared/patterns.js';

const strip = (id, label, count) => ({ id, label, zones: { count }, product: { capabilities: { has_multizone: true } } });
const A = strip('a', 'Front', 3), B = strip('b', 'Garage', 2);

test('strips follow the saved order and direction, new strips go last', () => {
  const prefs = { order: ['b', 'a'], reversed: { b: true } };
  const lights = orderLights([A, B, strip('c', 'Back', 1)], prefs);
  assert.deepEqual(lights.map(l => l.id), ['b', 'a', 'c']);
  assert.deepEqual(positions(lights, prefs).map(p => `${p.light.id}${p.zone}`), ['b1', 'b0', 'a0', 'a1', 'a2', 'c0']);
});

test('spacing: lights per color and what goes between colors, set on the pattern', () => {
  const xmas = BUILTIN.find(b => b.id === 'b-xmas');
  assert.deepEqual(patternCells(xmas, {}, 4).map(x => x.c), [C.Red, C.Green, C.Red, C.Green]);
  const spaced = { id: 'p-1', loop: [cell(C.Red), cell(C.Green)], width: 2, gaps: 'off' };
  assert.deepEqual(patternCells(spaced, {}, 8).map(x => x.b), [1, 1, 0, 0, 1, 1, 0, 0]);
  assert.deepEqual(patternCells(spaced, {}, 8).map(x => x.c), [C.Red, C.Red, C.Red, C.Red, C.Green, C.Green, C.Green, C.Green]);
  assert.deepEqual(layoutCells({ loop: [cell(C.Red)], gaps: 'dim' }, 4).map(x => x.b), [1, 0.02, 1, 0.02]);
  assert.deepEqual(layoutCells({ loop: [cell(C.Red)], width: 99, gaps: 'nonsense' }, 2).map(x => x.b), [1, 1], 'bad values fall back safely');
});

test('single-light changes sit on top of the spacing', () => {
  const p = { id: 'p-2', loop: [cell(C.Red)], width: 1, gaps: 'none', overrides: { 1: cell(C.Blue) } };
  assert.deepEqual(patternCells(p, {}, 3).map(x => x.c), [C.Red, C.Blue, C.Red]);
});

test('moods blend smoothly through their colors, repeating along long strings', () => {
  const tranquil = BUILTIN.find(b => b.id === 'b-m-tranquil');
  const cells = patternCells(tranquil, {}, 120);
  assert.equal(cells.length, 120);
  assert.ok(new Set(cells.map(x => x.c)).size > 20, 'a gradient, not blocks');
  assert.equal(cells[0].c, cells[40].c, 'repeats about every 40 lights');
  for (const x of cells) assert.ok(x.b > 0 && x.b <= 1);
  assert.equal(BUILTIN.filter(b => b.layout === 'blend').length, 15, 'all 15 LIFX moods');
});

test('holidays know when they are in season, across New Year too', () => {
  const byId = id => BUILTIN.find(b => b.id === id);
  assert.ok(inSeason(byId('b-xmas'), new Date(2026, 11, 10)));
  assert.ok(!inSeason(byId('b-xmas'), new Date(2026, 6, 4)));
  assert.ok(inSeason(byId('b-july'), new Date(2026, 6, 4)));
  assert.ok(inSeason(byId('b-newyear'), new Date(2027, 0, 1)));
  assert.ok(!inSeason(byId('b-warm'), new Date()), 'basics have no season');
  assert.equal(new Set(BUILTIN.map(b => b.id)).size, BUILTIN.length, 'ids are unique');
  for (const id of ['b-warm', 'b-xmas', 'b-hallo', 'b-july', 'b-winter', 'b-valen', 'b-patty', 'b-rainbow']) assert.ok(byId(id), `${id} still exists for schedules`);
});

test('painted cells are reused exactly, or repeated when the light count changed', () => {
  const painted = { id: 'p-1', cells: [cell(C.Red), cell(C.Blue)] };
  assert.deepEqual(patternCells(painted, {}, 2), painted.cells);
  assert.deepEqual(patternCells(painted, {}, 3).map(x => x.c), [C.Red, C.Blue, C.Red]);
});

test('runs of equal zones merge into one LIFX state', () => {
  const pos = positions([A], {});
  const states = cellsToStates(pos, [cell(C.Red), cell(C.Red), cell(C.Blue)], 0.5);
  assert.deepEqual(states, [
    { selector: 'id:a|0-1', color: C.Red, brightness: 0.5 },
    { selector: 'id:a|2-2', color: C.Blue, brightness: 0.5 },
  ]);
});

test('a schedule finds its pattern as it is now', () => {
  const savedPatterns = [{ id: 'p-candy', name: 'Candy', loop: [cell(C.Red), cell(C.White)], motion: { type: 'chase', speed: 0.5 } }];
  const prefs = { last: { name: 'Snow', cells: [cell(C.White)], effect: { type: 'breathe', speed: 0.2 } } };
  assert.equal(resolvePattern({ source: 'saved', id: 'p-candy' }, { savedPatterns }).name, 'Candy');
  assert.equal(resolvePattern({ source: 'saved', id: 'p-gone' }, { savedPatterns }), null);
  assert.equal(resolvePattern({ source: 'builtin', id: 'b-xmas' }, {}).name, '🎄 Christmas');
  const last = resolvePattern({ source: 'last' }, { prefs });
  assert.equal(last.name, 'Snow');
  assert.equal(last.motion.type, 'breathe');
  assert.equal(resolvePattern({ source: 'last' }, { prefs: {} }), null, 'nothing played yet');
  // Older schedules had only a name.
  assert.equal(resolvePattern({ name: 'Candy' }, { savedPatterns }).id, 'p-candy');
  assert.equal(resolvePattern({ name: '🎄 Christmas' }, {}).id, 'b-xmas');
});

test('expanding a pattern gives states in strip order plus its motion', () => {
  const out = expandPattern({ id: 'p-1', name: 'Two', loop: [cell(C.Red), cell(C.Blue)], motion: { type: 'chase', dir: 'backward', speed: 1 } }, [A, B], { order: ['b', 'a'] });
  assert.deepEqual(out.states.map(s => s.selector), ['id:b|0-0', 'id:b|1-1', 'id:a|0-0', 'id:a|1-1', 'id:a|2-2']);
  assert.deepEqual(motionRequests(out.motion, 'group_id:g', [A, B]).map(r => [r.selector, r.effect, r.body.direction]), [['id:a', 'move', 'backward'], ['id:b', 'move', 'backward']]);
});

test('old motion formats still read correctly', () => {
  assert.equal(normalizeMotion('chase-back').dir, 'backward');
  assert.equal(normalizeMotion('pulse', { speed: 'fast' }).speed, 0.8);
  assert.deepEqual(motionRequests(normalizeMotion('none'), 'group_id:g'), []);
});

const hueOf = c => Number(/hue:(\d+)/.exec(c)?.[1]);
const satOf = c => Number(/saturation:([\d.]+)/.exec(c)?.[1]);

test('gradients blend perceptually: vivid midpoints, not gray', () => {
  const blueToYellow = { stops: [{ c: 'hue:225 saturation:0.88', pos: 0 }, { c: 'hue:49 saturation:0.88', pos: 1 }], repeat: 1, style: 'repeat' };
  const mid = gradientAt(gradientSettings(blueToYellow), 0.5);
  assert.ok(satOf(mid.c) > 0.5, `midpoint stays colorful (${mid.c})`);
  const cells = gradientCells(blueToYellow, 11);
  assert.equal(hueOf(cells[0].c), 225);
  assert.equal(hueOf(cells[10].c), 49);
});

test('the rainbow blend goes the long way round the color wheel', () => {
  const g = { stops: [{ c: 'hue:0 saturation:1', pos: 0 }, { c: 'hue:240 saturation:1', pos: 1 }], repeat: 1, style: 'repeat' };
  const direct = gradientCells(g, 7).map(x => hueOf(x.c));
  const rainbow = gradientCells({ ...g, blend: 'rainbow' }, 7).map(x => hueOf(x.c));
  assert.ok(direct.slice(1, -1).every(h => h > 240), `direct passes through magenta (${direct})`);
  assert.ok(rainbow.slice(1, -1).some(h => h > 90 && h < 150), `rainbow passes through green (${rainbow})`);
});

test('mirrored gradients flow there and back, seamlessly', () => {
  const g = { stops: [{ c: 'hue:0 saturation:1', pos: 0 }, { c: 'hue:240 saturation:1', pos: 1 }], repeat: 2, style: 'mirror' };
  const cells = gradientCells(g, 40).map(x => x.c);
  assert.equal(cells[0], cells[39], 'ends match, so a repeat has no visible seam');
  assert.equal(cells[0], cells[20]);
  assert.deepEqual(cells.slice(0, 10), cells.slice(10, 20).reverse());
});

test('two whites blend by color temperature', () => {
  const cells = gradientCells({ stops: [{ c: 'kelvin:2700 saturation:0', pos: 0 }, { c: 'kelvin:6500 saturation:0', pos: 1 }], repeat: 1, style: 'repeat' }, 3);
  assert.deepEqual(cells.map(x => x.c), ['kelvin:2700 saturation:0', 'kelvin:4600 saturation:0', 'kelvin:6500 saturation:0']);
});

test('25 built-in gradients, all valid and lit', () => {
  const gradients = BUILTIN.filter(b => b.layout === 'gradient');
  assert.equal(gradients.length, 25);
  for (const g of gradients) {
    const cells = layoutCells(g, 120);
    assert.equal(cells.length, 120);
    for (const x of cells) assert.ok(x.b > 0.2 && /^(hue:\d+ saturation:[\d.]+|kelvin:\d+ saturation:0)$/.test(x.c), `${g.name}: ${x.c} @ ${x.b}`);
  }
});

test('chase keeps every strip at the same pace, across a wide speed range', () => {
  const short = strip('s', 'Short', 15), long = strip('l', 'Long', 75);
  const slow = motionRequests({ type: 'chase', speed: 0, dir: 'forward' }, 'group_id:g', [short, long]);
  const [ps, pl] = slow.map(r => r.body.period);
  assert.equal(pl / ps, 5, 'a strip 5x longer takes 5x longer per sweep, so lights move at the same speed');
  assert.ok(ps / 15 >= 3, `slowest is a slow drift: ${ps / 15}s per light`);
  const fast = motionRequests({ type: 'chase', speed: 1, dir: 'forward' }, 'group_id:g', [long])[0].body.period;
  assert.ok(fast / 75 <= 0.03, 'fastest is quick');
  const breatheSlow = motionRequests({ type: 'breathe', speed: 0 }, 'group_id:g')[0].body.period;
  const pulseFast = motionRequests({ type: 'pulse', speed: 1 }, 'group_id:g')[0].body.period;
  assert.ok(breatheSlow >= 45 && pulseFast <= 0.15);
});

test('the single-sweep gradients run once across the lights with every stop a different hue', () => {
  const sweeps = ['b-g-dawn', 'b-g-deepsea', 'b-g-lavender', 'b-g-goldenhour', 'b-g-meadow'].map(id => BUILTIN.find(b => b.id === id));
  for (const g of sweeps) {
    assert.equal(g.repeat, 1);
    assert.equal(g.style, 'repeat');
    const hues = g.stops.map(s => s.c);
    assert.equal(new Set(hues).size, hues.length, `${g.name}: no color reused`);
    const cells = layoutCells(g, 120);
    assert.notEqual(cells[0].c, cells[119].c, `${g.name}: starts and ends on different colors`);
  }
  assert.equal(BUILTIN.filter(b => b.layout === 'gradient').length, 25);
});

test('nine motions: travel ones move each strip, in-place ones use gentle waveforms', () => {
  assert.deepEqual(MOTIONS.map(m => m.type), ['none', 'chase', 'wave', 'comet', 'twinkle', 'drift', 'breathe', 'pulse', 'strobe']);
  const strips = [strip('a', 'A', 30), strip('b', 'B', 30)];
  for (const type of ['wave', 'comet', 'twinkle', 'drift']) {
    const r = motionRequests(normalizeMotion(type), 'group_id:g', strips);
    assert.deepEqual(r.map(x => x.effect), ['move', 'move'], type);
  }
  const drift = motionRequests({ type: 'drift', speed: 0 }, 'group_id:g', [strips[0]])[0].body.period;
  assert.ok(drift / 30 >= 25, 'color drift is a slow slide');
  // Pulse by default only dips to about two-thirds brightness, never to off.
  const pulse = motionRequests(normalizeMotion('pulse'), 'group_id:g')[0];
  assert.equal(pulse.effect, 'pulse');
  assert.ok(Number(pulse.body.color.split(':')[1]) >= 0.6, pulse.body.color);
  const bold = motionRequests({ ...normalizeMotion('pulse'), depth: 1 }, 'group_id:g')[0];
  assert.equal(bold.body.color, 'brightness:0', 'Strength all the way up goes to off');
  const breathe = motionRequests(normalizeMotion('breathe'), 'group_id:g')[0];
  assert.ok(Number(breathe.body.color.split(':')[1]) >= 0.6, breathe.body.color);
  assert.ok(breathe.body.period >= 5, 'breathe starts slow');
  const toColor = motionRequests({ ...normalizeMotion('breathe'), to: 'hue:200 saturation:1' }, 'group_id:g')[0];
  assert.equal(toColor.body.color, 'hue:200 saturation:1', 'a chosen fade-to color is kept');
  assert.equal(normalizeMotion('shimmer').type, 'twinkle', 'old shimmer patterns become twinkle');
});

test('a strip laid in reverse moves the other way, so the string flows as one', () => {
  const r = motionRequests({ type: 'chase', speed: 0.5, dir: 'forward' }, 'group_id:g', [strip('a', 'A', 10), strip('b', 'B', 10)], { reversed: { b: true } });
  assert.deepEqual(r.map(x => x.body.direction), ['forward', 'backward']);
});

test('wave, comet and twinkle shape brightness gently; Strength makes them bolder', () => {
  const cells = Array.from({ length: 40 }, () => cell(C.Red));
  const wave = motionCells(cells, normalizeMotion('wave')).map(x => x.b);
  assert.equal(Math.max(...wave), 1);
  assert.ok(Math.min(...wave) >= 0.55, `subtle by default (${Math.min(...wave)})`);
  const boldWave = motionCells(cells, { ...normalizeMotion('wave'), depth: 1 }).map(x => x.b);
  assert.ok(Math.min(...boldWave) < 0.1, 'bold dips deep');
  const comet = motionCells(cells, normalizeMotion('comet')).map(x => x.b);
  assert.equal(comet[0], 1, 'a bright head');
  assert.ok(comet.every(b => b > 0), 'a soft glow between comets by default');
  const boldComet = motionCells(cells, { ...normalizeMotion('comet'), depth: 1 }).map(x => x.b);
  assert.ok(boldComet.includes(0), 'dark gaps only at full strength');
  const fwd = motionCells(cells, { type: 'comet', dir: 'forward', depth: 1 }).map(x => x.b);
  const back = motionCells(cells, { type: 'comet', dir: 'backward', depth: 1 }).map(x => x.b);
  assert.ok(fwd[fwd.length - 1] > 0 && back[1] > 0 && fwd[1] === 0, 'the tail trails behind the way it moves');
  const twinkle = motionCells(cells, normalizeMotion('twinkle')).map(x => x.b);
  assert.ok(new Set(twinkle).size > 5 && Math.min(...twinkle) >= 0.55 && twinkle.includes(1), 'varied, gentle, with sparkles');
  assert.ok(motionCells(cells, normalizeMotion('twinkle')).every((x, i) => x.c === cells[i].c), 'colors stay put');
  assert.deepEqual(motionCells(cells, { type: 'chase' }), cells);
  const shaped = expandPattern({ id: 'p', loop: [cell(C.Red)], motion: { type: 'wave' } }, [strip('a', 'A', 40)], {});
  assert.ok(new Set(shaped.states.map(st => st.brightness)).size > 3, 'schedules paint the wave shape too');
});

test('moving shapes fit every strip, so no strip has a seam and strips line up at the joins', () => {
  assert.deepEqual(fitPeriods([15, 30, 75], 19), [15, 15, 15], 'one spacing that divides every strip');
  assert.deepEqual(fitPeriods([16, 33], 15), [16, 11], 'otherwise each strip gets its own seamless spacing');
  const lengths = [15, 30, 75];
  const cells = Array.from({ length: 120 }, () => cell(C.Red));
  for (const type of ['comet', 'wave', 'twinkle']) {
    const b = motionCells(cells, { ...normalizeMotion(type), depth: 1 }, lengths).map(x => x.b);
    const P = type === 'twinkle' ? 30 : 15;
    const period = fitPeriods(lengths, P)[0];
    // The whole string repeats exactly every `period` lights, across the joins...
    for (let i = period; i < 120; i++) assert.equal(b[i], b[i - period], `${type} at ${i}`);
    // ...and each strip's length is a whole number of repeats, so its wrap is seamless.
    for (const L of lengths) assert.equal(L % period, 0);
  }
  assert.deepEqual(stripLengths([{ light: 'a' }, { light: 'a' }, { light: 'b' }]), [2, 1]);
});


test('in-place motions are asked to run for at least a whole day', () => {
  for (const type of ['breathe', 'pulse', 'strobe']) {
    for (const speed of [0, 0.5, 1]) {
      const { period, cycles } = motionRequests({ type, speed, depth: 0.5 }, 'group_id:g')[0].body;
      assert.ok(period * cycles >= 24 * 3600, `${type} at ${speed}: ${period * cycles}s`);
    }
  }
});
