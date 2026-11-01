import { expect, it } from 'vitest'
import { setSettings } from '@/lib/settings'
import { replyAutomation, replyGapMs, replyLookbackDays } from '../src/lib/reply-settings'

it('uses the previous fixed values by default', () => {
  expect(replyLookbackDays()).toBe(14)
  expect(replyGapMs()).toEqual([60_000, 180_000])
  expect(replyAutomation()).toEqual({ draft: false, draftMax: 5, publish: false })
})

it('reads the settings screen values and keeps them in safe bounds', () => {
  setSettings({ reply_lookback_days: 7, reply_gap_min_minutes: 5, reply_gap_max_minutes: 2, reply_auto_draft: true, reply_auto_draft_max: 50, reply_auto_publish: true })
  expect(replyLookbackDays()).toBe(7)
  // A reversed range still yields [min, max].
  expect(replyGapMs()).toEqual([120_000, 300_000])
  expect(replyAutomation()).toEqual({ draft: true, draftMax: 10, publish: true })
  setSettings({ reply_lookback_days: 0, reply_auto_draft: false })
  expect(replyLookbackDays()).toBe(1)
  expect(replyAutomation().publish).toBe(false)
})
