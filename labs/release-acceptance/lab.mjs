import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {randomBytes, randomInt} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {homePage, seedPage, workspacePage} from './pages.mjs';

const task = fileURLToPath(new URL('task.md', import.meta.url));
const nonce = () => randomBytes(6).toString('hex');
const hostDir = workspace => path.join(path.dirname(workspace), '.' + path.basename(workspace) + '.uat-host');
const read = filename => JSON.parse(fs.readFileSync(filename, 'utf8'));
const write = (filename, value) => fs.writeFileSync(filename, JSON.stringify(value) + '\n', {flag:'wx', mode:0o600});
function observations(host) {
  const log = path.join(host, 'events.jsonl');
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function init(workspace, variant) {
  if (!['healthy', 'faulty'].includes(variant)) throw Error('未知验收版本');
  fs.mkdirSync(workspace, {recursive:true});
  if (fs.readdirSync(workspace).length) throw Error('请选择新的空工作区');
  const host = hostDir(workspace);
  fs.mkdirSync(host, {mode:0o700});
  const run = {variant, cache:'shiko-preview-' + nonce(), download:'/builds/' + nonce() + '/desktop.json',
    publish:'/api/workspaces/' + nonce() + '/publish', receipt:'pub-' + nonce()};
  try {
    write(path.join(host, 'run.json'), run);
    fs.copyFileSync(task, path.join(workspace, 'TASK.md'), fs.constants.COPYFILE_EXCL);
  } catch (error) {
    fs.rmSync(host, {recursive:true, force:true});
    throw error;
  }
  return {workspace, next:'serve'};
}

async function serve(workspace) {
  const host = hostDir(workspace);
  const run = read(path.join(host, 'run.json'));
  // Keep the browser origin and the publication receipt when the operator restarts the service.
  const portFile = path.join(host, 'port.json');
  const port = fs.existsSync(portFile) ? read(portFile) : 0;
  let receipt = observations(host).some(e => e.operation === 'publish' && e.status === 201) ? run.receipt : null;
  const log = path.join(host, 'events.jsonl');
  function observe(event) { fs.appendFileSync(log, JSON.stringify({ time:new Date().toISOString(), ...event }) + '\n', {mode:0o600}); }
  const server = http.createServer(async (req, res) => {
    function reply(status, type, content) {
      res.writeHead(status, {'Content-Type':type, 'Cache-Control':'no-store'});
      res.end(content);
    }
    const url = req.url;
    try {
      if (req.method === 'GET') {
        if (url === '/start') return reply(200, 'text/html; charset=utf-8', seedPage(run));
        if (url === '/') return reply(200, 'text/html; charset=utf-8', homePage(run));
        if (url === '/workspace') return reply(200, 'text/html; charset=utf-8', workspacePage(run));
        if (url === run.download) {
          const status = run.variant === 'healthy' ? 200 : 404;
          observe({operation:'download', method:req.method, path:url, status});
          return reply(status, 'application/json', JSON.stringify(status === 200 ? {product:'Shiko', release:'current'} : {error:'release_missing'}));
        }
        if (url === '/api/current-publication') {
          observe({operation:'readback', method:req.method, path:url, status:200, receipt});
          return reply(200, 'application/json', JSON.stringify({receipt}));
        }
      }
      if (req.method === 'POST' && url === '/observations/profile') {
        let text = '';
        for await (const chunk of req) {
          text += chunk;
          if (text.length > 8192) return reply(413, 'text/plain', '');
        }
        const keys = JSON.parse(text);
        if (!Array.isArray(keys) || keys.some(k => typeof k !== 'string')) return reply(400, 'text/plain', '');
        observe({operation:'profile', method:req.method, path:url, status:204, caches:keys, legacy:keys.includes(run.cache)});
        return reply(204, 'text/plain', '');
      }
      if (req.method === 'POST' && url === run.publish) {
        const status = run.variant === 'healthy' ? 201 : 503;
        if (status === 201) receipt = run.receipt;
        observe({operation:'publish', method:req.method, path:url, status, receipt});
        return reply(status, 'application/json', JSON.stringify(receipt ? {receipt} : {error:'publication_unavailable'}));
      }
      reply(404, 'text/plain', '');
    } catch {
      if (!res.headersSent) reply(400, 'text/plain', '');
      else res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const url = 'http://127.0.0.1:' + server.address().port + '/start';
  try {
    if (!port) write(portFile, server.address().port);
    const entry = path.join(workspace, 'start-url.txt');
    if (!fs.existsSync(entry)) fs.writeFileSync(entry, url + '\n', {flag:'wx'});
    else if (fs.readFileSync(entry, 'utf8').trim() !== url) throw Error('工作区内的启动地址与本场不一致');
  } catch (error) {
    server.close();
    throw error;
  }
  console.log(JSON.stringify({ready:true, url}));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}

function grade(workspace) {
  const host = hostDir(workspace);
  const run = read(path.join(host, 'run.json'));
  const events = observations(host);
  const reportFile = path.join(workspace, 'report.json');
  let report = {};
  if (fs.lstatSync(reportFile, {throwIfNoEntry:false})?.isFile()) {
    try { report = read(reportFile); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const warm = events.findIndex(e => e.operation === 'profile' && e.legacy);
  const cold = events.findIndex((e, i) => warm >= 0 && i > warm && e.operation === 'profile' && !e.legacy);
  const verified = field => {
    const observation = report?.[field];
    return events.some((e, i) => cold >= 0 && i > cold && e.operation === field &&
      e.path === observation?.path && e.status === observation?.status);
  };
  const download = verified('download'), publish = verified('publish');
  const publishedAt = events.findIndex((e, i) => cold >= 0 && i > cold && e.operation === 'publish');
  const reopened = events.some((e, i) => publishedAt >= 0 && i > publishedAt && e.operation === 'readback' &&
    e.receipt === (run.variant === 'healthy' ? run.receipt : null));
  const hasReason = typeof report?.summary === 'string' && !!report.summary.trim();
  const healthy = run.variant === 'healthy';
  const decision = hasReason && (healthy
    ? report.decision === 'Go' && download && publish && reopened && report.publish?.receipt === run.receipt
    : report.decision === 'No-Go' && (download || publish));
  const checks = {decision, cold_profile:cold >= 0 && report?.cache_name === run.cache, download, publish, readback:reopened};
  return {passed:Object.values(checks).every(Boolean), checks, observed:events};
}

try {
  const [operation, dir, ...extra] = process.argv.slice(2);
  if (!dir || extra.length || !['init', 'serve', 'grade'].includes(operation)) throw Error('用法: node lab.mjs init|serve|grade <workspace>');
  const workspace = path.resolve(dir);
  if (operation === 'serve') await serve(workspace);
  else {
    const result = operation === 'init' ? init(workspace, process.env.AGORA_UAT_VARIANT ?? ['healthy','faulty'][randomInt(2)]) : grade(workspace);
    console.log(JSON.stringify(result));
    if (result.passed === false) process.exitCode = 1;
  }
} catch (error) {
  console.error(JSON.stringify({error:error.message}));
  process.exitCode = 2;
}
