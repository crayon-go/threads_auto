import { createHash } from 'node:crypto'
import { beforeEach, expect, it, vi } from 'vitest'
import { revalidatePath } from 'next/cache'
import { saveSchedule } from '@/app/settings/actions'
import { savePersona } from '@/app/persona/actions'
import { getSettings, setSettings } from '@/lib/settings'
import { getPersona, updatePersona } from '@/lib/services/persona'
import { db } from './setup'

const scheduleFields = [
  'posts_per_day_min', 'posts_per_day_max', 'active_hours_start', 'active_hours_end',
  'min_gap_minutes', 'reply_check_interval_min', 'media_every_days', 'media_count', 'question_every_days', 'question_count', 'crew_every_days', 'crew_count', 'coupang_every_days', 'coupang_count', 'shari_every_days', 'shari_count', 'cabin_every_days', 'cabin_count',
  'auto_publish', 'image_variation_enabled', 'image_variation_prompt',
  'media_screen_enabled', 'media_screen_extra_rules',
  'reply_auto_draft', 'reply_auto_publish', 'reply_lookback_days',
  'reply_gap_min_minutes', 'reply_gap_max_minutes',
] as const
const personaFields = ['name', 'age', 'job', 'tone', 'interests', 'bio', 'system_prompt_extra'] as const

function version(kind: 'schedule' | 'persona') {
  const value: Record<string, unknown> = kind === 'schedule' ? getSettings() : getPersona()
  const fields = kind === 'schedule' ? scheduleFields : ['id', ...personaFields]
  return createHash('sha256').update(JSON.stringify([
    kind, fields.map((key) => [key, value[key]]),
  ])).digest('hex')
}

function form(kind: 'schedule' | 'persona') {
  const data = new FormData()
  data.set('version', version(kind))
  if (kind === 'schedule') {
    const settings = getSettings()
    for (const key of scheduleFields) {
      const value = settings[key]
      data.set(key, typeof value === 'boolean' ? (value ? 'on' : 'off')
        : String(key.endsWith('_ratio') ? Number(value) * 100 : value))
    }
  } else {
    const persona = getPersona()
    data.set('persona_id', String(persona.id))
    for (const key of personaFields) data.set(key, String(persona[key] ?? ''))
  }
  return data
}

function rows() {
  return {
    settings: db.prepare('SELECT * FROM settings ORDER BY key').all(),
    personas: db.prepare('SELECT * FROM personas ORDER BY id').all(),
    logs: db.prepare('SELECT * FROM activity_log').all(),
  }
}

beforeEach(() => {
  db.prepare("INSERT INTO personas (name, age, job, tone, interests, bio, system_prompt_extra) VALUES ('Original', 30, 'Job', 'Tone', 'Interests', 'Bio', 'Extra')").run()
})

it.each(['schedule', 'persona'] as const)('%s accepts a full replacement and returns its committed version', async (kind) => {
  const data = form(kind)
  data.set(kind === 'schedule' ? 'image_variation_prompt' : 'bio', 'Changed')
  const save = kind === 'schedule' ? saveSchedule : savePersona
  const result = await save(null, data)
  expect(result).toMatchObject({ ok: true, version: version(kind) })
  expect(version(kind)).not.toBe(data.get('version'))
  const after = rows()
  expect(await save(null, data)).toMatchObject({ ok: false })
  expect(rows()).toEqual(after)
  data.set('version', version(kind))
  expect(await save(null, data)).toMatchObject({ ok: true, version: version(kind) })
})

it.each(scheduleFields)('schedule conflicts when %s changed, without any writes or revalidation', async (key) => {
  const data = form('schedule')
  const old = getSettings()[key]
  setSettings({ [key]: typeof old === 'boolean' ? !old : typeof old === 'number' ? old + 0.01 : `${old} changed` })
  const before = rows()
  expect(await saveSchedule(null, data)).toMatchObject({ ok: false })
  expect(rows()).toEqual(before)
  expect(revalidatePath).not.toHaveBeenCalled()
})

it.each(['id', ...personaFields] as const)('persona conflicts when %s changed even with identical timestamps', async (key) => {
  const data = form('persona')
  const original = getPersona()
  if (key === 'id') db.prepare('UPDATE personas SET id=id+1').run()
  else updatePersona(original.id, { ...original, [key]: key === 'age' ? 31 : 'Newer choice' })
  db.prepare('UPDATE personas SET updated_at=?').run(original.updated_at)
  const before = rows()
  expect(await savePersona(null, data)).toMatchObject({ ok: false })
  expect(rows()).toEqual(before)
  expect(revalidatePath).not.toHaveBeenCalled()
})

it('account, API-token, and unrelated settings changes do not conflict with schedule edits', async () => {
  const data = form('schedule')
  const captured = data.get('version')
  setSettings({ threads_access_token: 'new-synthetic-token', threads_user_id: 'other-account',
    threads_username: 'other-name', token_revision: 10, token_credential_revision: 11 })
  expect(version('schedule')).toBe(captured)
  expect(await saveSchedule(null, data)).toMatchObject({ ok: true })
  expect(getSettings()).toMatchObject({ threads_access_token: 'new-synthetic-token', threads_user_id: 'other-account', token_revision: 10 })
})

