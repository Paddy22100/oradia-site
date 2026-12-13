(function () {
  try {
    // Ne pas tracker les prévisualisations Vercel
    if (location.hostname.indexOf('.vercel.app') !== -1) return;

    // Ne pas tracker les visites de l'admin (session en cours ou appareil admin connu)
    if (sessionStorage.getItem('oradia_auth')) return;
    if (localStorage.getItem('oradia_admin_device')) return;

    // Détection de navigateur automatisé / headless (Puppeteer, Playwright, Selenium…) :
    // ces marqueurs techniques ne sont presque jamais présents chez un humain.
    function isAutomated() {
      try {
        if (navigator.webdriver === true) return true;                         // drapeau standard du WebDriver
        if (/HeadlessChrome/i.test(navigator.userAgent || '')) return true;    // Chrome headless par défaut
        if (window.__nightmare || window._phantom || window.callPhantom) return true;
        if (navigator.languages && navigator.languages.length === 0) return true; // headless : langues souvent vides
      } catch (e) {}
      return false;
    }
    var automated = isAutomated();
    if (automated) return; // on ne compte pas du tout ce trafic

    var KEY = 'oradia_session_id';
    var sessionId = sessionStorage.getItem(KEY);
    if (!sessionId) {
      sessionId = 'sid_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem(KEY, sessionId);
    }

    // Détecter si visiteur nouveau (première visite sur cet appareil)
    var VISITOR_KEY = 'oradia_known_visitor';
    var isNew = !localStorage.getItem(VISITOR_KEY);
    if (isNew) localStorage.setItem(VISITOR_KEY, '1');

    var isApp = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

    // Origine payante (ex: Google Ads), first-party et sans cookie tiers : lue une fois
    // depuis ?utm_source=... (ou déduite de gclid, ajouté automatiquement par Google Ads
    // aux URLs de ses annonces) au moment où le visiteur arrive, puis mémorisée pour le
    // reste de la session afin que les pages suivantes restent rattachées à cette source
    // même si le paramètre n'est plus dans l'URL.
    var UTM_KEY = 'oradia_utm_source';
    var utmSource = sessionStorage.getItem(UTM_KEY);
    if (!utmSource) {
      try {
        var qs = new URLSearchParams(location.search);
        utmSource = qs.get('utm_source') || (qs.has('gclid') ? 'google_ads' : '');
        if (utmSource) sessionStorage.setItem(UTM_KEY, utmSource);
      } catch (e) {}
    }

    var payload = JSON.stringify({
      path: location.pathname,
      referrer: document.referrer || '',
      session_id: sessionId,
      user_agent: navigator.userAgent || '',
      is_new_visitor: isNew,
      is_app: isApp,
      utm_source: utmSource || undefined
    });
    var url = '/api/admin/track';
    if (navigator.sendBeacon) {
      navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
    } else {
      fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, keepalive: true }).catch(function () {});
    }

    // Suivi du funnel de conversion (étapes nommées, sans cookie tiers) :
    // window.oradiaTrackEvent('intention_saisie' | 'tirage_lance' | 'analyse_affichee' | 'email_laisse')
    window.oradiaTrackEvent = function (eventName) {
      try {
        // user_agent requis : le endpoint /track applique le même filtre anti-bot aux
        // événements qu'aux vues de page et rejette toute requête sans user-agent valide.
        var evPayload = JSON.stringify({ event: eventName, session_id: sessionId, path: location.pathname, user_agent: navigator.userAgent || '' });
        if (navigator.sendBeacon) {
          navigator.sendBeacon(url, new Blob([evPayload], { type: 'application/json' }));
        } else {
          fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: evPayload, keepalive: true }).catch(function () {});
        }
      } catch (e) {}
    };

    // Clics vers la page de réservation des guidances (« Prendre rendez-vous », menu,
    // pied de page, modale freemium…) : on enregistre la page d'où part le clic pour
    // distinguer « personne ne clique » de « les clics n'aboutissent pas ».
    document.addEventListener('click', function (e) {
      try {
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a) return;
        var target = new URL(a.getAttribute('href'), location.href);
        if (target.hostname !== location.hostname) return;
        if (!/^\/guidance(?:\.html)?\/?$/.test(target.pathname)) return;
        if (/^\/guidance(?:\.html)?\/?$/.test(location.pathname)) return; // lien interne à la page elle-même
        window.oradiaTrackEvent('guidance_cta_clic');
      } catch (err) {}
    }, true);

    // ── Capture des erreurs JS côté client (first-party, sans outil tiers) ──
    // Objectif : rendre les vrais bugs UX mesurables dans le dashboard admin
    // (table system_logs). Plafonné à 5 erreurs par session et dédupliqué pour
    // ne pas saturer la base ni le quota — une erreur en boucle ne compte qu'une fois.
    var errSent = 0;
    var errSeen = {};
    var ERR_MAX = 5;
    // Bruit connu, sans rapport avec le code d'Oradia, à ne jamais faire remonter au
    // dashboard (incidents identifiés en 2026-12 : voir les logs "Surveillance") :
    // - extensions de navigateur (gestionnaires de mots de passe, bloqueurs...) qui
    //   injectent leurs propres scripts et déclenchent des erreurs internes ;
    // - navigateur intégré de Facebook/Instagram (FB_IAB) : error_source "iabjs://..." —
    //   ses propres scripts d'analytics plantent indépendamment du code du site ;
    // - "Script error." sans fichier source : message générique qu'un navigateur affiche
    //   pour un script tiers cross-origin, le détail réel est masqué pour raisons de
    //   sécurité — zéro valeur diagnostique, toujours un script tiers, jamais le nôtre ;
    // - rejet de promesse "No response" : ne correspond à aucun texte du code du site
    //   (vérifié), vient donc forcément d'un script tiers embarqué sur la page.
    // Liste à étendre si d'autres signatures de ce type apparaissent dans le dashboard
    // (repérable à : même message sur plusieurs pages/sessions, sans fichier source ni ligne).
    var NOISE_MESSAGE = /No Listener: tabs:outgoing\.message\.ready|^\[promise\] No response$/;
    var NOISE_SOURCE = /^iabjs:\/\//;
    function isKnownNoise(msg, sourceFile) {
      if (NOISE_MESSAGE.test(msg)) return true;
      if (sourceFile && NOISE_SOURCE.test(sourceFile)) return true;
      if (msg === 'Script error.' && !sourceFile) return true;
      return false;
    }
    function reportClientError(message, sourceFile, lineno, colno) {
      try {
        if (errSent >= ERR_MAX) return;
        var msg = String(message || '').slice(0, 300);
        if (!msg || isKnownNoise(msg, sourceFile)) return;
        var sig = msg + '@' + (sourceFile || '') + ':' + (lineno || 0);
        if (errSeen[sig]) return; // déjà signalée dans cette session
        errSeen[sig] = true;
        errSent++;
        var errPayload = JSON.stringify({
          client_error: msg,
          error_source: String(sourceFile || '').slice(0, 300),
          error_line: lineno || null,
          error_col: colno || null,
          session_id: sessionId,
          path: location.pathname,
          user_agent: navigator.userAgent || ''
        });
        if (navigator.sendBeacon) {
          navigator.sendBeacon(url, new Blob([errPayload], { type: 'application/json' }));
        } else {
          fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: errPayload, keepalive: true }).catch(function () {});
        }
      } catch (e) {}
    }
    window.addEventListener('error', function (e) {
      // Ignore les erreurs de chargement de ressources (img/script) : bruit peu actionnable
      if (e && e.target && (e.target.tagName === 'IMG' || e.target.tagName === 'SCRIPT' || e.target.tagName === 'LINK')) return;
      reportClientError(e && e.message, e && e.filename, e && e.lineno, e && e.colno);
    });
    window.addEventListener('unhandledrejection', function (e) {
      var reason = e && e.reason;
      var msg = reason && reason.message ? reason.message : reason;
      reportClientError('[promise] ' + msg, '', 0, 0);
    });
  } catch (e) { /* tracking ne doit jamais casser la page */ }
})();
