// Stage 1: deterministic zero-token gating (spec §3).
// Pure string/regex matching — no network, no state, no tokens.

import type { GatedResponse } from "../types.js";

// Matched against normalize()d text: lowercase, punctuation removed ("what's up" -> "what s up").
const CHIT_CHAT_WORDS = [
  "hi", "hello", "hey", "greetings", "yo", "bye", "goodbye", "ok", "okay", "cool", "great", "awesome", "perfect",
  "good (?:morning|afternoon|evening)",
  // small talk
  "how are (?:you|u)(?: doing)?(?: today)?", "how (?:s|is) it going", "hows it going", "how (?:s|is) everything",
  "what s up", "whats up", "wassup", "sup", "what s new",
  // identity
  "who are (?:you|u)", "what are (?:you|u)", "what is baton", "who made (?:you|u)",
  // thanks and praise
  "thanks(?: a lot| so much)?", "thank (?:you|u)(?: so much| very much)?", "thx", "ty", "much appreciated",
  "(?:nice|good|great|awesome) (?:job|work)", "well done", "you rock", "love it",
];
const COMMAND_WORDS = ["cancel", "stop", "clear", "status", "reset", "help"];

// One or more chit-chat tokens, optionally addressed to "baton"/"there", e.g. "ok thanks", "hi there".
const CHIT_CHAT_RE = new RegExp(
  `^(?:(?:${CHIT_CHAT_WORDS.join("|")})(?:\\s+(?:there|baton))?\\s*)+$`,
);
// Exactly one command, optionally slash-prefixed: "status", "/help".
const COMMAND_RE = new RegExp(`^/?(${COMMAND_WORDS.join("|")})$`);

type Tone = "greeting" | "closing" | "ack" | "smalltalk" | "identity" | "thanks";
const CANNED_CHIT_CHAT: Record<Tone, string> = {
  greeting: "Hi! Describe a project (code, a document, or an analysis) and Baton will plan and build it.",
  smalltalk: "Doing great and ready to build! Tell me what you'd like to make: an app, a page, a script, a document...",
  identity:
    "I'm Baton: a relay that plans your project and builds it file by file across free AI models (NVIDIA, Groq, Gemini, OpenRouter), " +
    "switching providers automatically when one is busy. Describe what you want to build.",
  thanks: "Glad it helped! Ask for a change or a new project whenever you're ready.",
  closing: "Anytime. Your generated artifacts stay downloadable until the workspace expires.",
  ack: "Got it. Send a project description whenever you're ready.",
};

const CANNED_COMMANDS: Record<string, string> = {
  cancel: "Nothing to cancel: each orchestration request runs to completion in a single call.",
  stop: "Nothing to stop: each orchestration request runs to completion in a single call.",
  clear: "Baton is stateless between requests; there is no conversation history to clear.",
  reset: "Baton is stateless between requests; there is nothing to reset.",
  status: "Baton is online. POST a project description to /api/orchestrate to begin.",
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

export function gate(prompt: string): GatedResponse | null {
  const text = normalize(prompt);
  if (!text) return null;

  const cmd = COMMAND_RE.exec(text);
  if (cmd) {
    return { status: "gated", kind: "command", match: cmd[1], response: CANNED_COMMANDS[cmd[1]] };
  }

  if (CHIT_CHAT_RE.test(text)) {
    const tone: Tone = /\b(bye|goodbye)\b/.test(text)
      ? "closing"
      : /\b(who|what) are (you|u)\b|what is baton|who made/.test(text)
        ? "identity"
        : /\bhow (are|s|is)\b|hows it|what s (up|new)|whats up|wassup|\bsup\b/.test(text)
          ? "smalltalk"
          : /\b(thanks|thank|thx|ty|appreciated|job|work|well done|you rock|love it)\b/.test(text)
            ? "thanks"
            : /^(hi|hello|hey|greetings|yo|good (morning|afternoon|evening))\b/.test(text)
              ? "greeting"
              : "ack";
    return { status: "gated", kind: "chit_chat", match: text, response: CANNED_CHIT_CHAT[tone] };
  }

  return null;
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
