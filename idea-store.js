// Ideas de juegos que mandan los streamers desde Juegos. El dueño las ve en Admin › Ideas.
import fs from 'node:fs';
import crypto from 'node:crypto';

const MAX_IDEAS = 2000;
export const IDEA_MIN = 10;
export const IDEA_MAX = 600;

export function createIdeaStore(file) {
  let ideas = [];
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(j?.ideas)) ideas = j.ideas;
  } catch {}
  const save = () => {
    try {
      fs.writeFileSync(file + '.tmp', JSON.stringify({ ideas }), 'utf8');
      fs.renameSync(file + '.tmp', file);
    } catch (e) { console.warn('[ideas] guardar:', e && e.message); }
  };

  function add(rawText, who = {}) {
    const text = String(rawText || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, IDEA_MAX);
    if (text.length < IDEA_MIN) return { ok: false, error: 'Cuéntanos un poco más de tu idea.' };
    const user = String(who.username || '').slice(0, 60);
    // Reenviar la misma idea (doble clic, reintento) no la duplica.
    if (ideas.some((i) => i.user === user && i.text === text)) return { ok: true };
    ideas.unshift({ id: crypto.randomBytes(6).toString('hex'), text, user, version: String(who.version || '').slice(0, 20), at: Date.now() });
    if (ideas.length > MAX_IDEAS) ideas.length = MAX_IDEAS;
    save();
    return { ok: true };
  }
  const list = () => ideas;
  function remove(id) {
    const before = ideas.length;
    ideas = ideas.filter((i) => i.id !== id);
    if (ideas.length !== before) save();
    return { ok: ideas.length !== before };
  }
  return { add, list, remove };
}
