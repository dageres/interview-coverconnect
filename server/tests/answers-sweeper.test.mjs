// Checks that the answers sweeper emails every unsent answer exactly once.
// Uses a temp SQLite file and a fake SMTP server: nothing leaves the machine.
//   node server/tests/answers-sweeper.test.mjs
import net from 'net';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dir = mkdtempSync(join(tmpdir(), 'sweeper-test-'));
process.env.INTERVIEW_DB_PATH = join(dir, 'test.db');

// --- fake SMTP server that records messages ---
const mails = [];
const smtp = net.createServer((sock) => {
  let data = false, buf = '', cur = { rcpt: [], body: '' };
  sock.write('220 fake ESMTP\r\n');
  sock.on('data', (chunk) => {
    buf += chunk.toString();
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data) {
        if (line === '.') { data = false; mails.push(cur); cur = { rcpt: [], body: '' }; sock.write('250 queued\r\n'); }
        else cur.body += line + '\n';
        continue;
      }
      const cmd = line.slice(0, 4).toUpperCase();
      if (cmd === 'EHLO') sock.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
      else if (cmd === 'AUTH') sock.write('235 ok\r\n');
      else if (cmd === 'MAIL') sock.write('250 ok\r\n');
      else if (cmd === 'RCPT') { cur.rcpt.push(line); sock.write('250 ok\r\n'); }
      else if (cmd === 'DATA') { data = true; sock.write('354 go\r\n'); }
      else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
      else sock.write('250 ok\r\n');
    }
  });
});
await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = String(smtp.address().port);
process.env.SMTP_USER = 'u';
process.env.SMTP_PASS = 'p';
process.env.SMTP_FROM = 'Test <test@example.com>';

const { default: db } = await import('../db.js');
const { sweepAnswers } = await import('../services/answers-sweeper.js');

let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log(c ? 'PASS' : 'FAIL', m); };

const addInterview = (id, name, status, ago) =>
  db.prepare(`INSERT INTO interviews (id, participant_name, status, created_at, updated_at) VALUES (?, ?, ?, datetime('now', ?), datetime('now', ?))`)
    .run(id, name, status, ago, ago);
const addAnswer = (iid, q, a, ago) =>
  db.prepare(`INSERT INTO answers (interview_id, topic, question, answer, created_at) VALUES (?, 'intro', ?, ?, datetime('now', ?))`)
    .run(iid, q, a, ago);

addInterview('idle-unfinished', 'Anna', 'in_progress', '-3 hours');
addAnswer('idle-unfinished', 'Kas tu esi?', 'Esmu Anna <b>', '-2 hours');
addAnswer('idle-unfinished', 'Ko tu dari?', 'Programmēju', '-2 hours');
addInterview('active', 'Bruno', 'in_progress', '-10 minutes');
addAnswer('active', 'Q1', 'still talking', '-5 minutes');
addInterview('finished', 'Clara', 'approved', '-3 hours');
addAnswer('finished', 'Q1', 'Clara answer', '-2 hours');
db.prepare(`INSERT INTO profiles (interview_id, name, intro) VALUES ('finished', 'Clara', 'Intro text')`).run();
addInterview('done-before', 'Dan', 'approved', '-5 hours');
addAnswer('done-before', 'Q1', 'old', '-5 hours');
db.prepare(`UPDATE interviews SET answers_emailed_at = datetime('now', '-4 hours') WHERE id = 'done-before'`).run();
addInterview('no-answers', 'Eve', 'in_progress', '-5 hours');
addInterview('just-finished', 'Fay', 'content_ready', '-8 minutes');
addAnswer('just-finished', 'Q1', 'Fay fresh answer', '-6 minutes');
db.prepare(`INSERT INTO profiles (interview_id, name, intro) VALUES ('just-finished', 'Fay', 'Intro')`).run();

const r1 = await sweepAnswers({ log: { log() {}, error: console.error } });
ok(r1.sent === 3, `first sweep sent ${r1.sent} (want 3: idle unfinished + finished + just finished)`);
ok(mails.map(decoded).some((b) => /Fay fresh answer/.test(b)), 'just-finished interview is sent without waiting for idle');
ok(mails.every((m) => m.rcpt.some((r) => r.includes('sintija.markus@startschool.org'))), 'all mail goes to sintija.markus@startschool.org');
const anna = mails.find((m) => /Anna/.test(m.body));
ok(anna && /unfinished/i.test(anna.body) && /Programm/.test(anna.body) && /Kas tu esi/.test(anna.body), 'unfinished email carries every question and answer');
ok(anna && !/Esmu Anna <b>/.test(anna.body.split('Content-Type: text/html')[1] || ''), 'answers are HTML-escaped in the html part');
function decoded(m) { return m.body + m.body.split(/\n\n/).map((p) => { try { return Buffer.from(p.replace(/\s+/g, ""), "base64").toString("utf8"); } catch { return ""; } }).join("\n"); }
const clara = mails.map(decoded).find((b) => /Clara answer/.test(b));
ok(clara && /ALL ANSWERS/.test(clara) && /Clara answer/.test(clara), 'finished interview gets profile email with all answers');
ok(!mails.some((m) => /Bruno|Dan|Eve/.test(m.body)), 'active, already-emailed and empty interviews are not sent');

const r2 = await sweepAnswers({ log: { log() {}, error: console.error } });
ok(r2.sent === 0, 'second sweep sends nothing');

// Participant returns and answers more after the email -> emailed again once idle.
addAnswer('idle-unfinished', 'Q3', 'late answer', '-61 minutes');
db.prepare(`UPDATE interviews SET answers_emailed_at = datetime('now', '-90 minutes') WHERE id = 'idle-unfinished'`).run();
const r3 = await sweepAnswers({ log: { log() {}, error: console.error } });
ok(r3.sent === 1 && /late answer/.test(mails.at(-1).body), 'new answers after an email are sent again');

smtp.close();
db.close();
rmSync(dir, { recursive: true, force: true });
console.log(fails ? `${fails} FAILED` : 'ALL PASS');
process.exit(fails ? 1 : 0);
