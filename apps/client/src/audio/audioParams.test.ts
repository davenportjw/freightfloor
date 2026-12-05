import { describe, expect, it } from 'vitest';
import type { SimEvent } from '@warehouse/sim';
import {
  comboChordHz,
  comboMultiplierToStep,
  eventCue,
  hydraulicParams,
  motorParams,
  pickDropCue,
  rackLiftCue,
} from './audioParams.js';

describe('audioParams (pure procedural Web Audio curves & cues)', () => {
  it('motorParams is silent at rest and rises smoothly with speed and boost', () => {
    const idle = motorParams(0, false);
    expect(idle.gain).toBe(0);
    expect(motorParams(0.03, true).gain).toBe(0);
    expect(motorParams(Number.NaN, false).gain).toBe(0);

    const slow = motorParams(1.5, false);
    const cruise = motorParams(4.2, false);
    const boost = motorParams(4.2, true);
    const neg = motorParams(-4.2, false);

    expect(slow.gain).toBeGreaterThan(0);
    expect(cruise.frequencyHz).toBeGreaterThan(slow.frequencyHz);
    expect(cruise.filterCutoffHz).toBeGreaterThan(slow.filterCutoffHz);
    expect(cruise.gain).toBeGreaterThan(slow.gain);

    expect(boost.frequencyHz).toBeGreaterThan(cruise.frequencyHz);
    expect(boost.harmonicHz).toBeGreaterThan(cruise.harmonicHz);
    expect(boost.filterCutoffHz).toBeGreaterThan(cruise.filterCutoffHz);
    expect(boost.gain).toBeGreaterThan(cruise.gain);

    // Absolute speed symmetry
    expect(neg).toEqual(cruise);
  });

  it('hydraulicParams respects deadzone and distinguishes raising vs lowering mast', () => {
    expect(hydraulicParams(0)).toMatchObject({ active: false, gain: 0 });
    expect(hydraulicParams(0.01)).toMatchObject({ active: false, gain: 0 });
    expect(hydraulicParams(Number.NaN)).toMatchObject({ active: false, gain: 0 });

    const upSlow = hydraulicParams(0.4);
    const upFast = hydraulicParams(1.2);
    const downFast = hydraulicParams(-1.2);

    expect(upSlow.active).toBe(true);
    expect(upSlow.gain).toBeGreaterThan(0);
    expect(upFast.frequencyHz).toBeGreaterThan(upSlow.frequencyHz);
    expect(upFast.gain).toBeGreaterThan(upSlow.gain);
    expect(downFast.active).toBe(true);
    expect(upFast.frequencyHz).toBeGreaterThan(downFast.frequencyHz);
  });

  it('comboChordHz returns strictly ascending pentatonic chords across steps 1..5', () => {
    const chords = [1, 2, 3, 4, 5].map((step) => comboChordHz(step));
    for (let i = 0; i < chords.length; i++) {
      expect(chords[i]!.length).toBeGreaterThanOrEqual(2);
      if (i > 0) {
        expect(chords[i]![0]!).toBeGreaterThan(chords[i - 1]![0]!);
        const topCur = chords[i]![chords[i]!.length - 1]!;
        const topPrev = chords[i - 1]![chords[i - 1]!.length - 1]!;
        expect(topCur).toBeGreaterThan(topPrev);
      }
    }
    // Out-of-range clamping
    expect(comboChordHz(0)).toEqual(chords[0]);
    expect(comboChordHz(-5)).toEqual(chords[0]);
    expect(comboChordHz(Number.NaN)).toEqual(chords[0]);
    expect(comboChordHz(99)).toEqual(chords[4]);

    // Multiplier mapping
    expect(comboMultiplierToStep(1.0)).toBe(1);
    expect(comboMultiplierToStep(1.2)).toBe(2);
    expect(comboMultiplierToStep(1.5)).toBe(3);
    expect(comboMultiplierToStep(2.0)).toBe(4);
    expect(comboMultiplierToStep(2.5)).toBe(5);
  });

  it('eventCue maps every supported SimEvent for myVid and ignores foreign/irrelevant events', () => {
    const mk = (type: string, extra: Record<string, unknown> = {}): SimEvent => ({
      t: 120,
      type,
      text: '',
      vid: 'H1',
      ...extra,
    });

    // Foreign vehicle & null myVid ignored
    expect(eventCue(mk('fare', { vid: 'V2', combo: 1.5 }), 'H1')).toBeNull();
    expect(eventCue(mk('fare', { combo: 1.5 }), null)).toBeNull();

    // Fare ratings & combo escalation
    const fareNormal = eventCue(mk('fare', { rating: 'normal', combo: 1.0 }), 'H1');
    const fareSpeedy = eventCue(mk('fare', { rating: 'speedy', combo: 2.0 }), 'H1');
    const fareSlow = eventCue(mk('fare', { rating: 'slow', combo: 1.0 }), 'H1');
    expect(fareNormal?.kind).toBe('fare');
    expect(fareSpeedy?.kind).toBe('fare');
    expect(fareSpeedy!.tones[0]!.freqHz).toBeGreaterThan(fareNormal!.tones[0]!.freqHz);
    expect(fareSlow?.kind).toBe('fare_slow');

    // Precision stop, hazard, trailer closer
    const stopCue = eventCue(mk('precision_stop'), 'H1');
    expect(stopCue?.kind).toBe('precision_stop');
    expect(stopCue?.noise).toBeDefined();

    const hazardCue = eventCue(mk('hazard'), 'H1');
    expect(hazardCue?.kind).toBe('hazard');
    expect(hazardCue?.noise).toBeDefined();

    const closerCue = eventCue(mk('trailer_closer', { pts: 5 }), 'H1');
    expect(closerCue?.kind).toBe('trailer_closer');
    expect(closerCue!.tones.length).toBeGreaterThanOrEqual(3);

    // Incident: at-fault vs innocent victim
    const crashSelf = eventCue(mk('incident', { vid: 'H1', victim: 'V2' }), 'H1');
    const crashVictim = eventCue(mk('incident', { vid: 'V2', victim: 'H1', victimAtFault: false }), 'H1');
    const crashOther = eventCue(mk('incident', { vid: 'V2', victim: 'V3' }), 'H1');
    expect(crashSelf?.kind).toBe('incident');
    expect(crashVictim?.kind).toBe('incident');
    expect(crashSelf!.tones[0]!.gain).toBeGreaterThan(crashVictim!.tones[0]!.gain);
    expect(crashOther).toBeNull();

    // Card events
    expect(eventCue(mk('card', { text: 'Contract done: Rush Hour +15 pts' }), 'H1')?.kind).toBe('card_done');
    expect(eventCue(mk('card', { text: 'Last Call bonus +10 pts' }), 'H1')?.kind).toBe('card_done');
    expect(eventCue(mk('card', { text: 'Contract failed: No Crashes' }), 'H1')?.kind).toBe('card_failed');
    expect(eventCue(mk('card', { text: 'Dealt 3 contracts' }), 'H1')).toBeNull();

    // Rack lift grades (string and event forms)
    expect(eventCue('perfect', null)?.kind).toBe('rack_perfect');
    expect(eventCue('clean', 'H1')?.kind).toBe('rack_clean');
    expect(eventCue('scrape', 'H1')?.kind).toBe('rack_scrape');
    expect(eventCue(mk('rack_lift', { grade: 'perfect' }), 'H1')).toEqual(rackLiftCue('perfect'));

    // Pick/drop recipes
    expect(pickDropCue('pick').kind).toBe('pick');
    expect(pickDropCue('drop').kind).toBe('drop');
  });
});
