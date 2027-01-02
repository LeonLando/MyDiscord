function playToneSequence(notes: Array<{ freq: number; delay: number; dur: number; gain?: number }>) {
  try {
    const ctx = new AudioContext();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const t0 = ctx.currentTime;
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = n.freq;
      const g = n.gain ?? 0.045;
      gain.gain.setValueAtTime(0.0001, t0 + n.delay);
      gain.gain.linearRampToValueAtTime(g, t0 + n.delay + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.delay + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0 + n.delay);
      osc.stop(t0 + n.delay + n.dur + 0.02);
    }
    const maxEnd = Math.max(...notes.map((n) => n.delay + n.dur));
    setTimeout(() => ctx.close().catch(() => {}), Math.round((maxEnd + 0.15) * 1000));
  } catch {}
}

let lastMsgSoundAt = 0;

export const sounds = {
  voiceJoin: () =>
    playToneSequence([
      { freq: 440, delay: 0, dur: 0.09, gain: 0.045 },
      { freq: 587, delay: 0.075, dur: 0.12, gain: 0.05 },
    ]),
  voiceLeave: () =>
    playToneSequence([
      { freq: 523, delay: 0, dur: 0.085, gain: 0.045 },
      { freq: 392, delay: 0.07, dur: 0.12, gain: 0.045 },
    ]),
  peerJoin: () =>
    playToneSequence([
      { freq: 523, delay: 0, dur: 0.07, gain: 0.035 },
      { freq: 659, delay: 0.06, dur: 0.1, gain: 0.04 },
    ]),
  peerLeave: () =>
    playToneSequence([
      { freq: 493, delay: 0, dur: 0.07, gain: 0.03 },
      { freq: 349, delay: 0.06, dur: 0.1, gain: 0.03 },
    ]),
  message: () => {
    const now = Date.now();
    if (now - lastMsgSoundAt < 350) return;
    lastMsgSoundAt = now;
    // Crisp, pleasant two-note notification chime (Discord-style)
    playToneSequence([
      { freq: 587, delay: 0, dur: 0.075, gain: 0.085 },
      { freq: 880, delay: 0.065, dur: 0.14, gain: 0.07 },
    ]);
  },
  muteToggle: (muted: boolean) =>
    playToneSequence([
      { freq: muted ? 330 : 494, delay: 0, dur: 0.06, gain: 0.035 },
    ]),
};
