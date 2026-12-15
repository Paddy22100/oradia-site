// js/ressenti.js
// « Votre ressenti » (facultatif) + « Autres lectures possibles » sur tore-analysis.html.
// Règles de conception :
//  - ne bloque jamais l'analyse : tout est enregistré au toucher, sans bouton de validation ;
//  - le ressenti est tenu à l'écart du modèle : il n'est jamais envoyé à /api/analyse-tirage ;
//  - aucun texte libre n'est envoyé au serveur (le « mot à vous » reste sur l'appareil) ;
//  - tout le DOM est construit avec textContent (aucun innerHTML avec des données).
(function (global) {
  'use strict';

  var MOTS = [
    ['elan', '🔥', 'Élan'], ['doute', '🌫️', 'Doute'], ['apaisement', '🌿', 'Apaisement'],
    ['tension', '⚡', 'Tension'], ['curiosite', '🔍', 'Curiosité'], ['lourdeur', '🪨', 'Lourdeur'],
    ['joie', '☀️', 'Joie'], ['peur', '🌑', 'Peur'], ['clarte', '💎', 'Clarté'],
    ['attente', '⏳', 'Attente'], ['tristesse', '🌧️', 'Tristesse'], ['colere', '🌋', 'Colère']
  ];
  var LIBELLE = {};
  MOTS.forEach(function (m) { LIBELLE[m[0]] = m[2]; });
  var STORE_KEY = 'oradia_ressenti_state';
  var OR = '#d4af37', OR_CLAIR = '#f0c75e', FOND = 'rgba(5,20,40,0.55)';

  var etat = null;        // { key, drawId, tags, avant, declare, choisie }
  var premierTexteVu = false;
  var analyse = null;     // { tags, lectures }
  var file = Promise.resolve();
  var minuterie = null;

  // ── Utilitaires ──────────────────────────────────────────────────────────
  function el(tag, props, enfants) {
    var n = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k === 'style') n.style.cssText = props[k];
      else if (k === 'text') n.textContent = props[k];
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), props[k]);
      else n.setAttribute(k, props[k]);
    });
    (enfants || []).forEach(function (c) { if (c) n.appendChild(c); });
    return n;
  }

  function aleatoire() { return Math.random().toString(36).slice(2, 12) + Date.now().toString(36).slice(-4); }

  function extraireLectures(texte) {
    var s = String(texte || '');
    var m = /(?:^|\n)##\s*Autres lectures possibles[^\n]*\n([\s\S]*?)(?=\n##\s|$)/i.exec(s);
    if (!m) return [];
    var out = [];
    var re = /(?:^|\n)\s*(?:\*\*)?Lecture\s+([BC])\s*(?:\*\*)?\s*:\s*([\s\S]*?)(?=\n\s*(?:\*\*)?Lecture\s+[BC]\b|$)/gi;
    var x;
    while ((x = re.exec(m[1]))) { var t = x[2].trim(); if (t) out.push({ cle: x[1].toUpperCase(), texte: t }); }
    return out;
  }

  function charger() {
    var cartes = '';
    try { cartes = sessionStorage.getItem('tore_cards') || ''; } catch (_) {}
    try {
      var brut = JSON.parse(sessionStorage.getItem(STORE_KEY) || 'null');
      if (brut && brut.key === cartes) return brut;
    } catch (_) {}
    return { key: cartes, drawId: 'd_' + aleatoire(), tags: [], avant: null, declare: null, choisie: null };
  }
  function sauver() { try { sessionStorage.setItem(STORE_KEY, JSON.stringify(etat)); } catch (_) {} }

  // Envois sérialisés : le serveur fusionne chaque envoi avec la ligne existante.
  function envoyer(champs) {
    var corps = Object.assign({
      drawId: etat.drawId,
      sessionId: (function () { try { return sessionStorage.getItem('oradia_session_id') || null; } catch (_) { return null; } })(),
      qrngSource: (function () { try { return sessionStorage.getItem('tore_qrng_source') || 'unknown'; } catch (_) { return 'unknown'; } })(),
      lang: 'fr'
    }, champs);
    file = file.then(function () {
      return fetch('/api/fenetre/ressenti', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(corps), keepalive: true
      }).catch(function () { /* silencieux : ne bloque jamais l'expérience */ });
    });
  }

  // ── Bloc 1 : ressenti, avant ou pendant la lecture ───────────────────────
  function monter() {
    var racine = document.getElementById('ressenti-mount');
    if (!racine || racine.dataset.pret) return;
    racine.dataset.pret = '1';
    racine.style.cssText = 'max-width:640px;margin:0 auto 28px;';

    var carte = el('div', { style: 'padding:20px 20px 16px;background:' + FOND + ';border:1px solid rgba(212,175,55,0.25);border-radius:18px;text-align:center;' });
    var titre = el('p', { id: 'ressenti-titre', style: 'color:' + OR_CLAIR + ';font-family:\'Cormorant Garamond\',Georgia,serif;font-size:19px;font-weight:600;margin:0 0 4px;',
      text: 'Avant de lire : qu\'est-ce qui vous habite en ce moment ?' });
    var facultatif = el('span', { style: 'font-size:12px;font-weight:400;color:rgba(212,175,55,0.5);font-style:italic;margin-left:6px;', text: '(facultatif)' });
    titre.appendChild(facultatif);
    var sous = el('p', { id: 'ressenti-sous', style: 'color:rgba(212,175,55,0.6);font-family:\'Cormorant Garamond\',Georgia,serif;font-size:14px;margin:0 0 14px;',
      text: 'Touchez jusqu\'à 3 mots. Rien à valider : l\'analyse arrive juste en dessous.' });
    var groupe = el('div', { role: 'group', 'aria-label': 'Votre ressenti, 3 mots au maximum', style: 'display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-bottom:10px;' });
    MOTS.forEach(function (m) {
      var b = el('button', { type: 'button', 'data-code': m[0], 'aria-pressed': 'false',
        style: 'cursor:pointer;border-radius:999px;padding:7px 13px;font-size:13.5px;font-family:Georgia,serif;border:1px solid rgba(212,175,55,0.35);background:transparent;color:#e9e7df;transition:background .15s,border-color .15s;',
        text: m[1] + ' ' + m[2] });
      b.addEventListener('click', function () { basculer(m[0]); });
      groupe.appendChild(b);
    });
    var perso = el('input', { type: 'text', maxlength: '120', 'aria-label': 'Un mot à vous (reste sur votre appareil)',
      placeholder: 'Un mot à vous, si le cœur vous en dit (il reste sur votre appareil)',
      style: 'width:100%;max-width:420px;box-sizing:border-box;background:rgba(255,255,255,0.04);border:1px solid rgba(212,175,55,0.2);border-radius:10px;padding:8px 12px;color:#e9e7df;font-size:13px;font-family:Georgia,serif;' });
    perso.value = (function () { try { return sessionStorage.getItem(STORE_KEY + '_perso') || ''; } catch (_) { return ''; } })();
    perso.addEventListener('input', function () { try { sessionStorage.setItem(STORE_KEY + '_perso', perso.value); } catch (_) {} });
    var note = el('p', { id: 'ressenti-note', style: 'color:rgba(200,192,168,0.45);font-size:11.5px;font-style:italic;margin:10px 0 0;',
      text: 'Facultatif. En touchant un mot, vous contribuez de façon anonyme à l\'étude sur les synchronicités : seuls les mots choisis sont enregistrés, jamais votre texte ni votre e-mail.' });
    var retour = el('p', { id: 'ressenti-retour', 'aria-live': 'polite', style: 'min-height:1em;color:' + OR + ';font-size:12.5px;margin:8px 0 0;' });
    var zone = el('div', { id: 'ressenti-reveal' });

    [titre, sous, groupe, perso, retour, note, zone].forEach(function (n) { carte.appendChild(n); });
    racine.appendChild(carte);
    rafraichirPuces();
  }

  function rafraichirPuces() {
    var puces = document.querySelectorAll('#ressenti-mount [data-code]');
    Array.prototype.forEach.call(puces, function (b) {
      var actif = etat.tags.indexOf(b.getAttribute('data-code')) !== -1;
      b.setAttribute('aria-pressed', actif ? 'true' : 'false');
      b.style.background = actif ? 'rgba(212,175,55,0.22)' : 'transparent';
      b.style.borderColor = actif ? OR : 'rgba(212,175,55,0.35)';
      b.style.color = actif ? OR_CLAIR : '#e9e7df';
    });
  }

  function basculer(code) {
    var retour = document.getElementById('ressenti-retour');
    var i = etat.tags.indexOf(code);
    if (i !== -1) etat.tags.splice(i, 1);
    else if (etat.tags.length >= 3) { if (retour) retour.textContent = '3 mots au maximum : retirez-en un pour en choisir un autre.'; return; }
    else etat.tags.push(code);
    if (retour) retour.textContent = '';
    // « avant lecture » ne se fige qu'au premier toucher, et reste vrai tant qu'aucun mot de l'analyse n'était affiché.
    if (etat.avant === null) etat.avant = !premierTexteVu;
    sauver();
    rafraichirPuces();
    clearTimeout(minuterie);
    minuterie = setTimeout(function () {
      envoyer({ ressentiTags: etat.tags, avantLecture: etat.avant === true, analyseTags: analyse && analyse.tags.length ? analyse.tags : undefined });
      afficherRetour();
    }, 500);
  }

  // ── Bloc 2 : mise en regard après la lecture ─────────────────────────────
  function afficherRetour() {
    var zone = document.getElementById('ressenti-reveal');
    if (!zone || !analyse || !analyse.tags.length) return;
    while (zone.firstChild) zone.removeChild(zone.firstChild);
    if (!etat.tags.length) return;

    var communs = etat.tags.filter(function (t) { return analyse.tags.indexOf(t) !== -1; });
    var lib = function (liste) { return liste.map(function (t) { return LIBELLE[t]; }).join(', '); };
    var bloc = el('div', { style: 'margin-top:14px;padding-top:14px;border-top:1px solid rgba(212,175,55,0.15);' });
    bloc.appendChild(el('p', { style: 'color:#e9e7df;font-size:13.5px;margin:0 0 4px;', text: 'Vos mots : ' + lib(etat.tags) }));
    bloc.appendChild(el('p', { style: 'color:#e9e7df;font-size:13.5px;margin:0 0 6px;', text: 'Tonalités de la lecture : ' + lib(analyse.tags) }));
    bloc.appendChild(el('p', { style: 'color:' + OR + ';font-size:13px;font-style:italic;margin:0 0 12px;',
      text: communs.length
        ? 'En commun : ' + lib(communs) + '.'
        : 'Rien en commun cette fois : il n\'y a pas de bonne réponse, la lecture ouvre peut-être un autre angle.' }));
    bloc.appendChild(el('p', { style: 'color:' + OR_CLAIR + ';font-size:14px;margin:0 0 8px;', text: 'Cette lecture est-elle alignée avec ce que vous ressentez ?' }));
    var rang = el('div', { style: 'display:flex;gap:8px;justify-content:center;flex-wrap:wrap;' });
    [['oui', 'Ça colle'], ['en_partie', 'En partie'], ['non', 'Autre chose']].forEach(function (o) {
      var b = el('button', { type: 'button', 'aria-pressed': etat.declare === o[0] ? 'true' : 'false',
        style: 'cursor:pointer;border-radius:999px;padding:7px 16px;font-size:13px;font-family:Georgia,serif;border:1px solid ' + (etat.declare === o[0] ? OR : 'rgba(212,175,55,0.35)') + ';background:' + (etat.declare === o[0] ? 'rgba(212,175,55,0.22)' : 'transparent') + ';color:#e9e7df;',
        text: o[1] });
      b.addEventListener('click', function () { etat.declare = o[0]; sauver(); envoyer({ alignementDeclare: o[0] }); afficherRetour(); });
      rang.appendChild(b);
    });
    bloc.appendChild(rang);
    if (etat.declare) bloc.appendChild(el('p', { style: 'color:rgba(212,175,55,0.6);font-size:12px;margin:10px 0 0;', text: 'Merci, c\'est noté.' }));
    zone.appendChild(bloc);
  }

  // ── Bloc 3 : autres lectures possibles ───────────────────────────────────
  function afficherAlternatives() {
    var racine = document.getElementById('alt-readings-mount');
    if (!racine || racine.dataset.pret || !analyse || !analyse.lectures.length) return;
    racine.dataset.pret = '1';
    racine.style.cssText = 'max-width:760px;margin:20px auto 0;';
    var carte = el('div', { style: 'padding:20px;background:' + FOND + ';border:1px solid rgba(212,175,55,0.2);border-radius:18px;' });
    carte.appendChild(el('p', { style: 'font-family:\'Cinzel\',serif;font-size:0.7rem;font-weight:700;color:' + OR + ';text-transform:uppercase;letter-spacing:0.07em;margin:0 0 8px;', text: 'Autres lectures possibles' }));
    // Texte fixe, écrit par vous et non par le modèle : la transparence ne dépend pas de l'IA.
    carte.appendChild(el('p', { style: 'color:rgba(200,192,168,0.75);font-size:13px;font-style:italic;margin:0 0 14px;',
      text: 'La lecture ci-dessus n\'est qu\'une façon de lire ce tirage. Voici deux autres angles, proposés comme pistes de réflexion et non comme un verdict : aucun n\'est « le bon ».' }));
    analyse.lectures.forEach(function (l) {
      carte.appendChild(el('p', { style: 'color:#e9e7df;font-size:14px;line-height:1.6;margin:0 0 10px;' }, [
        el('strong', { style: 'color:' + OR_CLAIR + ';', text: 'Lecture ' + l.cle + ' : ' }),
        document.createTextNode(l.texte)
      ]));
    });
    carte.appendChild(el('p', { style: 'color:' + OR_CLAIR + ';font-size:14px;margin:14px 0 8px;text-align:center;', text: 'Laquelle vous parle le plus ?' }));
    var rang = el('div', { id: 'alt-choix', style: 'display:flex;gap:8px;justify-content:center;flex-wrap:wrap;' });
    [['A', 'Celle du dessus']].concat(analyse.lectures.map(function (l) { return [l.cle, 'Lecture ' + l.cle]; })).forEach(function (o) {
      var b = el('button', { type: 'button', 'data-lecture': o[0], 'aria-pressed': etat.choisie === o[0] ? 'true' : 'false',
        style: 'cursor:pointer;border-radius:999px;padding:7px 16px;font-size:13px;font-family:Georgia,serif;border:1px solid rgba(212,175,55,0.35);background:' + (etat.choisie === o[0] ? 'rgba(212,175,55,0.22)' : 'transparent') + ';color:#e9e7df;',
        text: o[1] });
      b.addEventListener('click', function () {
        etat.choisie = o[0]; sauver(); envoyer({ lectureChoisie: o[0], altShown: true });
        Array.prototype.forEach.call(rang.children, function (c) {
          var on = c.getAttribute('data-lecture') === o[0];
          c.setAttribute('aria-pressed', on ? 'true' : 'false');
          c.style.background = on ? 'rgba(212,175,55,0.22)' : 'transparent';
        });
      });
      rang.appendChild(b);
    });
    carte.appendChild(rang);
    racine.appendChild(carte);
  }

  // ── API publique, appelée depuis tore-analysis.html ──────────────────────
  function init() {
    if (etat) return;
    etat = charger();
    sauver();
    monter();
  }

  function onFirstText() { premierTexteVu = true; }

  // data : réponse de /api/analyse-tirage ({ analysis, tonalites }).
  function onAnalysis(data) {
    try {
      init();
      premierTexteVu = true;
      var tags = Array.isArray(data && data.tonalites) ? data.tonalites : [];
      analyse = { tags: tags, lectures: extraireLectures(data && data.analysis) };
      var titre = document.getElementById('ressenti-titre');
      if (titre && etat.avant === null) {
        // L'analyse est déjà lue : le même bloc devient un ressenti « après lecture » (compté à part).
        titre.firstChild.textContent = 'Et maintenant, qu\'est-ce que cette lecture éveille en vous ? ';
        var sous = document.getElementById('ressenti-sous');
        if (sous) sous.textContent = 'Touchez jusqu\'à 3 mots, si vous le souhaitez.';
      }
      // Consentement par l'action : sans mot touché, rien n'est envoyé au serveur.
      if (tags.length && etat.tags.length) envoyer({ analyseTags: tags });
      afficherRetour();
      afficherAlternatives();
    } catch (_) { /* jamais bloquant */ }
  }

  global.OradiaRessenti = { init: init, onFirstText: onFirstText, onAnalysis: onAnalysis, _extraireLectures: extraireLectures };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.OradiaRessenti;
})(typeof window !== 'undefined' ? window : globalThis);
