'use strict';

function normalizeForkSearch(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}

function candidateActivityMs(candidate) {
  const observed = Number(candidate && candidate.activityMs);
  if (Number.isFinite(observed) && observed > 0) return observed;
  const sessionMtime = Number(candidate && candidate.mtimeMs);
  return Number.isFinite(sessionMtime) && sessionMtime > 0 ? sessionMtime : 0;
}

function candidateActivityMessageId(candidate) {
  const messageId = Number(candidate && candidate.activityMessageId);
  return Number.isFinite(messageId) && messageId > 0 ? messageId : 0;
}

function sortForkCandidates(candidates) {
  return [...(Array.isArray(candidates) ? candidates : [])].sort((a, b) => {
    const timeDelta = candidateActivityMs(b) - candidateActivityMs(a);
    if (timeDelta) return timeDelta;
    const messageDelta = candidateActivityMessageId(b) - candidateActivityMessageId(a);
    if (messageDelta) return messageDelta;
    return String(a && a.key || '').localeCompare(String(b && b.key || ''));
  });
}

function forkCandidateMatches(candidate, query) {
  const needle = normalizeForkSearch(query);
  if (!needle) return true;
  if (/^\d+$/.test(needle)) {
    const topicNumber = String(candidate && candidate.key || '').split(':').pop();
    const topicName = normalizeForkSearch(candidate && candidate.topicName);
    return topicNumber === needle || topicName.includes(needle);
  }
  const topicName = normalizeForkSearch(candidate && candidate.topicName);
  const topicKey = normalizeForkSearch(candidate && candidate.key);
  const sessionId = normalizeForkSearch(candidate && candidate.sessionId);
  return topicName.includes(needle)
    || topicKey.includes(needle)
    || sessionId.startsWith(needle);
}

function buildForkMenuPage(candidates, options = {}) {
  const query = normalizeForkSearch(options.query);
  const pageSize = Math.max(1, Math.floor(Number(options.pageSize) || 15));
  const sorted = sortForkCandidates(candidates);
  const filtered = query
    ? sorted.filter((candidate) => forkCandidateMatches(candidate, query))
    : sorted;
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const requestedPage = Math.max(0, Math.floor(Number(options.page) || 0));
  const page = Math.min(requestedPage, pageCount - 1);
  const offset = page * pageSize;
  const items = filtered.slice(offset, offset + pageSize);

  return {
    query,
    items,
    page,
    pageCount,
    pageSize,
    total: filtered.length,
    unfilteredTotal: sorted.length,
    start: items.length ? offset + 1 : 0,
    end: offset + items.length
  };
}

function buildForkMenuKeyboard(page, options = {}) {
  const safePage = page && typeof page === 'object' ? page : {
    items: [],
    page: 0,
    pageCount: 1,
    query: ''
  };
  const rows = (Array.isArray(safePage.items) ? safePage.items : []).map((candidate) => ([{
    text: candidate.label,
    callback_data: `forkfrom:${candidate.key}`
  }]));

  if (safePage.pageCount > 1) {
    const navigation = [];
    if (safePage.page > 0) {
      navigation.push({ text: '◀️ Назад', callback_data: `forkpage:${safePage.page - 1}` });
    }
    navigation.push({
      text: `${safePage.page + 1}/${safePage.pageCount}`,
      callback_data: 'forknoop'
    });
    if (safePage.page + 1 < safePage.pageCount) {
      navigation.push({
        text: 'Вперёд ▶️',
        callback_data: `forkpage:${safePage.page + 1}`
      });
    }
    rows.push(navigation);
  }

  if (safePage.query) {
    rows.push([
      { text: '🔎 Новый поиск', callback_data: 'forksearch:start' },
      { text: '✖️ Сбросить', callback_data: 'forksearch:clear' }
    ]);
  } else {
    rows.push([{
      text: '🔎 Найти по имени или номеру',
      callback_data: 'forksearch:start'
    }]);
  }

  if (options.footer === 'sessions') {
    rows.push([
      { text: 'Копия контекста', callback_data: 'cmd:fork_menu' },
      { text: 'В меню', callback_data: 'menu:state' }
    ]);
  } else {
    rows.push([
      { text: 'Сессии', callback_data: 'cmd:sessions' },
      { text: 'В меню', callback_data: 'menu:state' }
    ]);
  }
  return { inline_keyboard: rows };
}

module.exports = {
  buildForkMenuKeyboard,
  buildForkMenuPage,
  forkCandidateMatches,
  normalizeForkSearch,
  sortForkCandidates
};
