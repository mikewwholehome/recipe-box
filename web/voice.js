// Hands-free voice control for cooking, using Chrome's built-in speech
// recognition (Web Speech API). Works in Chrome on Android over HTTPS.

const NUMBER_WORDS = {
  one: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8,
  ninth: 9, tenth: 10,
};

// Turn a spoken phrase into a command, or null if it isn't one.
// Exported so it can be unit-tested.
export function parseCommand(transcript) {
  const t = ` ${String(transcript).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim()} `;
  if (t.trim() === "") return null;

  if (/ (stop|quit) listening | mic off | microphone off /.test(t)) return { type: "stop" };

  const stepMatch = / (?:go to |show )?step (?:number )?([a-z0-9]+) /.exec(t);
  if (stepMatch) {
    const n = Number(stepMatch[1]) || NUMBER_WORDS[stepMatch[1]];
    if (n) return { type: "step", n };
  }

  // Long sentences are probably conversation, not commands.
  if (t.trim().split(" ").length > 6 && !/ scroll /.test(t)) return null;

  if (/ (top|beginning|start over) /.test(t)) return { type: "top" };
  if (/ (bottom|the end) /.test(t)) return { type: "bottom" };

  if (/ (next step|next|go on|continue) /.test(t)) return { type: "next" };
  if (/ (previous step|previous|last step|go back|back) /.test(t)) return { type: "previous" };
  if (/ (repeat|again|this step|current step|where am i|where was i) /.test(t)) return { type: "current" };

  if (/ (ingredients?|what do i need) /.test(t)) return { type: "section", target: "ingredients" };
  if (/ (instructions|directions|steps|method) /.test(t)) return { type: "section", target: "instructions" };

  const little = / (little|bit|tad|slightly) /.test(t);
  if (/ (down|lower|scroll|more|page down|keep going) /.test(t) && !/ up /.test(t)) {
    return { type: "down", amount: little ? 0.3 : 0.7 };
  }
  if (/ (up|higher|page up) /.test(t)) return { type: "up", amount: little ? 0.3 : 0.7 };

  return null;
}

export function voiceSupported() {
  return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
}

// Keeps listening until stop() is called, restarting whenever Chrome ends
// the session (it does that after silence or after each phrase on Android).
export class VoiceControl {
  constructor({ onCommand, onHeard, onState }) {
    this.onCommand = onCommand;
    this.onHeard = onHeard || (() => {});
    this.onState = onState || (() => {});
    this.active = false;
    this.recognition = null;
    this.lastText = "";
    this.lastAt = 0;
    this.restartDelay = 250;
    this.handled = new Set();
  }

  start() {
    if (this.active) return;
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      this.onState("unsupported");
      return;
    }
    this.active = true;
    const rec = new Recognition();
    rec.lang = navigator.language || "en-US";
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onstart = () => {
      this.restartDelay = 250;
      this.handled.clear();
      this.onState("listening");
    };

    rec.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const text = result[0].transcript.trim();
        if (!text) continue;
        this.onHeard(text, result.isFinal);
        // Act on interim results too, so commands feel instant, but only
        // once per result slot.
        const key = `${i}`;
        if (this.handled.has(key)) continue;
        const command = parseCommand(text);
        if (!command) continue;
        if (!result.isFinal && command.type !== "stop" && text.split(" ").length > 4) continue;
        // Android sometimes repeats the same phrase in a new slot.
        const now = Date.now();
        if (text.toLowerCase() === this.lastText && now - this.lastAt < 1200) {
          this.handled.add(key);
          continue;
        }
        this.handled.add(key);
        this.lastText = text.toLowerCase();
        this.lastAt = now;
        if (command.type === "stop") {
          this.stop();
          return;
        }
        this.onCommand(command);
      }
    };

    rec.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        this.active = false;
        this.onState("denied");
      } else if (event.error === "network") {
        this.restartDelay = Math.min(this.restartDelay * 2, 5000);
      }
      // "no-speech" and "aborted" are normal; onend restarts.
    };

    rec.onend = () => {
      if (!this.active) {
        this.onState("off");
        return;
      }
      this.onState("restarting");
      setTimeout(() => {
        if (!this.active) return;
        try {
          rec.start();
        } catch {
          // Already started; ignore.
        }
      }, this.restartDelay);
    };

    this.recognition = rec;
    try {
      rec.start();
    } catch {
      this.active = false;
      this.onState("off");
    }
  }

  stop() {
    this.active = false;
    if (this.recognition) {
      try {
        this.recognition.abort();
      } catch {
        // ignore
      }
    }
    this.recognition = null;
    this.onState("off");
  }
}

// Keeps the screen awake while a recipe is open.
export class ScreenAwake {
  constructor() {
    this.lock = null;
    this.wanted = false;
    this.onVisible = () => {
      if (this.wanted && document.visibilityState === "visible") this.acquire();
    };
  }

  async acquire() {
    if (!("wakeLock" in navigator)) return false;
    try {
      this.lock = await navigator.wakeLock.request("screen");
      return true;
    } catch {
      return false;
    }
  }

  async enable() {
    this.wanted = true;
    document.addEventListener("visibilitychange", this.onVisible);
    return this.acquire();
  }

  disable() {
    this.wanted = false;
    document.removeEventListener("visibilitychange", this.onVisible);
    if (this.lock) this.lock.release().catch(() => {});
    this.lock = null;
  }
}
