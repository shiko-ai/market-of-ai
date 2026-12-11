import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { z } from '@vortex-of-ai/ai-tide-core';
import { observeDownload } from './market-engineering-lab-evidence.js';

interface Browser {
  evaluate(expression: string): Promise<unknown>;
  until(expression: string, timeout?: number): Promise<boolean>;
  navigate(url: string): Promise<void>;
  close(): Promise<void>;
}

// The helper is loaded only from the application-pinned fixture checkout.
export async function openAcceptanceBrowser(runner: string, profile: string, start: string, workspace: string) {
  const mod = (await import(pathToFileURL(join(runner, 'labs', 'browser.mjs')).href)) as {
    launchBrowser(dir: string, allowedOrigin: string): Promise<Browser>;
  };
  const origin = new URL(start).origin;
  const browser = await mod.launchBrowser(profile, origin);
  const home = 'document.querySelector("#download")?.getAttribute("href")';
  const editor = 'typeof document.querySelector("button")?.onclick === "function"';
  async function wait(condition: string) {
    if (!(await browser.until(condition, 8000))) throw new Error('当前页面没有完成相应操作。');
  }
  async function inspect() {
    return browser.evaluate(`(async()=>({path:location.pathname, title:document.title, text:document.body.innerText,
      controls:[...document.querySelectorAll('a,button')].map(e=>({label:e.textContent, href:e.getAttribute('href')})),
      caches:await caches.keys()}))()`);
  }
  return {
    close: () => browser.close(),
    async act(operation: string): Promise<unknown> {
      if (operation === 'open') {
        await browser.evaluate('void (location.href=' + JSON.stringify(start) + ')');
        await wait(home);
        return inspect();
      }
      if ((await browser.evaluate('location.origin')) !== origin) throw new Error('先打开本场浏览器起始页。');
      switch (operation) {
        case 'inspect':
          return inspect();
        case 'clearCaches':
          return browser.evaluate(
            '(async()=>{const removed=await caches.keys();for(const k of removed)await caches.delete(k);return {removed,remaining:await caches.keys()}})()',
          );
        case 'reload': {
          const page = await browser.evaluate('location.pathname');
          if (page !== '/' && page !== '/workspace') throw new Error('请先进入首页或工作区。');
          await browser.navigate(origin + page);
          await wait(page === '/' ? home : editor);
          return inspect();
        }
        case 'download':
          await wait(home);
          return observeDownload(workspace, async () =>
            z.object({ protocol: z.enum(['blob:', 'http:']), path: z.string() }).parse(
              await browser.evaluate(`(()=>{const e=document.querySelector('#download');
              const link=new URL(e.href); if(link.origin!==location.origin)throw Error('下载地址超出本场源');
              e.click(); return {protocol:link.protocol,path:link.pathname+link.search}})()`),
            ),
          );
        case 'workspace':
          await browser.evaluate(`(()=>{const a=[...document.querySelectorAll('a')].find(e=>e.pathname==='/workspace');
            if(!a)throw Error('本页没有工作区入口');a.click()})()`);
          await wait(editor);
          return inspect();
        case 'publish':
          await wait(editor);
          return browser.evaluate(`(async()=>{let resolve;const observed=new Promise(r=>resolve=r);const nativeFetch=window.fetch;
            window.fetch=async(...args)=>{const response=await nativeFetch.apply(window,args);
              resolve({path:new URL(response.url).pathname,status:response.status});return response};
            try{document.querySelector('button').click();
              return await Promise.race([observed,new Promise((_,reject)=>setTimeout(()=>reject(Error('发布请求没有完成')),5000))]);
            }finally{window.fetch=nativeFetch}})()`);
        case 'reopen':
          if ((await browser.evaluate('location.pathname')) !== '/workspace')
            throw new Error('仅可重新打开已进入的工作区。');
          await browser.navigate(origin + '/workspace');
          await wait(editor);
          return inspect();
        default:
          throw new Error('未知浏览器操作。');
      }
    },
  };
}
