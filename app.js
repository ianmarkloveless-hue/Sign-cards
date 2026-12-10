/* Sign Cards — BSL flashcards.
   Plain JavaScript, no build step. Data comes from ./data/ (built by tools/crawl.py).
   Videos are streamed from signbsl.com and are not copied or stored. */

(function () {
  'use strict';

  var MEDIA = 'https://media.signbsl.com/videos/bsl/';
  /* Shown in Settings, so it is possible to tell from the phone which build is
     running. Bump it when releasing, and tag the commit to match. The cache
     name in sw.js is a separate thing: that only tells the phone to refetch. */
  var APP_VERSION = '1.22.4';

  var FAV_KEY = 'signcards.favourites.v1';
  var SET_KEY = 'signcards.settings.v1';
  /* One step back from anything on the settings screen that can take progress
     away. Separate from the deck itself so a failed write cannot touch it. */
  var UNDO_KEY = 'signcards.undo.v1';
  /* Eight rather than five, so that a word answered correctly many times in a
     row separates from one that has only just reached the top. Existing cards
     keep their box number and climb from there: a card that scraped into the
     old top box has not earned the new one. */
  var MAX_BOX = 8;
  /* A card is still being learnt until it has been answered correctly this
     many times, and is favoured by BOOST until then. Correct answers rather
     than sightings, so a word you keep getting wrong stays in the learning
     phase instead of ageing out of it. */
  var GRADUATE = 2;
  var BOOST = 3;
  /* How many never-seen cards a practice session opens with, so a batch added
     after a lesson is gone through while the signs are still fresh. A cap, not
     a quota: once nothing is unseen, practice carries on as normal. It only
     matters after a large import, since a session rarely runs this long. */
  var INTAKE = 50;
  /* The top box rests before it is due again. Everywhere below it, how overdue
     a card is runs out over ten days; the top box comes round in months, so on
     that scale the term was flat and a card last seen in the spring counted no
     more than one seen last week. These put it on its own clock. */
  var REST = 60;             // days a top-box card rests
  var DAMP = 30;             // how far its weight is cut while resting

  var baseWords = null;      // the dictionary's own [[word, slug], ...]
  var baseSlugs = null;      // its slugs, for telling a new word from a known one
  var words = null;          // baseWords, then whatever the class has added
  var shards = {};           // letter -> {slug: entry}
  var favs = load(FAV_KEY, {});
  var settings = load(SET_KEY, { mode: 'productive', starterLoaded: false, lessonDay: 1, offline: false });

  var current = null;        // card being practised
  var lastId = null;
  var revealed = false;
  var intakeLeft = 0;        // never-seen cards still owed at the start of this session

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  /* ---------------- storage ---------------- */

  function load(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch (e) { toast('Could not save — phone storage is full.'); }
  }

  var saveFavs = function () { save(FAV_KEY, favs); refreshDeckMarks(); };
  var saveSettings = function () { save(SET_KEY, settings); };

  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.hidden = true; }, 2600);
  }

  /* ---------------- dictionary ---------------- */

  function letterOf(slug) {
    var c = (slug || '').charAt(0).toLowerCase();
    return c >= 'a' && c <= 'z' ? c : '0';
  }

  function videoUrl(u) {
    /* Already a whole address: signbsl's own absolute ones, and a blob: URL
       for a clip that has just been recorded and is not anywhere yet. Only a
       bare path belongs to the media host. */
    if (u.slice(0, 4) === 'http' || u.slice(0, 5) === 'blob:') return u;
    return MEDIA + u;
  }

  function loadWords() {
    if (words) return Promise.resolve(words);
    return fetch('./data/words.json')
      .then(function (r) { if (!r.ok) throw new Error('missing'); return r.json(); })
      .then(function (d) { baseWords = d.words || []; rebuildWords(); return words; });
  }

  /* Whatever the class has published, asked for defensively. If collab.js is
     absent, broken, or mid-sync, this is an empty list and everything below
     behaves as it did before any of it existed. */
  function classPairs() {
    try {
      var p = window.SignCards && window.SignCards.provider;
      var list = p && p.words && p.words();
      return (list && list.length) ? list : [];
    } catch (e) { return []; }
  }

  /* Class words go on the END. categories.json holds indices into this list,
     so the 19,179 dictionary positions have to keep the numbers they were
     given when the categories were built. */
  function rebuildWords() {
    if (!baseWords) return;
    /* Whether a word is new is decided HERE, against the dictionary, not taken
       on trust from the index. A publisher's phone can be wrong about it, and
       the cost of believing it is the same word listed twice. */
    if (!baseSlugs) {
      baseSlugs = Object.create(null);     // "constructor" is a real headword
      /* slug -> position, not slug -> true. A clip recorded on a word the
         dictionary already has is tagged at the position that word already
         occupies, so the position is the thing worth keeping. Position 0 is
         real and falsy, so every lookup goes through hasOwnProperty. */
      for (var j = 0; j < baseWords.length; j++) baseSlugs[baseWords[j][1]] = j;
    }
    var pairs = classPairs();
    var extra = pairs.filter(function (pair) {
      return !Object.prototype.hasOwnProperty.call(baseSlugs, pair[1]);
    });
    words = extra.length ? baseWords.concat(extra) : baseWords;
    slugCats = null;                       // the slug map is built from indices
    classCategory(pairs, extra.length);
  }

  /* One synthetic category covering everything the class has added, so it can
     be practised as a group as well as by topic. Rebuilt rather than appended
     to, so repeated syncs cannot leave duplicates behind.

     It covers every word the class has published a clip for, not only the
     words the dictionary did not already have. A clip recorded on "apple"
     leaves apple in Food and adds it here too - an additional tag, which is
     what was asked for. Tagging only the brand new words meant eight clips
     showed up as one, because seven of them were on words that already
     existed and so had no new position to point at. */
  function classCategory(pairs, n) {
    if (!cats) return;
    cats.groups = (cats.groups || []).filter(function (g) { return g.id !== 'class'; });
    cats.categories = (cats.categories || []).filter(function (c) { return c.id !== 'c-user'; });
    if (!pairs.length) return;

    var seen = Object.create(null), idx = [], i, at;
    /* Words the dictionary already had, at the position they already occupy. */
    for (i = 0; i < pairs.length; i++) {
      at = Object.prototype.hasOwnProperty.call(baseSlugs, pairs[i][1])
        ? baseSlugs[pairs[i][1]] : -1;
      if (at < 0 || Object.prototype.hasOwnProperty.call(seen, at)) continue;
      seen[at] = true;
      idx.push(at);
    }
    /* And the genuinely new ones, appended on the end by rebuildWords. */
    for (i = 0; i < n; i++) {
      at = baseWords.length + i;
      if (Object.prototype.hasOwnProperty.call(seen, at)) continue;
      seen[at] = true;
      idx.push(at);
    }
    if (!idx.length) return;

    /* Ascending, because Explore browses a category by walking idx in order
       and the dictionary is already in A-Z order by position. Publish order
       would have made this the one category that browses at random. */
    idx.sort(function (a, b) { return a - b; });

    cats.groups.unshift({ id: 'class', name: 'The class' });
    cats.categories.push({ id: 'c-user', name: 'User content', group: 'class', idx: idx });
  }

  function loadShard(letter) {
    if (shards[letter]) return Promise.resolve(shards[letter]);
    return fetch('./data/index/' + letter + '.json')
      .then(function (r) { if (!r.ok) throw new Error('missing'); return r.json(); })
      .then(function (d) { shards[letter] = d; return d; });
  }

  function getEntry(slug) {
    return loadShard(letterOf(slug)).then(function (s) {
      /* hasOwnProperty, not s[slug]: "constructor" is a real headword and would
         otherwise match the one inherited from Object.prototype. */
      var base = Object.prototype.hasOwnProperty.call(s, slug) ? s[slug] : null;
      return mergeClass(slug, base);
    }).catch(function () {
      /* A word the class added has no shard to come from. */
      var only = classEntry(slug);
      if (only) return only;
      throw new Error('missing');
    });
  }

  function classEntry(slug) {
    try {
      var p = window.SignCards && window.SignCards.provider;
      return (p && p.entry && p.entry(slug)) || null;
    } catch (e) { return null; }
  }

  /* The class's clips go above signbsl's on the word page: they are the ones
     someone in the room chose to record. */
  function mergeClass(slug, base) {
    var extra = classEntry(slug);
    if (!extra) return base;
    if (!base) return extra;
    var senses = (base.senses || []).slice();
    var mine = (extra.senses && extra.senses[0]) || null;
    if (!mine || !mine.videos || !mine.videos.length) return base;
    if (!senses.length) return { word: base.word, senses: [mine] };
    var first = senses[0];
    senses[0] = {
      def: first.def,
      videos: mine.videos.concat(first.videos || [])
    };
    return { word: base.word, senses: senses };
  }

  /* ---------------- deck marks ---------------- */

  /* A star beside a word means at least one of its clips is already in the
     deck, so search and explore show at a glance what has been collected. */

  function deckSlugs() {
    /* No prototype: "constructor" is a real headword. */
    var set = Object.create(null);
    Object.keys(favs).forEach(function (k) {
      if (favs[k] && favs[k].slug) set[favs[k].slug] = true;
    });
    return set;
  }

  function deckMark() {
    var s = document.createElement('span');
    s.className = 'indeck';
    s.innerHTML = '<span aria-hidden="true">&#9733;</span>' +
                  '<span class="sr-only"> in your deck</span>';
    return s;
  }

  /* Anything carrying data-slug gets its star kept in step with the deck.
     Called from saveFavs, so every route that changes the deck is covered. */
  function refreshDeckMarks() {
    var inDeck = deckSlugs();
    $$('[data-slug]').forEach(function (el) {
      var mark = el.querySelector('.indeck');
      if (inDeck[el.getAttribute('data-slug')]) {
        if (!mark) el.appendChild(deckMark());
      } else if (mark) {
        el.removeChild(mark);
      }
    });
  }

  /* ---------------- search ---------------- */

  var searchTimer = null;

  $('#q').addEventListener('input', function () {
    clearTimeout(searchTimer);
    var q = this.value;
    $('#q-clear').hidden = !q;
    searchTimer = setTimeout(function () { runSearch(q); }, 140);
  });

  $('#q-clear').addEventListener('click', function () {
    var q = $('#q');
    q.value = '';
    this.hidden = true;
    q.focus();
    runSearch('');
  });

  function runSearch(raw) {
    var q = raw.trim().toLowerCase();
    var box = $('#search-results');
    $('#word-view').hidden = true;
    box.hidden = false;

    if (q.length < 1) { box.innerHTML = emptySearch(); return; }

    /* Searching is leaving the empty screen, so a plan offered there is stale
       by the time you come back to it. */
    bulkPlan = null;

    /* The same query written as a slug, so that what is typed can be matched
       against how a word is filed as well as how it is spelt. 737 of the 19,179
       words are filed under something other than their spelling, and none of
       them could be found by typing that: "nonverbal" is filed at non-verbal,
       "acorn" at acorns, "Adam" at a-d-a-m. Searching the slug as well costs
       two string comparisons a word and reaches all of them. */
    var qs = q.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

    /* The scan runs to the end of the dictionary, and it is the collecting
       rather than the looking that stops early.

       It used to stop after 400 matches of any kind, which sounds generous
       until the query is a short common string. The dictionary is in A-Z
       order, and "in" sits inside abominable, absorbing, abstain and hundreds
       more before the letter i: the cap was reached at word 3,056, and the
       headword "in" is at 8,771. It was never looked at. The same went for
       "on", "it" and "to" - ordinary words, invisible. "a" worked only
       because words beginning with a come first.

       Prefix matches are shown ahead of substring ones, so only the first
       SHOW substring matches can ever appear and collecting more is waste.
       Prefix matches are worth gathering well past that, because they are
       sorted by length afterwards and the shortest is almost always the word
       that was meant. Reading all 19,179 costs about a millisecond, against
       an input that is already debounced. */
    var SHOW = 60;          // how many results are ever displayed
    var KEEP = 400;         // prefix matches gathered before sorting by length

    loadWords().then(function (list) {
      var starts = [], contains = [];
      for (var i = 0; i < list.length; i++) {
        if (starts.length >= KEEP && contains.length >= SHOW) break;
        var w = list[i][0].toLowerCase();
        var sl = list[i][1];
        /* else-if throughout, so a word matching both ways is still listed once. */
        if (w === q || w.indexOf(q) === 0) { if (starts.length < KEEP) starts.push(list[i]); }
        else if (qs && (sl === qs || sl.indexOf(qs) === 0)) { if (starts.length < KEEP) starts.push(list[i]); }
        else if (w.indexOf(q) > -1) { if (contains.length < SHOW) contains.push(list[i]); }
        else if (qs && sl.indexOf(qs) > -1) { if (contains.length < SHOW) contains.push(list[i]); }
      }
      starts.sort(function (a, b) { return a[0].length - b[0].length; });
      var hits = starts.concat(contains).slice(0, SHOW);

      if (!hits.length) {
        box.innerHTML = '<p class="hint">No match for &ldquo;' + esc(raw.trim()) + '&rdquo;. ' +
          'Try a shorter word, or look it up on <a href="https://www.signbsl.com/" target="_blank" rel="noopener">signbsl.com</a>.</p>';
        /* The class features get to offer adding it. Logged, not swallowed. */
        try {
          var none = window.SignCards && window.SignCards.onNoMatch;
          if (none) none(box, raw.trim());
        } catch (e) { console.error('class hook:', e); }
        return;
      }

      box.innerHTML = '';
      var inDeck = deckSlugs();
      hits.forEach(function (h) {
        var b = document.createElement('button');
        b.className = 'result';
        b.type = 'button';
        b.setAttribute('data-slug', h[1]);
        b.innerHTML = '<b>' + esc(h[0]) + '</b>';
        if (inDeck[h[1]]) b.appendChild(deckMark());
        b.addEventListener('click', function () { openWord(h[1], h[0]); });
        box.appendChild(b);
      });

      /* A list with something in it can still be missing the word you wanted -
         "determined" is not a headword, but it sits inside "determination" and
         "undetermined", so the list is never empty and the no-match offer above
         never fires. Quietly, at the end, because here something was found. */
      try {
        var more = window.SignCards && window.SignCards.onResultsEnd;
        if (more) more(box, raw.trim());
      } catch (e) { console.error('class hook:', e); }
    }).catch(function () { box.innerHTML = noIndexMessage(); });
  }

  /* The empty search screen. It used to be one line of hint above half a
     screen of nothing, which is where the paste box now goes: the moment to
     put a week's list in is before you have started looking anything up, and
     the moment you type it is out of the way again.

     Rebuilt rather than kept, because runSearch replaces this whole box on
     every keystroke. What has been typed into it is held in pasteText so that
     clearing the search field does not throw a pasted list away. */
  function emptySearch() {
    if (bulkPlan) return pasteBlock() + planBlock(bulkPlan);
    return '<p class="hint">Type a word to see how it is signed. Tap the star under any video to ' +
      'put it in your deck.</p>' + pasteBlock();
  }

  function pasteBlock() {
    return '<div class="paste">'
      + '<h2>Or add a whole list</h2>'
      + '<p class="muted">Paste a week&rsquo;s vocabulary from a handout or a slide. Commas, new '
      + 'lines, bullets and dashes all work, so it can go in as it comes.</p>'
      + '<label class="field"><span class="sr-only">Words</span>'
      + '<textarea id="bulk-text" rows="4" spellcheck="false" '
      + 'placeholder="police officer, detective, witness, crime scene&hellip;">'
      + esc(pasteText) + '</textarea></label>'
      + '<button id="btn-bulk" class="btn" type="button">See what this would add</button>'
      + '</div>';
  }

  /* The decision sits above the three lists, not below them. The lists run to
     several lines on a real week and would otherwise push the only button that
     matters off the bottom of the screen. */
  function planBlock(r) {
    return '<div class="panel plan bulk-plan">'
      + '<h2>Add these words?</h2>'
      + '<p id="plan-summary"><b>' + r.add.length + '</b> would be added to your deck. '
      + (r.already.length ? '<b>' + r.already.length + '</b> you already have. ' : '')
      + (r.missing.length ? '<b>' + r.missing.length + '</b> '
          + (r.missing.length === 1 ? 'is' : 'are') + ' not in the dictionary.' : '')
      + '</p>'
      + (r.add.length ? '<button id="bulk-go" class="btn btn-save" type="button">Add them to my deck</button>' : '')
      + '<button id="bulk-cancel" class="btn btn-quiet" type="button">Cancel</button>'
      + '<ul class="muted">'
      + bulkLine('Would add', r.add.map(function (x) { return x.word; }), 10)
      + bulkLine('Already in your deck', r.already, 6)
      + bulkLine('Not in the dictionary, so you would have to record these', r.missing, 8)
      + '</ul></div>';
  }

  function noIndexMessage() {
    return '<p class="hint">The dictionary has not been built yet. On GitHub, open the Actions tab and run ' +
      '<b>Build dictionary</b>, then reload this page. Full instructions are in the README.</p>';
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------- word view ---------------- */

  /* Used by both search and explore, so a word looks the same either way. */
  function renderSenses(container, entry, slug, word) {
    var h = document.createElement('h1');
    h.className = 'headword';
    h.textContent = word;
    h.setAttribute('data-slug', slug);
    if (deckSlugs()[slug]) h.appendChild(deckMark());
    container.appendChild(h);

    if (!entry || !entry.senses || !entry.senses.length) {
      container.insertAdjacentHTML('beforeend', '<p class="hint">No videos stored for this word.</p>');
      return;
    }

    entry.senses.forEach(function (sense) {
      var sec = document.createElement('div');
      sec.className = 'sense';
      if (sense.def) {
        sec.insertAdjacentHTML('beforeend', '<p class="def">' + esc(sense.def) + '</p>');
      }
      (sense.videos || []).forEach(function (vid) {
        sec.appendChild(clipEl(vid, slug, word, sense.def || ''));
      });
      container.appendChild(sec);
    });

    /* The class features get to add to the end of a word - an offer to record
       your own. Wrapped, because a throw in there must not leave the word
       half drawn, and logged rather than swallowed: an empty catch once hid a
       bug that emptied both category dropdowns. */
    try {
      var hook = window.SignCards && window.SignCards.onWordShown;
      if (hook) hook(container, slug, word, (entry.senses[0] || {}).def || '');
    } catch (e) { console.error('class hook:', e); }
  }

  function openWord(slug, word) {
    getEntry(slug).then(function (entry) {
      var v = $('#word-view');
      $('#search-results').hidden = true;
      v.hidden = false;
      v.innerHTML = '';
      window.scrollTo(0, 0);

      var back = document.createElement('button');
      back.className = 'back';
      back.type = 'button';
      back.textContent = '\u2039 Back to results';
      back.addEventListener('click', function () {
        v.hidden = true;
        $('#search-results').hidden = false;
      });
      v.appendChild(back);

      renderSenses(v, entry, slug, word);
      /* Put the word itself at the top. Bringing only the clip into view left
         the headword and definition stranded part way down the results list,
         or scrolled nothing at all when the clip already happened to be on
         screen. The gap for the sticky search bar is set in the stylesheet. */
      v.scrollIntoView({ block: 'start' });
    }).catch(function () {
      $('#search-results').innerHTML = noIndexMessage();
    });
  }

  /* A clip with its own tap-to-play overlay instead of the native controls,
     which on iOS sit on top of the sign and fade out too slowly to read it. */
  function makeVideo(u, autoplay) {
    var wrap = document.createElement('div');
    wrap.className = 'vid';

    var v = document.createElement('video');
    /* Muted and inline BEFORE the source, not after. iOS decides whether a
       video is allowed to play without being asked at the moment it starts
       loading, and a clip that was not yet muted when that happened is
       refused - even though the property is set a line later. */
    v.loop = true;
    v.muted = true;
    v.defaultMuted = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.setAttribute('muted', '');
    v.preload = autoplay ? 'auto' : 'metadata';

    /* The #t fragment makes the browser paint that frame as a still rather than
       leaving a black box until the clip is played. Never on a blob: URL: iOS
       rejects the whole source with MEDIA_ERR_SRC_NOT_SUPPORTED when a
       fragment is tacked onto one, and a clip already on the device has no
       download to wait through anyway. */
    var src = videoUrl(u);
    v.src = src.slice(0, 5) === 'blob:' ? src : src + '#t=0.001';
    wrap.appendChild(v);

    var tap = document.createElement('button');
    tap.className = 'playpause';
    tap.type = 'button';
    tap.setAttribute('aria-label', 'Play or pause');
    wrap.appendChild(tap);

    function sync() { wrap.classList.toggle('is-playing', !v.paused); }
    v.addEventListener('play', sync);
    v.addEventListener('pause', sync);
    tap.addEventListener('click', function () {
      if (v.paused) v.play().catch(function () {});
      else v.pause();
    });

    /* After the caller has put this in the page, never before. Every caller
       appends the wrapper once makeVideo has returned, so asking to play here
       and now asks it of a video that is not in the document yet. Desktop
       browsers allow that and start playing on attach; iOS does not reliably,
       which is why a recorded clip sat waiting for a tap on the phone while
       autoplaying on everything I could test it on.

       A timeout rather than requestAnimationFrame: a frame callback does not
       fire dependably while this screen is still being built, which is the
       same trap the recorder's own frame loop fell into. */
    if (autoplay) {
      setTimeout(function () {
        if (v.isConnected) v.play().catch(function () {});
      }, 0);
    }
    return { wrap: wrap, video: v };
  }

  function clipEl(vid, slug, word, def) {
    var id = slug + '#' + (vid.id || vid.u);
    var wrap = document.createElement('div');
    wrap.className = 'clip';

    var made = makeVideo(vid.u, false);
    var video = made.video;
    /* Starred clips only. Watching the dictionary should not quietly fill the
       phone with signs that are not in the deck. */
    keepWhenPlayed(video, vid.u, function () { return !!favs[id]; });
    wrap.appendChild(made.wrap);

    var bar = document.createElement('div');
    bar.className = 'clipbar';

    var star = document.createElement('button');
    star.className = 'star' + (favs[id] ? ' is-on' : '');
    star.type = 'button';
    star.innerHTML = '&#9733;';
    star.setAttribute('aria-label', 'Add to deck');
    star.addEventListener('click', function () {
      if (favs[id]) {
        delete favs[id];
        star.classList.remove('is-on');
        toast('Removed from deck');
      } else {
        favs[id] = newCard(id, word, slug, vid, def);
        star.classList.add('is-on');
        toast('Added to deck');
      }
      saveFavs();
    });
    bar.appendChild(star);

    var who = document.createElement('div');
    who.className = 'who';
    who.textContent = [vid.label, vid.credit].filter(Boolean).join(' \u2014 ');
    bar.appendChild(who);

    [['Slow', 0.5], ['Normal', 1]].forEach(function (pair, i) {
      var b = document.createElement('button');
      b.className = 'speed' + (i === 1 ? ' is-on' : '');
      b.type = 'button';
      b.textContent = pair[0];
      b.addEventListener('click', function () {
        video.playbackRate = pair[1];
        video.play().catch(function () {});
        bar.querySelectorAll('.speed').forEach(function (s) { s.classList.remove('is-on'); });
        b.classList.add('is-on');
      });
      bar.appendChild(b);
    });

    wrap.appendChild(bar);
    return wrap;
  }

  function newCard(id, word, slug, vid, def) {
    return {
      id: id, word: word, slug: slug, u: vid.u,
      label: vid.label || '', credit: vid.credit || '', def: def || '',
      box: 1, last: 0, seen: 0, right: 0, wrong: 0, added: Date.now()
    };
  }

  /* ---------------- explore ---------------- */

  var cats = null;
  var explore = { cat: 'all', random: false, pos: 0, order: null };

  function loadCats() {
    if (cats) return Promise.resolve(cats);
    return fetch('./data/categories.json')
      .then(function (r) { if (!r.ok) throw new Error('missing'); return r.json(); })
      .then(function (d) { cats = d; rebuildWords(); return d; });
  }

  function catById(id) {
    var list = (cats && cats.categories) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  /* Fills a <select> with "All" plus each group of categories. `only` limits it
     to a set of ids, which is how practise and deck avoid offering a filter
     that would leave nothing to show. */
  /* Group headings in a select, said out loud. Left alone they come out in
     the browser's own style for an optgroup - grey, often italic - which on a
     dark background reads as something switched off rather than as a heading.
     The stylesheet fixes that where it is allowed to, but iOS draws its own
     picker and ignores most of what it is told, so the capitals are in the
     text itself where nothing can overrule them. */
  function groupLabel(name) {
    return String(name).toUpperCase();
  }

  /* Two hard spaces in front of every option inside a group.

     iOS draws its own wheel for a select and ignores what the stylesheet says
     about the contents, so a heading cannot be made brighter or heavier than
     the things under it - that was tried and it stayed faint. What is left is
     contrast: set the items in from the edge and the heading is the only
     thing flush left, which reads as a heading whoever is drawing it.

     Ordinary spaces would not do; the markup collapses those. */
  var INDENT = '  ';

  function fillCategories(sel, chosen, only, withRecent) {
    sel.innerHTML = '';
    var all = document.createElement('option');
    all.value = 'all';
    all.textContent = 'All — show me everything';
    sel.appendChild(all);

    /* Practise only. Explore browses the whole dictionary, where "added to my
       deck" means nothing, and the deck list is already in date order if you
       want to see what arrived when. */
    if (withRecent) {
      var wins = recentWindows();
      if (wins.length) {
        var rg = document.createElement('optgroup');
        rg.label = groupLabel('Since a lesson');
        wins.forEach(function (w, i) {
          var o = document.createElement('option');
          o.value = 'recent-' + (i + 1);
          /* No "Since" on the row. The heading above says SINCE A LESSON
             already, and on a phone those six characters were the difference
             between one line and two: iOS wraps inside its own picker wheel,
             where no stylesheet reaches. */
          o.textContent = INDENT + lessonLabel(w.at)
            + ' (' + w.count.toLocaleString() + ')';
          rg.appendChild(o);
        });
        sel.appendChild(rg);
      }
    }

    ((cats && cats.groups) || []).forEach(function (g) {
      var members = cats.categories.filter(function (c) {
        return c.group === g.id && (!only || only[c.id]);
      });
      if (!members.length) return;
      var og = document.createElement('optgroup');
      og.label = groupLabel(g.name);
      members.forEach(function (c) {
        var o = document.createElement('option');
        o.value = c.id;
        o.textContent = INDENT + c.name
          + ' (' + (only ? only[c.id] : c.idx.length).toLocaleString() + ')';
        og.appendChild(o);
      });
      sel.appendChild(og);
    });

    sel.value = chosen && sel.querySelector('option[value="' + chosen + '"]') ? chosen : 'all';
    return sel.value;
  }

  function shuffle(a) {
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  /* One shuffled copy per category, so Back retraces your steps rather than
     jumping somewhere new. */
  function buildOrder() {
    var list;
    if (explore.cat === 'all') {
      list = [];
      for (var i = 0; i < (words || []).length; i++) list.push(i);
    } else {
      var c = catById(explore.cat);
      list = c ? c.idx.slice() : [];
    }
    explore.order = explore.random ? shuffle(list) : list;
    explore.pos = 0;
  }

  function renderExplore(toTop) {
    var box = $('#explore-word');
    var label = $('#explore-pos');
    var order = explore.order || [];

    if (!order.length) {
      box.innerHTML = '<p class="hint">No words in this category.</p>';
      label.textContent = '';
      $('#explore-prev').disabled = $('#explore-next').disabled = true;
      return;
    }

    explore.pos = Math.max(0, Math.min(explore.pos, order.length - 1));
    $('#explore-prev').disabled = explore.pos === 0;
    $('#explore-next').disabled = explore.pos === order.length - 1;
    label.textContent = (explore.pos + 1).toLocaleString() + ' of ' + order.length.toLocaleString();

    var pair = words[order[explore.pos]];
    getEntry(pair[1]).then(function (entry) {
      box.innerHTML = '';
      renderSenses(box, entry, pair[1], pair[0]);
      /* Once the new word is in the DOM, not before: scrolling while the old
         one is still rendered leaves the position to be undone by the swap. */
      if (toTop) settleToTop(box);
    }).catch(function () {
      box.innerHTML = noIndexMessage();
    });
  }

  /* Scrolling once is not enough. Clips that are not the 4:3 the layout
     reserves change height when their metadata lands, and the browser shifts
     the page to keep what it was showing steady, which carries the headword
     back off the top. Re-assert the top as each clip reports in, but give way
     the moment the reader scrolls for themselves. */
  function settleToTop(container) {
    window.scrollTo(0, 0);

    var waiting = Array.prototype.slice.call(container.querySelectorAll('video'))
      .filter(function (v) { return !v.videoHeight; });
    if (!waiting.length) return;

    var live = true;
    function release() {
      live = false;
      window.removeEventListener('touchstart', release);
      window.removeEventListener('wheel', release);
    }
    window.addEventListener('touchstart', release, { passive: true });
    window.addEventListener('wheel', release, { passive: true });
    setTimeout(release, 4000);

    waiting.forEach(function (v) {
      v.addEventListener('loadedmetadata', function () {
        if (live && window.scrollY !== 0) window.scrollTo(0, 0);
      }, { once: true });
    });
  }

  function setOrderButtons() {
    $('#order-az').classList.toggle('is-on', !explore.random);
    $('#order-random').classList.toggle('is-on', explore.random);
  }

  function openExplore() {
    return Promise.all([loadWords(), loadCats()]).then(function () {
      if (!$('#explore-cat').options.length) {
        explore.cat = fillCategories($('#explore-cat'), settings.exploreCat);
        explore.random = !!settings.exploreRandom;
        setOrderButtons();
        buildOrder();
      }
      renderExplore();
    }).catch(function () {
      $('#explore-word').innerHTML = noIndexMessage();
      $('#explore-pos').textContent = '';
    });
  }

  $('#explore-cat').addEventListener('change', function () {
    explore.cat = this.value;
    settings.exploreCat = this.value;
    saveSettings();
    buildOrder();
    window.scrollTo(0, 0);
    renderExplore(true);
  });

  $('#explore-prev').addEventListener('click', function () {
    explore.pos--;
    window.scrollTo(0, 0);
    renderExplore(true);
  });

  $('#explore-next').addEventListener('click', function () {
    explore.pos++;
    window.scrollTo(0, 0);
    renderExplore(true);
  });

  [['#order-az', false], ['#order-random', true]].forEach(function (pair) {
    $(pair[0]).addEventListener('click', function () {
      if (explore.random === pair[1]) return;
      explore.random = pair[1];
      settings.exploreRandom = pair[1];
      saveSettings();
      setOrderButtons();
      buildOrder();
      renderExplore();
    });
  });

  /* ---------------- scheduling ---------------- */

  function deck() {
    return Object.keys(favs).map(function (k) { return favs[k]; });
  }

  var slugCats = null;

  function buildSlugCats() {
    if (slugCats) return slugCats;
    if (!cats || !words) return {};   // not loaded yet; don't cache an empty map
    /* No prototype: the dictionary contains the word "constructor", and on a
       plain object that key already holds a function. */
    slugCats = Object.create(null);
    ((cats && cats.categories) || []).forEach(function (c) {
      c.idx.forEach(function (i) {
        var pair = words && words[i];
        if (!pair) return;
        (slugCats[pair[1]] || (slugCats[pair[1]] = [])).push(c.id);
      });
    });
    return slugCats;
  }

  /* ---------------- practising a lesson's worth ----------------

     Lessons are on a Monday evening and the week's vocabulary is starred that
     night or over the days after, so the useful question is not "the last
     seven days" but "since the last lesson".

     Anchoring to the Monday rather than counting back a fixed number of days
     is what makes it hold still. Measured on a real fortnight, a fixed
     eight-day window returned 16, then 89, 87, 85, 85, 73, 73, 73, nothing,
     32 - changing on arbitrary days because it cuts through the middle of a
     batch, and empty on the Wednesday because the previous week's words had
     just aged out while the new ones had not arrived. Anchored, the same
     fortnight holds 73 for nine days running and then steps to 32 when the
     new words land.

     A boundary with nothing after it is skipped. On a Monday before the
     lesson, or before the words have been typed in, the most recent boundary
     holding anything is last week's - which is the week you wanted anyway.
     It is also what stops a cancelled lesson offering an empty deck. */

  /* Which evening the lesson is on, chosen in Settings. The hour is not: an
     evening class is the ordinary case, and a boundary at six means the day of
     the lesson counts forward rather than being half over before it starts. */
  var LESSON_HOUR = 18;

  function lessonDay() {
    var d = Number(settings.lessonDay);
    return (d >= 0 && d <= 6) ? d : 1;        // Monday if never set, or set to nonsense
  }

  function lessonMarks(now, want) {
    var out = [], probe = new Date(now);
    for (var i = 0; i < 60 && out.length < want; i++) {
      var back = (probe.getDay() - lessonDay() + 7) % 7;
      var m = new Date(probe);
      m.setDate(m.getDate() - back);
      m.setHours(LESSON_HOUR, 0, 0, 0);
      if (m.getTime() >= probe.getTime()) m.setDate(m.getDate() - 7);
      out.push(m.getTime());
      probe = new Date(m.getTime());
    }
    return out;
  }

  /* The three most recent lesson boundaries that have cards after them. Each
     window contains the one before it, so once a boundary holds anything every
     older one does too - the skipping only ever drops empty ones off the front. */
  function recentWindows() {
    var d = deck(), marks = lessonMarks(Date.now(), 40), out = [];
    for (var i = 0; i < marks.length && out.length < 4; i++) {
      var n = 0;
      for (var j = 0; j < d.length; j++) if ((d[j].added || 0) >= marks[i]) n++;
      if (!n) continue;
      out.push({ at: marks[i], count: n });
    }
    return out;
  }

  /* "recent-1" rather than the timestamp, so that choosing it once keeps
     meaning "since the last lesson" next week instead of silently falling
     back to everything when that particular Monday scrolls out of range. */
  function windowFor(catId) {
    var k = Number(catId.slice(7));
    return recentWindows()[k - 1] || null;
  }

  function lessonLabel(at) {
    var d = new Date(at);
    return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  }

  function deckIn(catId) {
    var d = deck();
    if (!catId || catId === 'all') return d;
    if (catId.slice(0, 7) === 'recent-') {
      var w = windowFor(catId);
      if (!w) return [];
      return d.filter(function (card) { return (card.added || 0) >= w.at; });
    }
    if (!cats) return d;
    var map = buildSlugCats();
    return d.filter(function (card) {
      var list = map[card.slug];
      return list && list.indexOf(catId) > -1;
    });
  }

  /* How many cards sit in each category, so practise and deck can offer only
     the categories you actually hold cards in. */
  function deckCatCounts() {
    var map = buildSlugCats();
    var counts = Object.create(null);
    deck().forEach(function (card) {
      (map[card.slug] || []).forEach(function (id) {
        counts[id] = (counts[id] || 0) + 1;
      });
    });
    return counts;
  }

  /* How overdue a card is, as a multiplier on its weight.

     Below the top box this is the ten-day ramp it has always been: 1 the
     moment the card is seen, 3 once it is ten days old.

     The top box is on its own clock. Those cards come round in months, so the
     ten-day ramp sat at its maximum for nearly all of that and could not tell
     a card rested two months from one rested two years - both weighed the
     same, and the draw picked between them blind. A top-box card now rests for
     REST days, then climbs over the following REST, so when learnt words do
     come back it is the ones longest unseen that return first. */
  function overdue(box, days) {
    if (box < MAX_BOX) return 1 + Math.min(days, 10) / 5;
    if (days < REST) return 1 / DAMP;
    return 1 + Math.min(days - REST, REST) / (REST / 2);
  }

  function pickCard() {
    var d = deckIn(settings.practiseCat);
    if (!d.length) return null;
    if (d.length === 1) return d[0];

    var pool = d.filter(function (c) { return c.id !== lastId; });

    /* Open the session with whatever has never been seen, oldest addition
       first so a backlog drains in the order it arrived. */
    if (intakeLeft > 0) {
      var unseen = pool.filter(function (c) { return !c.seen; });
      if (unseen.length) {
        intakeLeft--;
        unseen.sort(function (a, b) { return (a.added || 0) - (b.added || 0); });
        return unseen[0];
      }
    }

    var now = Date.now();
    var total = 0;
    var weights = pool.map(function (c) {
      /* A card never seen counts as fully overdue rather than a week old, so
         it outranks anything merely neglected instead of sitting below it.
         Far past both ramps, not 10: at 10 a never-seen top-box card out of a
         restored backup would read as resting and be held back. */
      var days = c.last ? (now - c.last) / 86400000 : 1e4;
      var w = Math.pow(2, MAX_BOX - (c.box || 1)) *
              overdue(c.box || 1, days) *
              ((c.right || 0) < GRADUATE ? BOOST : 1);
      total += w;
      return w;
    });

    var r = Math.random() * total;
    for (var i = 0; i < pool.length; i++) {
      r -= weights[i];
      if (r <= 0) return pool[i];
    }
    return pool[pool.length - 1];
  }

  function grade(card, knew) {
    card.seen = (card.seen || 0) + 1;
    card.last = Date.now();
    if (knew) { card.right = (card.right || 0) + 1; card.box = Math.min(MAX_BOX, (card.box || 1) + 1); }
    else { card.wrong = (card.wrong || 0) + 1; card.box = 1; }
    saveFavs();
  }

  /* ---------------- practise ---------------- */

  $('#mode-productive').addEventListener('click', function () { setMode('productive'); });
  $('#mode-receptive').addEventListener('click', function () { setMode('receptive'); });

  function setMode(m) {
    settings.mode = m;
    saveSettings();
    $('#mode-productive').classList.toggle('is-on', m === 'productive');
    $('#mode-receptive').classList.toggle('is-on', m === 'receptive');
    nextCard();
  }

  function nextCard() {
    current = pickCard();
    revealed = false;
    renderPractice();
  }

  function renderPractice() {
    var body = $('#practice-body');
    body.innerHTML = '';

    if (!current) {
      body.innerHTML = '<p class="hint">Your deck is empty. Search for a word and tap the star under a video, ' +
        'or add the starter deck from Settings.</p>';
      return;
    }

    var card = current;
    var prompt = document.createElement('div');
    prompt.className = 'prompt';
    body.appendChild(prompt);

    var showWord = function () {
      var w = document.createElement('div');
      w.className = 'word';
      w.textContent = card.label && card.label.toLowerCase() !== card.word.toLowerCase()
        ? card.label : card.word;
      prompt.appendChild(w);
      if (card.def) {
        var d = document.createElement('p');
        d.className = 'def';
        d.textContent = card.def;
        prompt.appendChild(d);
      }
    };

    var showVideo = function (autoplay) {
      var clip = document.createElement('div');
      clip.className = 'clip';
      clip.style.width = '100%';
      var made = makeVideo(card.u, autoplay);
      /* It has played, so the browser already holds it and keeping a copy
         costs almost nothing. Only deck cards reach here. */
      keepWhenPlayed(made.video, card.u);
      clip.appendChild(made.wrap);
      prompt.appendChild(clip);
    };

    if (settings.mode === 'productive') {
      showWord();
      if (revealed) showVideo(true);
      else prompt.insertAdjacentHTML('beforeend', '<p class="veil">How do you sign this?</p>');
    } else {
      showVideo(true);
      if (revealed) showWord();
      else prompt.insertAdjacentHTML('beforeend', '<p class="veil">What does this mean?</p>');
    }

    if (!revealed) {
      var rev = document.createElement('button');
      rev.className = 'big big-reveal';
      rev.type = 'button';
      rev.textContent = settings.mode === 'productive' ? 'Show the sign' : 'Show the word';
      rev.addEventListener('click', function () { revealed = true; renderPractice(); });
      body.appendChild(rev);
    } else {
      var answers = document.createElement('div');
      answers.className = 'answers';

      var no = document.createElement('button');
      no.className = 'big big-no';
      no.type = 'button';
      no.textContent = 'Didn\u2019t know';
      no.addEventListener('click', function () { grade(card, false); lastId = card.id; nextCard(); });

      var yes = document.createElement('button');
      yes.className = 'big big-yes';
      yes.type = 'button';
      yes.textContent = 'Knew it';
      yes.addEventListener('click', function () { grade(card, true); lastId = card.id; nextCard(); });

      answers.appendChild(no);
      answers.appendChild(yes);
      body.appendChild(answers);

      /* A way out to the word itself, for when the sign in front of you looks
         wrong. The word view lists every clip there is with a star on each, so
         a poor one can be unstarred and a better one kept without leaving the
         thought behind.

         Only once the answer is showing. In productive mode the clips are the
         answer, and a way to them before you have tried would be a way to
         cheat rather than a way to judge.

         Nothing is graded on the way out: the card stays where it is and comes
         round again, which for a card you are unsure of is soon. */
      var alt = document.createElement('button');
      alt.className = 'btn btn-quiet see-alts';
      alt.type = 'button';
      alt.textContent = 'See alternatives';
      alt.addEventListener('click', function () {
        var tab = document.querySelector('.tab[data-screen="search"]');
        if (tab) tab.click();
        openWord(card.slug, card.word);
      });
      body.appendChild(alt);
    }

    var d = deckIn(settings.practiseCat);
    var learning = d.filter(function (c) { return (c.box || 1) <= 2; }).length;
    var p = document.createElement('p');
    p.className = 'progress';
    p.textContent = d.length + (settings.practiseCat && settings.practiseCat !== 'all'
      ? ' cards in this category \u00b7 ' : ' cards in your deck \u00b7 ') + learning + ' still bedding in';
    body.appendChild(p);
  }

  /* ---------------- deck screen ---------------- */

  function renderDeck() {
    var list = $('#deck-list');
    var alpha = settings.deckSort === 'alpha';
    var d = deckIn(settings.deckCat).sort(alpha
      ? function (a, b) { return a.word.localeCompare(b.word); }
      : function (a, b) { return (a.box - b.box) || a.word.localeCompare(b.word); });
    var filtered = settings.deckCat && settings.deckCat !== 'all';
    $('#deck-count').textContent = d.length
      ? d.length + (filtered ? ' cards here \u00b7 ' : ' cards \u00b7 ') +
        (alpha ? 'in alphabetical order' : 'shakiest first')
      : '';
    list.innerHTML = '';

    if (!d.length) {
      list.innerHTML = filtered
        ? '<p class="hint">No cards in this category yet. Browse it on the Explore tab and tap the star ' +
          'under any video.</p>'
        : '<p class="hint">Nothing here yet. Search for a word and tap the star under a video, ' +
          'or add the starter deck from Settings.</p>';
      $('#screen-deck').classList.remove('has-index');
      showIndex(null);
      return;
    }

    var firstRow = Object.create(null);

    d.forEach(function (c) {
      var row = document.createElement('div');
      row.className = 'card-row';

      var w = document.createElement('div');
      w.className = 'w';
      var sub = [c.credit || c.label, c.seen ? c.right + '/' + c.seen + ' right' : 'not tried yet']
        .filter(Boolean).join(' \u00b7 ');
      w.innerHTML = '<b>' + esc(c.label && c.label.toLowerCase() !== c.word.toLowerCase()
        ? c.label + ' (' + c.word + ')' : c.word) + '</b><small>' + esc(sub) + '</small>';
      row.appendChild(w);

      var pips = document.createElement('div');
      pips.className = 'pips';
      for (var i = 1; i <= MAX_BOX; i++) {
        var pip = document.createElement('span');
        pip.className = 'pip' + (i <= (c.box || 1) ? ' on' : '');
        pips.appendChild(pip);
      }
      row.appendChild(pips);

      var del = document.createElement('button');
      del.className = 'drop';
      del.type = 'button';
      del.innerHTML = '&times;';
      del.setAttribute('aria-label', 'Remove ' + c.word);
      del.addEventListener('click', function () {
        delete favs[c.id];
        saveFavs();
        /* Rebuild the filter too: removing the last card of a category should
           take that category out of the list rather than leave it empty. */
        openDeck();
      });
      row.appendChild(del);

      var L = initialOf(c.word);
      if (!(L in firstRow)) firstRow[L] = row;

      list.appendChild(row);

      /* The class features get to say something about a card - that the clip
         behind it has been withdrawn, say. AFTER it is in the list, not
         before: a note placed beside a row with no parent goes nowhere, and
         does it silently. Logged, not swallowed. */
      try {
        var dh = window.SignCards && window.SignCards.onDeckRow;
        if (dh) dh(row, c);
      } catch (e) { console.error('class hook:', e); }
    });

    /* Measured with the strip's padding off, so the answer does not depend on
       whether the strip happened to be showing a moment ago. */
    $('#screen-deck').classList.remove('has-index');
    showIndex(alpha && document.documentElement.scrollHeight > window.innerHeight
      ? firstRow : null);
  }

  /* ---------------- A-Z index strip ---------------- */

  var LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  var indexRows = null;      // letter -> the first deck row starting with it
  var indexKeys = null;      // the letters actually on the strip, in order
  var scrubbing = null;

  /* Not letterOf: that one is the dictionary's, lower case, and naming this
     the same silently replaced it - every shard fetch asked for A.json
     instead of a.json and the dictionary looked unbuilt. */
  function initialOf(word) {
    var ch = (word || '').charAt(0).toUpperCase();
    return ch >= 'A' && ch <= 'Z' ? ch : '#';
  }

  function showIndex(firstRow) {
    var strip = $('#deck-index');
    if (!firstRow) {
      strip.hidden = true;
      indexRows = indexKeys = null;
      return;
    }
    indexRows = firstRow;
    indexKeys = ('#' in firstRow ? ['#'] : []).concat(LETTERS);
    strip.innerHTML = '';
    indexKeys.forEach(function (L) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = L;
      b.dataset.letter = L;
      if (!(L in firstRow)) b.className = 'empty';
      strip.appendChild(b);
    });
    strip.hidden = false;
    $('#screen-deck').classList.add('has-index');
    sizeIndex();
  }

  /* The strip runs from the bottom of the fixed block down to the tab bar, so
     it sits alongside the cards and nothing else. */
  /* Where the block ends on screen. It is stuck at the position it already
     occupied, so this holds whether the page is scrolled or not. */
  function headBottom() {
    var head = document.querySelector('#screen-deck .deckhead');
    return head ? head.getBoundingClientRect().bottom : 0;
  }

  function sizeIndex() {
    var b = headBottom();
    if (b) $('#screen-deck').style.setProperty('--headbottom', b + 'px');
  }

  window.addEventListener('resize', function () {
    if (!$('#deck-index').hidden) sizeIndex();
  });

  /* A letter you hold no cards for takes you to the nearest one you do, so no
     tap is ever a dead end. */
  function rowFor(letter) {
    var i = indexKeys.indexOf(letter);
    if (i < 0) return null;
    for (var j = i; j < indexKeys.length; j++) if (indexRows[indexKeys[j]]) return indexRows[indexKeys[j]];
    for (j = i; j >= 0; j--) if (indexRows[indexKeys[j]]) return indexRows[indexKeys[j]];
    return null;
  }

  function jumpTo(letter) {
    if (!indexRows) return;
    var row = rowFor(letter);
    if (!row) return;
    /* Clear the fixed block, or the row would land behind it. */
    window.scrollTo(0, Math.max(0, row.getBoundingClientRect().top + window.scrollY
                                   - headBottom() - 8));
  }

  (function () {
    var strip = $('#deck-index');

    function mark(letter) {
      var all = strip.children;
      for (var i = 0; i < all.length; i++) all[i].classList.toggle('hit', all[i].dataset.letter === letter);
    }

    /* Keyboard and mouse both arrive here. */
    strip.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (b) { mark(b.dataset.letter); jumpTo(b.dataset.letter); }
    });

    if (!window.PointerEvent) return;

    /* Sliding a finger down the strip runs through the list, the way the same
       control behaves elsewhere on the phone. The letter under the finger is
       found by hit testing the strip's own centre line, so straying sideways
       mid-drag does not break the gesture. */
    function scrub(clientY) {
      var box = strip.getBoundingClientRect();
      var y = Math.min(Math.max(clientY, box.top + 1), box.bottom - 1);
      var el = document.elementFromPoint(box.left + box.width / 2, y);
      var L = el && el.dataset ? el.dataset.letter : null;
      if (!L || L === scrubbing) return;
      scrubbing = L;
      mark(L);
      jumpTo(L);
    }

    strip.addEventListener('pointerdown', function (e) {
      scrubbing = null;
      strip.setPointerCapture(e.pointerId);
      scrub(e.clientY);
    });
    strip.addEventListener('pointermove', function (e) {
      if (strip.hasPointerCapture(e.pointerId)) scrub(e.clientY);
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) {
      strip.addEventListener(ev, function () { scrubbing = null; mark(null); });
    });
  }());

  function setSortButtons() {
    $('#sort-shaky').classList.toggle('is-on', settings.deckSort !== 'alpha');
    $('#sort-alpha').classList.toggle('is-on', settings.deckSort === 'alpha');
  }

  /* The practise and deck filters list only the categories you hold cards in,
     so choosing one can never leave the screen empty. */
  function openPractise() {
    return Promise.all([loadWords(), loadCats()]).then(function () {
      settings.practiseCat = fillCategories($('#practise-cat'), settings.practiseCat, deckCatCounts(), true);
      saveSettings();
    }).catch(function (e) { console.error('practise filter:', e); }).then(function () {
      intakeLeft = INTAKE;      // opening the tab starts a session
      nextCard();
    });
  }

  function openDeck() {
    return Promise.all([loadWords(), loadCats()]).then(function () {
      settings.deckCat = fillCategories($('#deck-cat'), settings.deckCat, deckCatCounts());
      saveSettings();
    }).catch(function (e) { console.error('deck filter:', e); }).then(function () {
      setSortButtons();
      renderDeck();
    });
  }

  $('#practise-cat').addEventListener('change', function () {
    settings.practiseCat = this.value;
    saveSettings();
    nextCard();
  });

  $('#deck-cat').addEventListener('change', function () {
    settings.deckCat = this.value;
    saveSettings();
    renderDeck();
  });

  [['#sort-shaky', 'shaky'], ['#sort-alpha', 'alpha']].forEach(function (pair) {
    $(pair[0]).addEventListener('click', function () {
      if ((settings.deckSort || 'shaky') === pair[1]) return;
      settings.deckSort = pair[1];
      saveSettings();
      setSortButtons();
      renderDeck();
    });
  });

  /* ---------------- settings ---------------- */

  /* The lesson day. Nothing needs redrawing when it changes: openPractise
     refills its category list every time the tab is opened, and the windows
     are worked out then. */
  (function () {
    var sel = $('#lesson-day');
    if (!sel) return;
    var names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    names.forEach(function (name, i) {
      var o = document.createElement('option');
      o.value = String(i);
      o.textContent = name;
      sel.appendChild(o);
    });
    sel.value = String(lessonDay());
    sel.addEventListener('change', function () {
      settings.lessonDay = Number(sel.value);
      saveSettings();
      toast('Lessons on a ' + names[settings.lessonDay]);
    });
  })();

  /* ---------------- keeping the signs on the phone ----------------

     The app and the dictionary are already cached. The signs are not: they
     come from signbsl, which sends no CORS header, so the only way to fetch
     one is opaquely - bytes that can be stored but never read.

     Whether that is affordable turned on how the phone counts a response it
     cannot inspect. Chromium charges 146 times the weight of one, which would
     make a deck of this size about 20 GB. WebKit charges about 1.8 times, so
     the real figure on the phone this is for is 257 MB against a 36 GB
     allowance. That is what made this worth building, and it could only be
     found out by measuring on the phone itself.

     Writes happen here rather than in the service worker on purpose. A worker
     that cached what it served would hoover up everything browsed in Explore,
     without limit. The page knows which videos belong to the deck. */

  var VIDEO_CACHE = 'signcards-video-v1';
  /* A trickle, not a download.

     The first version fetched the whole deck as fast as it politely could -
     about 1,170 signs in ten minutes - and signbsl's Cloudflare treated that
     as a scraper and started returning a challenge page to the phone's
     address instead of videos. Signs already stored kept working; every word
     not yet stored stopped loading, for hours.

     Bandwidth was never the problem: 140 MB is three weeks of ordinary
     practice. The count is the problem. So: a few hundred an hour at most,
     several seconds apart, and only while the app is actually on screen. That
     is the shape of somebody browsing rather than something harvesting.

     The first version of this budget was fifty an hour, which spent itself in
     three minutes and then sat idle for the remaining fifty-seven - so half an
     hour of practice gathered nothing after the first few minutes. Raising the
     ceiling and lengthening the gap is the better trade in both directions at
     once: four times as many videos in an hour, at a *lower* instantaneous
     rate than before. What got us blocked was two requests a second for ten
     minutes. This is one every five seconds, which is ten times slower, and
     the decode check stops the whole thing the moment anything comes back
     that is not a video. */
  var TRICKLE_CAP = 200;       // signs per hour
  var TRICKLE_WINDOW = 3600000;
  /* Not a fixed interval. Requests landing exactly four seconds apart are a
     machine's signature - nobody browses on a metronome - so each wait is
     drawn from a range instead. Averages five seconds. */
  var TRICKLE_GAP_MIN = 3500;
  var TRICKLE_GAP_MAX = 6500;
  var TRICKLE_WAIT = 8000;     // ms before starting, so it never races the first paint

  function trickleGap() {
    return TRICKLE_GAP_MIN + Math.random() * (TRICKLE_GAP_MAX - TRICKLE_GAP_MIN);
  }
  var filling = false;         // a run is in progress
  var stopFill = false;        // ...and has been asked to stop
  var refused = false;         // ...or has given up, for now
  var strikes = 0;             // consecutive videos that would not play
  var pausedAt = 0;            // when we gave up, so we know when to try again

  /* How sure we have to be before saying we are being turned away.

     One failure used to be enough, and one failure proves very little. The
     probe cannot tell a block page from a video that was merely slow: a busy
     phone, an app switched away from mid-check, iOS declining to decode a
     one-pixel video while something else is on screen - all of them looked
     exactly like Cloudflare refusing us, and any one of them stopped
     gathering until the app was next relaunched.

     So: only a real decode *error* counts against us, three in a row are
     needed, any success wipes the slate, and the pause lifts itself when you
     come back to the app. A genuine block fails every single time and will
     pause again within three videos; a bad moment costs a few minutes. */
  var MAX_STRIKES = 3;
  var DECODE_WAIT = 20000;     // ms to allow for metadata; 8s failed healthy videos
  var PAUSE_COOLDOWN = 300000; // ms before a return to the app clears a pause

  /* The hour's allowance, counted by the clock and written down.

     It used to be fifty per page load, which sounds the same and is not. The
     app would sit open all afternoon having spent its allowance in the first
     three minutes, and a deck that should fill in weeks would stall - while a
     reload, which iOS hands out unpredictably when it discards a backgrounded
     page, quietly granted a fresh fifty. The budget was being set by the
     operating system's housekeeping rather than by us.

     Kept in settings rather than a variable so that force-quitting and
     reopening cannot mint a fresh allowance either. */
  function trickleBudget() {
    var w = settings.trickle, now = Date.now();
    if (!w || !w.start || now - w.start >= TRICKLE_WINDOW) {
      w = { start: now, count: 0 };
      settings.trickle = w;
      saveSettings();
    }
    return { left: Math.max(0, TRICKLE_CAP - (w.count || 0)),
             resetIn: (w.start + TRICKLE_WINDOW) - now };
  }

  function spendOne() {
    var w = settings.trickle || { start: Date.now(), count: 0 };
    w.count = (w.count || 0) + 1;
    settings.trickle = w;
    saveSettings();
  }

  /* Megabytes until they stop being readable. "36864 MB" is a number you
     have to do arithmetic on before it means anything. */
  function mb(n) {
    var m = n / 1048576;
    return m >= 1024 ? (m / 1024).toFixed(1) + ' GB' : m.toFixed(0) + ' MB';
  }
  var LOW_SPACE = 1073741824;   // a gigabyte: below this, say so

  function videoCache() {
    return window.caches ? caches.open(VIDEO_CACHE) : Promise.reject();
  }

  /* Reading only. caches.open creates what it cannot find, so counting with
     it would quietly put the store back a moment after it was cleared. */
  function videoCacheIfAny() {
    if (!window.caches) return Promise.resolve(null);
    return caches.keys().then(function (keys) {
      return keys.indexOf(VIDEO_CACHE) > -1 ? caches.open(VIDEO_CACHE) : null;
    });
  }

  /* Every distinct video the deck needs, lowest box first. Lowest because
     those are the cards practice reaches most, so an interrupted run still
     leaves the useful half behind. */
  function deckVideos() {
    var seen = Object.create(null), out = [];
    deck().slice().sort(function (x, y) { return (x.box || 1) - (y.box || 1); })
      .forEach(function (c) {
        if (!c.u) return;
        var src = videoUrl(c.u);
        if (Object.prototype.hasOwnProperty.call(seen, src)) return;
        seen[src] = true;
        out.push(src);
      });
    return out;
  }

  function storeVideo(src) {
    return videoCache().then(function (c) {
      return c.match(src).then(function (hit) {
        if (hit) return false;
        /* no-cors is the only mode this host allows. */
        return fetch(src, { mode: 'no-cors' })
          .then(function (res) { return c.put(src, res); })
          .then(function () { return true; });
      });
    }).catch(function () { return false; });
  }

  /* Called when a deck video has played. It just played, so it is in the
     browser's own cache and this second fetch costs next to nothing. */
  function keepAfterPlay(u) {
    if (!settings.offline || !u || !window.caches) return;
    storeVideo(videoUrl(u));
  }

  /* Watch for a clip having played, and keep it.

     This used to listen for `ended`, which never fired once. Every clip in
     the app loops, so that the sign repeats while you look at it, and a
     looping video does not end - the spec has it seek back to the start
     instead. Both hooks were wired up, both read correctly, and neither had
     ever run: the store filled from the hourly trickle alone. Measured on a
     0.89s clip played for 2.5s - `ended` nought times looping against once
     not looping, while `timeupdate` fired ten times either way.

     So: playback position, which looping cannot hide. A second or so in, or
     most of the way through a shorter clip, counts as watched - long enough
     that a clip glanced at on the way somewhere else does not. Once per clip.

     `allow` is asked at that moment rather than when the clip was built, so
     starring something while it plays still keeps it. */
  function keepWhenPlayed(v, u, allow) {
    var kept = false;
    v.addEventListener('timeupdate', function () {
      if (kept) return;
      if (v.currentTime < Math.min(1.2, (v.duration || 2) * 0.8)) return;
      kept = true;
      if (!allow || allow()) keepAfterPlay(u);
    });
  }

  /* An opaque response cannot be read, so there is no status to check and a
     challenge page stores as happily as a video. What can be done is ask the
     browser to decode what was just stored. A video decodes; an HTML page
     refusing us does not. That is the only honest way to tell the difference,
     and without it the phone quietly fills with signs that will never play.

     Three outcomes, not two, because "it did not decode in time" and "it is
     not a video" are different claims and only the second is evidence:

       ok    metadata arrived. It is a video.
       bad   the element raised an error. Those bytes are not a video.
       slow  neither happened in time, or the app was put away mid-check.
             Says nothing either way.

     Being put away matters most. Media loading is suspended on a backgrounded
     page, so without this the timer would run down on a perfectly good video
     every time somebody switched apps. */
  function decodes(src) {
    return new Promise(function (done) {
      var v = document.createElement('video');
      var over = false;
      var finish = function (how) {
        if (over) return;
        over = true;
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', away);
        v.removeAttribute('src');
        v.load();
        if (v.parentNode) v.parentNode.removeChild(v);
        done(how);
      };
      var away = function () { if (document.hidden) finish('slow'); };
      var timer = setTimeout(function () { finish('slow'); }, DECODE_WAIT);
      document.addEventListener('visibilitychange', away);
      v.muted = true;
      v.preload = 'metadata';
      v.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0;pointer-events:none';
      v.addEventListener('loadedmetadata', function () { finish('ok'); });
      v.addEventListener('error', function () { finish('bad'); });
      document.body.appendChild(v);
      v.src = src;
    });
  }

  /* One failed video. Returns true if that was the last straw. */
  function strike(real) {
    if (real) strikes++;
    if (strikes < MAX_STRIKES) return false;
    refused = true;
    pausedAt = Date.now();
    return true;
  }

  /* Videos the deck no longer points at.

     A clip stays in the store after its card is dropped, or after the card is
     pointed at a different clip. Nothing ever noticed. By the time the deck
     was full there were twenty of these, so the panel read "1,225 of 1,205"
     and looked broken - the two halves were counting different things, every
     stored video against only the ones the deck wants.

     Matching is done on a Request's url rather than on our own strings,
     because that is what the store keyed them under and it normalises
     differently in places. Comparing raw strings would mark a perfectly good
     video as a stray, delete it, and fetch it again next time - which is the
     one mistake worth going out of our way to avoid. */
  /* The deck's videos, keyed the way the store keys them.

     Shared by the sweep and by the count so that the two cannot disagree
     about what "stored" means - which is the whole reason the panel once
     read "1,225 of 1,205". */
  function wantedKeys(list) {
    var keys = Object.create(null);
    list.forEach(function (u) {
      try { keys[new Request(u).url] = true; } catch (e) { keys[u] = true; }
    });
    return keys;
  }

  function tidyStrays(list) {
    /* An empty deck means every stored video is a stray, which is true but is
       not a tidy-up. Clearing the store is a deliberate thing with its own
       button. */
    if (!list.length) return Promise.resolve(0);
    var want = wantedKeys(list);
    return videoCacheIfAny().then(function (c) {
      if (!c) return 0;
      return c.keys().then(function (reqs) {
        var strays = reqs.filter(function (r) { return !want[r.url]; });
        return Promise.all(strays.map(function (r) { return c.delete(r); }))
          .then(function () { return strays.length; });
      });
    }).catch(function () { return 0; });
  }

  function fillBacklog() {
    if (filling || refused) return;
    filling = true; stopFill = false;
    var list = deckVideos(), i = 0;

    function step() {
      if (stopFill || refused || i >= list.length) {
        filling = false;
        /* Only at the far end of a complete pass. A run that was stopped or
           paused has not looked at the whole deck, and tidying on a partial
           view of it is how you delete something you wanted. */
        if (!stopFill && !refused && i >= list.length) {
          tidyStrays(list).then(function (n) { if (n) showOffline(); });
        }
        showOffline();
        return;
      }
      /* Out of allowance: wait for the hour to turn rather than give up, and
         look again every minute meanwhile, so a suspended phone or a clock
         that moves does not leave this sleeping for ever. */
      var budget = trickleBudget();
      if (!budget.left) {
        showOffline();
        setTimeout(step, Math.max(5000, Math.min(budget.resetIn + 1000, 60000)));
        return;
      }
      /* Only while somebody is looking at it. A backgrounded app firing
         requests on a timer is exactly the pattern that got us turned away. */
      if (document.visibilityState !== 'visible') {
        setTimeout(step, trickleGap());
        return;
      }
      /* Each branch below says what to do next, and exactly one place acts
         on it. It used to say so by falling through, and the already-held
         branch both called step itself and fell through to the timer that
         calls step - so every sign we already had split the run in two. The
         list is the whole deck, a few hundred of which are held by now, so
         within a minute there were hundreds of these loops running shoulder
         to shoulder. The hourly allowance still held the day's total down,
         but nothing held down the burst, and the burst is what a bot looks
         like. One outcome, one caller. */
      var src = list[i++];
      storeVideo(src).then(function (wasNew) {
        if (!wasNew) return 'now';              // already held: nothing was asked for
        spendOne();
        return decodes(src).then(function (how) {
          if (how === 'ok') { strikes = 0; showOffline(); return 'soon'; }
          /* Thrown away either way. If those bytes are a refusal page, keeping
             them means a card that never plays; if the check merely timed out,
             one refetch later is the cheaper mistake. Either way it is missing
             again, so a later run will offer it again. */
          return videoCache().then(function (c) { return c.delete(src); })
            .then(function () {
              var last = strike(how === 'bad');
              showOffline();
              return last ? 'stop' : 'soon';
            });
        });
      }).catch(function () {
        /* Something in the chain threw - a cache write, a quota, a fetch.
           Worth noticing, not worth announcing a blockade over. */
        return strike(true) ? 'stop' : 'soon';
      }).then(function (next) {
        if (next === 'stop') { filling = false; showOffline(); return; }
        if (next === 'now') { step(); return; }
        setTimeout(step, trickleGap());
      });
    }
    setTimeout(step, TRICKLE_WAIT);
  }

  function showOffline() {
    /* The whole panel, not its button. Clearing lives down in "These change
       your deck" now, and a panel with a heading and nothing under it would be
       a puzzle for anyone who opened that section with nothing stored. */
    var store = $('#offline-store'), clear = $('#offline-clear-panel');
    if (!store || !clear) return;

    /* Only when somebody is actually looking at this panel.

       The gathering loop calls this after every video it stores, which is once
       every four seconds for as long as it runs. Each call enumerates the whole
       video store with cache.keys(), asks the browser for a storage estimate
       and re-sorts the entire deck - about five milliseconds at a thousand
       videos on a fast desktop, more on a phone, and growing with every video
       kept. All of it to repaint a panel that is usually not on screen.

       Nothing downstream needs the work: the panel is read afresh every time
       Settings is opened, so a figure not computed while you were elsewhere is
       a figure nobody missed. */
    var screen = document.getElementById('screen-more');
    if (document.hidden || (screen && screen.hidden)) return;

    if (refused) {
      /* What we know is that videos would not play. Why is beyond us: the
         responses are opaque, so there is no status code to read and no
         grounds for naming anyone. */
      store.textContent = 'Paused — the last few videos would not play. '
        + 'It will try again when you come back.';
      clear.hidden = false;
      return;
    }

    if (!window.caches) { store.textContent = ''; clear.hidden = true; return; }

    videoCacheIfAny().then(function (c) {
      return c ? c.keys() : [];
    }).then(function (reqs) {
      /* How many of the deck's videos are stored - not how many videos are
         stored. The old count was the latter while the sentence claimed the
         former, so a store holding a clip the deck had dropped could read
         "1,225 of 1,205". Counting the two halves the same way makes that
         arithmetic impossible rather than merely unlikely. */
      var list = deckVideos(), want = list.length;
      var here = Object.create(null);
      reqs.forEach(function (r) { here[r.url] = true; });
      var held = 0, keys = wantedKeys(list), u;
      for (u in keys) if (here[u]) held++;

      /* The button clears the store, so it follows the store, not the deck.
         A store holding nothing but strays still has something to clear. */
      clear.hidden = !reqs.length;

      if (!held) {
        store.textContent = settings.offline ? 'Nothing stored yet.' : '';
        return;
      }
      var p = navigator.storage && navigator.storage.estimate
        ? navigator.storage.estimate() : Promise.resolve(null);
      return p.then(function (q) {
        var used = q && q.usage ? q.usage : 0;
        var size = used ? ', ' + mb(used) : '';
        var line = held >= want
          ? 'All ' + want.toLocaleString() + ' videos stored' + size
            + '. The whole deck plays offline.'
          : held.toLocaleString() + ' of ' + want.toLocaleString()
            + ' videos stored' + size + '.';

        if (settings.offline && held < want) {
          var b = trickleBudget();
          line += b.left
            ? ' Gathering ' + b.left + ' more this hour.'
            : ' That is this hour’s allowance — more in '
              + Math.max(1, Math.round(b.resetIn / 60000)) + ' minutes.';
        }

        /* Free space, but only when it is worth knowing.

           It used to be printed every time - "of the 36864 MB available" -
           which is a number nobody can act on and which buried the one case
           that matters at the end of a long sentence. So: say it when the
           phone is genuinely short, or when finishing the deck would take a
           good part of what is left. The second is the useful one, because
           it can warn before a run fills the phone rather than after.

           The average is drawn from everything stored, dictionary included,
           so it runs a little high. That errs towards warning early, which
           is the right way to be wrong here. */
        var free = q && q.quota ? q.quota - used : 0;
        var togo = (want - held) * (held ? used / held : 0);
        if (free && (free < LOW_SPACE || (togo && free < togo * 2))) {
          line += ' Only ' + mb(free) + ' free on this phone.';
        }

        store.textContent = line;
      });
    }).catch(function () { store.textContent = ''; });
  }

  function wireOffline() {
    var sw = $('#offline-on'), clear = $('#btn-offline-clear');
    if (!sw) return;
    sw.checked = !!settings.offline;

    sw.addEventListener('change', function () {
      settings.offline = sw.checked;
      saveSettings();
      if (settings.offline) { fillBacklog(); }
      else { stopFill = true; }          // what is already stored stays
      showOffline();
    });

    clear.addEventListener('click', function () {
      stopFill = true;
      caches.delete(VIDEO_CACHE).then(function () {
        toast('Stored videos cleared');
        showOffline();
      });
    });
  }

  /* A pause used to last until the app was relaunched, which on a phone can
     be days. Coming back to it is the natural moment to try again: enough
     time has passed that a busy spell will have ended, and if we really are
     being turned away the next three videos will say so and it pauses again
     at no cost to anyone. */
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible' || !refused) return;
    if (Date.now() - pausedAt < PAUSE_COOLDOWN) return;
    refused = false;
    strikes = 0;
    showOffline();
    if (settings.offline) fillBacklog();
  });

  wireOffline();
  /* Resume on a restart, if it was left part way. Nothing is fetched when the
     backlog is already complete: storeVideo skips what it finds. */
  if (settings.offline) fillBacklog();

  $('#btn-export').addEventListener('click', function () {
    var blob = new Blob([JSON.stringify({ app: 'signcards', version: 1,
      saved: new Date().toISOString(), favourites: favs }, null, 1)],
      { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'sign-cards-backup.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  });

  /* ---------------- undo ---------------- */

  /* One slot, taken before anything that can take progress away. Warnings only
     help when they are read; this helps when they were not. */
  function snapshot(what) {
    try {
      localStorage.setItem(UNDO_KEY, JSON.stringify({ what: what, when: Date.now(), favs: favs }));
    } catch (e) { /* no room: the action still goes ahead, just without a way back */ }
    showUndo();
  }

  function readUndo() {
    try { return JSON.parse(localStorage.getItem(UNDO_KEY) || 'null'); } catch (e) { return null; }
  }

  function ago(ms) {
    var m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return 'a moment ago';
    if (m === 1) return 'a minute ago';
    if (m < 60) return m + ' minutes ago';
    var h = Math.round(m / 60);
    return h === 1 ? 'an hour ago' : h + ' hours ago';
  }

  function showUndo() {
    var u = readUndo();
    $('#undo-panel').hidden = !u;
    if (u) $('#undo-what').textContent = 'You can put things back as they were before you ' +
      u.what + ', ' + ago(u.when) + '.';
  }

  $('#btn-undo').addEventListener('click', function () {
    var u = readUndo();
    if (!u) return;
    favs = u.favs;
    saveFavs();
    try { localStorage.removeItem(UNDO_KEY); } catch (e) {}
    showUndo();
    openDeck();
    toast('Put back as it was');
  });

  /* ---------------- restore ---------------- */

  /* Further on than, for deciding which copy of a card to keep. Box first,
     then correct answers, then sightings. */
  function progress(c) {
    return (c.box || 1) * 1e6 + (c.right || 0) * 1e3 + (c.seen || 0);
  }

  var pending = null;        // the parsed file, held until a choice is made

  $('#btn-import').addEventListener('click', function () { $('#file-import').click(); });

  $('#file-import').addEventListener('change', function () {
    var f = this.files && this.files[0];
    this.value = '';
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      var data;
      try { data = JSON.parse(reader.result); }
      catch (e) { toast('That file could not be read.'); return; }
      var incoming = data.favourites || data;
      if (!incoming || typeof incoming !== 'object') { toast('That file could not be read.'); return; }
      pending = incoming;
      describeRestore(incoming, data.saved);
    };
    reader.readAsText(f);
  });

  /* Say what the file would do before a single card is written. Restoring an
     old backup used to roll every card in it back, silently. */
  function describeRestore(incoming, saved) {
    var keys = Object.keys(incoming);
    var fresh = 0, forward = 0, back = 0, newest = 0, examples = [];

    keys.forEach(function (k) {
      var theirs = incoming[k], mine = favs[k];
      if (theirs && theirs.last > newest) newest = theirs.last;
      if (!mine) { fresh++; return; }
      var a = progress(mine), b = progress(theirs);
      if (b > a) forward++;
      else if (b < a) {
        back++;
        if (examples.length < 3) {
          examples.push(mine.word + ': box ' + (mine.box || 1) + ' back to box ' + (theirs.box || 1));
        }
      }
    });

    var when = saved ? new Date(saved) : (newest ? new Date(newest) : null);
    var lines = ['This file holds <b>' + keys.length + ' cards</b>' +
      (when ? ', saved <b>' + when.toLocaleDateString(undefined,
        { day: 'numeric', month: 'long' }) + '</b>' : '') + '.'];
    if (fresh) lines.push('<b>' + fresh + '</b> are not in your deck and would be added.');
    if (forward) lines.push('<b>' + forward + '</b> are further on than yours.');
    lines.push(back
      ? '<b class="warnbad">' + back + ' would lose progress</b> if you replace everything.'
      : 'None of them would lose progress.');

    $('#plan-summary').innerHTML = lines.join(' ');
    var ul = $('#plan-examples');
    ul.innerHTML = '';
    examples.forEach(function (t) {
      var li = document.createElement('li');
      li.textContent = t;
      ul.appendChild(li);
    });
    $('#plan-replace').hidden = false;
    $('#restore-plan').hidden = false;
    $('#restore-plan').scrollIntoView({ block: 'center' });
  }

  function applyRestore(mergeOnly) {
    if (!pending) return;
    snapshot('restored a backup');
    var n = 0;
    Object.keys(pending).forEach(function (k) {
      var theirs = pending[k], mine = favs[k];
      if (!mine || !mergeOnly || progress(theirs) > progress(mine)) { favs[k] = theirs; n++; }
    });
    pending = null;
    $('#restore-plan').hidden = true;
    saveFavs();
    openDeck();
    toast(mergeOnly ? 'Merged — ' + n + ' cards taken from the file' : 'Restored ' + n + ' cards');
  }

  $('#plan-merge').addEventListener('click', function () { applyRestore(true); });
  $('#plan-replace').addEventListener('click', function () { applyRestore(false); });
  $('#plan-cancel').addEventListener('click', function () {
    pending = null;
    $('#restore-plan').hidden = true;
    toast('Nothing changed');
  });

  /* ---------------- reset ---------------- */

  /* Two deliberate taps rather than a dialog, which on a phone is tapped
     through without reading. The button says what the second tap does. */
  var armed = 0, disarmTimer = null;

  function disarmReset() {
    armed = 0;
    clearTimeout(disarmTimer);
    var b = $('#btn-reset');
    b.textContent = 'Reset all scores';
    b.classList.remove('armed');
  }

  $('#btn-reset').addEventListener('click', function () {
    if (!armed) {
      armed = 1;
      this.textContent = 'Tap again to clear every score';
      this.classList.add('armed');
      disarmTimer = setTimeout(disarmReset, 5000);
      return;
    }
    disarmReset();
    snapshot('reset your scores');
    Object.keys(favs).forEach(function (k) {
      favs[k].box = 1; favs[k].seen = 0; favs[k].right = 0; favs[k].wrong = 0; favs[k].last = 0;
    });
    saveFavs();
    openDeck();
    toast('Scores reset — you can undo this');
  });

  $('#btn-starter').addEventListener('click', function () {
    if (!confirm('Add about sixty everyday words to your deck?')) return;
    addStarter(true);
  });

  /* Stars a list of slugs, taking the first clip of the first sense for each.
     The starter deck and a pasted list both come through here, so there is one
     place that decides what a card made in bulk looks like.

     The first clip, note, not a chosen one. Starring from a word view is a
     judgement - you watch two or three and keep the clearest. This cannot be,
     and the clip can be swapped afterwards from the word itself. */
  function addSlugs(wanted) {
    var letters = {};
    wanted.forEach(function (s) { letters[letterOf(s)] = true; });
    return Promise.all(Object.keys(letters).map(loadShard)).then(function () {
      var added = 0;
      wanted.forEach(function (slug) {
        var entry = (shards[letterOf(slug)] || {})[slug];
        if (!entry || !entry.senses || !entry.senses.length) return;
        var sense = entry.senses[0];
        var vid = (sense.videos || [])[0];
        if (!vid) return;
        var id = slug + '#' + (vid.id || vid.u);
        if (favs[id]) return;
        favs[id] = newCard(id, entry.word || slug, slug, vid, sense.def || '');
        added++;
      });
      saveFavs();
      renderDeck();
      return added;
    });
  }

  /* ---------------- a pasted list of words ----------------

     A week's vocabulary arrives as a handout or a slide, and starring forty
     words one search at a time is most of the work of keeping a deck. This
     takes the list as it comes.

     What it does NOT do is guess. Everything is shown first - what would be
     added, what is already held, and what the dictionary does not have - and
     nothing is written until that has been read. The last of those three is
     worth as much as the first: it is the list of words that need recording. */

  var bulkPlan = null;          // what the preview offered, awaiting a yes
  var pasteText = '';           // survives the box being rebuilt on every keystroke

  /* Separators a handout actually uses. Never the hyphen-minus: "Break-in"
     and "non-verbal" are single words and splitting on it would lose both.
     Space is conditional - see below. */
  function splitList(text) {
    var s = String(text || '');
    /* A list with no separator in it at all is one long run of words, and
       taking it whole means matching nothing. Only then is a space treated as
       a separator - never otherwise, because a delimited list is full of
       entries that are two words on purpose, and splitting those would turn
       "police officer" into police and officer. */
    var seps = /[\n\r\t,;|\u00b7\u2022\u2023\u25cf\u25aa\u2013\u2014]/;
    var re = seps.test(s) ? /[\n\r\t,;|\u00b7\u2022\u2023\u25cf\u25aa\u2013\u2014]+/ : /\s+/;
    return s.split(re)
      .map(function (t) { return t.replace(/\s+/g, ' ').trim(); })
      /* Punctuation the prose came wrapped in, but not the letters: a bare
         character class would eat the accent off "café". */
      .map(function (t) { return t.replace(/^[.,;:!?"'()[\]]+|[.,;:!?"'()[\]]+$/g, ''); })
      .filter(function (t) { return t && (/[a-z]/i.test(t) || t.length >= 3); });
  }

  /* Sorts a list into what can be starred, what already is, and what is not
     in the dictionary. Matches the spelling first and the slug second, the
     same two ways search looks - so a word filed as "acorns" is still found
     by typing "acorn". */
  function matchList(names) {
    var byWord = Object.create(null), bySlug = Object.create(null);
    for (var i = 0; i < words.length; i++) {
      var k = words[i][0].toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(byWord, k)) byWord[k] = words[i][1];
      bySlug[words[i][1]] = true;
    }
    var have = deckSlugs();
    var seen = Object.create(null);
    var add = [], already = [], missing = [];
    names.forEach(function (name) {
      var low = name.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(seen, low)) return;   // the same word twice
      seen[low] = true;
      var slug = Object.prototype.hasOwnProperty.call(byWord, low) ? byWord[low] : null;
      if (!slug) {
        var sl = low.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        if (sl && Object.prototype.hasOwnProperty.call(bySlug, sl)) slug = sl;
      }
      if (!slug) missing.push(name);
      else if (have[slug]) already.push(name);
      else add.push({ word: name, slug: slug });
    });
    return { add: add, already: already, missing: missing };
  }

  function bulkLine(label, list, n) {
    if (!list.length) return '';
    var shown = list.slice(0, n).join(', ');
    return '<li>' + label + ': ' + esc(shown) + (list.length > n ? ', and ' +
      (list.length - n) + ' more' : '') + '</li>';
  }

  function showBulkPlan() {
    var ta = $('#bulk-text');
    if (!ta) return;
    pasteText = ta.value;
    var names = splitList(pasteText);
    if (!names.length) { toast('Paste some words first'); return; }

    loadWords().then(function () {
      bulkPlan = matchList(names);
      $('#search-results').innerHTML = emptySearch();
      $('#search-results').scrollIntoView({ block: 'start' });
    }).catch(function () { toast('Build the dictionary first (see Settings).'); });
  }

  function hideBulkPlan() {
    bulkPlan = null;
    $('#search-results').innerHTML = emptySearch();
  }

  /* Delegated, because runSearch rewrites this box on every keystroke and a
     listener bound to the button inside it would be thrown away with it. */
  $('#search-results').addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.id) return;
    if (t.id === 'btn-bulk') { showBulkPlan(); return; }
    if (t.id === 'bulk-cancel') { hideBulkPlan(); return; }
    if (t.id === 'bulk-go') {
      if (!bulkPlan || !bulkPlan.add.length) return;
      var wanted = bulkPlan.add.map(function (x) { return x.slug; });
      t.disabled = true;
      t.textContent = 'Adding…';
      addSlugs(wanted).then(function (added) {
        bulkPlan = null;
        pasteText = '';
        $('#search-results').innerHTML = emptySearch();
        toast(added ? 'Added ' + added + ' cards' : 'Nothing to add');
      });
    }
  });

  /* Keep what has been typed, so clearing the search field does not lose it. */
  $('#search-results').addEventListener('input', function (e) {
    if (e.target && e.target.id === 'bulk-text') pasteText = e.target.value;
  });

  /* Stars a list of slugs, taking the first clip of the first sense for each.
     The starter deck and a pasted list both come through here, so there is one
     place that decides what a card made in bulk looks like.

     The first clip, note, not a chosen one. Starring from a word view is a
     judgement - you watch two or three and keep the clearest. This cannot be,
     and the clip can be swapped afterwards from the word itself. */
  function addSlugs(wanted) {
    var letters = {};
    wanted.forEach(function (s) { letters[letterOf(s)] = true; });
    return Promise.all(Object.keys(letters).map(loadShard)).then(function () {
      var added = 0;
      wanted.forEach(function (slug) {
        var entry = (shards[letterOf(slug)] || {})[slug];
        if (!entry || !entry.senses || !entry.senses.length) return;
        var sense = entry.senses[0];
        var vid = (sense.videos || [])[0];
        if (!vid) return;
        var id = slug + '#' + (vid.id || vid.u);
        if (favs[id]) return;
        favs[id] = newCard(id, entry.word || slug, slug, vid, sense.def || '');
        added++;
      });
      saveFavs();
      renderDeck();
      return added;
    });
  }

  function addStarter(announce) {
    return fetch('./data/starter-deck.json')
      .then(function (r) { return r.json(); })
      .then(function (list) { return loadWords().then(function () { return list; }); })
      .then(function (list) {
        var byWord = {};
        words.forEach(function (p) { byWord[p[0].toLowerCase()] = p[1]; });
        var wanted = list.map(function (w) { return byWord[String(w).toLowerCase()]; })
                         .filter(Boolean);
        return addSlugs(wanted).then(function (added) {
          if (announce) toast(added ? 'Added ' + added + ' cards' : 'Already in your deck');
          return added;
        });
      })
      .catch(function () { if (announce) toast('Build the dictionary first (see Settings).'); });
  }

  function reportIndex() {
    fetch('./data/words.json')
      .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
      .then(function (d) {
        $('#idx-status').textContent = (d.count || (d.words || []).length).toLocaleString() +
          ' words available' + (d.generated ? ', last built ' + d.generated.slice(0, 10) : '') + '.';
        if (!settings.starterLoaded && (d.count || 0) > 100) {
          settings.starterLoaded = true;
          saveSettings();
          if (!Object.keys(favs).length) addStarter(false);
        }
      })
      .catch(function () {
        $('#idx-status').textContent = 'Not built yet. Run the Build dictionary action on GitHub, then reload.';
      });
  }

  /* Ask the browser to keep this app's storage out of any automatic clear-out.
     Granted for installed home-screen apps; the deck lives in localStorage either way. */
  function claimStorage() {
    var el = $('#store-status');
    if (!navigator.storage || !navigator.storage.persist) {
      el.textContent = 'Your deck is saved on this device.';
      return;
    }
    navigator.storage.persisted()
      .then(function (already) { return already || navigator.storage.persist(); })
      .then(function (ok) {
        el.textContent = ok
          ? 'Saved on this device and marked as permanent — it will not be cleared automatically.'
          : 'Saved on this device. Add the app to your home screen to make that permanent.';
      })
      .catch(function () { el.textContent = 'Your deck is saved on this device.'; });
  }

  /* How long the last launch took, in the two halves that tell them apart:
     time for the page itself to arrive, which is the service worker and the
     browser's storage, and time to the first paint, which is this file and the
     stylesheet. A slow first number and a fast second one means the delay is
     before the app gets a say.

     The age matters as much as the times. These are measured from when the
     page loaded, and iOS often resumes a web app rather than reloading it, so
     a reading from two hours ago is describing a launch you have forgotten.
     Said out loud, nobody has to wonder. */
  function showLaunch() {
    var el = $('#launch-timing');
    if (!el || !window.performance || !performance.getEntriesByType) return;
    var nav = performance.getEntriesByType('navigation')[0];
    if (!nav) { el.textContent = ''; return; }

    var paint = performance.getEntriesByType('paint').filter(function (p) {
      return p.name === 'first-contentful-paint';
    })[0];

    /* Milliseconds below a second. On a fast connection these are tens of
       milliseconds, and "0.0 s" reads like a broken readout rather than a
       quick one. */
    var secs = function (ms) {
      return ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';
    };
    var age = Date.now() - (performance.timeOrigin || Date.now());
    var mins = Math.round(age / 60000);
    var when = mins < 1 ? 'just now'
      : mins === 1 ? '1 minute ago'
      : mins < 60 ? mins + ' minutes ago'
      : Math.round(mins / 60) + (Math.round(mins / 60) === 1 ? ' hour ago' : ' hours ago');

    var line = 'Loaded ' + when + ': ' + secs(nav.responseEnd) + ' to the page';
    if (paint) line += ', ' + secs(paint.startTime) + ' to the first paint';
    el.textContent = line + '.';
  }

  /* Settings always opens in its safe state: the guarded section shut, the
     reset button unarmed, no half-finished restore on screen. */
  function openSettings() {
    var care = document.querySelector('.care');
    if (care) care.open = false;
    pending = null;
    $('#restore-plan').hidden = true;
    disarmReset();
    showUndo();
    /* Read afresh each time: the count climbs while the backlog is being
       gathered, and a figure from the first visit would be stale. */
    showOffline();
    showLaunch();
  }

  /* ---------------- navigation ---------------- */

  $$('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      var name = tab.dataset.screen;
      $$('.tab').forEach(function (t) { t.classList.toggle('is-on', t === tab); });
      $$('.screen').forEach(function (s) { s.hidden = s.id !== 'screen-' + name; });
      window.scrollTo(0, 0);
      if (name === 'explore') openExplore();
      if (name === 'practise') openPractise();
      if (name === 'deck') openDeck();
      if (name === 'more') openSettings();
    });
  });

  /* ---------------- start ---------------- */

  setMode(settings.mode || 'productive');
  $('#search-results').innerHTML = emptySearch();
  reportIndex();
  claimStorage();
  $('#app-version').textContent = 'Sign Cards, version ' + APP_VERSION + '.';

  if ('serviceWorker' in navigator) {
    /* An update used to need two launches: the worker serves what it has and
       fetches the new release behind it, so the first launch still showed the
       old one. If a worker was already in charge when this page loaded, then
       it handing over means a new release has just taken effect - reload once
       and the version you are looking at is the version you have. */
    if (navigator.serviceWorker.controller) {
      var reloading = false;
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (reloading) return;
        reloading = true;
        window.location.reload();
      });
    }
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').catch(function () {});
    });
  }

  /* The only thing collab.js is given. Deliberately small: the class features
     are a guest here, not a partner, and the app must not come to depend on
     anything they do. It grows only when a step actually needs it to. */
  window.SignCards = {
    version: APP_VERSION,
    toast: toast,

    /* collab.js puts a provider here: { words(), entry(slug) }. app.js never
       learns where any of it comes from, and asks for it defensively, so an
       absent or broken provider leaves the dictionary exactly as it was. */
    provider: null,

    /* collab.js sets this to add its own button to the end of a word view. */
    onWordShown: null,

    /* And this when a search comes back with nothing, to offer adding it. */
    onNoMatch: null,

    /* And this at the end of a list that found something, which may still
       not be the thing you were after. */
    onResultsEnd: null,

    /* And this for each row of the deck, as it is drawn. */
    onDeckRow: null,

    /* Every clip a word has, dictionary and class together, so another one can
       be offered when the one in a card goes away. */
    clipsFor: function (slug) {
      return getEntry(slug).then(function (entry) {
        var out = [];
        ((entry && entry.senses) || []).forEach(function (sense) {
          (sense.videos || []).forEach(function (v) { out.push(v); });
        });
        return out;
      }).catch(function () { return []; });
    },

    /* Swap the clip behind a card and keep everything learnt about it. The id
       carries the clip, so the card has to move keys - but a box, a streak and
       a date last seen are about the word, not the recording of it. */
    replaceCardClip: function (oldId, slug, word, vid, def) {
      var old = favs[oldId];
      if (!old) return null;
      var newId = slug + '#' + (vid.id || vid.u);
      if (newId === oldId) return oldId;
      if (!favs[newId]) {
        var next = newCard(newId, word, slug, vid, def || old.def || '');
        next.box = old.box; next.seen = old.seen; next.right = old.right;
        next.wrong = old.wrong; next.last = old.last; next.added = old.added;
        favs[newId] = next;
      }
      delete favs[oldId];
      saveFavs();
      return newId;
    },

    removeCard: function (id) {
      if (!favs[id]) return false;
      delete favs[id];
      saveFavs();
      return true;
    },

    redrawDeck: function () { openDeck(); },

    /* Does the dictionary already carry this slug? Asked before anything is
       published as a new word, so a word that merely has no video yet is never
       added a second time. */
    hasWord: function (slug) {
      if (!baseWords) return false;
      if (!baseSlugs) {
        baseSlugs = Object.create(null);
        /* Positions, matching rebuildWords. Whichever of the two runs first
           builds the map the other then reads, so they have to agree. */
        for (var i = 0; i < baseWords.length; i++) baseSlugs[baseWords[i][1]] = i;
      }
      return Object.prototype.hasOwnProperty.call(baseSlugs, slug);
    },

    /* Show a word, so a newly published one can be opened straight away. The
       word view lives inside the search screen, so go there first. */
    showWord: function (slug, word) {
      var tab = document.querySelector('.tab[data-screen="search"]');
      if (tab) tab.click();
      openWord(slug, word);
    },

    /* Put a clip in the deck. Same shape as starring one by hand, so a
       published clip is an ordinary card from the moment it exists. */
    addCard: function (slug, word, vid, def) {
      var id = slug + '#' + (vid.id || vid.u);
      if (!favs[id]) {
        favs[id] = newCard(id, word, slug, vid, def || '');
        saveFavs();
      }
      return id;
    },

    /* Called after a sync. Rebuilds the merged word list and redraws whatever
       is on screen, so new words appear without anyone reloading. */
    classChanged: function () {
      rebuildWords();
      /* Explore fills its category list only when the list is empty, so that
         coming back to the tab does not throw away where you were. That guard
         also meant a category could never change once the tab had been opened:
         publish a clip and User content kept whatever count it had when the
         app started. Emptying it here is the one case where the list really is
         out of date, and openExplore below fills it again. */
      var ecat = $('#explore-cat');
      if (ecat) ecat.innerHTML = '';
      var open = document.querySelector('#screens > .screen:not([hidden])');
      var id = open && open.id;
      if (id === 'screen-deck') openDeck();
      else if (id === 'screen-explore') openExplore();
      else if (id === 'screen-practise') openPractise();
      else if (id === 'screen-search' && $('#q').value.trim()) runSearch($('#q').value);
    },
    /* Lent out so a recorded clip is played back by the same component as
       every other clip in the app: a painted first frame rather than a black
       box, muted so iOS will play it inline, and the app's own tap control
       instead of Apple's, which was the first thing asked to go. */
    makeVideo: makeVideo
  };
})();
