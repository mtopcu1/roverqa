// getrover.me: clips play while on screen, a play/pause button per clip, the copy button.
// Everything here is an enhancement: without JS the clips keep their native controls and the copy button stays hidden.
(() => {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  // The play/pause button is a <template> in index.html, so no markup is built from strings here.
  const toggleTemplate = document.getElementById('clip-toggle');

  function setupClip(video) {
    const clip = video.closest('.clip');
    const name = video.dataset.name || video.closest('figure')?.querySelector('h3')?.textContent.trim() || 'clip';
    let userPaused = false;
    let visible = false;

    video.removeAttribute('controls');

    const button = toggleTemplate.content.firstElementChild.cloneNode(true);
    clip.appendChild(button);
    const label = button.querySelector('.clip-toggle-label');

    function render() {
      const paused = video.paused;
      button.dataset.state = paused ? 'paused' : 'playing';
      label.textContent = paused ? 'Play' : 'Pause';
      button.setAttribute('aria-label', `${paused ? 'Play' : 'Pause'} clip: ${name}`);
      if (paused && reduceMotion.matches) button.dataset.big = '';
      else delete button.dataset.big;
    }

    function play() {
      const p = video.play();
      if (p) p.catch(() => render());
    }

    button.addEventListener('click', () => {
      if (video.paused) {
        userPaused = false;
        play();
      } else {
        userPaused = true;
        video.pause();
      }
    });
    video.addEventListener('play', render);
    video.addEventListener('pause', render);

    render();

    return {
      video,
      onVisible(isVisible) {
        visible = isVisible;
        if (!visible) {
          if (!video.paused) video.pause();
          return;
        }
        if (!userPaused && !reduceMotion.matches && video.paused) play();
      },
      onMotionChange() {
        if (reduceMotion.matches && !video.paused) {
          userPaused = true;
          video.pause();
        }
        if (!reduceMotion.matches && visible && !userPaused) play();
        render();
      },
    };
  }

  const clips = Array.from(document.querySelectorAll('video[data-clip]'), setupClip);

  // Card posters (the PNG stills) load when a card gets near the screen, not with the page.
  const lazyPosters = document.querySelectorAll('video[data-poster]');
  const setPoster = (video) => {
    video.poster = video.dataset.poster;
    delete video.dataset.poster;
  };

  if ('IntersectionObserver' in window) {
    const posterObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          setPoster(entry.target);
          posterObserver.unobserve(entry.target);
        }
      },
      { rootMargin: '400px 0px' },
    );
    for (const video of lazyPosters) posterObserver.observe(video);

    const byVideo = new Map(clips.map((c) => [c.video, c]));
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) byVideo.get(entry.target)?.onVisible(entry.isIntersecting);
      },
      { threshold: 0.35 },
    );
    for (const c of clips) observer.observe(c.video);
  } else {
    for (const video of lazyPosters) setPoster(video);
  }

  reduceMotion.addEventListener?.('change', () => {
    for (const c of clips) c.onMotionChange();
  });

  // Close the small-screen menu after a link in it is followed.
  const menu = document.querySelector('.nav-menu');
  menu?.addEventListener('click', (event) => {
    if (event.target.closest('a')) menu.open = false;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && menu?.open) {
      menu.open = false;
      menu.querySelector('summary').focus();
    }
  });

  // Copy the quickstart commands (the "$ " prompts are CSS, so they are not copied).
  for (const button of document.querySelectorAll('[data-copy]')) {
    const source = document.getElementById(button.dataset.copy);
    const status = button.closest('.code-window')?.querySelector('.copy-status');
    if (!source || !navigator.clipboard) continue;
    button.hidden = false;
    button.setAttribute('aria-label', 'Copy the quickstart commands');
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(`${source.textContent.trim()}\n`);
        button.textContent = 'Copied';
        if (status) status.textContent = 'Commands copied to the clipboard.';
      } catch {
        if (status) status.textContent = 'Copy failed. Select the commands and copy them by hand.';
      }
      setTimeout(() => {
        button.textContent = 'Copy';
        if (status) status.textContent = '';
      }, 2500);
    });
  }
})();
