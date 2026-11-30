import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_CHARS = 1600;
const MAX_SPOKEN_CHARS = Number(process.env.FARADAY_TTS_MAX_SPOKEN_CHARS) || 380;
const CACHE_DIR = join(homedir(), ".cache/faraday");
const STATE_FILE = join(CACHE_DIR, "state.json");
const MUTE_FILE = join(CACHE_DIR, "muted");

const env = (name, legacy) => process.env[name] ?? process.env[legacy];
const PIPER_BIN = env("FARADAY_TTS_PIPER_BIN", "AGENT_TTS_PIPER_BIN") || join(homedir(), ".local/bin/piper");
const PIPER_MODEL = env("FARADAY_TTS_PIPER_MODEL", "AGENT_TTS_PIPER_MODEL") || join(homedir(), ".local/share/piper-voices/en_US-amy-medium.onnx");
const PLAYER_BIN = env("FARADAY_TTS_PLAYER_BIN", "AGENT_TTS_PLAYER_BIN") || "paplay";
const PLAYER_ARGS = (
  process.env.FARADAY_TTS_PLAYER_ARGS || process.env.AGENT_TTS_PLAYER_ARGS || "--raw --format=s16le --rate=22050 --channels=1"
)
  .split(/\s+/)
  .filter(Boolean);

const SPEECH_DEDUPE_WINDOW_MS = 3000;
const STATE_KEY = Symbol.for("faraday-voice.kilo.shared");

const state = (globalThis[STATE_KEY] ??= {
  seenMessages: new Set(),
  assistantMessages: new Set(),
  sessionText: new Map(),
  speechQueue: [],
  speaking: false,
  recentSpeech: new Map(),
  activeChildren: new Set(),
  stopRequested: false,
});

function isMuted() {
  return process.env.FARADAY_TTS_MUTED === "1" || existsSync(MUTE_FILE);
}

function writeStateFile() {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    const pids = [...state.activeChildren]
      .map((child) => child?.pid)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    const payload = JSON.stringify({
      speaking: state.speaking || pids.length > 0,
      muted: existsSync(MUTE_FILE),
      pids,
      updatedAt: Date.now(),
    });
    writeFileSync(STATE_FILE, `${payload}\n`);
  } catch {}
}

function trackChild(child) {
  if (!child) return;
  state.activeChildren.add(child);
  writeStateFile();
  const remove = () => {
    state.activeChildren.delete(child);
    writeStateFile();
  };
  child.once("close", remove);
  child.once("error", remove);
}

function claimSpeech(text) {
  const hash = createHash("sha256").update(text).digest("hex");
  const now = Date.now();
  const last = state.recentSpeech.get(hash);
  if (last !== undefined && now - last < SPEECH_DEDUPE_WINDOW_MS) return false;
  state.recentSpeech.set(hash, now);
  if (state.recentSpeech.size > 200) {
    for (const [key, at] of state.recentSpeech) {
      if (now - at >= SPEECH_DEDUPE_WINDOW_MS) state.recentSpeech.delete(key);
    }
  }
  return true;
}

function cleanText(text) {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " link ")
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\u200D\u20E3]/gu, "")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s{0,3}[-*+>]\s+/gm, "")
    .replace(/^\s{0,3}\d+\.\s+/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/\*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CHARS);
}

function summarizeForSpeech(text) {
  if (!MAX_SPOKEN_CHARS || MAX_SPOKEN_CHARS <= 0 || text.length <= MAX_SPOKEN_CHARS) {
    return text;
  }
  const sentences = text.split(/(?<=[.!?])\s+/);
  let chosen = "";
  for (const sentence of sentences.slice(0, 2)) {
    const candidate = chosen ? `${chosen} ${sentence}` : sentence;
    if (candidate.length <= MAX_SPOKEN_CHARS) {
      chosen = candidate;
    } else {
      break;
    }
  }
  if (!chosen) {
    const cut = text.slice(0, MAX_SPOKEN_CHARS);
    const lastSpace = cut.lastIndexOf(" ");
    chosen = (lastSpace > 80 ? cut.slice(0, lastSpace) : cut).replace(/[,;:\s]+$/, "") + ".";
  }
  return `${chosen} Check the terminal for the full details.`;
}

function spawnSpeech(command, args, stdinText) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child;
    try {
      child = spawn(command, args, {
        stdio: [stdinText === undefined ? "ignore" : "pipe", "ignore", "ignore"],
      });
    } catch (error) {
      finish({ error });
      return;
    }

    trackChild(child);
    child.once("error", (error) => finish({ error }));
    child.once("close", (code, signal) => finish({ code, signal }));
    if (stdinText !== undefined) {
      child.stdin.once("error", () => {});
      child.stdin.end(stdinText);
    }
  });
}

