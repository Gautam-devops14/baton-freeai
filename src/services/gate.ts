// Stage 1: deterministic zero-token gating (spec §3).
// Pure string/regex matching — no network, no state, no tokens.

import type { GatedResponse } from "../types.js";

// Matched against normalize()d text: lowercase, punctuation removed ("what's up" -> "what s up").
const CHIT_CHAT_WORDS = [
  "hi+", "hel+o+", "hey+", "hiya", "heya", "greetings", "yo", "bro", "bruh", "dude", "buddy", "bye", "goodbye", "ok", "okay", "cool", "great", "awesome", "perfect",
  "good (?:morning|afternoon|evening)",
  // small talk
  "h(?:o)?w (?:are|r|re|ar) (?:you|u|yu|ya|yuo|yo)(?: doing)?(?: today)?", "hru", "how (?:s|is) it going", "hows it going", "how (?:s|is) everything",
  "what s up", "whats up", "wassup", "sup", "what s new",
  // identity
  "who (?:are|r) (?:you|u|yu)", "what (?:are|r) (?:you|u)", "what is baton", "who made (?:you|u)",
  // capabilities
  "what (?:can (?:you|u) do|(?:you|u) can do|do (?:you|u) do)", "what can baton do",
  "help (?:me|pls|plz|please)", "(?:i )?need help", "can (?:you|u) help(?: me)?", "how (?:does this|do i use this|to use this)(?: work)?",
  // thanks and praise
  "th(?:a)?nks*(?: a lot| so much)?", "thanx", "thnx", "tnx", "tanks", "thank (?:you|u|yu|ya)(?: so much| very much)?", "thankyou",
  "thx", "ty", "tysm", "much appreciated",
  "(?:nice|good|great|awesome) (?:job|work)", "well done", "you rock", "love it",
];
const COMMAND_WORDS = ["cancel", "stop", "clear", "status", "reset", "help"];

// One or more chit-chat tokens, optionally addressed to "baton"/"there", e.g. "ok thanks", "hi there".
const CHIT_CHAT_RE = new RegExp(
  `^(?:(?:${CHIT_CHAT_WORDS.join("|")})(?:\\s+(?:there|baton|bro|bruh|dude|buddy))?\\s*)+$`,
);
// Exactly one command, optionally slash-prefixed: "status", "/help".
const COMMAND_RE = new RegExp(`^/?(${COMMAND_WORDS.join("|")})$`);

type Tone = "greeting" | "closing" | "ack" | "smalltalk" | "identity" | "thanks" | "capabilities";
const CANNED_CHIT_CHAT: Record<Tone, string> = {
  greeting: "Hi! Describe a project (code, a document, or an analysis) and Baton will plan and build it.",
  smalltalk: "Doing great and ready to build! Tell me what you'd like to make: an app, a page, a script, a document...",
  identity:
    "I'm Baton: a relay that plans your project and builds it file by file across free AI models (NVIDIA, Groq, Gemini, OpenRouter), " +
    "switching providers automatically when one is busy. Describe what you want to build.",
  capabilities: "", // filled with the help text below
  thanks: "Glad it helped! Ask for a change or a new project whenever you're ready.",
  closing: "Anytime. Your generated artifacts stay downloadable until the workspace expires.",
  ack: "Got it. Send a project description whenever you're ready.",
};

const CANNED_COMMANDS: Record<string, string> = {
  cancel: "Nothing to cancel: each orchestration request runs to completion in a single call.",
  stop: "Nothing to stop: each orchestration request runs to completion in a single call.",
  clear: "Baton is stateless between requests; there is no conversation history to clear.",
  reset: "Baton is stateless between requests; there is nothing to reset.",
  status: "", // built from the providers that have keys (statusText)
  help:
    "Describe what you want and Baton builds it, e.g. \"a todo app in one HTML file\", \"an Express API with login\", " +
    "or \"a Python script that renames photos\". It plans the files, writes them across free AI models (switching automatically " +
    "when one is busy), checks them, and gives you a Live preview and a .zip. Add your keys in Settings first. " +
    "Ask follow-ups to change the project; press Stop anytime and Resume later.",
};

