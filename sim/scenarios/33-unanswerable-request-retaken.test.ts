// Scenario 33 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/33-unanswerable-request-retaken.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

test("33. A request whose answer cannot be written (both deliver attempts fail) is taken again by the next take (--requeue-ids) and served again; a short take outage is ridden out; a long one stops the run so lanes end stopped, not failed on a dead broker.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const ms = { $throwOnce: ['merge:a', 'deliver:m1', 'deliver:m1'], $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }], [{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  const m = await run({ run: 'sim', role: 'merger', plan: one }, ms)
  assert.ok(m.w.takes[1].includes('--requeue-ids m1'), 'the next take puts the unanswered request back')
  assert.ok(!m.w.takes[2].includes('--requeue-ids'), 'only once it was taken again')
  assert.equal(m.res.handled.length, 2, 'served again')
  const hs: any = { $throwOnce: ['deliver:h1', 'deliver:h1'], $take: [[{ id: 'h1', type: 'lookup', from: 'a/impl' }], [], [{ id: 'h2', type: 'lookup', from: 'a/impl' }]] }
  hs.$take[1].$reply = { events: [], timeout: true }
  const h = await run({ run: 'sim', role: 'helper', plan: one }, hs)
  assert.ok(h.w.takes.slice(1).some(t => t.includes('--requeue-ids h1')), 'a helper answer that could not be written is served again')
  const short: any = { $takeFails: 5, $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  const sm = await run({ run: 'sim', role: 'merger', plan: one }, short)
  assert.equal(sm.res.handled.length, 1, 'five failed takes in a row are ridden out')
  assert.ok(!short.$runStopped)
  const long: any = { $takeFails: 99, $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  const lm = await run({ run: 'sim', role: 'merger', plan: one }, long)
  assert.ok(long.$runStopped, 'a long outage stops the run (resumable)')
  assert.equal(lm.res.handled.length, 0)
  // The broker leaves only on a confirmed stop: a stop step whose agents fail in the same outage (the step runs twice) is tried again.
  const still: any = { $takeFails: 70, $stopFails: 2, $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await run({ run: 'sim', role: 'merger', plan: one }, still)
  assert.ok(still.$runStopped, 'the second stop attempt, 30 failures later, stops the run')
  // A deliver agent that did not write the answer (turn cap, failed mv) counts as failed too.
  const uw = { $throwOnce: ['merge:a'], $deliverUnwritten: 2, $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }], [{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  const um = await run({ run: 'sim', role: 'merger', plan: one }, uw)
  assert.ok(um.w.takes[1].includes('--requeue-ids m1'))
  // A re-served helper request counts once against its perLane limit.
  const pl: any = { $deliverUnwritten: 2, $take: [[{ id: 'h1', type: 'res', from: 'a/impl' }], [{ id: 'h1', type: 'res', from: 'a/impl' }]] }
  await run({ run: 'sim', role: 'helper', plan: one, profile: { helpers: { res: { describe: 'r', perLane: 1 } } } }, pl)
  assert.ok(!(pl.$delivered || []).some((d: any) => d.includes('DENIED')), 'the second serve of the same request is not denied')
  assert.ok((pl.$delivered || []).some((d: any) => d.includes('answer for res:a/impl')))
  // A denied request whose denial could not be written is denied again, never served.
  const dn: any = { $unwrittenFor: ['deliver:h2', 'deliver:h2'], $take: [[{ id: 'h1', type: 'res', from: 'a/impl' }, { id: 'h2', type: 'res', from: 'a/impl' }], [{ id: 'h2', type: 'res', from: 'a/impl' }]] }
  const dr = await run({ run: 'sim', role: 'helper', plan: one, profile: { helpers: { res: { describe: 'r', perLane: 1 } } } }, dn)
  assert.equal(dr.w.labels.filter(l => l === 'res:a/impl').length, 1, 'the helper ran once: for h1 only')
  assert.ok(dn.$delivered.some((d: any) => d.includes('h2') && d.includes('DENIED')), 'h2 is denied again')
  const cs: any = { $throwOnce: ['take:confirm-stop'], $take: [[], [{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  cs.$take[0].$reply = { events: [], stop: true }
  const cm = await run({ run: 'sim', role: 'merger', plan: one }, cs)
  assert.equal(cm.res.handled.length, 1, 'a failed stop check does not end the broker')
})
