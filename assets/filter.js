(() => {
  const articles = Array.from(document.querySelectorAll('.entry'), node => ({
    node,
    text: normalize(node.textContent),
    tags: Array.from(node.querySelectorAll('[data-tag]'), a => a.dataset.tag)
  }));
  if (!articles.length) return;
  const query = document.querySelector('#query');
  const status = document.querySelector('#result-status');
  const topics = document.querySelector('.topics');
  const topicLinks = Array.from(topics?.querySelectorAll('[data-tag]') ?? []);
  const knownTags = new Set(topicLinks.map(a => a.dataset.tag));
  let activeTag = '';

  function normalize(text) {
    return text.normalize('NFC').toLocaleLowerCase('ko').replace(/\s+/g, ' ').trim();
  }
  function render() {
    const terms = normalize(query.value).split(' ').filter(Boolean);
    let visible = 0;
    for (const {node, text, tags} of articles) {
      node.hidden = Boolean(activeTag && !tags.includes(activeTag)) || !terms.every(term => text.includes(term));
      if (!node.hidden) visible++;
    }
    for (const topic of topicLinks) {
      if (topic.dataset.tag === activeTag) topic.setAttribute('aria-current', 'true');
      else topic.removeAttribute('aria-current');
    }
    status.textContent = visible ? '글 ' + visible + '편' : '일치하는 글이 없습니다. 다른 검색어 또는 태그를 선택해 보세요.';
  }
  function readURL() {
    const params = new URLSearchParams(location.search);
    const tag = params.get('tag') ?? '';
    activeTag = knownTags.has(tag) ? tag : '';
    query.value = params.get('q') ?? '';
    render();
  }
  function writeURL(method) {
    const url = new URL(location.href);
    if (activeTag) url.searchParams.set('tag', activeTag);
    else url.searchParams.delete('tag');
    if (query.value.trim()) url.searchParams.set('q', query.value.trim());
    else url.searchParams.delete('q');
    history[method](null, '', url);
  }

  document.querySelector('#filter').hidden = false;
  if (topics) topics.hidden = false;
  status.hidden = false;
  query.addEventListener('input', () => { writeURL('replaceState'); render(); });
  document.querySelector('#posts').addEventListener('click', event => {
    const link = event.target.closest('a[data-tag]');
    if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    activeTag = link.dataset.tag;
    query.value = '';
    writeURL('pushState');
    render();
    if (link.classList.contains('tag')) {
      topicLinks.find(topic => topic.dataset.tag === activeTag)?.focus();
    }
  });
  window.addEventListener('popstate', readURL);
  readURL();
})();
