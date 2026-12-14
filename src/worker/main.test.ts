import { assert, mountWorker, test } from 'orca/testing'
import * as worker from './main.ts'

test('getState returns default idle snapshot with empty storage', async () => {
  const mounted = await mountWorker(worker)
  try {
    const state = await mounted.request('getState', {})
    assert.equal(state.status, 'idle')
    assert.equal(state.settings.durationMin, 10)
    assert.equal(state.settings.pauseMusicAtEnd, true)
    assert.deepEqual(state.library, [])
  } finally {
    await mounted.deactivate()
  }
})
