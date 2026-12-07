import { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import QuestionCard from '../components/QuestionCard';
import {
  startInterview,
  submitAnswer,
  getInterview,
  generateProfile,
  approveProfile,
  uploadPortrait,
  getStoredInterview,
  clearStoredInterview,
} from '../lib/api';

const TOPIC_KEYS = ['intro', 'experience', 'did_you_know', 'ask_me_about', 'superpower', 'beyond_work', 'dreams'];
const TOPIC_LABELS = {
  intro: 'Iepazīsimies!',
  experience: 'Tavs līdzšinējais ceļš',
  did_you_know: 'Vai Tu zināji?',
  ask_me_about: 'Pajautā man par...',
  superpower: 'Tava superspēja',
  beyond_work: 'Dzīve ārpus darba',
  dreams: 'Sapņi, ieceres un vēlmes',
};

export default function Interview() {
  const { id: urlId } = useParams();
  const navigate = useNavigate();

  const [step, setStep] = useState('intro'); // 'intro' | 'questions' | 'name' | 'generating' | 'review' | 'done'
  const [name, setName] = useState('');
  const [answersCount, setAnswersCount] = useState(0);
  const [originalAnswers, setOriginalAnswers] = useState([]);
  const [portrait, setPortrait] = useState(null);
  const [photoLater, setPhotoLater] = useState(false);
  const [voiceLanguage, setVoiceLanguage] = useState('lv');
  const [photoPreview, setPhotoPreview] = useState('');
  const [photoBusy, setPhotoBusy] = useState(false);
  const [interviewId, setInterviewId] = useState(null);
  const [currentTopic, setCurrentTopic] = useState(TOPIC_KEYS[0]);
  const [progress, setProgress] = useState(0);
  const [allTopicsCovered, setAllTopicsCovered] = useState(false);
  const [questions, setQuestions] = useState([]);
  const [answers, setAnswers] = useState({});
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  // Resume an existing interview from the stored interviewId + resumeToken
  useEffect(() => {
    const stored = getStoredInterview();
    const id = urlId || stored.interviewId;
    if (!id) return;
    if (!stored.resumeToken) {
      clearStoredInterview();
      return;
    }
    let cancelled = false;

    async function resume() {
      setLoading(true);
      setError(null);
      try {
        const data = await getInterview(id);
        if (cancelled) return;
        setInterviewId(id);
        setName(data.participantName || '');
        setAnswersCount(data.answersCount || 0);
        setOriginalAnswers(data.originalAnswers || []);
        setCurrentTopic(data.currentTopic);
        setProgress(data.progress);
        setAllTopicsCovered(data.allTopicsCovered);
        setQuestions(data.questions || []);

        if (data.status === 'approved' || data.status === 'published') {
          setStep('done');
        } else if (data.status === 'content_ready' && data.profile) {
          setProfile(data.profile);
          setStep('review');
        } else if (data.status === 'content_ready') {
          setStep('name');
        } else {
          setStep('questions');
        }
        if (!urlId) navigate(`/interview/${id}`, { replace: true });
      } catch (err) {
        if (cancelled) return;
        if (err.status === 403 || err.status === 404) {
          clearStoredInterview();
          if (urlId) navigate('/interview', { replace: true });
        } else {
          setError(err.message);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    resume();
    return () => { cancelled = true; };
  }, [urlId, navigate]);

  const handleStart = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await startInterview();
      setInterviewId(data.interviewId);
      setQuestions(data.firstQuestions || []);
      setCurrentTopic(data.currentTopic);
      setProgress(data.progress);
      setAllTopicsCovered(false);
      setAnswers({});
      setStep('questions');
      navigate(`/interview/${data.interviewId}`, { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleAnswerChange = useCallback((qIndex) => {
    return (valueOrFn) => {
      setAnswers((prev) => {
        const current = prev[qIndex] || '';
        const next = typeof valueOrFn === 'function' ? valueOrFn(current) : valueOrFn;
        return { ...prev, [qIndex]: next };
      });
    };
  }, []);

  // Sends ONE answer; the response replaces the question list.
  const handleSubmitAnswer = async (qIndex, source, skip = false) => {
    const answer = (answers[qIndex] || '').trim();
    if (!answer && !skip) return;
    setLoading(true);
    setError(null);
    try {
      const data = await submitAnswer(interviewId, { answer, topic: currentTopic, source, skip });
      setQuestions(data.nextQuestions || []);
      setAnswersCount(data.answersCount || 0);
      setCurrentTopic(data.currentTopic);
      setProgress(data.progress);
      setAllTopicsCovered(data.allTopicsCovered);
      setAnswers({});
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handlePhoto = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPhotoBusy(true); setError(null);
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('Foto nedrīkst pārsniegt 20 MB.');
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close();
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.8));
      if (!blob || blob.size > 1024 * 1024) throw new Error('Neizdevās sagatavot foto.');
      setPortrait(blob);
      setPhotoLater(false);
      const preview = canvas.toDataURL('image/jpeg', 0.8);
      setPhotoPreview(preview);
      if (step === 'review') {
        await uploadPortrait(interviewId, blob);
        setProfile(prev => ({ ...prev, photo_url: preview }));
      }
    } catch (err) { setError(err.message || 'Izvēlies JPG vai PNG foto.'); }
    finally { setPhotoBusy(false); }
  };

  const handleGenerate = async (e) => {
    e.preventDefault();
    if (!name.trim() || (!portrait && !photoLater && !photoPreview)) return;
    setStep('generating');
    setLoading(true);
    setError(null);
    try {
      if (portrait) await uploadPortrait(interviewId, portrait);
      const data = await generateProfile(interviewId, name.trim());
      setProfile(data.profile);
      setOriginalAnswers(data.originalAnswers || []);
      setStep('review');
    } catch (err) {
      setError(err.message);
      setStep('name');
    } finally {
      setLoading(false);
    }
  };

  const handleApprove = async () => {
    setLoading(true);
    setError(null);
    try {
      const { photo_url, name, ...editable } = profile;
      for (const k of Object.keys(editable)) if (Array.isArray(editable[k]) && k !== 'experience') editable[k] = editable[k].filter(x => x.trim());
      await approveProfile(interviewId, editable, photoLater);
      clearStoredInterview();
      setStep('done');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const hasProfileContent = profile && ['intro','motto','did_you_know','ask_me_about','superpower_title','superpower_description','experience','life_at_glance','dreams','inspirations'].some(key => Array.isArray(profile[key]) ? profile[key].some(item => typeof item === 'string' ? item.trim() : item?.title?.trim() || item?.description?.trim()) : profile[key]?.trim());
  const topicIndex = Math.max(0, TOPIC_KEYS.indexOf(currentTopic));
  const topicLabel = TOPIC_LABELS[currentTopic] || '';
  // Resumed interviews have no stored questions; offer one open prompt for the current topic.
  const shownQuestions = questions.length
    ? questions
    : [`Turpini stāstīt par tēmu "${topicLabel}"`];

  return (
    <div className="min-h-screen">
      {/* Header */}
      <header className="border-b border-white/10 py-4">
        <div className="max-w-3xl mx-auto px-4 flex items-center justify-between">
          <button
            onClick={() => navigate('/')}
            className="text-white/60 hover:text-white text-sm font-medium transition-colors"
            aria-label="Atpakaļ uz sākumu"
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-5 h-5 inline mr-1">
              <path fillRule="evenodd" d="M17 10a.75.75 0 0 1-.75.75H5.612l4.158 3.96a.75.75 0 1 1-1.04 1.08l-5.5-5.25a.75.75 0 0 1 0-1.08l5.5-5.25a.75.75 0 0 1 1.04 1.08L5.612 9.25H16.25A.75.75 0 0 1 17 10Z" clipRule="evenodd" />
            </svg>
            Sākums
          </button>
          <span className="text-white/40 text-sm">StartSchool Human Map</span>
        </div>
      </header>

      <main className="max-w-3xl mx-auto px-4 py-8">
        {error && (
          <div className="bg-red-500/10 border border-red-500/30 text-red-300 rounded-xl px-4 py-3 mb-6 text-sm">
            {error}
          </div>
        )}

        {/* Step: Intro */}
        {step === 'intro' && (
          <div className="max-w-md mx-auto text-center">
            <h1 className="text-3xl font-bold mb-2">Sveiki!</h1>
            <p className="text-white/60 mb-8">Šī ir īsa, aptuveni 5 minūšu intervija, kas palīdzēs izveidot Tavu personīgo StartSchool Human Map. Atbildi brīvi, latviski vai angliski — ar tekstu vai balsi. Nav pareizu vai nepareizu atbilžu, un Tev nav jāatbild uz visiem jautājumiem. Esi Tu pats!</p>
            <button
              onClick={handleStart}
              disabled={loading}
              className="btn-primary w-full disabled:opacity-50"
            >
              {loading ? 'Lūdzu uzgaidiet...' : 'Sākt interviju'}
            </button>
          </div>
        )}

        {/* Step: Questions */}
        {step === 'questions' && (
          <div>
            {/* Progress bar */}
            <div className="mb-8">
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm text-white/60">
                  Tēma {topicIndex + 1} / {TOPIC_KEYS.length}
                </span>
                <span className="text-sm font-medium text-primary">{topicLabel}</span>
              </div>
              <div className="w-full bg-navy-light rounded-full h-2">
                <div
                  className="bg-gradient-to-r from-primary to-accent h-2 rounded-full transition-all duration-500"
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>

            {allTopicsCovered ? (
              <div className="card text-center">
                <p className="text-white/70 mb-4">Intervija pabeigta! {answersCount === 0 ? 'Lai izveidotu profilu, nepieciešama vismaz viena atbilde.' : 'Laiks izveidot Tavu Human Map.'}</p>
                {answersCount > 0 ? <button onClick={() => setStep('name')} className="btn-accent">Izveidot profilu</button> : <button onClick={() => { clearStoredInterview(); window.location.assign('/interview'); }} className="btn-accent">Sākt no jauna</button>}
              </div>
            ) : (
              <>
                <p className="text-sm text-white/60 mb-3">Atbildi latviski vai angliski uz tik daudziem jautājumiem, cik vēlies, vienā īsā atbildē. Vari arī izlaist tēmu.</p>
                <div className="mb-3 space-y-2">{shownQuestions.map((q, i) => <p key={i} className="text-white/90">• {q}</p>)}</div>
                <QuestionCard voiceLanguage={voiceLanguage} onVoiceLanguageChange={setVoiceLanguage} interviewId={interviewId} key={currentTopic} question="Tava atbilde" value={answers[0] || ''} onChange={handleAnswerChange(0)} onSubmit={(source) => handleSubmitAnswer(0, source)} submitting={loading} />
                <div className="flex flex-wrap gap-4 justify-between">
                  <button disabled={loading} onClick={() => handleSubmitAnswer(0, 'text', true)} className="text-sm text-white/60 hover:text-white">Izlaist tēmu →</button>
                  {answersCount > 0 && <button disabled={loading} onClick={() => setStep('name')} className="text-sm text-accent">Pabeigt interviju</button>}
                </div>
              </>
            )}
          </div>
        )}

        {/* Step: Name (asked before generating) */}
        {step === 'name' && (
          <div className="max-w-md mx-auto text-center">
            <h1 className="text-3xl font-bold mb-2">Gandrīz gatavs!</h1>
            <p className="text-white/60 mb-8">Ievadi savu vārdu un pievieno portreta foto. Tas nepieciešams Human Map plakātam.</p>
            <form onSubmit={handleGenerate}>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Tavs vārds"
                className="w-full bg-navy-light border border-white/10 rounded-xl px-4 py-3 text-white placeholder-white/40 focus:outline-none focus:ring-2 focus:ring-primary/50 mb-4"
                autoFocus
                required
                aria-label="Tavs vārds"
              />
              <div className="card text-left mb-4">
                <label className="block font-semibold mb-2">Portreta foto (obligāts)</label>
                {photoPreview && <img src={photoPreview} alt="Tavs portrets" className="w-24 h-24 rounded-xl object-cover mb-3" />}
                <input type="file" accept="image/*" onChange={handlePhoto} disabled={photoBusy || loading} className="w-full text-sm mb-3" aria-label="Augšupielādēt portreta foto" />
                {photoPreview && <button type="button" className="text-sm text-white/60 mb-2" onClick={() => { setPortrait(null); setPhotoPreview(''); }}>Noņemt foto</button>}
                <p className="text-xs text-white/60">Nav foto? Vari to vēlāk nosūtīt uz <a className="text-primary" href="mailto:sintija.markus@startschool.org">sintija.markus@startschool.org</a>, norādot savu vārdu.</p>
                {!portrait && <label className="flex items-start gap-2 mt-3 text-sm text-white/90"><input type="checkbox" checked={photoLater} onChange={e => setPhotoLater(e.target.checked)} className="mt-1" />Portreta foto nosūtīšu vēlāk uz e-pastu.</label>}
              </div>
              <button
                type="submit"
                disabled={loading || photoBusy || !name.trim() || (!portrait && !photoLater && !photoPreview)}
                className="btn-primary w-full disabled:opacity-50"
              >
                Izveidot profilu
              </button>
            </form>
            {!allTopicsCovered && (
              <button
                onClick={() => setStep('questions')}
                className="mt-4 text-sm text-white/50 hover:text-white transition-colors"
              >
                Atpakaļ pie jautājumiem
              </button>
            )}
          </div>
        )}

        {/* Step: Generating */}
        {step === 'generating' && (
          <div className="text-center py-20">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10 mb-6">
              <svg className="w-8 h-8 text-primary animate-spin" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 0 1 8-8V0C5.373 0 0 5.373 0 12h4Z" />
              </svg>
            </div>
            <h2 className="text-2xl font-bold mb-2">Veidojam tavu profilu...</h2>
            <p className="text-white/60">AI analizē tavas atbildes un veido Human Map</p>
          </div>
        )}

        {/* Step: Review */}
        {step === 'review' && profile && (
          <div>
            <div className="text-center mb-8">
              <h2 className="text-2xl font-bold mb-2">Tavs Human Map ir gatavs!</h2>
              <p className="text-white/60">Pārskati un apstiprini savu profilu</p>
            </div>

            <div className="card mb-6">
              {profile.photo_url && <img src={profile.photo_url} alt="Tavs portrets" className="w-24 h-24 rounded-xl object-cover mb-3" />}
              <h3 className="text-xl font-bold mb-1">{profile.name}</h3>
              <div className="border border-white/10 rounded-xl p-4 my-4">
                <label className="block font-medium mb-2">Portreta foto (obligāts)</label>
                <input type="file" accept="image/*" onChange={handlePhoto} disabled={loading || photoBusy} className="w-full text-sm mb-2" />
                <p className="text-sm text-white/70">Vari pievienot foto šeit vai vēlāk nosūtīt uz <a className="text-primary underline" href="mailto:sintija.markus@startschool.org">sintija.markus@startschool.org</a>, norādot savu vārdu.</p>
                {!profile.photo_url && <label className="flex items-start gap-2 mt-3 text-sm text-white/90"><input type="checkbox" checked={photoLater} onChange={e => setPhotoLater(e.target.checked)} className="mt-1" />Portreta foto nosūtīšu vēlāk uz e-pastu.</label>}
              </div>
              {!hasProfileContent && <p className="rounded-xl bg-accent/10 border border-accent/30 p-4 mb-4 text-white">Atbildes ir saglabātas, bet no tām neizdevās izveidot saturīgu profilu. Pārskati atbildes zemāk un papildini profila laukus angļu valodā.</p>}
              <p className="text-sm text-white/60 mb-4">Pārbaudi faktus, papildini vai izdzēs jebkuru informāciju, kuru nevēlies publicēt.</p>
              {[
                ['intro', 'Name & Intro'], ['motto', 'My Motto'], ['did_you_know', '01 / Did You Know?'], ['ask_me_about', '02 / Ask Me About…'],
                ['superpower_title', '03 / My Superpower — title'], ['superpower_description', 'Superpower description'],
                ['experience', 'Experience & Achievements'], ['life_at_glance', 'Life at a Glance'], ['dreams', 'Projects, Dreams & Wishes'], ['inspirations', 'What Inspires Me']
              ].map(([field, label]) => {
                const value = profile[field];
                const isList = Array.isArray(value);
                const display = field === 'experience' ? (value || []).map(x => x.title + ': ' + x.description).join('\n') : isList ? value.join('\n') : value || '';
                return <label key={field} className="block mb-4">
                  <span className="text-sm text-primary font-semibold">{label}</span>
                  <textarea rows={isList ? 3 : 2} value={display} placeholder="Nav informācijas — vari papildināt" onChange={e => {
                    const text = e.target.value;
                    setProfile(prev => ({ ...prev, [field]: field === 'experience' ? text.split('\n').map(line => {const i = line.indexOf(':'); return i < 0 ? {title: line, description: ''} : {title: line.slice(0, i), description: line.slice(i + 1).trim()};}) : isList ? text.split('\n') : text }));
                  }} className="w-full bg-navy border border-white/10 rounded-xl px-3 py-2 mt-1 text-white text-sm" />
                </label>;
              })}
            </div>

            <div className="card mb-6">
              <h3 className="text-xl font-bold mb-2">Tavas sākotnējās atbildes</h3>
              <p className="text-white/60 text-sm mb-4">Šīs ir saglabātās intervijas atbildes. Tās nav daļa no publiskā plakāta.</p>
              {originalAnswers.length ? originalAnswers.map((item, index) => <div key={index} className="border-b border-white/10 py-3 last:border-0"><p className="text-primary font-semibold text-sm mb-1">{TOPIC_LABELS[item.topic] || item.topic}</p><p className="text-white whitespace-pre-wrap">{item.answer}</p></div>) : <p className="text-white/60">Nav saglabātu atbilžu.</p>}
            </div>
            <div className="flex gap-4 justify-center">
              <button onClick={handleApprove} disabled={loading || photoBusy || !hasProfileContent || (!profile.photo_url && !photoLater)} className="btn-accent disabled:opacity-50">
                {loading ? 'Apstiprina...' : 'Apstiprināt profilu'}
              </button>
            </div>
          </div>
        )}

        {/* Step: Done */}
        {step === 'done' && (
          <div className="max-w-md mx-auto text-center py-12">
            <h2 className="text-2xl font-bold mb-2">Paldies!</h2>
            <p className="text-white/60">Tavs profils ir apstiprināts. Pēc administratora pārbaudes tas tiks publicēts.</p>
          </div>
        )}
      </main>
    </div>
  );
}
