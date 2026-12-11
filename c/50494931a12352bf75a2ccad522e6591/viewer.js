/* -----------------------------------------------------------------
   Cinétique — full-screen, one-page-per-screen horizontal PDF viewer
   Renders each PDF page to a canvas with PDF.js (no browser PDF UI).
   ----------------------------------------------------------------- */
(function () {
  'use strict';

  /* --- the PDF (hashed filename, lives outside this folder) --- */
  var PDF_URL     = '../../assets/dd4ca2eb6a840d9b2475372218433de9.pdf';
  var WORKER_SRC  = '../../assets/pdfjs/pdf.worker.min.js';
  var DOC_TITLE   = 'Cinétique — Nelson Iso';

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
  var elShare  = document.getElementById('btn-share');
  var elDl     = document.getElementById('btn-dl');
  var elToast  = document.getElementById('toast');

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
    var prev = states[current];
    if (prev) prev.section.classList.remove('is-cur');
    current = i;
    if (states[i]) states[i].section.classList.add('is-cur');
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
    /* zoomed: the row is parked at scrollLeft 0, the visible page follows
       `.is-cur` (checked live: the park happens before `isZoomed` flips) */
    if (isZoomed || (window.visualViewport && window.visualViewport.scale > 1.01)) return;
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

  /* ---------------------- share / download ---------------------- */
  /* Two small buttons bottom-right: hand the link to someone else,
     or keep the PDF on the device (Files ▸ Downloads on iOS). */

  var toastTimer = null;

  function toast(msg) {
    if (!elToast) return;
    elToast.textContent = msg;
    elToast.classList.add('on');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { elToast.classList.remove('on'); }, 2000);
  }

  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function sharePage() {
    var url = window.location.href.split('#')[0];

    var copied = function () { toast('Lien copié'); };
    var failed = function () {
      if (legacyCopy(url)) { copied(); return; }
      toast('Partage indisponible');            /* extremely rare: no share, no clipboard */
      if (window.console) window.console.log(url);
    };
    var fallback = function () {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(copied, failed);
      } else {
        failed();
      }
    };

    if (navigator.share) {
      var p = null;
      try {
        p = navigator.share({ title: DOC_TITLE, text: DOC_TITLE, url: url });
      } catch (e) { p = null; }
      if (p && typeof p.catch === 'function') {
        p.catch(function (err) {
          /* AbortError = the user closed the sheet: stay quiet.
             Anything else (no share target, no activation) → copy the link. */
          if (err && err.name === 'AbortError') return;
          fallback();
        });
        return;
      }
    }
    fallback();
  }

  function downloadPdf() {
    /* the anchor's download attribute does the saving: just confirm the tap */
    toast('Téléchargement du PDF');
  }

  /* --------------------- pinch zoom (two axes) ------------------- */
  /* While the visual viewport is zoomed the scroller must not claim the drag:
     it only scrolls horizontally, which forces WebKit to lock the gesture to
     one axis. `#app.zoomed` hands the pan back to the browser instead. */

  var isZoomed = false;

  function syncZoom() {
    var vv = window.visualViewport;
    var z = !!vv && vv.scale > 1.01;
    if (z === isZoomed) return;
    isZoomed = z;
    app.classList.toggle('zoomed', z);
    if (z) showHud();
    /* the row is parked at 0 while zoomed (it is a single page): put the
       scroller back on the page actually on screen — which also covers a
       page turn made with the arrows in the meantime */
    if (!z && current >= 0) {
      var left = current * scroller.clientWidth;
      var smooth = scroller.style.scrollBehavior;
      scroller.style.scrollBehavior = 'auto';
      scroller.scrollLeft = left;
      scroller.style.scrollBehavior = smooth;
    }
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
    syncZoom();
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
    if (elShare) elShare.addEventListener('click', sharePage);
    if (elDl) elDl.addEventListener('click', downloadPdf);

    /* zoom in / out (pinch, double tap, ⌘+ / ⌘-) → hand panning to the browser */
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncZoom);
      window.visualViewport.addEventListener('scroll', syncZoom);
    }
    syncZoom();
  }

  init();
})();
