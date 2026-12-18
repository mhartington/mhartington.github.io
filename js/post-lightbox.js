(() => {
  const article = document.querySelector('#js-article');
  const dialog = document.querySelector('dialog.p-image-lightbox');

  if (!article || !dialog) {
    return;
  }

  const root = document.documentElement;
  const nativeDialog = typeof dialog.showModal === 'function';
  const dialogImage = dialog.querySelector('.p-image-lightbox__image');
  const closeButton = dialog.querySelector('.p-image-lightbox__close');
  const linkedImages = new WeakSet();
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const scrollKeys = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'];
  let activeAnimation = null;
  let sourceImage = null;
  let pendingUnlock = null;

  if (!nativeDialog) {
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
  }

  const lockScroll = () => {
    // Older Safari has no scrollbar-gutter. Keep the article in the same place.
    if (!CSS.supports('scrollbar-gutter', 'stable')) {
      const gutter = Math.max(0, window.innerWidth - root.clientWidth);
      root.style.setProperty('--lightbox-gutter', `${gutter}px`);
    }
    root.classList.add('has-image-lightbox');
  };

  const unlockAfterClose = async () => {
    if (nativeDialog) {
      await new Promise((resolve) => {
        dialog.addEventListener('close', resolve, { once: true });
        dialog.close();
      });
    } else {
      dialog.removeAttribute('open');
    }

    // await new Promise(requestAnimationFrame);
    root.classList.remove('has-image-lightbox');
    root.style.removeProperty('--lightbox-gutter');
    dialog.classList.remove('is-closing', 'is-scroll-close');
    pendingUnlock = null;
  };

  const transformFor = (rect, baseRect) => {
    if (!rect.width || !rect.height || !baseRect.width || !baseRect.height) {
      return 'none';
    }

    const x = rect.left - baseRect.left;
    const y = rect.top - baseRect.top;
    const scaleX = rect.width / baseRect.width;
    const scaleY = rect.height / baseRect.height;

    return `translate(${x}px, ${y}px) scale(${scaleX}, ${scaleY})`;
  };

  const animateImage = async (fromRect, toRect, baseRect, scrolling = false) => {
    if (reducedMotion.matches || typeof dialogImage.animate !== 'function') {
      return;
    }

    const animation = dialogImage.animate(
      [
        { transform: transformFor(fromRect, baseRect) },
        { transform: transformFor(toRect, baseRect) },
      ],
      {
        duration: scrolling ? 180 : 360,
        // Ramka's gentler zoom curve keeps a late first frame from jumping.
        easing: scrolling ? 'ease-out' : 'cubic-bezier(0.44, 0.58, 0, 1)',
        // Hold the final thumbnail size until the dialog leaves the top layer.
        fill: dialog.classList.contains('is-closing') ? 'forwards' : 'none',
      },
    );

    activeAnimation = animation;

    try {
      await animation.finished;
    } catch {
      // The animation may be cancelled when the dialog is closed mid-transition.
    }

    if (activeAnimation === animation) {
      activeAnimation = null;
    }
    return animation;
  };

  // WebKit can lose the input type when focus moves through the dialog.
  const markFocus = (element, event) => {
    if (document.activeElement !== element) {
      return;
    }

    const isPointer =
      (event.type === 'click' && event.detail > 0) ||
      event.type === 'wheel' ||
      event.type === 'touchmove';
    const focusClass = isPointer ? 'is-pointer-focused' : 'is-keyboard-focused';
    const reset = () => {
      element.classList.remove(focusClass);
      element.removeEventListener('blur', reset);
      element.removeEventListener('keydown', reset);
    };

    element.classList.add(focusClass);
    element.addEventListener('blur', reset);
    if (isPointer) {
      element.addEventListener('keydown', reset);
    }
  };

  const openDialog = async (image, event) => {
    if (sourceImage || dialog.hasAttribute('open')) {
      return;
    }

    sourceImage = image;
    dialog.setAttribute(
      'aria-label',
      image.alt ? `Enlarged image: ${image.alt}` : 'Enlarged image',
    );
    dialogImage.src = image.currentSrc || image.src;
    dialogImage.alt = image.alt;

    if (typeof dialogImage.decode === 'function') {
      try {
        await dialogImage.decode();
      } catch {
        // A cached image can still be usable if decoding reports an error.
      }
    }

    if (!dialogImage.naturalWidth) {
      sourceImage = null;
      return;
    }

    // A quick reopen can share the frame that finishes the previous close.
    await (pendingUnlock || new Promise(requestAnimationFrame));

    if (nativeDialog) {
      try {
        dialog.showModal();
      } catch {
        sourceImage = null;
        return;
      }
    } else {
      dialog.setAttribute('open', '');
      closeButton.focus({ preventScroll: true });
    }

    lockScroll();
    markFocus(closeButton, event);
    const sourceRect = sourceImage.getBoundingClientRect();
    const targetRect = dialogImage.getBoundingClientRect();
    sourceImage.classList.add('is-previewed');
    dialog.classList.add('is-open');
    animateImage(sourceRect, targetRect, targetRect);
  };

  // Safari can retarget the rest of a trackpad flick to the article on close.
  // Like Ramka, filter only that wheel stream, independently of the page lock.
  const containWheelMomentum = (first) => {
    const idleMs = 60;
    let lastTime = first.timeStamp;
    let timer = setTimeout(release, idleMs);

    function release() {
      clearTimeout(timer);
      document.removeEventListener('wheel', onWheel, true);
    }

    function onWheel(event) {
      if (event.ctrlKey || event.deltaMode !== 0 || event.timeStamp - lastTime >= idleMs) {
        release();
        return;
      }

      lastTime = event.timeStamp;
      clearTimeout(timer);
      timer = setTimeout(release, idleMs);
      if (event.cancelable) {
        event.preventDefault();
      }
    }

    document.addEventListener('wheel', onWheel, { capture: true, passive: false });
  };

  const closeDialog = async (event, scrolling = false) => {
    if (!dialog.classList.contains('is-open')) {
      return;
    }

    if (event.type === 'wheel' && event.deltaMode === 0) {
      containWheelMomentum(event);
    }

    const currentRect = dialogImage.getBoundingClientRect();
    dialog.classList.toggle('is-scroll-close', scrolling);
    dialog.classList.replace('is-open', 'is-closing');

    let baseRect = currentRect;
    if (activeAnimation) {
      activeAnimation.cancel();
      activeAnimation = null;
      baseRect = dialogImage.getBoundingClientRect();
    }

    const sourceRect = sourceImage.getBoundingClientRect();
    const exitAnimation = await animateImage(currentRect, sourceRect, baseRect, scrolling);

    const returnFocusTarget = sourceImage.closest('a') || sourceImage;
    sourceImage.classList.remove('is-previewed');
    sourceImage = null;

    pendingUnlock = unlockAfterClose();
    if (exitAnimation) {
      exitAnimation.cancel();
    }

    if (returnFocusTarget.isConnected && document.activeElement !== returnFocusTarget) {
      returnFocusTarget.focus({ preventScroll: true });
    }
    markFocus(returnFocusTarget, event);
  };

  closeButton.addEventListener('click', closeDialog);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeDialog(event);
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      closeDialog(event);
    }
  });

  dialog.addEventListener(
    'wheel',
    (event) => {
      if (!event.defaultPrevented && !event.ctrlKey && (event.deltaX || event.deltaY)) {
        closeDialog(event, true);
      }
    },
    { passive: true },
  );

  let touchStart = null;
  dialog.addEventListener('touchstart', (event) => {
    const canDismiss = event.touches.length === 1 && !closeButton.contains(event.target);
    touchStart = canDismiss ? event.touches[0] : null;
  });
  dialog.addEventListener('touchmove', (event) => {
    if (!touchStart || event.touches.length !== 1) {
      return;
    }

    const { clientX, clientY } = event.touches[0];
    const dx = clientX - touchStart.clientX;
    const dy = clientY - touchStart.clientY;
    if (Math.hypot(dx, dy) >= 8) {
      if (event.cancelable) {
        event.preventDefault();
      }
      closeDialog(event, true);
    }
  });

  dialog.addEventListener('keydown', (event) => {
    if (scrollKeys.includes(event.key)) {
      event.preventDefault();
      closeDialog(event, true);
    } else if (!nativeDialog && event.key === 'Tab') {
      // The close button is the only focusable control in the fallback dialog.
      event.preventDefault();
      closeButton.focus({ preventScroll: true });
    } else if (!nativeDialog && event.key === 'Escape') {
      closeDialog(event);
    }
  });

  article.querySelectorAll('img').forEach((image) => {
    const link = image.closest('a');

    image.classList.add('js-lightbox-trigger');

    if (link) {
      link.setAttribute('aria-haspopup', 'dialog');

      if (!linkedImages.has(link)) {
        link.addEventListener('click', (event) => {
          const clickedImage =
            event.target instanceof Element ? event.target.closest('img') : null;
          const targetImage = clickedImage && link.contains(clickedImage)
            ? clickedImage
            : link.querySelector('img');

          if (!targetImage || (event.detail !== 0 && !clickedImage)) {
            return;
          }

          event.preventDefault();
          openDialog(targetImage, event);
        });

        linkedImages.add(link);
      }
    } else {
      image.setAttribute('role', 'button');
      image.setAttribute('tabindex', '0');
      image.setAttribute('aria-haspopup', 'dialog');
      image.setAttribute(
        'aria-label',
        image.alt ? `View larger image: ${image.alt}` : 'View larger image',
      );

      image.addEventListener('click', (event) => openDialog(image, event));
      image.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openDialog(image, event);
        }
      });
    }
  });
})();
