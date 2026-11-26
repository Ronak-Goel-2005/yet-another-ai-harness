type Line = { row: HTMLElement; starts: number; duration: number; text: string };

export function mountPlayback(root: HTMLElement): void {
  const control = root.querySelector<HTMLButtonElement>("[data-playback-control]");
  const progress = root.querySelector<HTMLElement>("[data-demo-progress]");
  const title = root.querySelector<HTMLElement>("[data-recording-title]");
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-example]"));
  const recordings = Array.from(root.querySelectorAll<HTMLElement>("[data-recording]")).map((panel) => ({
    panel,
    lines: Array.from(panel.querySelectorAll<HTMLElement>("[data-at]")).map((row): Line => ({
      row, starts: Number(row.dataset.at), duration: Number(row.dataset.type), text: row.textContent ?? "",
    })),
  }));
  if (!control || !progress || !title || !recordings[0]) return;

  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let selected = recordings[0];
  let frame = 0;
  let animation: Animation | undefined;
  let time = 0;
  let end = 0;
  let state: "playing" | "paused" | "done" = "done";
  let observer: IntersectionObserver | undefined;

  function setState(next: typeof state) {
    state = next;
    control!.textContent = next === "playing" ? "Pause" : next === "paused" ? "Resume" : "Replay";
  }

  function render(elapsed: number) {
    for (const { row, starts, duration, text } of selected.lines) {
      if (elapsed < starts) {
        row.hidden = true;
        continue;
      }
      row.hidden = false;
      const length = duration ? Math.floor(Math.min(1, (elapsed - starts) / duration) * text.length) : text.length;
      const next = text.slice(0, length);
      if (row.textContent !== next) row.textContent = next;
    }
    root.style.setProperty("--playback-progress", String(end ? Math.min(1, elapsed / end) : 1));
  }

  function resetClock() {
    cancelAnimationFrame(frame);
    animation?.cancel();
    animation = undefined;
  }

  function endPlayback() {
    resetClock();
    time = end;
    render(end);
    setState("done");
  }

  function play() {
    cancelAnimationFrame(frame);
    if (reduce.matches) {
      endPlayback();
      return;
    }
    setState("playing");
    // The progress bar and the transcript use the same pauseable clock.
    const clock = animation ??= progress!.animate(
      [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
      { duration: end, fill: "forwards" },
    );
    clock.currentTime = time;
    clock.play();
    const tick = () => {
      time = Math.max(0, Math.min(end, Number(clock.currentTime ?? 0)));
      render(time);
      if (time === end) endPlayback();
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  }

  function select(recording: typeof selected, autoplay: boolean) {
    observer?.disconnect();
    observer = undefined;
    resetClock();
    selected = recording;
    time = 0;
    const final = recording.lines.at(-1);
    end = final ? final.starts + final.duration + 200 : 0;
    for (const button of buttons) {
      button.setAttribute("aria-pressed", String(button.dataset.example === recording.panel.dataset.recording));
    }
    for (const { panel } of recordings) {
      panel.hidden = panel !== recording.panel;
      // The unanimated transcript is what assistive technology reads.
      panel.querySelector(".screen")?.setAttribute("aria-hidden", "true");
      panel.querySelector(".transcript")?.removeAttribute("hidden");
    }
    title!.textContent = recording.panel.dataset.title ?? "";
    if (autoplay && !reduce.matches) {
      render(0);
      play();
    } else {
      endPlayback();
    }
  }

  for (const button of buttons) {
    button.addEventListener("click", () => {
      const next = recordings.find(({ panel }) => panel.dataset.recording === button.dataset.example);
      if (next && next !== selected) select(next, true);
    });
  }
  control.addEventListener("click", () => {
    observer?.disconnect();
    observer = undefined;
    if (state === "playing") {
      cancelAnimationFrame(frame);
      animation?.pause();
      setState("paused");
    } else if (state === "paused") play();
    else select(selected, true);
  });
  reduce.addEventListener("change", () => {
    control.hidden = reduce.matches;
    if (reduce.matches) endPlayback();
  });
  control.hidden = reduce.matches;
  root.querySelector("[data-demo-controls]")?.removeAttribute("hidden");
  select(selected, false);
  if (!reduce.matches && "IntersectionObserver" in window) {
    observer = new IntersectionObserver((entries) => {
      if (observer && entries.some((entry) => entry.isIntersecting)) select(selected, true);
    }, { threshold: .35 });
    observer.observe(root);
  }
}
