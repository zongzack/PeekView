// ==UserScript==
// @name         PeekView · GitHub 图片预览
// @namespace    peekview
// @version      1.0.0
// @description  在当前 GitHub 页面放大查看内容图片
// @match        https://github.com/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const contentSelector = [
    '.markdown-body', '.js-comment-body', '.js-file-content', '.image-diff',
    '[data-testid="issue-body"]', '[data-testid="comment-body"]',
    '[data-testid="image-viewer"]', '[data-testid="image-diff"]',
  ].join(',');
  const excludedSelector = [
    '.avatar', '.avatar-user', '.avatar-stack', '[data-testid="avatar"]',
    '.emoji', '.gemoji', 'g-emoji', '.octicon', '[aria-hidden="true"]',
  ].join(',');
  const imageExtension = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i;
  const repoFile = /^\/[^/]+\/[^/]+\/(blob|raw)\/[^/]+\/.+/;
  const attachment = /^\/(?:user-attachments\/assets|(?:assets|files)\/\d+)\//;
  const sourceMarker = 'data-peekview-image';
  const focusableImages = new WeakSet();
  let viewer;

  function githubImageUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value, document.baseURI);
      const { protocol, hostname } = url;
      if (protocol !== 'https:' || url.username || url.password || url.port) return null;
      if (hostname === 'github.com') return isContentAsset(url) ? url : null;
      if (hostname.endsWith('.githubusercontent.com') &&
        !/^(?:avatars[\d-]*|camo|github|favicons)\./.test(hostname)) return url;
    } catch {
      return null;
    }
    return null;
  }

  function rawUrl(url) {
    const file = url.hostname === 'github.com' && repoFile.exec(url.pathname);
    if (file?.[1] !== 'blob') return url;
    const raw = new URL(url);
    raw.pathname = raw.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/raw/');
    raw.search = '';
    raw.hash = '';
    return raw;
  }

  function isContentAsset(url) {
    if (url.hostname === 'github.com') {
      return repoFile.test(url.pathname) || attachment.test(url.pathname);
    }
    return /^(?:raw|media|user-images|private-user-images|release-assets|objects)\.githubusercontent\.com$/.test(url.hostname);
  }

  function assetPath(url) {
    const raw = rawUrl(url);
    if (raw.hostname === 'raw.githubusercontent.com') return `repo:${raw.pathname}`;
    if (raw.hostname === 'github.com' && repoFile.test(raw.pathname)) {
      return `repo:${raw.pathname.replace(/^\/([^/]+\/[^/]+)\/raw\//, '/$1/')}`;
    }
    return `${raw.origin}${raw.pathname}`;
  }

  function imageInfo(image) {
    if (image.closest(excludedSelector) || image.parentElement?.closest('button, [role="button"], [contenteditable="true"]')) return null;

    const sources = [...new Set([image.currentSrc, image.getAttribute('src')].filter(Boolean))];
    const source = githubImageUrl(sources[0]);
    if (!source || (!image.closest(contentSelector) && !isContentAsset(source))) return null;

    const anchor = image.closest('a[href]');
    let original = source;
    if (anchor) {
      const link = githubImageUrl(anchor.href);
      if (!link || link.hash || anchor.hasAttribute('download')) return null;

      const sameAsset = assetPath(link) === assetPath(source);
      const knownImageLink = (isContentAsset(link) && imageExtension.test(link.pathname)) ||
        (link.hostname === 'github.com' && attachment.test(link.pathname));
      if (!sameAsset && !knownImageLink) return null;
      original = rawUrl(link);
    }

    const candidates = sources.map(githubImageUrl).filter(Boolean).map(rawUrl);
    candidates.push(original);
    return { anchor, original: original.href, candidates: [...new Set(candidates.map(url => url.href))] };
  }

  function markImage(image) {
    const info = imageInfo(image);
    image.toggleAttribute(sourceMarker, Boolean(info));
    if (info && !info.anchor && !image.hasAttribute('tabindex')) {
      focusableImages.add(image);
      image.tabIndex = 0;
      image.setAttribute('role', 'button');
      image.setAttribute('aria-label', image.alt ? `预览图片：${image.alt}` : '预览图片');
    } else if (focusableImages.has(image)) {
      if (info && !info.anchor) {
        image.setAttribute('aria-label', image.alt ? `预览图片：${image.alt}` : '预览图片');
        return;
      }
      focusableImages.delete(image);
      image.removeAttribute('tabindex');
      image.removeAttribute('role');
      image.removeAttribute('aria-label');
    }
  }

  function markImages(root) {
    if (!(root instanceof Element)) return;
    if (root instanceof HTMLImageElement) markImage(root);
    root.querySelectorAll('img').forEach(markImage);
  }

  function makeSheet(css) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    return sheet;
  }

  function createViewer() {
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'open' });
    const dialog = document.createElement('dialog');
    const close = document.createElement('button');
    const viewport = document.createElement('div');
    const stage = document.createElement('div');
    const status = document.createElement('div');
    const message = document.createElement('div');
    const fallback = document.createElement('a');
    const zoom = document.createElement('button');
    let image;
    let trigger;
    let openedAt;
    let request = 0;
    let pressedOnBackdrop = false;

    root.adoptedStyleSheets = [makeSheet(`
      dialog {
        --gap: clamp(12px, 3vw, 32px);
        --top: calc(68px + env(safe-area-inset-top, 0px));
        inset: 0; width: 100%; height: 100%; max-width: none; max-height: none;
        margin: 0; padding: 0; border: 0; overflow: hidden; background: transparent;
        color: #f0f3f6; color-scheme: dark; font: 14px/1.5 system-ui, sans-serif;
      }
      dialog::backdrop { background: rgb(13 17 23 / 90%); }
      [hidden] { display: none !important; }
      button { font: inherit; color: inherit; cursor: pointer; }
      button:focus-visible, a:focus-visible { outline: 2px solid #79c0ff; outline-offset: 3px; }
      .close {
        position: absolute; z-index: 1;
        top: calc(12px + env(safe-area-inset-top, 0px));
        right: calc(12px + env(safe-area-inset-right, 0px));
        width: 44px; height: 44px; padding: 0; border: 1px solid #555e68;
        border-radius: 6px; background: #21262d; font-size: 26px; line-height: 1;
      }
      .close:hover { background: #30363d; }
      .viewport { position: absolute; inset: 0; overflow: auto; overscroll-behavior: contain; }
      .stage {
        box-sizing: border-box; display: flex; width: max-content;
        min-width: 100%; min-height: 100%; padding: var(--top) var(--gap) var(--gap);
      }
      .status { margin: auto; text-align: center; }
      .status a { display: inline-flex; align-items: center; min-height: 44px; color: #a5d6ff; }
      .zoom {
        display: block; flex: none; margin: auto; padding: 0; border: 0; border-radius: 4px;
        background: #fff; cursor: zoom-in;
      }
      .zoom img {
        display: block; width: auto; height: auto; border-radius: inherit;
        max-width: calc(100vw - 2 * var(--gap));
        max-height: calc(100dvh - var(--top) - var(--gap));
      }
      .zoom[aria-pressed="true"] { cursor: zoom-out; }
      .zoom[aria-pressed="true"] img { max-width: none; max-height: none; }
    `)];

    dialog.setAttribute('aria-label', '图片预览');
    close.type = zoom.type = 'button';
    close.className = 'close';
    close.textContent = '×';
    close.title = '关闭';
    close.setAttribute('aria-label', '关闭图片预览');
    close.autofocus = true;
    viewport.className = 'viewport';
    stage.className = 'stage';
    status.className = 'status';
    message.setAttribute('role', 'status');
    fallback.textContent = '在新标签页打开原图';
    fallback.target = '_blank';
    fallback.rel = 'noopener noreferrer';
    zoom.className = 'zoom';
    zoom.setAttribute('aria-label', '切换原始尺寸');

    status.append(message, fallback);
    stage.append(status, zoom);
    viewport.append(stage);
    dialog.append(close, viewport);
    root.append(dialog);

    function setZoom(enabled) {
      zoom.setAttribute('aria-pressed', String(enabled));
      zoom.title = enabled ? '适应窗口' : '原始尺寸';
      viewport.scrollTo(0, 0);
    }

    function reset(restoreFocus) {
      request += 1;
      document.documentElement.removeAttribute('data-peekview-open');
      image?.remove();
      image = null;
      fallback.removeAttribute('href');
      if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
      trigger = null;
      openedAt = null;
      pressedOnBackdrop = false;
    }

    function dismiss(restoreFocus = true) {
      if (!dialog.open) return;
      dialog.close();
      reset(restoreFocus);
    }

    function open(info, sourceImage) {
      if (dialog.open) return false;
      if (!host.isConnected) document.body.append(host);
      status.hidden = false;
      message.textContent = '正在加载图片…';
      fallback.href = info.original;
      fallback.hidden = zoom.hidden = true;
      setZoom(false);

      try {
        dialog.showModal();
      } catch {
        fallback.removeAttribute('href');
        return false;
      }

      trigger = info.anchor || sourceImage;
      openedAt = location.href;
      document.documentElement.setAttribute('data-peekview-open', '');
      close.focus({ preventScroll: true });

      const token = ++request;
      function load(index) {
        if (token !== request || !dialog.open) return;
        image?.remove();
        if (index >= info.candidates.length) {
          message.textContent = '图片加载失败';
          fallback.hidden = false;
          return;
        }

        image = new Image();
        image.alt = sourceImage.alt;
        image.draggable = false;
        image.addEventListener('load', () => {
          if (token !== request || !dialog.open) return;
          status.hidden = true;
          zoom.hidden = false;
        }, { once: true });
        image.addEventListener('error', () => load(index + 1), { once: true });
        zoom.append(image);
        image.src = info.candidates[index];
      }
      load(0);
      return true;
    }

    const isBackdrop = target => target === stage || target === viewport || target === dialog;
    dialog.addEventListener('pointerdown', event => { pressedOnBackdrop = isBackdrop(event.target); });
    dialog.addEventListener('click', event => {
      if (pressedOnBackdrop && isBackdrop(event.target)) dismiss();
      pressedOnBackdrop = false;
    });
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      dismiss();
    });
    dialog.addEventListener('close', () => { if (!dialog.open && trigger) reset(true); });
    dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      } else if (event.key === 'Tab') {
        const last = !zoom.hidden ? zoom : !fallback.hidden ? fallback : close;
        if (last === close || (event.shiftKey ? event.target === close : event.target === last)) {
          event.preventDefault();
          (event.shiftKey ? last : close).focus();
        }
      }
    });
    close.addEventListener('click', () => dismiss());
    zoom.addEventListener('click', () => setZoom(zoom.getAttribute('aria-pressed') !== 'true'));

    function checkNavigation() {
      if (dialog.open && (location.href !== openedAt || !host.isConnected || !trigger?.isConnected)) dismiss(false);
    }

    return { open, dismiss, checkNavigation };
  }

  function activate(event) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const keyboard = event.type === 'keydown';
    if (keyboard ? (event.repeat || !['Enter', ' '].includes(event.key)) : event.button !== 0) return;

    const target = event.target;
    let image = target instanceof HTMLImageElement ? target : null;
    if (!image && target instanceof HTMLAnchorElement && (keyboard || event.detail === 0) && !target.textContent.trim()) {
      const images = target.querySelectorAll('img');
      if (images.length === 1) image = images[0];
    }
    if (!image) return;

    const info = imageInfo(image);
    if (!info) return;

    try {
      viewer ??= createViewer();
      if (viewer.open(info, image)) {
        event.preventDefault();
        event.stopPropagation();
      }
    } catch {
      viewer?.dismiss();
    }
  }

  if (typeof HTMLDialogElement === 'undefined' || typeof HTMLDialogElement.prototype.showModal !== 'function') return;
  try {
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, makeSheet(`
      img[${sourceMarker}] { cursor: zoom-in; }
      img[${sourceMarker}]:focus-visible { outline: 2px solid #0969da; outline-offset: 3px; }
      html[data-peekview-open], html[data-peekview-open] body { overflow: hidden !important; }
    `)];
  } catch {
    return;
  }

  markImages(document.body);
  const observer = new MutationObserver(records => {
    viewer?.checkNavigation();
    for (const record of records) {
      if (record.type === 'attributes') {
        markImages(record.target.tagName === 'SOURCE' ? record.target.parentElement : record.target);
      } else {
        record.addedNodes.forEach(markImages);
        if (record.target instanceof HTMLPictureElement) markImages(record.target);
      }
    }
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ['src', 'srcset', 'href', 'alt', 'media'],
  });

  document.addEventListener('load', event => {
    if (event.target instanceof HTMLImageElement) markImage(event.target);
  }, true);
  window.addEventListener('click', activate, true);
  window.addEventListener('keydown', activate, true);
  const onNavigation = () => viewer?.dismiss(false);
  document.addEventListener('turbo:before-visit', onNavigation);
  document.addEventListener('turbo:before-render', onNavigation);
  window.addEventListener('popstate', onNavigation);
  window.addEventListener('hashchange', onNavigation);
  window.addEventListener('pagehide', onNavigation);
})();
