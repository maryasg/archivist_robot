(() => {
  const $ = id => document.getElementById(id);
  let svg = '';
  let link = '';
  const isLocal = host => host === 'localhost' || host === '[::1]' || /^127\./.test(host) || /^0\./.test(host);
  function render(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:') throw new Error('Нужна ссылка с HTTPS: по обычному HTTP телефон не получит доступ к камере.');
      if (isLocal(url.hostname)) throw new Error('Адрес localhost работает только на этом компьютере. Вставьте опубликованный адрес GitHub Pages.');
      if (url.username || url.password) throw new Error('Используйте общедоступную ссылку без данных для входа.');
      if (url.href.length > 1000) throw new Error('Ссылка слишком длинная. Используйте короткий адрес страницы ar.html.');
      if (typeof qrcode !== 'function') throw new Error('Не удалось загрузить генератор QR-кода. Обновите страницу.');
      // The QR contains only the URL; uploaded images/audio remain in this browser.
      const code = qrcode(0, 'M');
      code.addData(url.href, 'Byte');
      code.make();
      const modules = code.getModuleCount();
      const size = modules + 8; // Four-module quiet zone on each side.
      const path = [];
      for (let row = 0; row < modules; row++) {
        for (let col = 0; col < modules; col++) {
          if (code.isDark(row, col)) path.push(`M${col + 4} ${row + 4}h1v1h-1z`);
        }
      }
      svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="600" height="600" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="white"/><path d="${path.join('')}" fill="black"/></svg>`;
      const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
      $('qrImage').replaceChildren(document.importNode(parsed.documentElement, true));
      link = url.href;
      $('openLink').href = link;
      $('siteLink').value = link;
      $('qrOutput').hidden = false;
      $('shareStatus').textContent = 'Наведите обычную камеру телефона на QR-код и откройте ссылку. Сам сайт должен быть уже опубликован.';
    } catch (error) {
      svg = ''; link = '';
      $('qrOutput').hidden = true;
      $('shareStatus').textContent = error.message;
    }
  }
  $('linkForm').addEventListener('submit', event => { event.preventDefault(); render($('siteLink').value.trim()); });
  $('copyLink').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(link); $('shareStatus').textContent = 'Ссылка скопирована.'; }
    catch { $('siteLink').focus(); $('siteLink').select(); $('shareStatus').textContent = 'Скопируйте выделенную ссылку вручную.'; }
  });
  $('downloadQR').addEventListener('click', () => {
    if (!svg) return;
    const url = URL.createObjectURL(new Blob([svg], {type:'image/svg+xml'}));
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = 'pamyat-sten-ar-qr.svg';
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    $('shareStatus').textContent = 'QR-код скачан. Перед печатью проверьте его телефоном.';
  });
  const candidate = new URL('./ar.html', location.href);
  if (candidate.protocol === 'https:' && !isLocal(candidate.hostname)) render(candidate.href);
  else $('shareStatus').textContent = 'После публикации на GitHub Pages здесь автоматически появится QR-код. Сейчас можно вставить уже работающую HTTPS-ссылку вручную.';
})();
