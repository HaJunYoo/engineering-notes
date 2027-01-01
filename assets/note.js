(() => {
  const body = document.querySelector('#article-body');
  if (!body) return;
  const headings = [...body.querySelectorAll('h2[id]')];
  const sidebar = document.querySelector('.note-sidebar');
  const mobileSlot = document.querySelector('.mobile-toc');
  const toc = document.querySelector('#note-toc');
  const list = document.querySelector('#toc-list');
  const narrow = window.matchMedia('(max-width: 58rem)');
  if (headings.length > 1 && toc && list && sidebar && mobileSlot) {
    const links = headings.map(heading => {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = '#' + encodeURIComponent(heading.id);
      a.textContent = heading.innerText.trim();
      a.addEventListener('click', () => { if (narrow.matches) toc.open = false; });
      li.append(a);
      list.append(li);
      return a;
    });
    function placeToc() {
      if (narrow.matches) {
        mobileSlot.append(toc);
        mobileSlot.hidden = false;
        sidebar.hidden = true;
        toc.open = false;
      } else {
        sidebar.append(toc);
        sidebar.hidden = false;
        mobileSlot.hidden = true;
        toc.open = true;
      }
    }
    placeToc();
    narrow.addEventListener('change', placeToc);
    let scheduled = false;
    function highlight() {
      scheduled = false;
      let active = 0;
      headings.forEach((h, i) => { if (h.getBoundingClientRect().top <= 110) active = i; });
      links.forEach((a, i) => { if (i === active) a.setAttribute('aria-current','location'); else a.removeAttribute('aria-current'); });
    }
    window.addEventListener('scroll', () => {
      if (!scheduled) { scheduled = true; requestAnimationFrame(highlight); }
    }, { passive: true });
    highlight();
  }
  body.querySelectorAll('table').forEach(table => {
    const wrap = document.createElement('div');
    wrap.className = 'table-scroll';
    table.before(wrap); wrap.append(table);
    function sync() {
      if (wrap.scrollWidth > wrap.clientWidth + 1) { wrap.tabIndex = 0; wrap.setAttribute('aria-label','가로로 스크롤할 수 있는 표'); wrap.setAttribute('role','region'); }
      else { wrap.removeAttribute('tabindex'); wrap.removeAttribute('aria-label'); wrap.removeAttribute('role'); }
    }
    sync();
    if ('ResizeObserver' in window) new ResizeObserver(sync).observe(wrap);
  });
  body.querySelectorAll('pre').forEach(pre => {
    const wrap = document.createElement('div');
    wrap.className = 'code-wrap';
    pre.before(wrap); wrap.append(pre);
    const bar = document.createElement('div'); bar.className = 'code-bar';
    const code = pre.querySelector('code') || pre;
    const language = [...code.classList].find(c => c.startsWith('language-'))?.slice(9) || '';
    const label = document.createElement('span'); label.textContent = language && language !== 'plaintext' && language !== 'text' ? language : '예제';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'copy-code'; button.textContent = '복사';
    const feedback = document.createElement('span'); feedback.className = 'copy-feedback'; feedback.setAttribute('role','status');
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code.textContent);
        feedback.textContent = '복사됨';
      } catch { feedback.textContent = '복사 실패: 직접 선택해 주세요'; }
    });
    bar.append(label, feedback, button); wrap.prepend(bar);
  });
})();
