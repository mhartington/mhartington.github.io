(() => {
  const article = document.querySelector('#js-article');
  const dialog = document.querySelector('dialog.p-image-lightbox');
  if (!article || !dialog) return;

  const root = document.documentElement;
  const zoomed = dialog.querySelector('.p-image-lightbox__image');
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const scrollKeys = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'];
  let source = null;

  // Animate the zoomed image between two on-screen rects (null = its resting layout).
  const flip = (from, to = null) => {
    zoomed.getAnimations().forEach((a) => a.cancel());
    if (reduceMotion.matches) return Promise.resolve();

    const base = zoomed.getBoundingClientRect();
    const transform = (r) => r
      ? `translate(${r.x + r.width / 2 - base.x - base.width / 2}px, ${r.y + r.height / 2 - base.y - base.height / 2}px) scale(${r.width / base.width}, ${r.height / base.height})`
      : 'none';

    const duration = 360;
    const animation = zoomed.animate(
      { transform: [transform(from), transform(to)] },
      { duration, easing: 'cubic-bezier(0.44, 0.58, 0, 1)', fill: 'forwards' },
    );
    // WebKit resolves `finished` late while an animated GIF is on screen, so cap the wait.
    return Promise.race([
      animation.finished.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, duration + 50)),
    ]);
  };

  const open = async (img) => {
    if (source) return;
    source = img;
    zoomed.src = img.currentSrc || img.src;
    zoomed.alt = img.alt;
    dialog.setAttribute('aria-label', img.alt ? `Enlarged image: ${img.alt}` : 'Enlarged image');

    await zoomed.decode().catch(() => {});
    if (!zoomed.naturalWidth) {
      source = null;
      return;
    }

    dialog.showModal();
    dialog.classList.add('is-open');
    img.classList.add('is-previewed');
    flip(img.getBoundingClientRect());
  };

  const close = async () => {
    if (!dialog.classList.contains('is-open')) return;
    dialog.classList.remove('is-open');
    // Start from the current (possibly mid-animation) rect so interrupted opens reverse smoothly.
    await flip(zoomed.getBoundingClientRect(), source.getBoundingClientRect());
    dialog.close();
    // Reset in the same frame: Safari fires `close` async, which flashes an empty gap.
    reset();
  };

  const reset = () => {
    dialog.classList.remove('is-open');
    source?.classList.remove('is-previewed');
    source = null;
    zoomed.getAnimations().forEach((a) => a.cancel());
  };
  // Also covers the browser force-closing the dialog.
  dialog.addEventListener('close', reset);

  // Safari shows focus rings on programmatic focus (dialog open/close), even after a
  // mouse click. Track the last input type so CSS can hide rings for pointer users.
  const setInput = (type) => () => (root.dataset.input = type);
  addEventListener('pointerdown', setInput('pointer'), { capture: true, passive: true });
  addEventListener('wheel', setInput('pointer'), { capture: true, passive: true });
  addEventListener('keydown', setInput('keyboard'), { capture: true, passive: true });

  // Backdrop, image, and close button all dismiss.
  dialog.addEventListener('click', close);
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  dialog.addEventListener('keydown', (e) => {
    if (scrollKeys.includes(e.key)) {
      e.preventDefault();
      close();
    }
  });

  // Scrolling dismisses, but not while pinch-zooming.
  const onScroll = (e) => {
    if (e.ctrlKey || window.visualViewport?.scale > 1) return;
    if (e.type === 'wheel' || e.touches.length === 1) close();
  };
  dialog.addEventListener('wheel', onScroll, { passive: true });
  dialog.addEventListener('touchmove', onScroll, { passive: true });

  for (const img of article.querySelectorAll('img')) {
    img.classList.add('js-lightbox-trigger');
    const link = img.closest('a');
    if (link) {
      link.setAttribute('aria-haspopup', 'dialog');
    } else {
      img.setAttribute('role', 'button');
      img.setAttribute('tabindex', '0');
      img.setAttribute('aria-haspopup', 'dialog');
      img.setAttribute('aria-label', img.alt ? `View larger image: ${img.alt}` : 'View larger image');
    }
  }

  article.addEventListener('click', (e) => {
    // Pointer clicks hit the <img>; keyboard activation of a link (detail 0) targets the <a>.
    const img = e.target.closest('img') ?? (e.detail === 0 ? e.target.closest('a')?.querySelector('img') : null);
    if (!img) return;
    e.preventDefault();
    open(img);
  });

  article.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('img[role="button"]')) {
      e.preventDefault();
      open(e.target);
    }
  });
})();