/** Lowercase, collapse whitespace, and drop surrounding/trailing punctuation & emoji. */
export function normalize(prompt: string): string {
  return prompt
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s/]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extra forgiveness for small talk only: drop digits ("thanks123"), squeeze repeated letters ("heyyy", "thankssss"). */
const casual = (text: string) => text.replace(/\d+/g, " ").replace(/([a-z])\1{2,}/g, "$1").replace(/\s+/g, " ").trim();

const PROVIDER_LABEL: Record<string, string> = { groq: "Groq", google: "Gemini", gemini: "Gemini", nvidia: "NVIDIA", openrouter: "OpenRouter", openai: "OpenAI" };

/** User-facing status: which providers can be used right now. */
export function statusText(providers: string[] = []): string {
  const names = [...new Set(providers.map((p) => PROVIDER_LABEL[p] ?? p))];
  return names.length
    ? `Baton is ready. Providers with keys: ${names.map((n) => `${n} ✓`).join(" ")}`
    : "Baton is ready, but no provider has a key yet. Add one in Settings (Groq, Gemini, NVIDIA or OpenRouter are free).";
}

// Words the gate knows. Typos of these (4+ letters) are corrected before matching: "statos" -> "status".
const GATE_VOCAB = [
  ...COMMAND_WORDS,
  "hello", "greetings", "goodbye", "okay", "cool", "great", "awesome", "perfect", "morning", "afternoon", "evening",
  "thanks", "thank", "thankyou", "thanx", "much", "appreciated", "nice", "good", "work", "well", "done", "rock", "love",
  "whats", "wassup", "going", "everything", "doing", "today", "baton", "there", "need", "please", "made", "does", "buddy",
];

/** Levenshtein distance, giving up early once it exceeds `max`. */
export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Closest gate word within the typo budget (<=1 edit for 4-6 letters, <=2 for longer; never under 4 letters). */
export function nearestGateWord(word: string): string | undefined {
  if (word.length < 4) return undefined;
  if (GATE_VOCAB.includes(word)) return word;
  const budget = word.length <= 6 ? 1 : 2;
  let best: { w: string; d: number } | undefined;
  for (const w of GATE_VOCAB) {
    const d = editDistance(word, w, budget);
    if (d <= budget && (!best || d < best.d)) best = { w, d };
  }
  return best?.w;
}

export interface GateContext {
  /** Providers that have a key (browser or server), for the status reply. */
  providers?: string[];
}

export function gate(prompt: string, ctx: GateContext = {}): GatedResponse | null {
  const raw = casual(normalize(prompt));
  if (!raw) return null;
  const exact = gateText(raw, ctx);
  if (exact) return exact;
  // Typo pass: correct each 4+ letter word to a gate word if it is one or two edits away ("statos", "thnaks you").
  const fixed = raw.split(" ").map((w) => nearestGateWord(w) ?? w).join(" ");
  if (fixed === raw) return null;
  const hit = gateText(fixed, ctx);
  if (hit?.kind === "command") hit.response = `(Reading "${raw}" as "${hit.match}".) ${hit.response}`;
  return hit;
}

