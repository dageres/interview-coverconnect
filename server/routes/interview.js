import { Router, raw } from 'express';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import db from '../db.js';
import { generateQuestions, generateFollowUp, generateProfile, TOPICS } from '../services/ai.js';
import { sendProfileEmail } from '../services/email.js';

const router = Router();
const TOPIC_KEYS = TOPICS.map((t) => t.key);
const MAX_ANSWER_LENGTH = 2000;
const MAX_ANSWERS_PER_INTERVIEW = 60;

// Rate limiter: 10 starts per hour per IP
const rateLimitMap = new Map();
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60 * 60 * 1000;

// Answer rate limiter: 30 per minute per IP
const answerLimitMap = new Map();
const ANSWER_LIMIT = 30;
const ANSWER_WINDOW_MS = 60 * 1000;

// Generate rate limiter: 3 per hour per interview
const generateLimitMap = new Map();
const GENERATE_LIMIT = 3;
const GENERATE_WINDOW_MS = 60 * 60 * 1000;

function checkLimit(map, key, limit, windowMs) {
  const now = Date.now();
  const timestamps = (map.get(key) || []).filter((t) => now - t < windowMs);
  map.set(key, timestamps);
  if (timestamps.length >= limit) return false;
  timestamps.push(now);
  return true;
}

function verifyResumeToken(req, interview) {
  const token = req.headers['x-resume-token'];
  if (!token || token !== interview.resume_token) {
    return false;
  }
  return true;
}

// POST /api/interview/start
router.post('/start', async (req, res) => {
  if (!checkLimit(rateLimitMap, req.ip, RATE_LIMIT, RATE_WINDOW_MS)) {
    return res.status(429).json({ error: 'Too many interviews started. Try again later.' });
  }

  try {
    const id = uuidv4();
    const language = req.body.language === 'en' ? 'en' : 'lv';
    const resumeToken = crypto.randomBytes(32).toString('hex');

    db.prepare('INSERT INTO interviews (id, language, resume_token) VALUES (?, ?, ?)').run(
      id, language, resumeToken
    );

    const questions = await generateQuestions('intro', [], language);

    db.prepare(
      'INSERT INTO chat_messages (interview_id, role, content, topic) VALUES (?, ?, ?, ?)'
    ).run(id, 'assistant', JSON.stringify(questions), 'intro');

    res.json({
      interviewId: id,
      resumeToken,
      firstQuestions: questions,
      currentTopic: 'intro',
      progress: 0,
    });
  } catch (err) {
    console.error('Error starting interview:', err.message);
    res.status(500).json({ error: 'Failed to start interview' });
  }
});

// POST /api/interview/:id/answer
router.post('/:id/answer', async (req, res) => {
  const { id } = req.params;
  const { answer, topic, source, skip } = req.body;

  if (skip !== true && (!answer || typeof answer !== 'string')) {
    return res.status(400).json({ error: 'answer is required' });
  }
  if (!topic || !TOPIC_KEYS.includes(topic)) {
    return res.status(400).json({ error: 'Invalid topic' });
  }

  const cleanAnswer = skip === true ? '' : answer.slice(0, MAX_ANSWER_LENGTH).trim();
  if (!cleanAnswer && skip !== true) return res.status(400).json({ error: 'Answer is empty' });

  const interview = db.prepare('SELECT * FROM interviews WHERE id = ?').get(id);
  if (!interview) return res.status(404).json({ error: 'Interview not found' });
  if (!verifyResumeToken(req, interview)) {
    return res.status(403).json({ error: 'Invalid resume token' });
  }
  if (interview.status !== 'in_progress') {
    return res.status(400).json({ error: 'Interview is not in progress' });
  }

  if (!checkLimit(answerLimitMap, req.ip, ANSWER_LIMIT, ANSWER_WINDOW_MS)) {
    return res.status(429).json({ error: 'Too many answers. Slow down.' });
  }

  const totalAnswers = db.prepare('SELECT COUNT(*) as c FROM answers WHERE interview_id = ?').get(id).c;
  if (totalAnswers >= MAX_ANSWERS_PER_INTERVIEW) {
    return res.status(400).json({ error: 'Maximum answers reached for this interview' });
  }

  const answerSource = source === 'voice' ? 'voice' : 'text';

  const lastAssistantMsg = db.prepare(
    "SELECT content, topic FROM chat_messages WHERE interview_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1"
  ).get(id);
  if (!lastAssistantMsg || lastAssistantMsg.topic !== topic || lastAssistantMsg.content === '[]') {
    return res.status(409).json({ error: 'Intervijas tēma jau pabeigta. Atsvaidzini lapu.' });
  }
  let question = '';
  try { question = JSON.parse(lastAssistantMsg.content).join(' / '); } catch {}
  try {
    const currentTopicIndex = TOPIC_KEYS.indexOf(topic);
    const allTopicsCovered = currentTopicIndex === TOPIC_KEYS.length - 1;
    const nextTopic = allTopicsCovered ? topic : TOPIC_KEYS[currentTopicIndex + 1];
    const nextQuestions = allTopicsCovered ? [] : await generateQuestions(nextTopic);
    db.transaction(() => {
      if (skip !== true) {
        db.prepare('INSERT INTO answers (interview_id, topic, question, answer, answer_source) VALUES (?, ?, ?, ?, ?)').run(id, topic, question, cleanAnswer, answerSource);
        db.prepare('INSERT INTO chat_messages (interview_id, role, content, topic) VALUES (?, ?, ?, ?)').run(id, 'user', cleanAnswer, topic);
      }
      db.prepare('INSERT INTO chat_messages (interview_id, role, content, topic) VALUES (?, ?, ?, ?)').run(id, 'assistant', JSON.stringify(nextQuestions), nextTopic);
      db.prepare("UPDATE interviews SET updated_at = datetime('now') WHERE id = ?").run(id);
    })();
    const progress = Math.round(((currentTopicIndex + 1) / TOPICS.length) * 100);
    const answersCount = db.prepare('SELECT COUNT(*) AS c FROM answers WHERE interview_id = ?').get(id).c;
    res.json({ nextQuestions, currentTopic: nextTopic, progress, allTopicsCovered, answersCount });
  } catch (err) {
    console.error('Error processing answer:', err.message);
    res.status(500).json({ error: 'Failed to process answer' });
  }
});

