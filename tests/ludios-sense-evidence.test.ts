import {describe, expect, it} from "vitest";
import {aggregateSenseHistory, evaluateSense, senseReportRank, shiftDate} from "../lib/ludios-sense-detection";
import {collectSenseEvidence, mergeAssessments, type EvidenceHistory} from "../lib/ludios-sense-evidence";
import type {StoredSenseHistory} from "../lib/ludios-sense-history";
import type {SenseGame} from "../lib/ludios-sense-types";

const day = "2026-11-14";
const date = (offset:number) => shiftDate(day, offset);
function series(): StoredSenseHistory {
  return {histories:{US:Object.fromEntries(Array.from({length:45}, (_, i) => [date(i-40),500]))},
    historyWindows:{US:[{start:date(-40),end:date(4),at:"2026-11-18T00:00:00Z"}]}};
}
function run(app:EvidenceHistory, source:StoredSenseHistory, offset:number) {
  const end = date(offset);
  const data = aggregateSenseHistory(source.histories, ["US"], end);
  const game = {...data, store:"android", appId:"example", releaseDate:null, evaluation:evaluateSense(data.history,end,null)} as SenseGame;
  collectSenseEvidence(app,source,game,["US"],end+"T12:00:00Z");
  return game.evaluation;
}

describe("evidence returned to Liz", () => {
  it("surfaces a formerly negative day even when the current day has no signal", () => {
    const source = series(), app:EvidenceHistory = {};
    expect(run(app,source,0).signal).toBe("none");
    source.histories.US![day] = 5000;
    const revised = run(app,source,2), event = revised.evidence!.events.find(e => e.date === day)!;
    expect(revised.signal).toBe("none");
    expect(senseReportRank(revised)).toBe(2);
    expect(event).toMatchObject({kind:"revised", date:day, firstKnownAt:date(2)+"T12:00:00Z",
      previous:{signal:"none",latest:500}, latest:5000, baseline:500, countries:["US"]});
    expect(run(app,source,3).evidence!.events.some(e=>e.eventId === event.eventId)).toBe(false);
    source.histories.US![day] = 500;
    expect(run(app,source,4).rechecks).toContainEqual(expect.objectContaining({date:day,outcome:"withdrawn"}));
  });

  it("groups live and intervening qualifying days and preserves the first observation on retry", () => {
    const source=series(), app:EvidenceHistory={};
    for (let i=0;i<=2;i++) source.histories.US![date(i)] = 5000;
    const initial = run(app,source,0).evidence!.events[0];
    const next = run(app,source,2).evidence!.events;
    expect(initial.kind).toBe("live");
    expect(next.map(e=>e.kind)).toEqual(["catch_up","live"]);
    expect(next.every(e=>e.breakoutId===initial.breakoutId)).toBe(true);
    const repeated = run(app,source,2).evidence!.events;
    expect(repeated).toEqual([next[1]]);
    expect(mergeAssessments(app,app).assessments).toHaveLength(app.assessments!.length);
  });

  it("exposes unavailable history and never promotes an artificial short baseline", () => {
    const source=series();
    source.historyWindows!.US![0].start=date(-4);
    source.histories.US![date(-1)]=10000;
    const result=run({},source,0);
    expect(result.evidence).toEqual({lookbackDays:14,historicalDaysChecked:0,events:[]});
    expect(senseReportRank(result)).toBeGreaterThan(2);
  });
});