function gateText(text: string, ctx: GateContext): GatedResponse | null {

  const cmd = COMMAND_RE.exec(text);
  if (cmd) {
    return { status: "gated", kind: "command", match: cmd[1], response: cmd[1] === "status" ? statusText(ctx.providers) : CANNED_COMMANDS[cmd[1]] };
  }

  if (CHIT_CHAT_RE.test(text)) {
    const tone: Tone = /\b(bye|goodbye)\b/.test(text)
      ? "closing"
      : /\bwhat (can (you|u) do|(you|u) can do|do (you|u) do)\b|what can baton do|\bhelp\b|how (does this|do i use|to use)/.test(text)
        ? "capabilities"
      : /\b(who|what) are (you|u)\b|what is baton|who made/.test(text)
        ? "identity"
        : /\bh(o)?w (are|r|re|ar|s|is)\b|\bhru\b|hows it|what s (up|new)|whats up|wassup|\bsup\b/.test(text)
          ? "smalltalk"
          : /\b(th(a)?nks*|thank|thankyou|thanx|thnx|tnx|tanks|thx|ty|tysm|appreciated|job|work|well done|you rock|love it)\b/.test(text)
            ? "thanks"
            : /^(hi+|hel+o+|hey+|hiya|heya|greetings|yo|bro|bruh|dude|buddy|good (morning|afternoon|evening))\b/.test(text)
              ? "greeting"
              : "ack";
    return { status: "gated", kind: "chit_chat", match: text, response: tone === "capabilities" ? CANNED_COMMANDS.help : CANNED_CHIT_CHAT[tone] };
  }

  return null;
}

// Short messages that don't say what to build ("statos", "blue", "hmm ok"): ask instead of planning a project.
const ACTION_VERB =
  /\b(build|make|create|write|fix|add|change|bana|banao|banado|bnao|generate|design|develop|code|implement|update|remove|delete|refactor|convert|explain|show|draw|animate|render|translate|summari[sz]e|analy[sz]e|plot|deploy|test|debug|optimi[sz]e|improve|rename|list|compare|calculate|find|give|tell|teach|describe|define|need|want)\b/;
const PROJECT_NOUN =
  /\b(app|apps|website|site|page|webpage|landing|game|api|server|backend|frontend|script|bot|dashboard|calculator|todo|portfolio|form|clone|cli|tool|extension|component|library|program|function|class|database|schema|query|sql|chart|graph|animation|simulation|resume|cv|blog|store|shop|quiz|timer|clock|chat|readme|docs|report|essay|email|letter|story|poem|plan)\b/;

/**
 * A clarifying reply for a 1-2 word message with no action verb and no project noun, or undefined when the message
 * looks like a real request. Questions ("?"), code and anything longer go to the planner as usual.
 */
export function clarify(prompt: string): string | undefined {
  if (/[?{}();=<>]/.test(prompt)) return undefined;
  const text = casual(normalize(prompt));
  const words = text.split(" ").filter(Boolean);
  if (!words.length || words.length > 2) return undefined;
  if (ACTION_VERB.test(text) || PROJECT_NOUN.test(text)) return undefined;
  const guess = words.map((w) => nearestGateWord(w)).find((w): w is string => Boolean(w));
  return guess
    ? `Did you mean \`${guess}\`? Or tell me what you'd like me to build.`
    : `I'm not sure what you'd like me to do with "${prompt.trim().slice(0, 40)}". Tell me what to build (e.g. "a todo app in one HTML file") or ask a question.`;
}

// A greeting in front of a real request ("Hi Baton, can you build...", "Hey, write a...").
// The greeting is dropped before planning so no tokens are spent on it.
const GREETING_PREFIX_RE =
  /^\s*(?:(?:hi|hello|hey|hiya|heya|yo|greetings|howdy|good\s+(?:morning|afternoon|evening))(?:\s+(?:there|baton|team|buddy|friend|all))*\s*[,!.:;–—-]*\s+)+/i;

/**
 * Remove a leading greeting from a prompt that also contains a request. Returns
 * the prompt unchanged when there is no greeting, when nothing would be left, or
 * for phrases like "hello world app" where the greeting word is part of the request.
 */
export function stripGreeting(prompt: string): string {
  const m = GREETING_PREFIX_RE.exec(prompt);
  if (!m) return prompt;
  const rest = prompt.slice(m[0].length).trim();
  if (!rest) return prompt;
  if (/^hello\b/i.test(prompt.trim()) && /^world\b/i.test(rest) && !/^hello\s*[,!.]/i.test(prompt.trim())) return prompt;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}
