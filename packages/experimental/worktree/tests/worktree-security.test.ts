import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildDisabledFilterOverrides, isStrictlyWithinPool, segmentsWithin } from '../src/security.ts'

describe('experimental/worktree security helpers', () => {
  it('enforces strict containment within the worktree pool', () => {
    const pool = '/repo/.agents/worktrees'
    assert.equal(isStrictlyWithinPool(pool, '/repo/.agents/worktrees/feat-1'), true)
    assert.equal(isStrictlyWithinPool(pool, '/repo/.agents/worktrees/a/b'), true)
    assert.equal(isStrictlyWithinPool(pool, pool), false)
    assert.equal(isStrictlyWithinPool(pool, '/repo'), false)
    assert.equal(isStrictlyWithinPool(pool, '/repo/.agents/worktrees-other/x'), false)
    assert.deepEqual(segmentsWithin(pool, '/repo/.agents/worktrees/a/b'), ['a', 'b'])
    assert.equal(segmentsWithin(pool, '/repo/.agents/worktrees'), undefined)
  })

  it('builds GIT_CONFIG_COUNT overrides for all filter drivers including dotted names', () => {
    const env = buildDisabledFilterOverrides('filter.lfs.clean\0filter.lfs.smudge\0filter.my.driver.process\0')
    assert.equal(env.GIT_CONFIG_COUNT, '8')
    const keys = [
      env.GIT_CONFIG_KEY_0,
      env.GIT_CONFIG_KEY_1,
      env.GIT_CONFIG_KEY_2,
      env.GIT_CONFIG_KEY_3,
      env.GIT_CONFIG_KEY_4,
      env.GIT_CONFIG_KEY_5,
      env.GIT_CONFIG_KEY_6,
      env.GIT_CONFIG_KEY_7,
    ]
    assert.ok(keys.includes('filter.lfs.clean'))
    assert.ok(keys.includes('filter.lfs.smudge'))
    assert.ok(keys.includes('filter.lfs.process'))
    assert.ok(keys.includes('filter.lfs.required'))
    assert.ok(keys.includes('filter.my.driver.process'))
    assert.ok(keys.includes('filter.my.driver.required'))
  })
})
