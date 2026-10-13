import { expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { addCandidateWorkflow } from '../src/lib/db/candidate-workflow-migration'
import { addPostFeedback } from '../src/lib/db/post-feedback-migration'
import { addAiCalls } from '../src/lib/db/ai-calls-migration'

it('adds progress fields idempotently while preserving existing batch outcomes', () => {
  const db = new Database(':memory:')
  try {
    db.exec("CREATE TABLE candidate_batches(id INTEGER PRIMARY KEY,requested INTEGER,made INTEGER,failed INTEGER,last_error TEXT,created_at TEXT,finished_at TEXT); INSERT INTO candidate_batches VALUES (1,3,2,1,'old error','2026-01-01','2026-01-02')")
    addCandidateWorkflow(db)
    addCandidateWorkflow(db)
    addPostFeedback(db); addAiCalls(db)
    db.prepare("INSERT INTO post_feedback(post_id,content_revision,scope,kind,original_text) VALUES (1,0,'expression','expression_cliche','old text')").run()
    db.prepare("INSERT INTO ai_calls(task,model,started_at,status,input_tokens,output_tokens) VALUES ('write_post','opus','2026-01-01','invalid_output',10,20)").run()
    addPostFeedback(db); addAiCalls(db)
    expect(db.prepare('SELECT original_text FROM post_feedback').get()).toEqual({ original_text: 'old text' })
    expect(db.prepare('SELECT status,input_tokens,output_tokens FROM ai_calls').get()).toEqual({ status: 'invalid_output', input_tokens: 10, output_tokens: 20 })
    expect(db.prepare('SELECT * FROM candidate_batches').get()).toMatchObject({ id: 1, requested: 3, made: 2, failed: 1, last_error: 'old error', finished_at: '2026-01-02', stage: 'completed', cancelled_count: 0 })
  } finally { db.close() }
})