function spawnPiperSpeech(text) {
  return new Promise((resolve) => {
    let settled = false;
    let piper;
    let player;
    let piperDone = false;
    let playerDone = false;
    let piperResult = null;
    let playerResult = null;

    const cleanup = () => {
      try { piper?.stdout?.unpipe(player?.stdin); } catch {}
      try { piper?.stdout?.destroy(); } catch {}
      try { player?.stdin?.end(); } catch {}
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const maybeFinish = () => {
      if (!piperDone || !playerDone) return;
      if (piperResult?.error) return finish(piperResult);
      if (piperResult?.code !== 0) return finish(piperResult);
      finish(piperResult);
    };

    try {
      piper = spawn(PIPER_BIN, ["-m", PIPER_MODEL, "--output-raw"], {
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch (error) {
      finish({ error });
      return;
    }

    trackChild(piper);
    piper.stdout.once("error", () => {});
    piper.once("error", (error) => {
      piperDone = true;
      piperResult = { error };
      finish(piperResult);
    });
    piper.once("close", (code, signal) => {
      piperDone = true;
      piperResult = { code, signal };
      if (signal === "SIGTERM" || state.stopRequested) return finish({ stopped: true });
      if (code !== 0) return finish(piperResult);
      maybeFinish();
    });

    try {
      player = spawn(PLAYER_BIN, PLAYER_ARGS, {
        stdio: ["pipe", "ignore", "ignore"],
      });
    } catch (error) {
      piper.kill();
      finish({ error });
      return;
    }

    trackChild(player);
    player.stdin.once("error", () => {});
    player.once("error", (error) => {
      playerDone = true;
      playerResult = { error };
      piper.kill();
      finish({ error });
    });
    player.once("close", (code, signal) => {
      playerDone = true;
      playerResult = { code, signal };
      if (signal === "SIGTERM" || state.stopRequested) return finish({ stopped: true });
      maybeFinish();
    });

    piper.stdout.pipe(player.stdin);
    piper.stdin.once("error", () => {});
    try {
      piper.stdin.end(`${text}\n`);
    } catch {}
  });
}

async function speak(text) {
  state.stopRequested = false;
  const piperResult = await spawnPiperSpeech(text);
  if (piperResult.stopped || state.stopRequested) return { stopped: true };
  if (!piperResult.error && piperResult.code === 0) return piperResult;
  return spawnSpeech("espeak-ng", ["--stdin"], text);
}

function enqueueSpeech(text) {
  return new Promise((resolve) => {
    state.speechQueue.push({ text, resolve });
    void drainSpeechQueue();
  });
}

async function drainSpeechQueue() {
  if (state.speaking) return;
  state.speaking = true;
  writeStateFile();

  try {
    while (state.speechQueue.length > 0) {
      const job = state.speechQueue.shift();
      const result = await speak(job.text);
      job.resolve(result);
    }
  } finally {
    state.speaking = false;
    state.stopRequested = false;
    writeStateFile();
    if (state.speechQueue.length > 0) void drainSpeechQueue();
  }
}

async function speakCompletedSession(sessionID) {
  const current = state.sessionText.get(sessionID);
  state.sessionText.delete(sessionID);
  if (!current) return;

  const rawText = [...current.parts.values()].join("\n");
  const text = cleanText(rawText);
  if (!text) return;

  const key = `${sessionID}:${current.messageID}`;
  if (state.seenMessages.has(key)) return;
  state.seenMessages.add(key);
  if (state.seenMessages.size > 500) state.seenMessages.clear();

  if (isMuted()) return;

  const spoken = `Faraday: ${summarizeForSpeech(text)}`;
  if (!claimSpeech(spoken)) return;

  await enqueueSpeech(spoken);
}

const FaradayVoiceKilo = async () => ({
  event: async ({ event }) => {
    if (event?.type === "message.updated") {
      const info = event.properties?.info;
      if (info?.role === "assistant" && info?.id) {
        state.assistantMessages.add(info.id);
        if (state.assistantMessages.size > 500) state.assistantMessages.clear();
      }
      return;
    }

    if (event?.type === "message.part.updated") {
      const part = event.properties?.part;
      if (!part || part.type !== "text" || typeof part.text !== "string") return;
      const { sessionID, messageID, id: partID, text } = part;
      if (!sessionID || !messageID) return;
      if (state.assistantMessages.size > 0 && !state.assistantMessages.has(messageID)) return;

      let current = state.sessionText.get(sessionID);
      if (!current || current.messageID !== messageID) {
        current = { messageID, parts: new Map() };
        state.sessionText.set(sessionID, current);
      }
      current.parts.set(partID || "0", text);
      return;
    }

    if (event?.type === "session.idle") {
      const sessionID = event.properties?.sessionID;
      if (sessionID) {
        await speakCompletedSession(sessionID);
      }
    }
  },
});

export default {
  id: "faraday-voice.kilo",
  server: FaradayVoiceKilo,
};
