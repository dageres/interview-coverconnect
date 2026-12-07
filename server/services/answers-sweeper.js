// Makes sure every answer reaches StartSchool (sintija.markus@startschool.org).
//
// Every SWEEP_EVERY_MS, finds interviews whose latest answers have not been
// emailed yet: finished ones (profile exists) right away, unfinished ones once
// quiet for IDLE_MINUTES (so we do not email someone mid-interview). If a profile exists it sends the profile email with
// all answers, otherwise an "unfinished" email with the answers so far.
// interviews.answers_emailed_at records the last successful send, so a
// participant who comes back and answers more gets emailed again.

import db from '../db.js';
import { isEmailConfigured, sendAnswersEmail, sendProfileEmail } from './email.js';

const SWEEP_EVERY_MS = 10 * 60 * 1000;
const IDLE_MINUTES = parseInt(process.env.ANSWERS_EMAIL_IDLE_MINUTES, 10) || 60;

const pendingSql = `
  SELECT i.*, MAX(a.created_at) AS last_answer_at
  FROM interviews i
  JOIN answers a ON a.interview_id = i.id
  GROUP BY i.id
  HAVING (i.answers_emailed_at IS NULL OR MAX(a.created_at) > i.answers_emailed_at)
     AND (
       -- finished (profile exists): send now; unfinished: wait until idle
       EXISTS (SELECT 1 FROM profiles p WHERE p.interview_id = i.id)
       OR MAX(COALESCE(i.updated_at, i.created_at), MAX(a.created_at)) <= datetime('now', ?)
     )
  ORDER BY i.created_at
`;

let running = false;

export async function sweepAnswers({ log = console } = {}) {
  if (running || !isEmailConfigured()) return { sent: 0, skipped: !isEmailConfigured() };
  running = true;
  let sent = 0;
  try {
    const pending = db.prepare(pendingSql).all(`-${IDLE_MINUTES} minutes`);
    for (const interview of pending) {
      const answers = db.prepare('SELECT * FROM answers WHERE interview_id = ? ORDER BY id').all(interview.id);
      const profile = db.prepare('SELECT * FROM profiles WHERE interview_id = ?').get(interview.id);
      try {
        const ok = profile
          ? await sendProfileEmail(profile, interview.id, answers)
          : await sendAnswersEmail(interview, answers);
        if (ok) {
          db.prepare("UPDATE interviews SET answers_emailed_at = datetime('now') WHERE id = ?").run(interview.id);
          sent++;
          log.log(`Answers emailed for interview ${interview.id} (${answers.length} answers, ${profile ? 'profile' : 'unfinished'})`);
        }
      } catch (err) {
        log.error(`Answers email failed for interview ${interview.id}: ${err.message}`);
      }
    }
  } finally {
    running = false;
  }
  return { sent };
}

export function startAnswersSweeper() {
  if (!isEmailConfigured()) {
    console.warn('SMTP not configured — answers sweeper not started');
    return;
  }
  const run = () => sweepAnswers().catch((err) => console.error('Answers sweep error:', err.message));
  setTimeout(run, 30 * 1000).unref();
  setInterval(run, SWEEP_EVERY_MS).unref();
  console.log(`Answers sweeper on: emails answers idle ${IDLE_MINUTES}+ min to StartSchool`);
}
