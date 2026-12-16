// js/ressenti.js
// Étape « Votre lecture d'abord » sur tore-analysis.html (FR) et en/tore-analysis.html (EN), puis
// comparaison avec l'analyse.
//
// Déroulé : les cartes restent visibles en haut de page. Tout ce qui suit l'étape (analyse, fenêtre
// d'observation, note de résonance) est masqué par CSS tant que la personne n'a pas cliqué sur
// « Voir l'analyse » ou « Passer ». L'analyse se prépare déjà derrière : aucune attente de plus.
// Une fois débloquée, la lecture n'est plus modifiable : c'est ce qui garantit qu'elle a été donnée
// AVANT de lire l'analyse.
//
// Règles : facultatif et jamais bloquant ; le ressenti n'est jamais envoyé au modèle qui écrit
// l'analyse ; aucun texte libre n'existe (une liste de mots, ordre aléatoire par personne, plus
// « aucun ne convient ») ; tout le DOM est construit avec textContent.
(function (global) {
  'use strict';

  // Langue de la page : les CODES envoyés au serveur ne changent jamais, seuls les libellés sont traduits.
  var EN = ((document.documentElement.getAttribute('lang') || '') + (global.ORADIA_LANG || '')).toLowerCase().indexOf('en') !== -1;
  var T = EN ? {
    mots: { elan: 'Drive', doute: 'Doubt', apaisement: 'Calm', tension: 'Tension', curiosite: 'Curiosity', lourdeur: 'Heaviness', joie: 'Joy', peur: 'Fear', clarte: 'Clarity', attente: 'Waiting', tristesse: 'Sadness', colere: 'Anger' },
    esp: { rassurant: 'Be reassured', stimulant: 'Be stimulated', bousculant: 'Be challenged', aucun: 'Nothing in particular' },
    titre: 'Before the analysis: your own reading', sous: 'Look at your cards above. What do they say to you? Optional, a few seconds. The analysis is already being prepared.',
    mots3: 'What your cards inspire in you (3 words at most)', max3: '3 words at most: remove one to choose another.', espoir: 'What you were hoping to hear',
    aucunMot: 'None of these fits',
    voir: 'See the analysis', passer: 'Skip', prep: 'The analysis is being prepared…', ecrit: 'The analysis is being written…', prete: 'The analysis is ready.',
    info: 'By answering, you contribute anonymously to the synchronicity study: only the words you choose are saved, never your email. Once the analysis is shown, your reading can no longer be changed.',
    votreLecture: 'Your reading: ', compTitre: 'Your reading and the analysis', tonalites: 'Tones of the analysis: ', espere: 'You were hoping to: ',
    commun: 'In common: ', rien: 'Nothing in common this time: there is no right answer.',
    plusLum: 'Your reading is brighter than the analysis. What would you like to see in this draw, and what might you be avoiding looking at?',
    plusSom: 'Your reading is darker than the analysis. What in you sees more difficulty?', memeTon: 'Your reading and the analysis share the same tone.',
    aligne: 'Is this reading aligned with what you feel?', oui: 'It fits', partie: 'Partly', non: 'Something else', merci: 'Thank you, noted.',
    altTitre: 'Other possible readings', altTexte: 'The reading above is only one way of reading this draw. Here are two other angles, offered as food for thought and not as a verdict: none of them is "the right one".',
    altLabel: 'Reading ', laquelle: 'Which one speaks to you most?', ceDessus: 'The one above'
  } : {
    mots: { elan: 'Élan', doute: 'Doute', apaisement: 'Apaisement', tension: 'Tension', curiosite: 'Curiosité', lourdeur: 'Lourdeur', joie: 'Joie', peur: 'Peur', clarte: 'Clarté', attente: 'Attente', tristesse: 'Tristesse', colere: 'Colère' },
    esp: { rassurant: 'Être rassuré', stimulant: 'Être stimulé', bousculant: 'Être bousculé', aucun: 'Rien de précis' },
    titre: 'Avant l\'analyse : votre propre lecture', sous: 'Regardez vos cartes ci-dessus. Que vous disent-elles ? Facultatif, quelques secondes. L\'analyse se prépare déjà.',
    mots3: 'Ce que vos cartes vous inspirent (3 mots au maximum)', max3: '3 mots au maximum : retirez-en un pour en choisir un autre.', espoir: 'Ce que vous espériez entendre',
    aucunMot: 'Aucun ne convient',
    voir: 'Voir l\'analyse', passer: 'Passer', prep: 'L\'analyse se prépare…', ecrit: 'L\'analyse est en cours d\'écriture…', prete: 'L\'analyse est prête.',
    info: 'En répondant, vous contribuez de façon anonyme à l\'étude sur les synchronicités : seuls les mots choisis sont enregistrés, jamais votre e-mail. Une fois l\'analyse affichée, votre lecture ne peut plus être modifiée.',
    votreLecture: 'Votre lecture : ', compTitre: 'Votre lecture et l\'analyse', tonalites: 'Tonalités de l\'analyse : ', espere: 'Vous espériez : ',
    commun: 'En commun : ', rien: 'Rien en commun cette fois : il n\'y a pas de bonne réponse.',
    plusLum: 'Votre lecture est plus lumineuse que celle de l\'analyse. Qu\'avez-vous envie de voir dans ce tirage, et qu\'évitez-vous peut-être de regarder ?',
    plusSom: 'Votre lecture est plus sombre que celle de l\'analyse. Qu\'est-ce qui, en vous, voit plus de difficulté ?', memeTon: 'Votre lecture et l\'analyse vont dans la même tonalité.',
    aligne: 'Cette lecture est-elle alignée avec ce que vous ressentez ?', oui: 'Ça colle', partie: 'En partie', non: 'Autre chose', merci: 'Merci, c\'est noté.',
    altTitre: 'Autres lectures possibles', altTexte: 'La lecture ci-dessus n\'est qu\'une façon de lire ce tirage. Voici deux autres angles, proposés comme pistes de réflexion et non comme un verdict : aucun n\'est « le bon ».',
    altLabel: 'Lecture ', laquelle: 'Laquelle vous parle le plus ?', ceDessus: 'Celle du dessus'
  };
  var CODES = ['elan', 'doute', 'apaisement', 'tension', 'curiosite', 'lourdeur', 'joie', 'peur', 'clarte', 'attente', 'tristesse', 'colere'];
  var EMOJI = { elan: '🔥', doute: '🌫️', apaisement: '🌿', tension: '⚡', curiosite: '🔍', lourdeur: '🪨', joie: '☀️', peur: '🌑', clarte: '💎', attente: '⏳', tristesse: '🌧️', colere: '🌋' };
  var LIBELLE = T.mots;
  var VALENCE = { elan: 1, apaisement: 1, joie: 1, clarte: 1, curiosite: 1, doute: -1, tension: -1, lourdeur: -1, peur: -1, tristesse: -1, colere: -1, attente: 0 };
  var ESPOIRS = ['rassurant', 'stimulant', 'bousculant', 'aucun'].map(function (k) { return [k, T.esp[k]]; });
  var SEUIL = 0.25;
  var STORE_KEY = 'oradia_ressenti_state';
  var OR = '#d4af37', OR_CLAIR = '#f0c75e', FOND = 'rgba(5,20,40,0.55)';

  var etat = null;        // { key, drawId, ordre, tags, aucun, espoir, released, declare, choisie }
  var analyse = null;     // { tags, lectures }
  var file = Promise.resolve();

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
  function lib(liste) { return liste.map(function (t) { return LIBELLE[t]; }).join(', '); }
  function valence(tags) {
    var t = (tags || []).filter(function (x) { return VALENCE[x] !== undefined; });
    return t.length ? t.reduce(function (s, x) { return s + VALENCE[x]; }, 0) / t.length : null;
  }
  // Ordre aléatoire propre à chaque personne (supprime le biais de position des premiers mots).
  function melanger(liste) {
    var a = liste.slice();
    for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }

  function extraireLectures(texte) {
    var s = String(texte || '');
    var m = /(?:^|\n)##\s*(?:Autres lectures possibles|Other possible readings)[^\n]*\n([\s\S]*?)(?=\n##\s|$)/i.exec(s);
    if (!m) return [];
    var out = [];
    var re = /(?:^|\n)\s*(?:\*\*)?(?:Lecture|Reading)\s+([BC])\s*(?:\*\*)?\s*:\s*([\s\S]*?)(?=\n\s*(?:\*\*)?(?:Lecture|Reading)\s+[BC]\b|$)/gi;
    var x;
    while ((x = re.exec(m[1]))) { var t = x[2].trim(); if (t) out.push({ cle: x[1].toUpperCase(), texte: t }); }
    return out;
  }

  function charger() {
    var cartes = '';
    try { cartes = sessionStorage.getItem('tore_cards') || ''; } catch (_) {}
    try {
      var brut = JSON.parse(sessionStorage.getItem(STORE_KEY) || 'null');
      if (brut && brut.key === cartes && brut.ordre) return brut;
    } catch (_) {}
    return { key: cartes, drawId: 'd_' + aleatoire(), ordre: melanger(CODES), tags: [], aucun: false, espoir: null, released: false, declare: null, choisie: null };
  }
  function sauver() { try { sessionStorage.setItem(STORE_KEY, JSON.stringify(etat)); } catch (_) {} }
  function lireSession(k, defaut) { try { return sessionStorage.getItem(k) || defaut; } catch (_) { return defaut; } }

  // Envois sérialisés : le serveur fusionne chaque envoi avec la ligne existante.
  function envoyer(champs) {
    var corps = Object.assign({
      drawId: etat.drawId,
      sessionId: lireSession('oradia_session_id', null),
      qrngSource: lireSession('tore_qrng_source', 'unknown'),
      lang: EN ? 'en' : 'fr'
    }, champs);
    file = file.then(function () {
      return fetch('/api/fenetre/ressenti', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(corps), keepalive: true
      }).catch(function () { /* silencieux : ne bloque jamais l'expérience */ });
    });
  }

  function puce(texte, actif, onClick, extra) {
    var b = el('button', Object.assign({ type: 'button', 'aria-pressed': actif ? 'true' : 'false',
      style: 'cursor:pointer;border-radius:999px;padding:7px 13px;font-size:13.5px;font-family:Georgia,serif;border:1px solid ' + (actif ? OR : 'rgba(212,175,55,0.35)') + ';background:' + (actif ? 'rgba(212,175,55,0.22)' : 'transparent') + ';color:' + (actif ? OR_CLAIR : '#e9e7df') + ';',
      text: texte }, extra || {}));
    b.addEventListener('click', onClick);
    return b;
  }
  function marquer(b, actif) {
    b.setAttribute('aria-pressed', actif ? 'true' : 'false');
    b.style.background = actif ? 'rgba(212,175,55,0.22)' : 'transparent';
    b.style.borderColor = actif ? OR : 'rgba(212,175,55,0.35)';
    b.style.color = actif ? OR_CLAIR : '#e9e7df';
  }

  // ── Étape 1 : votre lecture, avant l'analyse ─────────────────────────────
  function injecterStyle() {
    if (document.getElementById('rs-style')) return;
    var st = document.createElement('style');
    st.id = 'rs-style';
    // Tout ce qui suit l'étape est masqué tant que la personne n'a pas répondu ou passé.
    st.textContent = 'body.rs-gate #ressenti-mount ~ * { display: none !important; }';
    document.head.appendChild(st);
  }

  function rafraichirMots() {
    Array.prototype.forEach.call(document.querySelectorAll('#ressenti-mount [data-code]'), function (b) {
      marquer(b, etat.tags.indexOf(b.getAttribute('data-code')) !== -1);
    });
    var a = document.querySelector('#ressenti-mount [data-aucun]');
    if (a) marquer(a, etat.aucun);
  }

  function monter() {
    var racine = document.getElementById('ressenti-mount');
    if (!racine || racine.dataset.pret) return;
    racine.dataset.pret = '1';
    if (etat.released) return;
    injecterStyle();
    document.body.classList.add('rs-gate');
    racine.style.cssText = 'max-width:680px;margin:0 auto 40px;';

    var carte = el('div', { style: 'padding:22px 20px 18px;background:' + FOND + ';border:1px solid rgba(212,175,55,0.3);border-radius:18px;text-align:center;' });
    carte.appendChild(el('p', { id: 'rs-titre', tabindex: '-1', style: 'color:' + OR_CLAIR + ';font-family:\'Cormorant Garamond\',Georgia,serif;font-size:21px;font-weight:600;margin:0 0 4px;outline:none;',
      text: T.titre }));
    carte.appendChild(el('p', { style: 'color:rgba(212,175,55,0.65);font-family:\'Cormorant Garamond\',Georgia,serif;font-size:14.5px;margin:0 0 16px;',
      text: T.sous }));

    carte.appendChild(el('p', { style: 'color:#e9e7df;font-size:14px;margin:0 0 8px;', text: T.mots3 }));
    var groupe = el('div', { role: 'group', 'aria-label': T.mots3, style: 'display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-bottom:6px;' });
    etat.ordre.forEach(function (code) {
      groupe.appendChild(puce(EMOJI[code] + ' ' + T.mots[code], etat.tags.indexOf(code) !== -1, function () { basculerMot(code); }, { 'data-code': code }));
    });
    groupe.appendChild(puce(T.aucunMot, etat.aucun, basculerAucun, { 'data-aucun': '1' })); // toujours en dernier, hors du hasard
    carte.appendChild(groupe);
    carte.appendChild(el('p', { id: 'rs-retour', 'aria-live': 'polite', style: 'min-height:1.1em;color:' + OR + ';font-size:12.5px;margin:0 0 10px;' }));

    carte.appendChild(el('p', { style: 'color:#e9e7df;font-size:14px;margin:6px 0 8px;', text: T.espoir }));
    var gEsp = el('div', { role: 'group', 'aria-label': T.espoir, style: 'display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-bottom:6px;' });
    ESPOIRS.forEach(function (e) {
      gEsp.appendChild(puce(e[1], etat.espoir === e[0], function () {
        etat.espoir = etat.espoir === e[0] ? null : e[0]; sauver();
        Array.prototype.forEach.call(gEsp.children, function (c) { marquer(c, c.getAttribute('data-esp') === etat.espoir); });
      }, { 'data-esp': e[0] }));
    });
    carte.appendChild(gEsp);

    var actions = el('div', { style: 'display:flex;gap:12px;justify-content:center;align-items:center;flex-wrap:wrap;margin-top:16px;' });
    actions.appendChild(el('button', { type: 'button', id: 'rs-voir',
      style: 'cursor:pointer;background:linear-gradient(135deg,#d4af37,#f0c75e);color:#051428;border:none;border-radius:50px;padding:11px 30px;font-family:Georgia,serif;font-size:14px;font-weight:700;',
      text: T.voir, onclick: function () { liberer(true); } }));
    actions.appendChild(el('button', { type: 'button', id: 'rs-passer',
      style: 'cursor:pointer;background:none;border:none;color:rgba(212,175,55,0.65);text-decoration:underline;font-family:Georgia,serif;font-size:13px;',
      text: T.passer, onclick: function () { liberer(false); } }));
    carte.appendChild(actions);
    carte.appendChild(el('p', { id: 'rs-etat', 'aria-live': 'polite', style: 'color:rgba(200,192,168,0.55);font-size:12px;margin:10px 0 0;', text: T.prep }));
    carte.appendChild(el('p', { style: 'color:rgba(200,192,168,0.45);font-size:11.5px;font-style:italic;margin:8px 0 0;', text: T.info }));
    racine.appendChild(carte);
  }

  function basculerMot(code) {
    var retour = document.getElementById('rs-retour');
    var i = etat.tags.indexOf(code);
    if (i !== -1) etat.tags.splice(i, 1);
    else if (etat.tags.length >= 3) { if (retour) retour.textContent = T.max3; return; }
    else { etat.tags.push(code); etat.aucun = false; }
    if (retour) retour.textContent = '';
    sauver();
    rafraichirMots();
  }

  // « Aucun ne convient » : exclusif des mots ; compté à part côté serveur.
  function basculerAucun() {
    etat.aucun = !etat.aucun;
    if (etat.aucun) etat.tags = [];
    var retour = document.getElementById('rs-retour');
    if (retour) retour.textContent = '';
    sauver();
    rafraichirMots();
  }

  // Débloque l'analyse. repondre = true : la lecture est envoyée ; false : rien n'est enregistré.
  function liberer(repondre) {
    if (etat.released) return;
    etat.released = true;
    if (!repondre) { etat.tags = []; etat.aucun = false; etat.espoir = null; }
    sauver();
    if (repondre && (etat.tags.length || etat.aucun || etat.espoir)) {
      envoyer({
        ressentiTags: etat.tags, ressentiAucun: etat.aucun ? true : undefined, avantLecture: true, espoir: etat.espoir || undefined,
        analyseTags: analyse && analyse.tags.length && etat.tags.length ? analyse.tags : undefined,
        // Demande d'une analyse témoin (jamais montrée) : l'intention sert à la générer, elle n'est pas conservée.
        temoin: etat.tags.length ? true : undefined,
        intention: etat.tags.length ? lireSession('tore_intention', '') : undefined,
        gender: etat.tags.length ? lireSession('tore_gender', 'neutre') : undefined
      });
    }
    document.body.classList.remove('rs-gate');
    var racine = document.getElementById('ressenti-mount');
    if (racine) {
      var carte = racine.firstChild;
      if (carte && etat.tags.length) { // la lecture reste visible, figée, au-dessus de l'analyse
        while (carte.firstChild) carte.removeChild(carte.firstChild);
        carte.appendChild(el('p', { style: 'color:' + OR_CLAIR + ';font-size:14px;margin:0;', text: T.votreLecture + lib(etat.tags) }));
        racine.style.marginBottom = '24px';
      } else { while (racine.firstChild) racine.removeChild(racine.firstChild); racine.style.margin = '0'; }
    }
    var cible = document.getElementById('analysisContent');
    if (cible && cible.scrollIntoView) {
      var calme = global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches;
      cible.scrollIntoView({ behavior: calme ? 'auto' : 'smooth', block: 'start' });
    }
    afficherComparaison();
    afficherAlternatives();
  }

  // ── Étape 2 : comparaison avec l'analyse, après lecture ──────────────────
  function afficherComparaison() {
    if (!etat.released || !analyse || !analyse.tags.length || !etat.tags.length) return;
    var ancre = document.getElementById('alt-readings-mount');
    if (!ancre) return;
    var zone = document.getElementById('ressenti-compare');
    if (!zone) {
      zone = el('div', { id: 'ressenti-compare', style: 'max-width:760px;margin:20px auto 0;' });
      ancre.parentNode.insertBefore(zone, ancre);
    }
    while (zone.firstChild) zone.removeChild(zone.firstChild);

    var communs = etat.tags.filter(function (t) { return analyse.tags.indexOf(t) !== -1; });
    var d = valence(etat.tags) - valence(analyse.tags);
    var carte = el('div', { style: 'padding:20px;background:' + FOND + ';border:1px solid rgba(212,175,55,0.25);border-radius:18px;text-align:center;' });
    carte.appendChild(el('p', { style: 'font-family:\'Cinzel\',serif;font-size:0.7rem;font-weight:700;color:' + OR + ';text-transform:uppercase;letter-spacing:0.07em;margin:0 0 10px;', text: T.compTitre }));
    carte.appendChild(el('p', { style: 'color:#e9e7df;font-size:14px;margin:0 0 4px;', text: T.votreLecture + lib(etat.tags) }));
    carte.appendChild(el('p', { style: 'color:#e9e7df;font-size:14px;margin:0 0 4px;', text: T.tonalites + lib(analyse.tags) }));
    if (etat.espoir) {
      var libEsp = ESPOIRS.filter(function (e) { return e[0] === etat.espoir; })[0][1].toLowerCase();
      carte.appendChild(el('p', { style: 'color:rgba(200,192,168,0.8);font-size:13px;margin:0 0 4px;', text: T.espere + libEsp }));
    }
    carte.appendChild(el('p', { style: 'color:' + OR + ';font-size:13.5px;font-style:italic;margin:10px 0 4px;',
      text: communs.length ? T.commun + lib(communs) + '.' : T.rien }));
    carte.appendChild(el('p', { style: 'color:rgba(245,231,161,0.8);font-size:13.5px;margin:0 0 14px;',
      text: d > SEUIL ? T.plusLum : d < -SEUIL ? T.plusSom : T.memeTon }));
    carte.appendChild(el('p', { style: 'color:' + OR_CLAIR + ';font-size:14px;margin:0 0 8px;', text: T.aligne }));
    var rang = el('div', { style: 'display:flex;gap:8px;justify-content:center;flex-wrap:wrap;' });
    [['oui', T.oui], ['en_partie', T.partie], ['non', T.non]].forEach(function (o) {
      rang.appendChild(puce(o[1], etat.declare === o[0], function () {
        etat.declare = o[0]; sauver(); envoyer({ alignementDeclare: o[0] }); afficherComparaison();
      }));
    });
    carte.appendChild(rang);
    if (etat.declare) carte.appendChild(el('p', { style: 'color:rgba(212,175,55,0.6);font-size:12px;margin:10px 0 0;', text: T.merci }));
    zone.appendChild(carte);
  }

  // ── Autres lectures possibles ────────────────────────────────────────────
  function afficherAlternatives() {
    var racine = document.getElementById('alt-readings-mount');
    if (!etat.released || !racine || racine.dataset.pret || !analyse || !analyse.lectures.length) return;
    racine.dataset.pret = '1';
    racine.style.cssText = 'max-width:760px;margin:20px auto 0;';
    var carte = el('div', { style: 'padding:20px;background:' + FOND + ';border:1px solid rgba(212,175,55,0.2);border-radius:18px;' });
    carte.appendChild(el('p', { style: 'font-family:\'Cinzel\',serif;font-size:0.7rem;font-weight:700;color:' + OR + ';text-transform:uppercase;letter-spacing:0.07em;margin:0 0 8px;', text: T.altTitre }));
    // Texte fixe de l'interface, pas du modèle : la transparence ne dépend pas de l'IA.
    carte.appendChild(el('p', { style: 'color:rgba(200,192,168,0.75);font-size:13px;font-style:italic;margin:0 0 14px;', text: T.altTexte }));
    analyse.lectures.forEach(function (l) {
      carte.appendChild(el('p', { style: 'color:#e9e7df;font-size:14px;line-height:1.6;margin:0 0 10px;' }, [
        el('strong', { style: 'color:' + OR_CLAIR + ';', text: T.altLabel + l.cle + ' : ' }),
        document.createTextNode(l.texte)
      ]));
    });
    carte.appendChild(el('p', { style: 'color:' + OR_CLAIR + ';font-size:14px;margin:14px 0 8px;text-align:center;', text: T.laquelle }));
    var rang = el('div', { id: 'alt-choix', style: 'display:flex;gap:8px;justify-content:center;flex-wrap:wrap;' });
    [['A', T.ceDessus]].concat(analyse.lectures.map(function (l) { return [l.cle, T.altLabel + l.cle]; })).forEach(function (o) {
      rang.appendChild(puce(o[1], etat.choisie === o[0], function () {
        etat.choisie = o[0]; sauver(); envoyer({ lectureChoisie: o[0], altShown: true });
        Array.prototype.forEach.call(rang.children, function (c) { marquer(c, c.getAttribute('data-lecture') === o[0]); });
      }, { 'data-lecture': o[0] }));
    });
    carte.appendChild(rang);
    racine.appendChild(carte);
  }

  // ── API publique, appelée depuis tore-analysis.html ──────────────────────
  function init() {
    if (etat) return;
    try { etat = charger(); sauver(); monter(); }
    catch (_) { document.body.classList.remove('rs-gate'); } // en cas de souci, l'analyse reste toujours accessible
  }

  function onFirstText() {
    var s = document.getElementById('rs-etat');
    if (s) s.textContent = T.ecrit;
  }

  // data : réponse de /api/analyse-tirage ({ analysis, tonalites }).
  function onAnalysis(data) {
    try {
      init();
      var tags = Array.isArray(data && data.tonalites) ? data.tonalites : [];
      analyse = { tags: tags, lectures: extraireLectures(data && data.analysis) };
      var s = document.getElementById('rs-etat');
      if (s) s.textContent = T.prete;
      if (etat.released && tags.length && etat.tags.length) envoyer({ analyseTags: tags });
      afficherComparaison();
      afficherAlternatives();
    } catch (_) { /* jamais bloquant */ }
  }

  global.OradiaRessenti = { init: init, onFirstText: onFirstText, onAnalysis: onAnalysis, _extraireLectures: extraireLectures };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.OradiaRessenti;
})(typeof window !== 'undefined' ? window : globalThis);