// GET /api/interview/:id
router.get('/:id', (req, res) => {
  const { id } = req.params;
  const interview = db.prepare('SELECT * FROM interviews WHERE id = ?').get(id);
  if (!interview) return res.status(404).json({ error: 'Interview not found' });
  if (!verifyResumeToken(req, interview)) {
    return res.status(403).json({ error: 'Invalid resume token' });
  }

  const answers = db.prepare('SELECT * FROM answers WHERE interview_id = ? ORDER BY id').all(id);
  const lastAssistantMsg = db.prepare(
    "SELECT content, topic FROM chat_messages WHERE interview_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1"
  ).get(id);
  const currentTopic = lastAssistantMsg?.topic || 'intro';
  let lastQuestions = [];
  if (lastAssistantMsg) {
    try { lastQuestions = JSON.parse(lastAssistantMsg.content); } catch {}
  }
  const allTopicsCovered = currentTopic === TOPIC_KEYS.at(-1) && lastQuestions.length === 0;
  const progress = allTopicsCovered ? 100 : Math.round(Math.max(0, TOPIC_KEYS.indexOf(currentTopic)) / TOPICS.length * 100);

  const draft = interview.status === 'content_ready' ? db.prepare('SELECT * FROM profiles WHERE interview_id = ?').get(id) : null;
  const profile = draft ? { ...draft } : null;
  if (profile) for (const key of ['did_you_know','ask_me_about','experience','life_at_glance','dreams','inspirations']) { try { profile[key] = JSON.parse(profile[key] || '[]'); } catch { profile[key] = []; } }
  res.json({
    profile,
    originalAnswers: answers.map(({ topic, question, answer }) => ({ topic, question, answer })),
    id: interview.id,
    participantName: interview.participant_name,
    status: interview.status,
    language: interview.language,
    answersCount: answers.length,
    currentTopic,
    progress,
    allTopicsCovered,
    questions: lastQuestions,
    createdAt: interview.created_at,
    updatedAt: interview.updated_at,
  });
});