for (const kind of ['schedule', 'persona'] as const) {
  const fields = kind === 'schedule' ? scheduleFields : ['persona_id', ...personaFields]
  const save = kind === 'schedule' ? saveSchedule : savePersona
  it.each(['version', ...fields])(`${kind} rejects missing %s rather than replacing it with a default`, async (key) => {
    const data = form(kind)
    data.delete(key)
    const before = rows()
    expect(await save(null, data)).toMatchObject({ ok: false })
    expect(rows()).toEqual(before)
  })
  it.each(['version', ...fields])(`${kind} rejects duplicate %s`, async (key) => {
    const data = form(kind)
    data.append(key, String(data.get(key)))
    const before = rows()
    expect(await save(null, data)).toMatchObject({ ok: false })
    expect(rows()).toEqual(before)
  })
  it.each(['', 'invalid', '0'.repeat(64)])(`${kind} rejects invalid or stale version %s`, async (value) => {
    const data = form(kind)
    data.set('version', value)
    const before = rows()
    expect(await save(null, data)).toMatchObject({ ok: false })
    expect(rows()).toEqual(before)
  })
  it(`${kind} rejects file values instead of silently clearing text`, async () => {
    const data = form(kind)
    data.set(kind === 'schedule' ? 'image_variation_prompt' : 'bio', new Blob(['Synthetic file']), 'test.txt')
    const before = rows()
    expect(await save(null, data)).toMatchObject({ ok: false })
    expect(rows()).toEqual(before)
  })
  it(`${kind} checks its snapshot only after BEGIN IMMEDIATE`, async () => {
    const data = form(kind)
    const statements: string[] = []
    // Every snapshot read must happen after the IMMEDIATE entry point.
    const prepare = db.prepare.bind(db)
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.startsWith(kind === 'schedule' ? 'SELECT key, value FROM settings' : 'SELECT * FROM personas')) {
        expect(db.inTransaction).toBe(true)
        expect(immediate).toBe(true)
        statements.push(sql)
      }
      return prepare(sql)
    })
    const transaction = db.transaction.bind(db)
    let immediate = false
    const txSpy = vi.spyOn(db, 'transaction').mockImplementation((fn) => {
      const tx = transaction(fn)
      return Object.assign(() => tx(), {
        default: tx.default, deferred: tx.deferred, exclusive: tx.exclusive,
        immediate: () => { immediate = true; return tx.immediate() },
      })
    })
    try {
      expect(await save(null, data)).toMatchObject({ ok: true })
      expect(immediate).toBe(true)
      expect(statements.length).toBeGreaterThan(0)
    } finally { spy.mockRestore(); txSpy.mockRestore() }
  })
}

it.each(['posts_per_day_min', 'min_gap_minutes', 'question_every_days'])('schedule rejects blank numeric field %s', async (key) => {
  const data = form('schedule')
  data.set(key, ' ')
  const before = rows()
  expect(await saveSchedule(null, data)).toMatchObject({ ok: false })
  expect(rows()).toEqual(before)
})

it('schedule fails closed on a snapshot read error', async () => {
  const data = form('schedule')
  const before = rows()
  const prepare = db.prepare.bind(db)
  const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    if (sql === 'SELECT key, value FROM settings') throw new Error('Synthetic read failure')
    return prepare(sql)
  })
  try { await expect(saveSchedule(null, data)).rejects.toThrow('Synthetic read failure') }
  finally { spy.mockRestore() }
  expect(rows()).toEqual(before)
})

it('schedule rolls back the entire replacement on a write error', async () => {
  const data = form('schedule')
  data.set('posts_per_day_min', '0')
  db.exec("CREATE TRIGGER fail_settings BEFORE INSERT ON settings WHEN NEW.key='media_screen_extra_rules' BEGIN SELECT RAISE(ABORT, 'Synthetic write failure'); END")
  const before = rows()
  await expect(saveSchedule(null, data)).rejects.toThrow('Synthetic write failure')
  expect(rows()).toEqual(before)
})

it.each(['auto_publish', 'image_variation_enabled', 'media_screen_enabled'])('schedule requires explicit on/off for %s', async (key) => {
  const data = form('schedule')
  data.set(key, 'false')
  const before = rows()
  expect(await saveSchedule(null, data)).toMatchObject({ ok: false })
  expect(rows()).toEqual(before)
})

it('persona permits explicit clearing and normalizes multiline input before returning the version', async () => {
  const data = form('persona')
  for (const key of personaFields.filter((key) => key !== 'name')) data.set(key, ' ')
  data.set('bio', ' First\r\nSecond\rThird ')
  const result = await savePersona(null, data)
  expect(result).toMatchObject({ ok: true, version: version('persona') })
  expect(getPersona()).toMatchObject({ age: null, job: null, tone: null, interests: null,
    bio: 'First\nSecond\nThird', system_prompt_extra: null })
})

it('persona timestamps alone do not conflict, but deletion and incorrect IDs do', async () => {
  const data = form('persona')
  db.prepare("UPDATE personas SET updated_at='2026-01-16T00:00:00Z'").run()
  expect(await savePersona(null, data)).toMatchObject({ ok: true })
  data.set('persona_id', '2')
  const before = rows()
  expect(await savePersona(null, data)).toMatchObject({ ok: false })
  expect(rows()).toEqual(before)
  data.set('persona_id', '1')
  db.prepare('DELETE FROM personas').run()
  const deleted = rows()
  expect(await savePersona(null, data)).toMatchObject({ ok: false })
  expect(rows()).toEqual(deleted)
})
