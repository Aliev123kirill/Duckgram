/* Duckgram: раздел «Мои подарки»
 * Открывается из настроек (строка «Мои подарки»).
 * Показывает реальные подарки аккаунта: полученные (payments.getSavedStarGifts через appGiftsManager.getProfileGifts)
 * и отправленные (служебные сообщения messageActionStarGift* в истории чатов).
 */
(function(){
  'use strict';

  if(window.__duckgramMyGiftsLoaded) return;
  window.__duckgramMyGiftsLoaded = true;

  var STYLE_ID = 'dg-my-gifts-style';
  var SENT_SCAN_PAGES = 2;
  var SENT_SCAN_CONCURRENCY = 5;
  var SENT_CACHE_TTL = 5 * 60 * 1000;
  var pageLang = (function(){
    try { return (navigator.language || 'ru').toLowerCase(); } catch(e) { return 'ru'; }
  })();
  var isRu = pageLang.indexOf('ru') === 0 || pageLang.indexOf('uk') === 0 || pageLang.indexOf('be') === 0 || pageLang.indexOf('kk') === 0;
  var L = {
    openError: 'Не удалось открыть раздел подарков: ',
    title: 'Мои подарки',
    refresh: 'Обновить',
    close: 'Закрыть',
    receivedTab: 'Полученные',
    sentTab: 'Отправленные',
    loadingReceived: 'Загружаем ваши подарки…',
    loadingSent: 'Проверяем историю чатов…',
    emptyReceivedTitle: 'Полученных подарков пока нет',
    emptyReceivedText: 'Когда вам подарят подарок, он появится здесь.',
    emptySentTitle: 'Отправленных подарков не найдено',
    emptySentText: 'Мы ищем служебные сообщения о подарках в истории ваших чатов. Если подарок был отправлен очень давно в неоткрытый чат, он может не отобразиться.',
    retry: 'Повторить',
    from: 'От',
    to: 'Кому',
    you: 'Вы',
    anonymous: 'Анонимный отправитель',
    anonymousHint: 'Отправитель скрыл своё имя',
    gift: 'Подарок',
    uniqueGift: 'Уникальный подарок',
    badgeUnique: 'Уникальный',
    badgeLimited: 'Лимитированный',
    badgePinned: 'Закреплён',
    badgeAnonymous: 'Аноним',
    badgeRefunded: 'Возвращён',
    badgeConverted: 'Конвертирован',
    badgeUpgraded: 'Улучшен',
    model: 'Модель',
    backdrop: 'Фон',
    pattern: 'Узор',
    receivedShort: 'Получен',
    sentShort: 'Отправлен',
    total: 'Сумма полученных',
    receivedCount: 'Получено',
    sentCount: 'Отправлено',
    scanningChats: 'Проверяем чаты',
    scannedChats: 'Проверено чатов',
    scanError: 'Не удалось проверить часть чатов',
    userFallback: 'Пользователь',
    chatFallback: 'Чат',
    loading: 'Загрузка',
    hint: 'Нажмите на подарок, чтобы увеличить его и прочитать пожелание',
    fromLower: 'от',
    toLower: 'кому',
    dateLabel: 'Дата',
    costLabel: 'Стоимость',
    wishLabel: 'Пожелание',
    noWish: 'Без пожелания',
    tapHint: 'Нажмите, чтобы увеличить и прочитать пожелание'
  };
  if(!isRu){
    L = {
      openError: 'Failed to open gifts: ',
      title: 'My Gifts',
      refresh: 'Refresh',
      close: 'Close',
      receivedTab: 'Received',
      sentTab: 'Sent',
      loadingReceived: 'Loading your gifts…',
      loadingSent: 'Checking chat history…',
      emptyReceivedTitle: 'No received gifts yet',
      emptyReceivedText: 'Gifts you receive will appear here.',
      emptySentTitle: 'No sent gifts found',
      emptySentText: 'Looking for gift service messages in your chat history. Very old gifts in chats that were not loaded may not appear.',
      retry: 'Retry',
      from: 'From',
      to: 'To',
      you: 'You',
      anonymous: 'Anonymous sender',
      anonymousHint: 'The sender hid their name',
      gift: 'Gift',
      uniqueGift: 'Unique gift',
      badgeUnique: 'Unique',
      badgeLimited: 'Limited',
      badgePinned: 'Pinned',
      badgeAnonymous: 'Anonymous',
      badgeRefunded: 'Refunded',
      badgeConverted: 'Converted',
      badgeUpgraded: 'Upgraded',
      model: 'Model',
      backdrop: 'Backdrop',
      pattern: 'Pattern',
      receivedShort: 'Received',
      sentShort: 'Sent',
      total: 'Received value',
      receivedCount: 'Received',
      sentCount: 'Sent',
      scanningChats: 'Checking chats',
      scannedChats: 'Chats checked',
      scanError: 'Some chats could not be checked',
      userFallback: 'User',
      chatFallback: 'Chat',
      loading: 'Loading',
      hint: 'Tap a gift to enlarge it and read the wish',
      fromLower: 'from',
      toLower: 'to',
      dateLabel: 'Date',
      costLabel: 'Value',
      wishLabel: 'Wish',
      noWish: 'No wish',
      tapHint: 'Tap to enlarge and read the wish'
    };
  }

  var state = {
    overlay: null,
    panel: null,
    listEl: null,
    tabsEl: null,
    summaryEl: null,
    detailEl: null,
    activeTab: 'received',
    received: null,
    receivedLoading: false,
    receivedError: null,
    sent: [],
    sentScanned: false,
    sentScanning: false,
    sentError: null,
    sentProgress: {done: 0, total: 0},
    sentFound: 0,
    sentScanToken: 0,
    lastReceivedAt: 0,
    lastSentAt: 0,
    peerCache: Object.create(null),
    i18nLang: ''
  };

  function esc(v){
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getScope(){
    return window.rootScope || null;
  }

  function getManagers(){
    var rs = getScope();
    return rs && rs.managers ? rs.managers : null;
  }

  function getMyId(){
    var rs = getScope();
    return rs ? rs.myId : null;
  }

  function withTimeout(promise, ms, label){
    return new Promise(function(resolve, reject){
      var done = false;
      var timer = setTimeout(function(){
        if(done) return;
        done = true;
        reject(new Error((label || 'operation') + ' timed out'));
      }, ms);
      Promise.resolve(promise).then(function(v){
        if(done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      }, function(e){
        if(done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  function makeEl(tag, className, text){
    var node = document.createElement(tag);
    if(className) node.className = className;
    if(text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function formatDate(unix){
    if(!unix) return '';
    try {
      var d = new Date(unix * 1000);
      var opts = {day: 'numeric', month: 'long', year: 'numeric'};
      var loc = isRu ? 'ru-RU' : (navigator.language || 'en-US');
      return d.toLocaleDateString(loc, opts);
    } catch(e) {
      try { return new Date(unix * 1000).toLocaleDateString(); } catch(_e) { return ''; }
    }
  }

  function formatDateTime(unix){
    if(!unix) return '';
    try {
      var d = new Date(unix * 1000);
      var loc = isRu ? 'ru-RU' : (navigator.language || 'en-US');
      return d.toLocaleString(loc, {day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit'});
    } catch(e) {
      return formatDate(unix);
    }
  }

  function normalizePeerRef(ref){
    if(ref === null || ref === undefined) return null;
    if(typeof ref === 'number' || typeof ref === 'string' || typeof ref === 'bigint'){
      var s = String(ref);
      return {id: s, isChat: s.charAt(0) === '-'};
    }
    if(typeof ref === 'object'){
      if(ref.user_id !== undefined && ref.user_id !== null) return {id: String(ref.user_id), isChat: false};
      if(ref.channel_id !== undefined && ref.channel_id !== null) return {id: String(ref.channel_id), isChat: true};
      if(ref.chat_id !== undefined && ref.chat_id !== null) return {id: String(ref.chat_id), isChat: true};
      if(ref.id !== undefined && typeof ref.id !== 'object' && ref.id !== null){
        var sid = String(ref.id);
        return {id: sid, isChat: sid.charAt(0) === '-' || ref._ === 'peerChannel' || ref._ === 'peerChat'};
      }
      try {
        if(typeof ref.toUserId === 'function') return {id: String(ref.toUserId()), isChat: false};
        if(typeof ref.toChatId === 'function') return {id: String(ref.toChatId()), isChat: true};
      } catch(e) {}
      if(ref.peerId !== undefined) return normalizePeerRef(ref.peerId);
    }
    return null;
  }

  function extractUsername(obj){
    if(!obj) return '';
    try {
      if(Array.isArray(obj.usernames)){
        var active = obj.usernames.filter(function(u){ return u && u.pFlags && u.pFlags.active; });
        var pick = active[0] || obj.usernames[0];
        if(pick && pick.username) return String(pick.username);
      }
      if(obj.username) return String(obj.username);
    } catch(e) {}
    return '';
  }

  function formatObjName(obj, fallbackId){
    if(!obj) return fallbackId ? (L.userFallback + ' #' + fallbackId) : L.userFallback;
    var name = '';
    try {
      if(obj.first_name) name = [obj.first_name, obj.last_name || ''].join(' ').trim();
      else if(obj.title) name = String(obj.title);
      else if(obj.name) name = String(obj.name);
    } catch(e) {}
    if(!name) name = obj.username ? ('@' + obj.username) : (fallbackId ? (L.userFallback + ' #' + fallbackId) : L.userFallback);
    return name;
  }

  function getGiftRaw(item){
    if(!item) return {};
    if(item.raw) return item.raw;
    if(item.gift && item.gift.raw) return item.gift.raw;
    if(item.gift) return item.gift;
    return item;
  }

  async function resolvePeerInfoPlain(peerRef){
    var norm = normalizePeerRef(peerRef);
    if(!norm || !norm.id) return null;
    var myId = getMyId();
    if(myId !== null && myId !== undefined && String(norm.id) === String(myId)){
      return {id: String(myId), name: L.you, username: '', isSelf: true};
    }
    var cacheKey = (norm.isChat ? 'c:' : 'u:') + norm.id;
    var cached = state.peerCache[cacheKey];
    if(cached && typeof cached.then !== 'function') return cached;
    var M = getManagers();
    if(!M) return {id: norm.id, name: formatObjName(null, norm.id), username: ''};
    var obj = null;
    var attempts = [];
    if(norm.isChat){
      var rawChatId = norm.id.replace(/^-100/, '').replace(/^-/, '');
      if(M.appChatsManager && typeof M.appChatsManager.getChat === 'function'){
        attempts.push(function(){ return M.appChatsManager.getChat(rawChatId); });
      }
      if(M.appChatsManager && typeof M.appChatsManager.getChat === 'function'){
        attempts.push(function(){ return M.appChatsManager.getChat(norm.id); });
      }
      if(M.appPeersManager && typeof M.appPeersManager.getPeer === 'function'){
        attempts.push(function(){ return M.appPeersManager.getPeer(norm.id); });
      }
      if(M.appUsersManager && typeof M.appUsersManager.getUser === 'function'){
        attempts.push(function(){ return M.appUsersManager.getUser(rawChatId); });
      }
    } else {
      if(M.appUsersManager && typeof M.appUsersManager.getUser === 'function'){
        attempts.push(function(){ return M.appUsersManager.getUser(norm.id); });
      }
      if(M.appPeersManager && typeof M.appPeersManager.getPeer === 'function'){
        attempts.push(function(){ return M.appPeersManager.getPeer(norm.id); });
      }
    }
    for(var i = 0; i < attempts.length && !obj; i++){
      try {
        var val = await attempts[i]();
        if(val && typeof val === 'object') obj = val;
      } catch(e) {}
    }
    var info = {
      id: norm.id,
      name: formatObjName(obj, norm.id),
      username: extractUsername(obj),
      isSelf: false
    };
    if(!obj && norm.isChat) info.name = L.chatFallback + ' #' + norm.id;
    state.peerCache[cacheKey] = info;
    return info;
  }

  function getStickerDoc(item){
    if(!item) return null;
    var raw = getGiftRaw(item);
    var candidates = [];
    function pushDoc(d){
      if(d && typeof d === 'object' && (d._ === 'document' || d.id !== undefined)) candidates.push(d);
    }
    if(item.sticker) pushDoc(item.sticker);
    if(item.sticker && item.sticker.document) pushDoc(item.sticker.document);
    if(raw.sticker) pushDoc(raw.sticker);
    if(raw.sticker && raw.sticker.document) pushDoc(raw.sticker.document);
    if(item.collectibleAttributes && item.collectibleAttributes.model) pushDoc(item.collectibleAttributes.model.document);
    if(raw.attributes && Array.isArray(raw.attributes)){
      var model = raw.attributes.find(function(a){ return a && (a._ === 'starGiftAttributeModel' || a._ === 'starGiftAttributeOriginalDetails'); });
      if(model) pushDoc(model.document);
    }
    for(var i = 0; i < candidates.length; i++){
      var d = candidates[i];
      if(d && d.id !== undefined) return d;
    }
    return null;
  }

  function getGiftEmoji(item){
    var raw = getGiftRaw(item);
    try {
      if(raw && raw.sticker){
        if(raw.sticker.stickerEmojiRaw) return raw.sticker.stickerEmojiRaw;
        if(raw.sticker.alt) return raw.sticker.alt;
        if(Array.isArray(raw.sticker.attributes)){
          var ce = raw.sticker.attributes.find(function(a){ return a && a._ === 'documentAttributeCustomEmoji' && a.alt; });
          if(ce && ce.alt) return ce.alt;
        }
      }
      if(item && item.sticker){
        if(item.sticker.stickerEmojiRaw) return item.sticker.stickerEmojiRaw;
        if(item.sticker.alt) return item.sticker.alt;
      }
      if(item && item.collectibleAttributes){
        var m = item.collectibleAttributes.model;
        if(m && m.rarity && m.rarity.emoticon) return m.rarity.emoticon;
      }
    } catch(e) {}
    return '🎁';
  }

  function getUniqueAttributes(item){
    var raw = getGiftRaw(item);
    var ca = item && item.collectibleAttributes ? item.collectibleAttributes : {};
    var out = [];
    try {
      var model = ca.model;
      var backdrop = ca.backdrop;
      var pattern = ca.pattern;
      if(raw && Array.isArray(raw.attributes)){
        if(!model) model = raw.attributes.find(function(a){ return a && a._ === 'starGiftAttributeModel'; });
        if(!backdrop) backdrop = raw.attributes.find(function(a){ return a && a._ === 'starGiftAttributeBackdrop'; });
        if(!pattern) pattern = raw.attributes.find(function(a){ return a && a._ === 'starGiftAttributePattern'; });
      }
      if(model && model.name) out.push(L.model + ': ' + model.name);
      if(backdrop && backdrop.name) out.push(L.backdrop + ': ' + backdrop.name);
      if(pattern && pattern.name) out.push(L.pattern + ': ' + pattern.name);
    } catch(e) {}
    return out;
  }

  function getGiftBadges(item){
    var raw = getGiftRaw(item) || {};
    var saved = item && item.saved ? item.saved : {};
    var flags = saved.pFlags || {};
    var badges = [];
    if(raw._ === 'starGiftUnique') badges.push(L.badgeUnique);
    if(raw.pFlags && raw.pFlags.limited) badges.push(L.badgeLimited);
    if(raw.num !== undefined && raw.num !== null && raw._ === 'starGiftUnique') badges.push('#' + raw.num);
    if(flags.pinned_to_top) badges.push(L.badgePinned);
    if(flags.refunded) badges.push(L.badgeRefunded);
    if(flags.converted) badges.push(L.badgeConverted);
    if(flags.upgraded) badges.push(L.badgeUpgraded);
    if(flags.name_hidden) badges.push(L.badgeAnonymous);
    return badges;
  }

  function getGiftTitle(item){
    var raw = getGiftRaw(item) || {};
    if(raw.title) return String(raw.title);
    if(raw._ === 'starGiftUnique') return L.uniqueGift;
    return L.gift;
  }

  function getGiftMessage(item){
    if(!item) return '';
    if(item.message) return String(item.message);
    var saved = item.saved || {};
    if(saved.message && saved.message.text) return String(saved.message.text);
    var raw = getGiftRaw(item) || {};
    try {
      if(raw.attributes && Array.isArray(raw.attributes)){
        var orig = raw.attributes.find(function(a){ return a && a._ === 'starGiftAttributeOriginalDetails'; });
        if(orig && orig.message && orig.message.text) return String(orig.message.text);
      }
    } catch(e) {}
    return '';
  }

  function normalizeReceived(g, myId){
    var raw = (g && g.raw) || {};
    var saved = (g && g.saved) || {};
    var date = saved.date || 0;
    var value = 0;
    try { value = Number(saved.stars !== undefined ? saved.stars : raw.stars) || 0; } catch(e) { value = 0; }
    var item = {
      key: 'r:' + String(saved.msg_id !== undefined ? saved.msg_id : (raw.id !== undefined ? raw.id : Math.random())),
      direction: 'in',
      origGift: g,
      raw: raw,
      saved: saved,
      sticker: g && g.sticker ? g.sticker : null,
      collectibleAttributes: g && g.collectibleAttributes ? g.collectibleAttributes : null,
      date: date,
      value: value,
      message: getGiftMessage({raw: raw, saved: saved}),
      fromPeer: saved.from_id || null,
      toPeer: myId,
      msgId: saved.msg_id
    };
    item.stickerDoc = getStickerDoc(item);
    return item;
  }

  function normalizeSent(m, wrapped, peerId, myId){
    var action = (m && m.action) || {};
    var saved = (wrapped && wrapped.saved) || {};
    var raw = (wrapped && wrapped.raw) || action.gift || {};
    if(!raw || typeof raw !== 'object') raw = {};
    if(!raw._ && action._ === 'messageActionStarGiftUnique') raw._ = 'starGiftUnique';
    var date = saved.date || (m && m.date) || 0;
    var value = 0;
    try {
      value = Number(saved.stars !== undefined ? saved.stars : (action.gift && action.gift.stars !== undefined ? action.gift.stars : raw.stars)) || 0;
    } catch(e) { value = 0; }
    var message = '';
    if(saved.message && saved.message.text) message = String(saved.message.text);
    else if(action.message && action.message.text) message = String(action.message.text);
    else if(raw.collectibleAttributes && raw.collectibleAttributes.original && raw.collectibleAttributes.original.message && raw.collectibleAttributes.original.message.text){
      message = String(raw.collectibleAttributes.original.message.text);
    }
    // Доп. поля уникального подарка из messageActionStarGiftUnique, если обёртка не дала raw.
    try {
      if(raw._ === 'starGiftUnique'){
        if(!raw.title && action.title) raw.title = action.title;
        if(raw.slug === undefined && action.slug !== undefined) raw.slug = action.slug;
        if(raw.num === undefined && action.num !== undefined) raw.num = action.num;
      }
    } catch(e) {}
    var item = {
      key: 's:' + String(peerId) + ':' + String(m && m.id),
      direction: (m && m.pFlags && m.pFlags.out) ? 'out' : 'in',
      origGift: null,
      raw: raw,
      saved: saved,
      sticker: wrapped && wrapped.sticker ? wrapped.sticker : null,
      collectibleAttributes: wrapped && wrapped.collectibleAttributes ? wrapped.collectibleAttributes : null,
      date: date,
      value: value,
      message: message,
      fromPeer: saved.from_id || myId,
      toPeer: peerId,
      peerId: peerId,
      msgId: m && m.id,
      actionType: action._
    };
    item.stickerDoc = getStickerDoc(item);
    var wrappedOk = wrapped && typeof wrapped === 'object' && wrapped.raw && wrapped.saved;
    if(wrappedOk){
      item.origGift = wrapped;
    } else {
      var isOut = !!(m && m.pFlags && m.pFlags.out);
      var ownerId = raw._ === 'starGiftUnique' && raw.owner_id !== undefined ? raw.owner_id : (isOut ? myId : (peerId || myId));
      item.origGift = {
        type: 'stargift',
        raw: raw,
        sticker: item.sticker,
        collectibleAttributes: item.collectibleAttributes,
        ownerId: ownerId,
        isIncoming: !isOut,
        input: isOut ? undefined : {_: 'inputSavedStarGiftUser', msg_id: m && m.id},
        saved: {
          _: 'savedStarGift',
          pFlags: (saved && saved.pFlags) || {},
          from_id: (saved && saved.from_id) || (isOut ? myId : peerId),
          date: date,
          gift: raw,
          message: message ? {_: 'textWithEntities', text: message} : undefined,
          msg_id: (saved && saved.msg_id !== undefined) ? saved.msg_id : (m && m.id),
          convert_stars: raw.convert_stars,
          upgrade_stars: raw.upgrade_stars,
          saved_id: saved && saved.saved_id,
          prepaid_upgrade_hash: saved && saved.prepaid_upgrade_hash
        }
      };
      item.saved = item.origGift.saved;
    }
    return item;
  }

  function ensureStyles(){
    if(document.getElementById(STYLE_ID)) return;
    var css = [
      '.dg-gifts-overlay{position:fixed;inset:0;z-index:3;display:none;justify-content:flex-end;align-items:stretch;padding:0;background:rgba(0,0,0,.42);font-family:inherit;color:var(--primary-text-color,#fff)}',
      '.dg-gifts-overlay.dg-open{display:flex}',
      '.dg-gifts-panel{width:min(392px,100vw);height:100%;max-height:100%;display:flex;flex-direction:column;overflow:hidden;border-radius:14px 0 0 14px;border:1px solid rgba(255,255,255,.1);border-right:0;background:var(--surface-color,#1d2736);box-shadow:-12px 0 40px rgba(0,0,0,.42),0 0 0 1px rgba(0,0,0,.15);color:var(--primary-text-color,#fff);animation:dgGiftsSlide .22s cubic-bezier(.2,.7,.2,1)}',
      'body.night .dg-gifts-panel,body.theme-dark .dg-gifts-panel{background:var(--surface-color,#1d2736)}',
      '@keyframes dgGiftsSlide{from{transform:translateX(28px);opacity:.6}to{transform:none;opacity:1}}',
      '.dg-gifts-head{display:flex;align-items:center;gap:10px;padding:14px 14px 10px;border-bottom:1px solid rgba(255,255,255,.07)}',
      '.dg-gifts-head-icon{width:36px;height:36px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:21px;background:linear-gradient(135deg,rgba(255,193,7,.28),rgba(255,109,0,.16));flex:none}',
      '.dg-gifts-head-main{min-width:0;flex:1}',
      '.dg-gifts-title{font-size:1.14rem;font-weight:700;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dg-gifts-summary{font-size:.76rem;opacity:.72;margin-top:3px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dg-gifts-head-actions{display:flex;align-items:center;gap:6px;flex:none}',
      '.dg-gifts-btn{appearance:none;border:0;cursor:pointer;font:inherit;color:inherit;background:rgba(255,255,255,.09);border-radius:10px;height:34px;padding:0 12px;display:inline-flex;align-items:center;justify-content:center;gap:6px;font-size:.85rem;font-weight:600;transition:background .15s,transform .1s}',
      '.dg-gifts-btn:hover{background:rgba(255,255,255,.15)}',
      '.dg-gifts-btn:active{transform:scale(.96)}',
      '.dg-gifts-btn.dg-icon-only{width:34px;padding:0;font-size:1.02rem}',
      '.dg-gifts-btn[disabled]{opacity:.55;pointer-events:none}',
      '.dg-gifts-tabs{display:flex;gap:4px;padding:6px 12px 0;border-bottom:1px solid rgba(255,255,255,.07)}',
      '.dg-gifts-tab{appearance:none;border:0;background:transparent;color:var(--secondary-text-color,#9aa6b8);font:inherit;font-size:.86rem;font-weight:600;padding:10px;cursor:pointer;border-bottom:2px solid transparent;display:inline-flex;align-items:center;gap:6px;transition:color .15s,border-color .15s}',
      '.dg-gifts-tab:hover{color:var(--primary-text-color,#fff)}',
      '.dg-gifts-tab.dg-active{color:var(--primary-color,#3390ec);border-bottom-color:var(--primary-color,#3390ec)}',
      '.dg-gifts-tab-count{font-size:.68rem;font-weight:700;min-width:19px;height:19px;padding:0 5px;border-radius:10px;background:rgba(255,255,255,.1);display:inline-flex;align-items:center;justify-content:center;color:inherit}',
      '.dg-gifts-tab.dg-active .dg-gifts-tab-count{background:rgba(51,144,236,.22)}',
      '.dg-gifts-hint{padding:8px 14px;font-size:.74rem;line-height:1.35;opacity:.62;border-bottom:1px solid rgba(255,255,255,.05)}',
      '.dg-gifts-body{flex:1;min-height:0;overflow:auto;padding:12px 12px 18px;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.1) transparent}',
      '.dg-gifts-body::-webkit-scrollbar{width:7px}',
      '.dg-gifts-body::-webkit-scrollbar-thumb{background:rgba(255,255,255,.14);border-radius:4px}',
      '.dg-gifts-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}',
      '.dg-gifts-tile{appearance:none;font:inherit;color:inherit;cursor:pointer;position:relative;display:flex;flex-direction:column;gap:5px;padding:5px 5px 7px;border-radius:14px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.07);text-align:center;min-width:0;transition:background .15s,border-color .15s,transform .12s}',
      '.dg-gifts-tile:hover{background:rgba(255,255,255,.09);border-color:rgba(255,255,255,.16);transform:translateY(-1px)}',
      '.dg-gifts-tile:active{transform:scale(.97)}',
      '.dg-gifts-tile:focus-visible{outline:2px solid var(--primary-color,#3390ec);outline-offset:2px}',
      '.dg-gifts-tile-sticker{position:relative;width:100%;aspect-ratio:1/1;border-radius:12px;display:flex;align-items:center;justify-content:center;overflow:hidden;background:radial-gradient(circle at 50% 38%,rgba(255,255,255,.16),rgba(255,255,255,.03) 72%);font-size:34px;line-height:1;flex:none}',
      '.dg-gifts-tile-sticker-inner{position:relative;width:78%;height:78%;display:flex;align-items:center;justify-content:center;overflow:hidden;pointer-events:none}',
      '.dg-gifts-tile-sticker-inner canvas,.dg-gifts-tile-sticker-inner svg,.dg-gifts-tile-sticker-inner img,.dg-gifts-tile-sticker-inner video{position:absolute!important;inset:0!important;width:100%!important;height:100%!important;max-width:100%!important;max-height:100%!important;margin:0!important;transform:none!important;object-fit:contain!important;border-radius:0!important}',
      '.dg-gifts-tile-emoji{font-size:38px;line-height:1}',
      '.dg-gifts-tile-badge{position:absolute;top:4px;left:4px;z-index:2;font-size:.54rem;font-weight:700;line-height:1;padding:3px 5px;border-radius:6px;background:rgba(0,0,0,.55);color:#dce6f2;white-space:nowrap;pointer-events:none}',
      '.dg-gifts-tile-badge.dg-unique{background:linear-gradient(135deg,rgba(255,193,7,.42),rgba(255,109,0,.34));color:#ffe19a}',
      '.dg-gifts-tile-badge.dg-extra{top:24px}',
      '.dg-gifts-tile-wish{position:absolute;top:4px;right:4px;z-index:2;width:20px;height:20px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:11px;line-height:1;background:rgba(51,144,236,.85);color:#fff;pointer-events:none;box-shadow:0 2px 6px rgba(0,0,0,.3)}',
      '.dg-gifts-tile-name{font-size:.74rem;font-weight:700;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}',
      '.dg-gifts-tile-sub{font-size:.66rem;line-height:1.25;opacity:.72;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;margin-top:-1px}',
      '.dg-gifts-tile-sub.dg-anon{font-style:italic}',
      '.dg-gifts-tile-meta{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:2px 6px;font-size:.63rem;line-height:1.2}',
      '.dg-gifts-tile-price{font-weight:700;color:#ffd166;white-space:nowrap}',
      '.dg-gifts-tile-date{opacity:.62;white-space:nowrap}',
      '.dg-gifts-tile-msg{margin-top:1px;padding:3px 5px;border-radius:6px;background:rgba(51,144,236,.12);color:#a9d2ff;font-size:.63rem;line-height:1.28;text-align:left;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;max-width:100%}',
      '.dg-gifts-state{padding:34px 16px;text-align:center;color:var(--secondary-text-color,#aab4c4)}',
      '.dg-gifts-state-icon{font-size:44px;margin-bottom:10px;line-height:1}',
      '.dg-gifts-state-title{font-size:1rem;font-weight:700;color:var(--primary-text-color,#fff);margin-bottom:6px}',
      '.dg-gifts-state-text{font-size:.85rem;line-height:1.5;max-width:460px;margin:0 auto 14px;opacity:.8}',
      '.dg-gifts-spinner{width:28px;height:28px;border-radius:50%;border:3px solid rgba(255,255,255,.16);border-top-color:var(--primary-color,#3390ec);animation:dgGiftsSpin .8s linear infinite;margin:0 auto 12px}',
      '@keyframes dgGiftsSpin{to{transform:rotate(360deg)}}',
      '.dg-gifts-progress{font-size:.8rem;opacity:.75;margin-top:4px}',
      '.dg-gifts-progress-bar{height:4px;border-radius:3px;background:rgba(255,255,255,.1);overflow:hidden;max-width:300px;margin:10px auto 0}',
      '.dg-gifts-progress-bar>i{display:block;height:100%;width:0;background:var(--primary-color,#3390ec);transition:width .2s}',
      '.dg-gifts-detail-overlay{position:fixed;inset:0;z-index:100001;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(0,0,0,.55);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);color:var(--primary-text-color,#fff)}',
      '.dg-gifts-detail{width:min(420px,100%);max-height:calc(100vh - 40px);overflow:auto;border-radius:18px;background:var(--surface-color,#1d2736);border:1px solid rgba(255,255,255,.1);box-shadow:0 24px 70px rgba(0,0,0,.55);color:var(--primary-text-color,#fff);padding:18px}',
      '.dg-gifts-detail-head{display:flex;align-items:flex-start;gap:10px;margin-bottom:12px}',
      '.dg-gifts-detail-title{font-size:1.05rem;font-weight:700;flex:1;line-height:1.3;display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-width:0}',
      '.dg-gifts-detail-sticker{position:relative;width:164px;height:164px;margin:0 auto 14px;border-radius:20px;display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at 50% 35%,rgba(255,255,255,.16),rgba(255,255,255,.03) 72%);overflow:hidden}',
      '.dg-gifts-detail-sticker-inner{position:relative;width:120px;height:120px;display:flex;align-items:center;justify-content:center;overflow:hidden}',
      '.dg-gifts-detail-sticker-inner canvas,.dg-gifts-detail-sticker-inner svg,.dg-gifts-detail-sticker-inner img,.dg-gifts-detail-sticker-inner video{position:absolute!important;inset:0!important;width:100%!important;height:100%!important;max-width:100%!important;max-height:100%!important;margin:0!important;transform:none!important;object-fit:contain!important;border-radius:0!important}',
      '.dg-gifts-detail-rows{display:flex;flex-direction:column;gap:6px;font-size:.86rem;margin-top:8px}',
      '.dg-gifts-detail-row{display:flex;gap:10px;line-height:1.4}',
      '.dg-gifts-detail-label{flex:none;width:92px;opacity:.62}',
      '.dg-gifts-detail-value{flex:1;min-width:0;word-break:break-word}',
      '.dg-gifts-detail-value.dg-anon{font-style:italic;opacity:.85}',
      '.dg-gifts-detail-badge{font-size:.64rem;font-weight:700;line-height:1;padding:4px 6px;border-radius:7px;background:rgba(255,255,255,.1);color:var(--secondary-text-color,#b7c1d0);white-space:nowrap}',
      '.dg-gifts-detail-badge.dg-unique{background:linear-gradient(135deg,rgba(255,193,7,.3),rgba(255,109,0,.22));color:#ffd77a}',
      '.dg-gifts-detail-hint{font-size:.74rem;opacity:.62;line-height:1.35;margin-top:6px}',
      '.dg-gifts-detail-msg{margin-top:12px;padding:10px 12px;border-left:3px solid var(--primary-color,#3390ec);border-radius:0 10px 10px 0;background:rgba(51,144,236,.1);font-size:.88rem;line-height:1.45;white-space:pre-wrap;word-break:break-word}',
      '.dg-gifts-detail-actions{display:flex;justify-content:flex-end;margin-top:14px}',
      '@media (max-width:620px){.dg-gifts-head{padding:12px 12px 10px;gap:8px}.dg-gifts-head-icon{width:32px;height:32px;font-size:18px}.dg-gifts-title{font-size:1.06rem}.dg-gifts-body{padding:10px 10px 16px}.dg-gifts-grid{gap:6px}.dg-gifts-detail{padding:14px}.dg-gifts-detail-label{width:80px}}'
    ].join('\n');

    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function ensurePanel(){
    if(state.overlay) return state.overlay;
    ensureStyles();
    var overlay = makeEl('div', 'dg-gifts-overlay');
    overlay.id = 'dg-gifts-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');

    var panel = makeEl('div', 'dg-gifts-panel');
    panel.id = 'dg-gifts-panel';

    var head = makeEl('div', 'dg-gifts-head');
    var icon = makeEl('div', 'dg-gifts-head-icon', '🎁');
    var headMain = makeEl('div', 'dg-gifts-head-main');
    var title = makeEl('div', 'dg-gifts-title', L.title);
    var summary = makeEl('div', 'dg-gifts-summary', '');
    summary.id = 'dg-gifts-summary';
    headMain.appendChild(title);
    headMain.appendChild(summary);

    var actions = makeEl('div', 'dg-gifts-head-actions');
    var refreshBtn = makeEl('button', 'dg-gifts-btn dg-icon-only');
    refreshBtn.id = 'dg-gifts-refresh';
    refreshBtn.type = 'button';
    refreshBtn.title = L.refresh;
    refreshBtn.setAttribute('aria-label', L.refresh);
    refreshBtn.innerHTML = '<span aria-hidden="true">⟳</span>';
    refreshBtn.addEventListener('click', function(){ refreshAll(); });
    var closeBtn = makeEl('button', 'dg-gifts-btn dg-icon-only', '✕');
    closeBtn.type = 'button';
    closeBtn.title = L.close;
    closeBtn.setAttribute('aria-label', L.close);
    closeBtn.addEventListener('click', function(){ closeMyGifts(); });
    actions.appendChild(refreshBtn);
    actions.appendChild(closeBtn);

    head.appendChild(icon);
    head.appendChild(headMain);
    head.appendChild(actions);

    var tabs = makeEl('div', 'dg-gifts-tabs');
    tabs.id = 'dg-gifts-tabs';
    var hint = makeEl('div', 'dg-gifts-hint', L.hint);
    var body = makeEl('div', 'dg-gifts-body');
    body.id = 'dg-gifts-body';

    panel.appendChild(head);
    panel.appendChild(tabs);
    panel.appendChild(hint);
    panel.appendChild(body);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    overlay.addEventListener('click', function(e){
      if(e.target === overlay) closeMyGifts();
    });

    state.overlay = overlay;
    state.panel = panel;
    state.listEl = body;
    state.tabsEl = tabs;
    state.summaryEl = summary;
    return overlay;
  }

  function buildTabs(){
    var tabs = state.tabsEl;
    if(!tabs) return;
    tabs.textContent = '';
    var recCount = state.received ? state.received.length : (state.receivedLoading ? '…' : '0');
    var sentCount = state.sentScanned ? state.sent.length : (state.sentScanning ? '…' : '0');
    var defs = [
      {id: 'received', label: L.receivedTab, count: recCount},
      {id: 'sent', label: L.sentTab, count: sentCount}
    ];
    defs.forEach(function(def){
      var btn = makeEl('button', 'dg-gifts-tab' + (state.activeTab === def.id ? ' dg-active' : ''));
      btn.type = 'button';
      btn.dataset.tab = def.id;
      btn.appendChild(makeEl('span', '', def.label));
      btn.appendChild(makeEl('span', 'dg-gifts-tab-count', String(def.count)));
      btn.addEventListener('click', function(){
        if(state.activeTab === def.id) return;
        state.activeTab = def.id;
        render();
        if(def.id === 'sent') ensureSent(false);
      });
      tabs.appendChild(btn);
    });
  }

  function renderSummary(){
    var el = state.summaryEl;
    if(!el) return;
    var parts = [];
    var recCount = state.received ? state.received.length : null;
    var sentCount = state.sentScanned ? state.sent.length : null;
    parts.push(L.receivedCount + ': ' + (recCount === null ? '…' : recCount));
    if(state.sentScanning) parts.push(L.sentCount + ': …');
    else parts.push(L.sentCount + ': ' + (sentCount === null ? '—' : sentCount));
    if(state.received && state.received.length){
      var total = 0;
      state.received.forEach(function(it){ total += Number(it.value) || 0; });
      if(total > 0) parts.push(L.total + ': ' + total + ' ⭐');
    }
    el.textContent = parts.join(' · ');
    el.title = el.textContent;
  }

  function clearNode(node){
    if(!node) return;
    while(node.firstChild) node.removeChild(node.firstChild);
  }

  function makeEmptyState(icon, title, text, actionLabel, actionFn){
    var box = makeEl('div', 'dg-gifts-state');
    box.appendChild(makeEl('div', 'dg-gifts-state-icon', icon));
    if(title) box.appendChild(makeEl('div', 'dg-gifts-state-title', title));
    if(text) box.appendChild(makeEl('div', 'dg-gifts-state-text', text));
    if(actionLabel && actionFn){
      var btn = makeEl('button', 'dg-gifts-btn', actionLabel);
      btn.type = 'button';
      btn.addEventListener('click', actionFn);
      box.appendChild(btn);
    }
    return box;
  }

  function makeSpinnerState(text, progressEl){
    var box = makeEl('div', 'dg-gifts-state');
    box.appendChild(makeEl('div', 'dg-gifts-spinner'));
    box.appendChild(makeEl('div', 'dg-gifts-state-title', text || L.loading));
    if(progressEl) box.appendChild(progressEl);
    return box;
  }

  function makeProgressEl(){
    var wrap = makeEl('div', 'dg-gifts-progress');
    wrap.id = 'dg-gifts-progress-wrap';
    var text = makeEl('div', 'dg-gifts-progress-text', '');
    text.id = 'dg-gifts-progress-text';
    var bar = makeEl('div', 'dg-gifts-progress-bar');
    bar.id = 'dg-gifts-progress-bar';
    var fill = makeEl('i', '');
    fill.id = 'dg-gifts-progress-fill';
    bar.appendChild(fill);
    wrap.appendChild(text);
    wrap.appendChild(bar);
    return wrap;
  }

  function updateSentProgressUI(){
    var text = document.getElementById('dg-gifts-progress-text');
    var fill = document.getElementById('dg-gifts-progress-fill');
    var p = state.sentProgress || {done: 0, total: 0};
    var label = L.scannedChats + ': ' + p.done + ' / ' + p.total + ' · ' + L.scanningChats + '…';
    if(text) text.textContent = label + ' · ' + L.sentCount + ': ' + state.sentFound;
    if(fill) fill.style.width = (p.total ? Math.round((p.done / p.total) * 100) : 0) + '%';
  }

  function updateSummaryOnly(){
    try { renderSummary(); } catch(e) {}
  }

  function fullPeerName(info){
    if(!info) return '—';
    var name = info.name || L.userFallback;
    return info.username ? (name + ' (@' + info.username + ')') : name;
  }

  function formatShortDate(unix){
    if(!unix) return '';
    try {
      var d = new Date(unix * 1000);
      var dd = String(d.getDate()).padStart(2, '0');
      var mm = String(d.getMonth() + 1).padStart(2, '0');
      return dd + '.' + mm + '.' + d.getFullYear();
    } catch(e) { return ''; }
  }

  function fallbackSticker(holder, emoji, size){
    try {
      size = size || 64;
      clearNode(holder);
      holder.style.width = '';
      holder.style.height = '';
      holder.textContent = emoji || '🎁';
      holder.style.fontSize = Math.round(size * 0.56) + 'px';
      holder.style.display = 'flex';
      holder.style.alignItems = 'center';
      holder.style.justifyContent = 'center';
      holder.style.width = size + 'px';
      holder.style.height = size + 'px';
    } catch(e) {}
  }

  function renderStickerInto(holder, doc, size, emojiFallback){
    var emoji = emojiFallback || '🎁';
    if(!emojiFallback){
      try { emoji = getGiftEmoji({raw: {sticker: doc}}) || '🎁'; } catch(e) {}
    }
    var fn = window.__duckgramWrapSticker;
    if(typeof fn !== 'function'){
      fallbackSticker(holder, emoji, size);
      return;
    }
    try {
      holder.innerHTML = '';
      var p = fn({doc: doc, div: holder, width: size, height: size, play: true, loop: true, useCache: true});
      if(p && typeof p.catch === 'function'){
        p.catch(function(){ fallbackSticker(holder, emoji, size); });
      }
      setTimeout(function(){
        if(!holder.firstChild && !holder.textContent) fallbackSticker(holder, emoji, size);
      }, 1400);
    } catch(e) {
      fallbackSticker(holder, emoji, size);
    }
  }

  function renderTileSticker(box, item, size){
    var doc = item.stickerDoc;
    var emoji = getGiftEmoji(item);
    if(doc){
      var holder = makeEl('div', 'dg-gifts-tile-sticker-inner');
      box.appendChild(holder);
      renderStickerInto(holder, doc, size, emoji);
    } else {
      box.appendChild(makeEl('div', 'dg-gifts-tile-emoji', emoji));
    }
  }

  function buildGiftTile(item){
    var raw = getGiftRaw(item) || {};
    var title = getGiftTitle(item);
    var hiddenSender = item.direction === 'in' && item.saved && item.saved.pFlags && item.saved.pFlags.name_hidden;
    var fromName = hiddenSender ? L.anonymous : fullPeerName(item.fromInfo);
    var toName = item.direction === 'in' ? L.you : fullPeerName(item.toInfo);
    var personPrefix = item.direction === 'in' ? L.fromLower : L.toLower;
    var personName = item.direction === 'in' ? fromName : toName;
    var msg = (getGiftMessage(item) || '').trim();

    var tile = makeEl('button', 'dg-gifts-tile');
    tile.type = 'button';
    tile.dataset.giftKey = item.key || '';
    var tipParts = [];
    tipParts.push(title + (item.value > 0 ? ' · ' + item.value + ' ⭐' : ''));
    tipParts.push(L.from + ': ' + fromName);
    tipParts.push(L.to + ': ' + toName);
    if(item.date) tipParts.push(L.dateLabel + ': ' + formatDateTime(item.date));
    if(msg) tipParts.push(L.wishLabel + ': ' + msg);
    tipParts.push(L.tapHint);
    tile.title = tipParts.join('\n');
    tile.setAttribute('aria-label', tipParts.join('. '));

    var stickerBox = makeEl('div', 'dg-gifts-tile-sticker');
    var badges = getGiftBadges(item);
    badges.slice(0, 2).forEach(function(b, idx){
      var badge = makeEl('span', 'dg-gifts-tile-badge' + (b === L.badgeUnique ? ' dg-unique' : '') + (idx > 0 ? ' dg-extra' : ''), b);
      stickerBox.appendChild(badge);
    });
    if(msg){
      var wish = makeEl('span', 'dg-gifts-tile-wish', '💬');
      wish.title = L.wishLabel;
      stickerBox.appendChild(wish);
    }
    renderTileSticker(stickerBox, item, 82);
    tile.appendChild(stickerBox);

    tile.appendChild(makeEl('div', 'dg-gifts-tile-name', title));

    var sub = makeEl('div', 'dg-gifts-tile-sub' + (hiddenSender ? ' dg-anon' : ''), personPrefix + ' ' + personName);
    if(hiddenSender) sub.title = L.anonymousHint;
    tile.appendChild(sub);

    var meta = makeEl('div', 'dg-gifts-tile-meta');
    if(item.value > 0) meta.appendChild(makeEl('span', 'dg-gifts-tile-price', String(item.value) + ' ⭐'));
    if(item.value > 0 && item.date) meta.appendChild(makeEl('span', '', '·'));
    if(item.date){
      var dateEl = makeEl('span', 'dg-gifts-tile-date', formatShortDate(item.date));
      dateEl.title = formatDateTime(item.date);
      meta.appendChild(dateEl);
    }
    if(meta.childNodes.length) tile.appendChild(meta);

    if(msg){
      tile.appendChild(makeEl('div', 'dg-gifts-tile-msg', '«' + msg + '»'));
    }

    tile.addEventListener('click', function(e){
      e.preventDefault();
      e.stopPropagation();
      openGiftDetails(item);
    });
    return tile;
  }

  function buildGiftGrid(items){
    var grid = makeEl('div', 'dg-gifts-grid');
    items.forEach(function(item){ grid.appendChild(buildGiftTile(item)); });
    return grid;
  }

  function openGiftDetails(item){
    if(!item) return;
    var popup = null;
    try {
      if(typeof window.__duckgramShowGiftPopup === 'function' && item.origGift && item.origGift.raw){
        popup = window.__duckgramShowGiftPopup(item.origGift);
      }
    } catch(e) { popup = null; }
    if(!popup){
      openGiftFallback(item);
      return;
    }
    // Ждём, пока нативный попап станет active; если он не открылся — показываем резервную карточку.
    var sawActive = false;
    var started = Date.now();
    var timer = setInterval(function(){
      try {
        if((popup.element && popup.element.classList.contains('active')) || document.querySelector('.popup.popup-star-gift-info.active')){
          sawActive = true;
          clearInterval(timer);
          return;
        }
        var elapsed = Date.now() - started;
        var connected = !!(popup.element && popup.element.isConnected);
        if(sawActive || elapsed >= 2500 || (elapsed >= 900 && !connected)){
          clearInterval(timer);
          if(!sawActive) openGiftFallback(item);
        }
      } catch(_e) {
        clearInterval(timer);
        if(!sawActive) openGiftFallback(item);
      }
    }, 100);
  }

  function closeGiftFallback(){
    if(!state.detailEl) return;
    try { state.detailEl.remove(); } catch(e) {}
    state.detailEl = null;
  }

  function openGiftFallback(item){
    closeGiftFallback();
    var overlay = makeEl('div', 'dg-gifts-detail-overlay');
    overlay.id = 'dg-gifts-detail-overlay';
    var modal = makeEl('div', 'dg-gifts-detail');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    var head = makeEl('div', 'dg-gifts-detail-head');
    var titleBox = makeEl('div', 'dg-gifts-detail-title');
    titleBox.appendChild(makeEl('span', '', getGiftEmoji(item)));
    titleBox.appendChild(makeEl('span', '', getGiftTitle(item)));
    getGiftBadges(item).forEach(function(b){
      titleBox.appendChild(makeEl('span', 'dg-gifts-detail-badge' + (b === L.badgeUnique ? ' dg-unique' : ''), b));
    });
    var closeBtn = makeEl('button', 'dg-gifts-btn dg-icon-only', '✕');
    closeBtn.type = 'button';
    closeBtn.title = L.close;
    closeBtn.setAttribute('aria-label', L.close);
    closeBtn.addEventListener('click', closeGiftFallback);
    head.appendChild(titleBox);
    head.appendChild(closeBtn);
    modal.appendChild(head);

    var stickerBox = makeEl('div', 'dg-gifts-detail-sticker');
    var emoji = getGiftEmoji(item);
    if(item.stickerDoc){
      var holder = makeEl('div', 'dg-gifts-detail-sticker-inner');
      stickerBox.appendChild(holder);
      renderStickerInto(holder, item.stickerDoc, 120, emoji);
    } else {
      stickerBox.appendChild(makeEl('div', 'dg-gifts-tile-emoji', emoji));
    }
    modal.appendChild(stickerBox);

    var rows = makeEl('div', 'dg-gifts-detail-rows');
    function addRow(label, value, cls){
      if(value === undefined || value === null || value === '') return;
      var row = makeEl('div', 'dg-gifts-detail-row');
      row.appendChild(makeEl('div', 'dg-gifts-detail-label', label));
      row.appendChild(makeEl('div', 'dg-gifts-detail-value' + (cls ? ' ' + cls : ''), value));
      rows.appendChild(row);
    }
    var hiddenSender = item.direction === 'in' && item.saved && item.saved.pFlags && item.saved.pFlags.name_hidden;
    var fromName = item.direction === 'in'
      ? (hiddenSender ? L.anonymous : fullPeerName(item.fromInfo))
      : L.you;
    var toName = item.direction === 'in' ? L.you : fullPeerName(item.toInfo);
    addRow(L.from, fromName, hiddenSender ? 'dg-anon' : '');
    addRow(L.to, toName);
    if(hiddenSender) rows.appendChild(makeEl('div', 'dg-gifts-detail-hint', L.anonymousHint));
    if(item.date) addRow(L.dateLabel, formatDateTime(item.date));
    if(item.value > 0) addRow(L.costLabel, String(item.value) + ' ⭐');
    var attrs = getUniqueAttributes(item);
    if(attrs.length) addRow(L.gift, attrs.join(' · '));
    modal.appendChild(rows);

    var msg = (getGiftMessage(item) || '').trim();
    modal.appendChild(makeEl('div', 'dg-gifts-detail-msg', msg ? ('«' + msg + '»') : L.noWish));

    var actions = makeEl('div', 'dg-gifts-detail-actions');
    var okBtn = makeEl('button', 'dg-gifts-btn', 'OK');
    okBtn.type = 'button';
    okBtn.addEventListener('click', closeGiftFallback);
    actions.appendChild(okBtn);
    modal.appendChild(actions);

    overlay.appendChild(modal);
    overlay.addEventListener('click', function(e){ if(e.target === overlay) closeGiftFallback(); });
    document.body.appendChild(overlay);
    state.detailEl = overlay;
    try { okBtn.focus(); } catch(e) {}
  }

  function renderList(){
    var body = state.listEl;
    if(!body) return;
    clearNode(body);

    if(state.activeTab === 'received'){
      if(state.receivedLoading && !state.received){
        body.appendChild(makeSpinnerState(L.loadingReceived, null));
        return;
      }
      if(state.receivedError && !state.received){
        body.appendChild(makeEmptyState('⚠️', L.openError + state.receivedError, '', L.retry, function(){ loadReceived(true); }));
        return;
      }
      if(!state.received || !state.received.length){
        body.appendChild(makeEmptyState('🎁', L.emptyReceivedTitle, L.emptyReceivedText, L.refresh, function(){ loadReceived(true); }));
        return;
      }
      body.appendChild(buildGiftGrid(state.received));
      return;
    }

    // sent tab
    if(state.sentScanning && !state.sent.length){
      var prog = makeProgressEl();
      var box = makeSpinnerState(L.loadingSent, prog);
      body.appendChild(box);
      updateSentProgressUI();
      return;
    }
    if(state.sentError && !state.sent.length){
      body.appendChild(makeEmptyState('⚠️', state.sentError, '', L.retry, function(){ ensureSent(true); }));
      return;
    }
    if(state.sentScanned && !state.sent.length){
      body.appendChild(makeEmptyState('📤', L.emptySentTitle, L.emptySentText, L.retry, function(){ ensureSent(true); }));
      return;
    }
    if(state.sent.length){
      if(state.sentScanning){
        var topProg = makeEl('div', 'dg-gifts-state');
        topProg.style.padding = '8px 8px 14px';
        topProg.appendChild(makeProgressEl());
        body.appendChild(topProg);
        updateSentProgressUI();
      }
      body.appendChild(buildGiftGrid(state.sent));
      return;
    }
    body.appendChild(makeSpinnerState(L.loadingSent, makeProgressEl()));
    updateSentProgressUI();
  }

  function render(){
    if(!state.overlay) return;
    buildTabs();
    renderSummary();
    renderList();
  }

  function normalizeReceivedList(res, myId){
    var list = [];
    var seen = Object.create(null);
    var gifts = (res && res.gifts) || [];
    gifts.forEach(function(g){
      var item = normalizeReceived(g, myId);
      if(seen[item.key]) return;
      seen[item.key] = 1;
      list.push(item);
    });
    return list;
  }

  async function loadReceived(force){
    if(state.receivedLoading) return;
    if(state.received && !force) return;
    state.receivedLoading = true;
    state.receivedError = null;
    if(force) state.received = null;
    if(state.activeTab === 'received') render();
    else { buildTabs(); renderSummary(); }
    try {
      var M = getManagers();
      if(!M) throw new Error('rootScope is not ready');
      var mgr = M.appGiftsManager || M.appPaymentsManager;
      if(!mgr || typeof mgr.getProfileGifts !== 'function') throw new Error('appGiftsManager.getProfileGifts is unavailable');
      var myId = getMyId();
      var offset = '';
      var items = [];
      var seen = Object.create(null);
      for(var page = 0; page < 12; page++){
        var res = await withTimeout(mgr.getProfileGifts({
          peerId: myId,
          offset: offset || undefined,
          limit: 99,
          sort: 'date',
          unlimited: true,
          limited: true,
          upgradable: true,
          unique: true,
          displayed: true,
          hidden: true,
          withCollections: page === 0
        }), 15000, 'getProfileGifts');
        var pageItems = normalizeReceivedList(res, myId);
        pageItems.forEach(function(item){
          if(seen[item.key]) return;
          seen[item.key] = 1;
          items.push(item);
        });
        offset = res && res.next ? res.next : '';
        if(!offset || !pageItems.length) break;
      }
      for(var i = 0; i < items.length; i++){
        var item = items[i];
        item.fromInfo = await resolvePeerInfoPlain(item.fromPeer);
        item.toInfo = {id: String(myId), name: L.you, username: '', isSelf: true};
      }
      items.sort(function(a, b){ return (b.date || 0) - (a.date || 0); });
      state.received = items;
      state.lastReceivedAt = Date.now();
      state.receivedError = null;
    } catch(e) {
      state.receivedError = String(e && e.message ? e.message : e);
      if(!state.received) state.received = null;
    }
    state.receivedLoading = false;
    if(state.overlay) render();
  }

  async function ensureSent(force){
    if(state.sentScanning) return;
    if(state.sentScanned && !force && state.lastSentAt && (Date.now() - state.lastSentAt) < SENT_CACHE_TTL) return;
    var scanToken = ++state.sentScanToken;
    state.sentScanning = true;
    state.sentError = null;
    state.sentProgress = {done: 0, total: 0};
    state.sentFound = 0;
    if(force){
      state.sent = [];
      state.sentScanned = false;
    }
    if(state.overlay) render();
    try {
      var M = getManagers();
      if(!M) throw new Error('rootScope is not ready');
      var myId = getMyId();
      var dialogs = [];
      try {
        if(M.dialogsStorage && typeof M.dialogsStorage.getCachedDialogs === 'function'){
          dialogs = (await M.dialogsStorage.getCachedDialogs(false)) || [];
        }
      } catch(e) {}
      if(!dialogs.length){
        try {
          if(M.dialogsStorage && typeof M.dialogsStorage.getCachedDialogs === 'function'){
            dialogs = (await M.dialogsStorage.getCachedDialogs(true)) || [];
          }
        } catch(e2) {}
      }
      dialogs = dialogs.filter(function(d){
        return d && d.peerId !== undefined && d.peerId !== null && String(d.peerId) !== String(myId);
      });
      if(!M.appMessagesManager || typeof M.appMessagesManager.requestHistory !== 'function'){
        throw new Error('appMessagesManager.requestHistory is unavailable');
      }
      if(!M.appGiftsManager || typeof M.appGiftsManager.wrapGiftFromMessage !== 'function'){
        throw new Error('appGiftsManager.wrapGiftFromMessage is unavailable');
      }
      state.sentProgress = {done: 0, total: dialogs.length};
      updateSentProgressUI();

      var found = [];
      var seen = Object.create(null);
      var idx = 0;
      var errCount = 0;
      var workers = [];
      var workerCount = Math.min(SENT_SCAN_CONCURRENCY, Math.max(1, dialogs.length));

      async function scanOneDialog(dialog){
        var peerId = dialog.peerId;
        var offsetId = 0;
        for(var page = 0; page < SENT_SCAN_PAGES; page++){
          if(scanToken !== state.sentScanToken) return;
          var r = await withTimeout(M.appMessagesManager.requestHistory({peerId: peerId, limit: 100, offsetId: offsetId}), 8000, 'requestHistory');
          var msgs = (r && r.messages) || [];
          if(!msgs.length) break;
          for(var i = 0; i < msgs.length; i++){
            var m = msgs[i];
            if(!m || m._ !== 'messageService' || !m.action) continue;
            var act = m.action._ || '';
            if(act.indexOf('StarGift') < 0) continue;
            if(!(m.pFlags && m.pFlags.out)) continue; // только отправленные мной
            var wrapped = null;
            try {
              wrapped = await M.appGiftsManager.wrapGiftFromMessage(m);
            } catch(e) {}
            var item = normalizeSent(m, wrapped, peerId, myId);
            if(!seen[item.key]){
              seen[item.key] = 1;
              found.push(item);
              state.sentFound = found.length;
            }
          }
          if(msgs.length < 50) break;
          var last = msgs[msgs.length - 1];
          if(!last || !last.id) break;
          offsetId = last.id;
        }
      }

      async function workerLoop(){
        while(idx < dialogs.length){
          if(scanToken !== state.sentScanToken) return;
          var d = dialogs[idx++];
          try {
            await scanOneDialog(d);
          } catch(e) {
            errCount++;
          }
          state.sentProgress.done++;
          if(scanToken === state.sentScanToken){
            if(state.activeTab === 'sent') updateSentProgressUI();
            updateSummaryOnly();
          }
        }
      }

      for(var w = 0; w < workerCount; w++) workers.push(workerLoop());
      await Promise.all(workers);
      if(scanToken !== state.sentScanToken) return;

      for(var j = 0; j < found.length; j++){
        var it = found[j];
        it.fromInfo = {id: String(myId), name: L.you, username: '', isSelf: true};
        it.toInfo = await resolvePeerInfoPlain(it.peerId);
      }
      found.sort(function(a, b){ return (b.date || 0) - (a.date || 0); });

      // Если ранее уже были загруженные отправленные подарки при force-перезагрузке, заменяем их.
      var merged = [];
      var seenMerged = Object.create(null);
      found.concat(state.sent || []).forEach(function(it){
        if(!it || !it.key || seenMerged[it.key]) return;
        seenMerged[it.key] = 1;
        merged.push(it);
      });
      state.sent = force ? found : merged;
      state.sentScanned = true;
      state.lastSentAt = Date.now();
      if(errCount && !found.length) state.sentError = L.scanError + ' (' + errCount + ')';
      else state.sentError = null;
    } catch(e) {
      state.sentError = String(e && e.message ? e.message : e);
      if(!state.sent) state.sent = [];
      state.sentScanned = true;
    }
    state.sentScanning = false;
    if(state.overlay) render();
  }

  function refreshAll(){
    if(state.receivedLoading || state.sentScanning) return;
    state.received = null;
    state.receivedError = null;
    state.sent = [];
    state.sentScanned = false;
    state.sentError = null;
    state.sentFound = 0;
    state.sentProgress = {done: 0, total: 0};
    state.sentScanToken++;
    if(state.receivedLoading) return;
    loadReceived(true);
    if(state.activeTab === 'sent') ensureSent(true);
  }

  function onKeyDown(e){
    if(e.key !== 'Escape') return;
    if(!state.overlay || !state.overlay.classList.contains('dg-open')) return;
    if(state.detailEl){
      e.preventDefault();
      e.stopPropagation();
      closeGiftFallback();
      return;
    }
    try {
      if(document.querySelector('.popup.active')) return; // нативный попап закроется сам
    } catch(_e) {}
    e.preventDefault();
    e.stopPropagation();
    closeMyGifts();
  }

  function openMyGifts(){
    try {
      ensurePanel();
      state.overlay.classList.add('dg-open');
      window.addEventListener('keydown', onKeyDown, true);
      render();
      if(!state.received && !state.receivedLoading) loadReceived(false);
      if(state.activeTab === 'sent' && !state.sentScanned && !state.sentScanning) ensureSent(false);
    } catch(e) {
      try { window.alert(L.openError + (e && e.message ? e.message : e)); } catch(_e) {}
    }
  }

  function closeMyGifts(){
    if(!state.overlay) return;
    closeGiftFallback();
    state.overlay.classList.remove('dg-open');
    window.removeEventListener('keydown', onKeyDown, true);
  }

  window.__duckgramOpenMyGifts = openMyGifts;
  window.__duckgramCloseMyGifts = closeMyGifts;
  window.__duckgramMyGiftsState = state;
})();
