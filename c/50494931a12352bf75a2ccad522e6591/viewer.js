/* -----------------------------------------------------------------
   Cinétique — full-screen, one-page-per-screen horizontal PDF viewer
   Renders each PDF page to a canvas with PDF.js (no browser PDF UI).
   ----------------------------------------------------------------- */
(function () {
  'use strict';

  /* --- the PDF (hashed filename, lives outside this folder) --- */
  var PDF_URL     = '../../assets/dd4ca2eb6a840d9b2475372218433de9.pdf';
  var WORKER_SRC  = '../../assets/pdfjs/pdf.worker.min.js';

  var MAX_CANVAS     = 4096;  /* hard cap on canvas edge (iOS safety) */
  var MAX_CONCURRENT = 2;     /* simultaneous page renders           */

  var app      = document.getElementById('app');
  var scroller = document.getElementById('scroller');
  var elPrev   = document.getElementById('prev');
  var elNext   = document.getElementById('next');
  var elPageNo = document.getElementById('pageno');
  var elTotal  = document.getElementById('pagetotal');
  var elBar    = document.getElementById('bar');
  var elFs     = document.getElementById('btn-fs');
  var elLoader = document.getElementById('loader');
  var elFill   = document.getElementById('loadbar');
  var elPct    = document.getElementById('loadpct');
  var elRotBtn = document.getElementById('rot-btn');
  var elA2hs   = document.getElementById('a2hs');
  var elA2hsX  = document.getElementById('a2hs-x');
  var elRotTip = document.getElementById('rot-tip');

  var doc     = null;
  var states  = [];
  var queue   = [];
  var total   = 0;
  var current = -1;
  var gen     = 0;
  var active  = 0;
  var resizeTimer = null;
  var idleTimer   = null;
  var observer    = null;
  var resizing    = false;
  var lastSig     = '';
  var blocked     = false;
  var mqCoarse    = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /* touch device / phone detection — used for resolution + landscape gate */
  function isCoarse() {
    return mqCoarse ? mqCoarse.matches : (navigator.maxTouchPoints > 0);
  }

  /* phones are only usable horizontally: portrait → blocked */
  function needLandscape() {
    var w = window.innerWidth;
    var h = window.innerHeight;
    if (w >= h) return false;                        /* already horizontal       */
    return isCoarse() && Math.min(w, h) <= 500;      /* phone-sized touch device */
  }

  function updateGate() {
    var need = needLandscape();
    if (need === blocked) return blocked;
    blocked = need;
    app.classList.toggle('rotblock', need);
    if (!need) showHud();
    return blocked;
  }

  /* phones are 3× DPR: render at full density so the artwork stays crisp */
  function targetDpr() {
    var raw = window.devicePixelRatio || 1;
    return Math.min(raw, isCoarse() ? 3 : 2);
  }

  var dpr = targetDpr();

  /* --------------------------- loader --------------------------- */

  function setProgress(ratio) {
    elLoader.classList.remove('indet');
    elFill.style.width = Math.round(ratio * 100) + '%';
    elPct.textContent = 'Chargement ' + Math.round(ratio * 100) + '%';
  }

  function hideLoader() {
    if (!elLoader || elLoader.classList.contains('done')) return;
    elLoader.classList.add('done');
    window.setTimeout(function () {
      if (elLoader.parentNode) elLoader.parentNode.removeChild(elLoader);
    }, 900);
    window.setTimeout(function () {
      app.classList.add('hint-on');
      window.setTimeout(function () { app.classList.remove('hint-on'); }, 3800);
    }, 500);
    window.setTimeout(showA2hs, 1200);
  }

  function fail(msg) {
    if (!elLoader) return;
    elLoader.classList.remove('indet');
    elFill.style.width = '100%';
    elFill.style.background = '#e07a6a';
    elPct.className = 'ld-sub ld-error';
    elPct.textContent = msg;
  }

  /* -------------------------- geometry -------------------------- */

  /* air around the page: keeps the HUD off the artwork */
  function frameInsets() {
    var W = scroller.clientWidth;
    var H = scroller.clientHeight;
    var land  = W > H;
    var short = H <= 520;                        /* phone held horizontally */
    var x, top, bot;

    if (!land)       { x = 0; top = 0; bot = 34; }
    /* phone: no frame at all — the page fills the screen and the HUD floats
       in the black side margins (it fades out after 3 s of inactivity) */
    else if (short)  { x = 0; top = 0; bot = 0; }
    else             { x = Math.max(28, Math.round(W * 0.03)); top = 26; bot = 54; }

    return { x: x, top: top, bot: bot, w: W, h: H };
  }

  /* the padding is what centres the page inside the HUD-free band */
  function applyInsets(f) {
    scroller.style.setProperty('--pad-x', f.x + 'px');
    scroller.style.setProperty('--pad-top', f.top + 'px');
    scroller.style.setProperty('--pad-bot', f.bot + 'px');
  }

  function fitScale(vw, vh) {
    var f = frameInsets();
    applyInsets(f);
    var aw = Math.max(1, f.w - f.x * 2);
    var ah = Math.max(1, f.h - f.top - f.bot);
    return Math.min(aw / vw, ah / vh);
  }

  /* --------------------------- rendering ------------------------ */

  function requestPage(i) {
    var st = states[i];
    if (!st || st.rendered || st.queued || st.rendering) return;
    st.queued = true;
    queue.push(i);
    pump();
  }

  function pump() {
    while (active < MAX_CONCURRENT && queue.length) {
      var i = queue.shift();
      var st = states[i];
      st.queued = false;
      if (st && !st.rendered && !st.rendering) startRender(i);
    }
  }

  function startRender(i) {
    var myGen = gen;
    var st = states[i];
    st.rendering = true;
    active++;

    (st.pagePromise || (st.pagePromise = doc.getPage(i + 1)))
      .then(function (page) {
        var base = page.getViewport({ scale: 1 });
        var fit  = fitScale(base.width, base.height);
        var cssW = Math.max(1, Math.round(base.width * fit));
        var cssH = Math.max(1, Math.round(base.height * fit));
        var k    = Math.min(dpr, MAX_CANVAS / Math.max(cssW, cssH));
        if (k < 1) k = 1;

        var vp = page.getViewport({ scale: fit * k });
        var cv = st.canvas;
        cv.width  = Math.max(1, Math.round(vp.width));
        cv.height = Math.max(1, Math.round(vp.height));
        cv.style.width  = cssW + 'px';
        cv.style.height = cssH + 'px';
        st.w = cssW;
        st.h = cssH;

        st.task = page.render({
          canvasContext: cv.getContext('2d', { alpha: false }),
          viewport: vp
        });
        return st.task.promise;
      })
      .then(function () {
        st.rendering = false;
        st.task = null;
        active--;
        if (myGen !== gen) {
          st.rendered = false;
          requestPage(i);
        } else {
          st.rendered = true;
          st.section.classList.add('ready');
          if (i === 0) hideLoader();
        }
        pump();
      })
      .catch(function (err) {
        st.rendering = false;
        st.task = null;
        active--;
        if (active < 0) active = 0;
        if (!err || err.name !== 'RenderingCancelledException') {
          console.error('[cinetique] page ' + (i + 1), err);
        }
        pump();
      });
  }

  /* -------------------------- navigation ------------------------ */

  function setCurrent(i) {
    if (i === current) return;
    current = i;
    elPageNo.textContent = pad2(i + 1);
    elBar.style.width = ((i + 1) / total * 100) + '%';
    elPrev.disabled = i === 0;
    elNext.disabled = i === total - 1;
    requestPage(i);
    requestPage(i + 1);
    requestPage(i - 1);
  }

  function goTo(i) {
    if (!total) return;
    i = Math.max(0, Math.min(total - 1, i));
    var left = i * scroller.clientWidth;
    try {
      scroller.scrollTo({ left: left, behavior: 'smooth' });
    } catch (e) {
      scroller.scrollLeft = left;
    }
    setCurrent(i);
    showHud();
  }

  function onScroll() {
    if (resizing) return;                    /* geometry is mid-flight */
    var w = scroller.clientWidth || 1;
    var i = Math.round(scroller.scrollLeft / w);
    i = Math.max(0, Math.min(total - 1, i));
    if (i !== current) setCurrent(i);
    showHud();
  }

  function onKey(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var k = e.key;
    if (k === 'ArrowRight' || k === 'ArrowDown' || k === 'PageDown' || k === ' ' || k === 'n') {
      e.preventDefault(); goTo(current + (e.shiftKey ? -1 : 1));
    } else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp' || k === 'p') {
      e.preventDefault(); goTo(current - 1);
    } else if (k === 'Home') {
      e.preventDefault(); goTo(0);
    } else if (k === 'End') {
      e.preventDefault(); goTo(total - 1);
    } else if (k === 'f' || k === 'F') {
      e.preventDefault(); toggleFs();
    } else {
      showHud();
    }
  }

  var wheelAcc = 0;
  var wheelUntil = 0;

  function onWheel(e) {
    if (e.ctrlKey || e.metaKey) return;                    /* allow ctrl / pinch zoom */
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;   /* native horizontal swipe */
    e.preventDefault();
    var now = Date.now();
    if (now < wheelUntil) { wheelAcc = 0; return; }
    wheelAcc += e.deltaY;
    if (Math.abs(wheelAcc) > 55) {
      goTo(current + (wheelAcc > 0 ? 1 : -1));
      wheelAcc = 0;
      wheelUntil = now + 620;
    }
  }

  /* ----------------------------- HUD ---------------------------- */

  var hudThrottle = 0;

  function showHud() {
    var now = Date.now();
    if (now - hudThrottle < 60) return;
    hudThrottle = now;
    app.classList.remove('idle');
    window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(function () { app.classList.add('idle'); }, 3000);
  }

  /* ---------------------- iOS home screen ----------------------- */
  /* An iPhone can only hide Safari's own toolbar when the page runs as a
     home-screen app: this toast explains how, once per device. */

  var A2HS_KEY = 'cinetique.a2hs';

  function isIOS() {
    if (/iP(hone|ad|od)/.test(navigator.userAgent)) return true;
    /* iPadOS 13+ pretends to be a Mac: look for the touch screen */
    return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  }

  function isStandalone() {
    if (window.navigator.standalone === true) return true;
    return !!(window.matchMedia &&
      (window.matchMedia('(display-mode: standalone)').matches ||
       window.matchMedia('(display-mode: fullscreen)').matches));
  }

  function hideA2hs() {
    if (!elA2hs || elA2hs.hidden) return;
    elA2hs.classList.remove('show');
    window.setTimeout(function () { elA2hs.hidden = true; }, 460);
  }

  function showA2hs() {
    if (!elA2hs || !isIOS() || isStandalone() || !isCoarse()) return;
    try {
      if (window.localStorage.getItem(A2HS_KEY)) return;   /* already dismissed */
      if (window.sessionStorage.getItem(A2HS_KEY)) return; /* already shown this visit */
      window.sessionStorage.setItem(A2HS_KEY, '1');
    } catch (e) { return; }                                /* private mode: no toast */
    elA2hs.hidden = false;
    window.setTimeout(function () { elA2hs.classList.add('show'); }, 60);
    window.setTimeout(hideA2hs, 15000);
  }

  function dismissA2hs() {
    try { window.localStorage.setItem(A2HS_KEY, '1'); } catch (e) {}
    hideA2hs();
  }

  /* the portrait gate is where an iPhone shows up first: explain the only
     way to get rid of Safari's toolbar right there */
  function setupA2hsTip() {
    if (!elRotTip || !isIOS() || isStandalone() || !isCoarse()) return;
    try {
      if (window.localStorage.getItem(A2HS_KEY)) return;   /* already dismissed */
    } catch (e) { return; }                                /* private mode: no tip */
    elRotTip.hidden = false;
  }

  /* ------------------------- fullscreen ------------------------- */

  /* best effort: lock the phone to landscape once we are fullscreen
     (Android Chrome; iOS has no orientation.lock — the gate handles it) */
  function tryLockLandscape() {
    var so = window.screen && window.screen.orientation;
    if (!so || typeof so.lock !== 'function') return;
    try {
      var p = so.lock('landscape');
      if (p && p.catch) p.catch(function () {});
    } catch (e) { /* not allowed — ignore */ }
  }

  function toggleFs() {
    var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
      var exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) { var p = exit.call(document); if (p && p.catch) p.catch(function () {}); }
      return;
    }
    var enter = app.requestFullscreen || app.webkitRequestFullscreen;
    if (!enter) return;
    var q = enter.call(app);
    if (q && typeof q.then === 'function') q.then(tryLockLandscape, function () {});
    else tryLockLandscape();
  }

  /* ---------------------------- resize -------------------------- */

  function sizeSig() {
    return scroller.clientWidth + 'x' + scroller.clientHeight + '@' + dpr;
  }

  function onResize() {
    dpr = targetDpr();
    updateGate();
    resizing = true;
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(applyResize, 200);
  }

  /* re-render every page at the new size — skipped when nothing moved */
  function applyResize() {
    resizing = false;
    var s = sizeSig();
    if (s === lastSig) return;
    lastSig = s;

    var idx = current < 0 ? 0 : current;
    gen++;
    for (var i = 0; i < states.length; i++) {
      var st = states[i];
      if (st.task && st.task.cancel) { try { st.task.cancel(); } catch (e) {} }
      st.task = null;
      st.rendering = false;
      st.queued = false;
      st.rendered = false;
    }
    queue.length = 0;
    active = 0;
    scroller.scrollLeft = idx * scroller.clientWidth;
    current = -1;
    setCurrent(idx);
    requestPage(idx);
    requestPage(idx + 1);
    requestPage(idx - 1);
  }

  /* ----------------------------- build -------------------------- */

  function build(n) {
    var frag = document.createDocumentFragment();
    for (var i = 0; i < n; i++) {
      var sec = document.createElement('section');
      sec.className = 'page';
      sec.setAttribute('data-index', String(i));
      var cv = document.createElement('canvas');
      cv.setAttribute('aria-hidden', 'true');
      sec.appendChild(cv);
      frag.appendChild(sec);
      states.push({
        section: sec, canvas: cv, task: null, pagePromise: null,
        rendered: false, queued: false, rendering: false, w: 0, h: 0
      });
    }
    scroller.appendChild(frag);
    applyInsets(frameInsets());

    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(function (entries) {
        for (var e = 0; e < entries.length; e++) {
          if (entries[e].isIntersecting) {
            requestPage(Number(entries[e].target.getAttribute('data-index')));
          }
        }
      }, { root: scroller, rootMargin: '0% 120% 0% 120%', threshold: 0 });
      for (var j = 0; j < states.length; j++) observer.observe(states[j].section);
    }
  }

  /* ------------------------------ init -------------------------- */

  function init() {
    if (!window.pdfjsLib) { fail('Lecteur PDF indisponible.'); return; }
    pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER_SRC;

    if (!(document.fullscreenEnabled || document.webkitFullscreenEnabled)) {
      elFs.style.display = 'none';
    }

    updateGate();

    /* the rotate gate offers a fullscreen button only where it can actually
       flip the device (Android); iOS users just turn the phone */
    if (elRotBtn) {
      var canLock = !!(window.screen && window.screen.orientation &&
        typeof window.screen.orientation.lock === 'function');
      if (canLock) {
        elRotBtn.hidden = false;
        elRotBtn.addEventListener('click', toggleFs);
      } else if (elRotBtn.parentNode) {
        elRotBtn.parentNode.removeChild(elRotBtn);
      }
    }

    setupA2hsTip();

    var task;
    try {
      task = pdfjsLib.getDocument({
        url: PDF_URL,
        isEvalSupported: false,
        disableAutoFetch: false,
        disableStream: false,
        verbosity: 0
      });
    } catch (err) {
      console.error(err);
      fail('Impossible d\u2019ouvrir le document.');
      return;
    }

    task.onProgress = function (p) {
      if (p && p.total) setProgress(Math.min(1, p.loaded / p.total));
      else elLoader.classList.add('indet');
    };

    task.promise.then(function (pdf) {
      doc = pdf;
      total = pdf.numPages;
      build(total);
      lastSig = sizeSig();
      elTotal.textContent = pad2(total);
      scroller.setAttribute('aria-label', 'Document \u2014 ' + total + ' pages');
      elBar.style.width = (1 / total * 100) + '%';
      setCurrent(0);
      requestPage(0);
      requestPage(1);
      showHud();
    }).catch(function (err) {
      console.error('[cinetique] load', err);
      fail('Document introuvable \u2014 vérifiez votre connexion.');
    });

    /* events */
    elPrev.addEventListener('click', function () { goTo(current - 1); });
    elNext.addEventListener('click', function () { goTo(current + 1); });
    elFs.addEventListener('click', toggleFs);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', onWheel, { passive: false });
    scroller.addEventListener('touchstart', showHud, { passive: true });
    scroller.addEventListener('pointerdown', showHud);
    window.addEventListener('mousemove', showHud, { passive: true });
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    /* iOS reports stale dimensions at orientationchange: check again after */
    window.addEventListener('orientationchange', function () {
      onResize();
      window.setTimeout(onResize, 450);
    });
    if (window.screen && window.screen.orientation &&
        window.screen.orientation.addEventListener) {
      window.screen.orientation.addEventListener('change', onResize);
    }
    document.addEventListener('fullscreenchange', showHud);
    document.addEventListener('webkitfullscreenchange', showHud);
    document.addEventListener('fullscreenchange', hideA2hs);
    document.addEventListener('webkitfullscreenchange', hideA2hs);
    if (elA2hsX) elA2hsX.addEventListener('click', dismissA2hs);
  }

  init();
})();
