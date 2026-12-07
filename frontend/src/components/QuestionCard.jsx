import { useState, useRef, useEffect } from 'react';
import { transcribeAudio } from '../lib/api';

export default function QuestionCard({ question, value, onChange, onSubmit, submitting, interviewId, voiceLanguage = 'lv', onVoiceLanguageChange }) {
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState('');
  const [usedVoice, setUsedVoice] = useState(false);
  const recorder = useRef(null);
  const stream = useRef(null);
  const timer = useRef(null);
  const mounted = useRef(true);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const cleanup = () => {
    clearTimeout(timer.current);
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = null;
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (recorder.current?.state === 'recording') {
        recorder.current.onstop = null;
        recorder.current.stop();
      }
      cleanup();
    };
  }, []);
  const stop = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };
  const start = async () => {
    setError('');
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      setError('Šī pārlūkprogramma neatbalsta balss ierakstu. Izmanto Chrome, Safari vai Edge, vai ieraksti atbildi ar tekstu.');
      return;
    }
    setStatus('connecting');
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mounted.current) { mic.getTracks().forEach(track => track.stop()); return; }
      stream.current = mic;
      const mimeType = ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus','audio/webm'].find(t => MediaRecorder.isTypeSupported(t));
      const rec = new MediaRecorder(mic, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32000 });
      recorder.current = rec;
      const chunks = [];
      rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      rec.onerror = () => { cleanup(); if (mounted.current) { setStatus('idle'); setError('Neizdevās ierakstīt balsi. Mēģini vēlreiz.'); } };
      rec.onstop = async () => {
        cleanup();
        if (!mounted.current) return;
        setStatus('processing');
        try {
          const audio = new Blob(chunks, { type: rec.mimeType || chunks[0]?.type || 'audio/webm' });
          if (audio.size > 950 * 1024) throw new Error('Ieraksts ir par garu. Ierunā atbildi īsākos posmos.');
          const text = await transcribeAudio(interviewId, audio, voiceLanguage);
          if (!mounted.current) return;
          changeRef.current(prev => (prev.trim() ? prev.trim() + ' ' : '') + text);
          setUsedVoice(true);
        } catch (err) {
          if (mounted.current) setError(err.message || 'Neizdevās atpazīt balsi.');
        } finally { if (mounted.current) setStatus('idle'); }
      };
      rec.start();
      setStatus('recording');
      timer.current = setTimeout(stop, 90000);
    } catch (err) {
      cleanup();
      if (!mounted.current) return;
      setStatus('idle');
      setError(err.name === 'NotAllowedError' ? 'Mikrofona piekļuve ir liegta. Atļauj mikrofonu pārlūka vietnes iestatījumos un mēģini vēlreiz.' : 'Mikrofons nav pieejams. Pārbaudi, vai tas ir pieslēgts.');
    }
  };
  const busy = status !== 'idle';
  return (
    <div className="card mb-4">
      <p className="text-lg font-medium mb-3">{question}</p>
      <textarea value={value} onChange={e => onChange(e.target.value)} placeholder="Ieraksti vai ierunā atbildi latviski vai angliski..." rows={4} maxLength={2000}
        className="w-full bg-navy border border-white/10 rounded-xl px-4 py-3 text-white placeholder-white/40 focus:outline-none focus:ring-2 focus:ring-primary/50"
        aria-label={`Atbilde: ${question}`} />
      <label className="flex items-center gap-2 text-sm text-white/70 mt-3">Balss valoda
        <select value={voiceLanguage} disabled={busy || submitting} onChange={e => onVoiceLanguageChange?.(e.target.value)} className="bg-navy border border-white/20 rounded-lg p-2 text-white">
          <option value="lv">Latviešu</option><option value="en">English</option>
        </select>
      </label>
      <div className="flex items-center justify-between gap-3 mt-3 flex-wrap">
        <button type="button" onClick={status === 'recording' ? stop : start}
          disabled={submitting || status === 'connecting' || status === 'processing'}
          className={`rounded-xl border px-4 py-3 font-medium disabled:opacity-50 ${status === 'recording' ? 'bg-accent text-white border-accent' : 'bg-white/5 border-white/20'}`}>
          {status === 'recording' ? '⏹ Apturēt ierakstu' : status === 'processing' ? 'Apstrādā balsi…' : status === 'connecting' ? 'Pieslēdz mikrofonu…' : '🎙 Ierunāt atbildi'}
        </button>
        {onSubmit && <button type="button" onClick={() => onSubmit(usedVoice ? 'voice' : 'text')} disabled={submitting || busy || !value.trim()} className="btn-primary disabled:opacity-50">{submitting ? 'Nosūta...' : 'Sūtīt atbildi'}</button>}
      </div>
      {status === 'recording' && <p className="text-accent text-sm mt-2" role="status">Ieraksts notiek. Kad esi pabeidzis, nospied „Apturēt ierakstu”.</p>}
      {status === 'processing' && <p className="text-white/70 text-sm mt-2" role="status">Pārvēršam ierakstu tekstā…</p>}
      {error && <p className="text-red-300 text-sm mt-2" role="alert">{error}</p>}
      <p className="text-white/50 text-xs mt-2">Ieraksti līdz 90 sekundēm vienā reizē. Pēc ieraksta pārbaudi tekstu un nosūti atbildi.</p>
    </div>
  );
}
