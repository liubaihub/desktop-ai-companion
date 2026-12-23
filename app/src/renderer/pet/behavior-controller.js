/** State and companion expression are separate. User emotion is a response cue. */
export const clamp = (n, min = 0, max = 1) => Math.min(max, Math.max(min, Number(n) || 0));
const STATES = new Set(['idle', 'listening', 'thinking', 'speaking', 'sleeping', 'stopped']);
export const EMOTIONS = ['neutral', 'happy', 'sad', 'angry', 'surprised', 'relaxed'];

export class BehaviorController {
  constructor({ now = () => performance.now() } = {}) {
    this.now = now;
    this.state = 'idle';
    this.emotion = 'neutral';
    this.intensity = 0;
    this.emotionUntil = 0;
    this.gesture = '';
    this.gestureUntil = 0;
    this.lastInteraction = -Infinity;
    this.userEmotion = 'neutral';
    this.userEmotionAt = -Infinity;
    this.dragging = false;
  }
  setState(value) {
    const state = STATES.has(value) ? value : 'idle';
    if (state === this.state) return false;
    this.state = state;
    if (state === 'sleeping' || state === 'stopped') this.reset();
    else if (state === 'speaking' && this.emotion === 'neutral') this.setEmotion('happy', 0.2, 1800);
    return true;
  }
  setEmotion(value, intensity = 0.65, durationMs = 2800) {
    if (!EMOTIONS.includes(value)) return false;
    if (this.state === 'sleeping' && value !== 'neutral') return false;
    this.emotion = value;
    this.intensity = value === 'neutral' ? 0 : clamp(intensity);
    this.emotionUntil = value === 'neutral' ? 0 : this.now() + clamp(durationMs, 200, 15000);
    return true;
  }
  noteUserEmotion(value) {
    value = String(value || '').toLowerCase();
    if (!EMOTIONS.includes(value)) return;
    this.userEmotion = value;
    this.userEmotionAt = this.now();
    // A distressed user receives a calm expression, not a copied angry face.
    if (this.state !== 'sleeping' && ['sad', 'angry'].includes(value)) this.setEmotion('relaxed', 0.4, 2400);
  }
  interact(kind) {
    if (this.state === 'sleeping' || this.state === 'stopped') return false;
    const now = this.now();
    if (kind === 'drag-start') {
      this.dragging = true;
      this.gesture = 'drag';
      this.gestureUntil = Infinity;
      return true;
    }
    if (kind === 'drag-end' || kind === 'cancel') {
      this.dragging = false;
      this.gesture = kind === 'drag-end' ? 'settle' : '';
      this.gestureUntil = now + 650;
      return true;
    }
    if (now - this.lastInteraction < 350) return false;
    this.lastInteraction = now;
    this.gesture = kind === 'head' ? 'nod' : kind === 'hand' ? 'wave' : 'greet';
    this.gestureUntil = now + (kind === 'hand' ? 2000 : 1400);
    this.setEmotion('happy', kind === 'head' ? 0.75 : 0.55, 2200);
    return true;
  }
  reset() {
    this.emotion = 'neutral'; this.intensity = 0; this.emotionUntil = 0;
    this.gesture = ''; this.gestureUntil = 0; this.dragging = false;
    this.lastInteraction = -Infinity;
  }
  snapshot() {
    const now = this.now();
    if (this.emotionUntil && now >= this.emotionUntil) this.setEmotion('neutral');
    if (now >= this.gestureUntil) this.gesture = '';
    return { state: this.state, emotion: this.emotion, intensity: this.intensity, gesture: this.gesture, dragging: this.dragging };
  }
}