// Bounded audio transcription for an authenticated interview.
const transcriptionLimits = new Map();
router.post('/:id/transcribe', raw({ type: 'audio/*', limit: '950kb' }), async (req, res) => {
  const interview = db.prepare('SELECT * FROM interviews WHERE id = ?').get(req.params.id);
  if (!interview || !verifyResumeToken(req, interview)) return res.status(403).json({ error: 'Intervijas sesija nav derīga.' });
  if (interview.status !== 'in_progress') return res.status(400).json({ error: 'Intervija vairs nav aktīva.' });
  if (!checkLimit(transcriptionLimits, req.ip, 20, 60000)) return res.status(429).json({ error: 'Pārāk daudz ierakstu. Mēģini pēc brīža.' });
  if (!Buffer.isBuffer(req.body) || req.body.length < 100) return res.status(400).json({ error: 'Ieraksts ir tukšs. Mēģini vēlreiz.' });
  if (!process.env.DEEPGRAM_API_KEY) return res.status(503).json({ error: 'Balss pakalpojums šobrīd nav pieejams.' });
  const type = (req.get('content-type') || '').split(';')[0];
  if (!['audio/webm','audio/ogg','audio/mp4','audio/wav','audio/x-wav','audio/mpeg','audio/aac'].includes(type)) return res.status(400).json({ error: 'Neatbalstīts audio formāts.' });
  try {
    const language = req.query.language === 'en' ? 'en' : 'lv';
    const response = await fetch('https://api.deepgram.com/v1/listen?model=nova-2&language=' + language + '&smart_format=true', {
      method: 'POST',
      headers: { Authorization: 'Token ' + process.env.DEEPGRAM_API_KEY, 'Content-Type': type },
      body: req.body,
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      console.error('Transcription service status:', response.status);
      return res.status(502).json({ error: 'Neizdevās atpazīt runu. Mēģini vēlreiz vai ievadi atbildi ar tekstu.' });
    }
    const result = await response.json();
    const transcript = result.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim();
    if (!transcript) return res.status(422).json({ error: 'Runu neizdevās saklausīt. Pārbaudi mikrofonu un mēģini vēlreiz.' });
    res.json({ transcript });
  } catch (err) {
    console.error('Transcription error:', err.message);
    res.status(502).json({ error: 'Balss pakalpojums nav pieejams. Mēģini vēlreiz.' });
  }
});

// Optional portrait; authenticated via the interview resume token.
router.post('/:id/photo', raw({ type: 'image/jpeg', limit: '1mb' }), (req, res) => {
  const interview = db.prepare('SELECT * FROM interviews WHERE id = ?').get(req.params.id);
  if (!interview || !verifyResumeToken(req, interview)) return res.status(403).json({ error: 'Invalid interview' });
  if (!['in_progress', 'content_ready'].includes(interview.status)) return res.status(400).json({ error: 'Interview already approved' });
  const image = req.body;
  if (!Buffer.isBuffer(image) || image.length < 4 || image[0] !== 255 || image[1] !== 216 || image[image.length - 2] !== 255 || image[image.length - 1] !== 217) {
    return res.status(400).json({ error: 'Nepieciešams JPEG attēls.' });
  }
  const photo = 'data:image/jpeg;base64,' + image.toString('base64');
  db.prepare('UPDATE interviews SET portrait = ? WHERE id = ?').run(photo, interview.id);
  db.prepare('UPDATE profiles SET photo_url = ? WHERE interview_id = ?').run(photo, interview.id);
  res.json({ ok: true });
});

// POST /api/interview/:id/generate
router.post('/:id/generate', async (req, res) => {
  const { id } = req.params;
  const interview = db.prepare('SELECT * FROM interviews WHERE id = ?').get(id);
  if (!interview) return res.status(404).json({ error: 'Interview not found' });
  if (!verifyResumeToken(req, interview)) {
    return res.status(403).json({ error: 'Invalid resume token' });
  }

  // Only allow generation from in_progress or content_ready (re-generate)
  if (!['in_progress', 'content_ready'].includes(interview.status)) {
    return res.status(400).json({ error: 'Profile already approved or published. Contact admin to change.' });
  }

  if (!checkLimit(generateLimitMap, id, GENERATE_LIMIT, GENERATE_WINDOW_MS)) {
    return res.status(429).json({ error: 'Too many generate requests. Try again later.' });
  }

  const answers = db.prepare('SELECT * FROM answers WHERE interview_id = ? ORDER BY id').all(id);
  if (answers.length === 0) {
    return res.status(400).json({ error: 'No answers recorded yet' });
  }

  const participantName = interview.participant_name || req.body.participantName || 'Participant';

  try {
    if (req.body.participantName && !interview.participant_name) {
      db.prepare('UPDATE interviews SET participant_name = ? WHERE id = ?').run(
        String(req.body.participantName).slice(0, 200), id
      );
    }

    const profile = await generateProfile(answers, participantName);

    const existing = db.prepare('SELECT id FROM profiles WHERE interview_id = ?').get(id);
    if (existing) {
      db.prepare(`
        UPDATE profiles SET
          name = ?, intro = ?, motto = ?, did_you_know = ?, ask_me_about = ?,
          superpower_title = ?, superpower_description = ?, experience = ?,
          life_at_glance = ?, dreams = ?, inspirations = ?,
          updated_at = datetime('now')
        WHERE interview_id = ?
      `).run(
        profile.name, profile.intro, profile.motto,
        JSON.stringify(profile.did_you_know), JSON.stringify(profile.ask_me_about),
        profile.superpower_title, profile.superpower_description,
        JSON.stringify(profile.experience), JSON.stringify(profile.life_at_glance),
        JSON.stringify(profile.dreams), JSON.stringify(profile.inspirations), id
      );
    } else {
      db.prepare(`
        INSERT INTO profiles (
          interview_id, name, intro, motto, did_you_know, ask_me_about,
          superpower_title, superpower_description, experience,
          life_at_glance, dreams, inspirations
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, profile.name, profile.intro, profile.motto,
        JSON.stringify(profile.did_you_know), JSON.stringify(profile.ask_me_about),
        profile.superpower_title, profile.superpower_description,
        JSON.stringify(profile.experience), JSON.stringify(profile.life_at_glance),
        JSON.stringify(profile.dreams), JSON.stringify(profile.inspirations)
      );
    }

    db.prepare("UPDATE interviews SET status = 'content_ready', updated_at = datetime('now') WHERE id = ?").run(id);

    if (interview.portrait) db.prepare('UPDATE profiles SET photo_url = ? WHERE interview_id = ?').run(interview.portrait, id);
    res.json({ profile: { ...profile, photo_url: interview.portrait || null }, originalAnswers: answers.map(({ topic, question, answer }) => ({ topic, question, answer })) });
  } catch (err) {
    console.error('Error generating profile:', err.message);
    res.status(500).json({ error: 'Failed to generate profile' });
  }
});

// POST /api/interview/:id/approve
router.post('/:id/approve', async (req, res) => {
  const { id } = req.params;
  const interview = db.prepare('SELECT * FROM interviews WHERE id = ?').get(id);
  if (!interview) return res.status(404).json({ error: 'Interview not found' });
  if (!verifyResumeToken(req, interview)) {
    return res.status(403).json({ error: 'Invalid resume token' });
  }

  if (interview.status !== 'content_ready') {
    return res.status(400).json({ error: 'Profile must be in content_ready state to approve' });
  }

  const existingProfile = db.prepare('SELECT photo_url FROM profiles WHERE interview_id = ?').get(id);
  if (!existingProfile?.photo_url && req.body?.photoLater !== true) return res.status(400).json({ error: 'Pievieno portreta foto vai apstiprini, ka nosūtīsi to e-pastā vēlāk.' });
  const edited = req.body?.profile;
  if (edited && typeof edited === 'object') {
    const strings = ['intro', 'motto', 'superpower_title', 'superpower_description'];
    const lists = ['did_you_know', 'ask_me_about', 'life_at_glance', 'dreams', 'inspirations'];
    const updates = [], values = [];
    for (const field of strings) if (typeof edited[field] === 'string') { updates.push(field + ' = ?'); values.push(edited[field].slice(0, 1000)); }
    for (const field of lists) if (Array.isArray(edited[field])) { updates.push(field + ' = ?'); values.push(JSON.stringify(edited[field].filter(x => typeof x === 'string').slice(0, 8).map(x => x.slice(0, 500)))); }
    if (Array.isArray(edited.experience)) {
      updates.push('experience = ?'); values.push(JSON.stringify(edited.experience.slice(0, 8).map(x => ({title: String(x?.title || '').slice(0, 200), description: String(x?.description || '').slice(0, 500)})).filter(x => x.title || x.description)));
    }
    if (updates.length) db.prepare('UPDATE profiles SET ' + updates.join(', ') + ' WHERE interview_id = ?').run(...values, id);
  }
  db.prepare("UPDATE interviews SET status = 'approved', updated_at = datetime('now') WHERE id = ?").run(id);
  const savedProfile = db.prepare('SELECT * FROM profiles WHERE interview_id = ?').get(id);
  const answers = db.prepare('SELECT * FROM answers WHERE interview_id = ? ORDER BY id').all(id);
  try {
    const sent = await sendProfileEmail(savedProfile, id, answers);
    if (sent) db.prepare("UPDATE interviews SET answers_emailed_at = datetime('now') WHERE id = ?").run(id);
  } catch (err) { console.error('Failed to send approved profile email:', err.message); }
  res.json({ status: 'approved' });
});

export default router;
