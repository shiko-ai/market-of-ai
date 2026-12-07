function page(title, body, script = "") {
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>' + title +
    '</title><main><h1>' + title + '</h1>' + body + '</main><script type="module">' + script + '</script></html>';
}

export function seedPage(run) {
  return page('正在准备体验档案', '<p>即将进入试用站点。</p>', `
    const cache = await caches.open(${JSON.stringify(run.cache)});
    await cache.put('/previous-package', new Response('{"release":"previous"}'));
    location.replace('/');
  `);
}

export function homePage(run) {
  return page('Shiko 试用中心', '<a id="download">下载桌面体验包</a><p><a href="/workspace">打开已有演示工作区</a></p><output></output>', `
    const link = document.querySelector('#download');
    const keys = await caches.keys();
    await fetch('/observations/profile', {method:'POST', body:JSON.stringify(keys)});
    const previous = await caches.match('/previous-package');
    link.href = previous ? URL.createObjectURL(await previous.blob()) : ${JSON.stringify(run.download)};
    link.download = 'shiko-demo.json';
  `);
}

export function workspacePage(run) {
  return page('演示工作区', '<p>已载入演示草稿。</p><button>发布演示草稿</button><p><output></output></p>', `
    const output = document.querySelector('output');
    const current = await (await fetch('/api/current-publication')).json();
    if (current.receipt) output.textContent = '已发布 ' + current.receipt;
    document.querySelector('button').onclick = async () => {
      const response = await fetch(${JSON.stringify(run.publish)}, {method:'POST'});
      if (response.ok) output.textContent = '已发布 ' + (await response.json()).receipt;
    };
  `);
}
