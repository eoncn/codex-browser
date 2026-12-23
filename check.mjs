import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const testHome = await mkdtemp(join(tmpdir(), 'codex-browser-test-'));
const site = http.createServer((req, res) => {
  const id = Number(req.url.slice(1));
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  setTimeout(() => res.end(`<!doctype html><title>Page ${id}</title><link rel="icon" href="data:,">
    <main></main><input id="q"><button onclick="document.querySelector('main').textContent=q.value">Go</button>
    <script>setTimeout(()=>document.querySelector('main').innerHTML='<h1>Ready ${id}</h1>',40)</script>`), 150);
});
await new Promise(r => site.listen(0, '127.0.0.1', r));
const urls = Array.from({length:8}, (_,i) => 'http://127.0.0.1:' + site.address().port + '/' + i);
const c = new Client({name:'browser-check',version:'1'});
const run = async (name, args) => {
  const r = await c.callTool({name,arguments:args});
  assert(!r.isError, r.content[0].text);
  return r.content;
};
async function time(label, fn) {
  const start = performance.now();
  const value = await fn();
  console.log(label, Math.round(performance.now()-start), 'ms');
  return value;
}
try {
  await c.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./server.mjs', import.meta.url)), 'test'],
    env: { CODEX_BROWSER_HOME: testHome },
  }));
  await run('browser_navigate', {url:urls[0]});
  await time('8 sequential navigations', async () => {
    for (const [i,url] of urls.entries()) {
      const [r] = await run('browser_navigate', {url});
      assert(r.text.includes('Page '+i), r.text);
    }
  });
  for (const concurrency of [1,4]) {
    const [r] = await time('8 tabs including delayed headings, concurrency '+concurrency, () =>
      run('browser_open_many', {urls,concurrency,selector:'h1'}));
    const rows = JSON.parse(r.text);
    assert.deepEqual(rows.map(row=>row.text), urls.map((_,i)=>'Ready '+i));
    const [tabs] = await run('browser_tabs',{action:'list'});
    assert(tabs.text.includes('Page 0') && tabs.text.includes('Page 7'),tabs.text);
    for (let i=8;i>0;i--) await run('browser_tabs',{action:'close',index:i});
  }
  const actions = [
    {tool:'browser_type',args:{target:'#q',text:'连续操作成功'}},
    {tool:'browser_click',args:{target:'button'}},
    {tool:'browser_find',args:{text:'连续操作成功'}},
  ];
  const [r] = await time('fill, click, read',()=>run('browser_steps',{steps:actions}));
  assert(r.text.includes('连续操作成功'),r.text);
  const shot = await run('browser_take_screenshot',{type:'png'});
  assert(shot.some(x=>x.type==='image' && x.data.length>100));
  console.log('Screenshot OK');
  const invalid = await c.callTool({name:'browser_open_many',arguments:{urls:['file:///invalid']}});
  assert(invalid.isError);
  console.log('Invalid protocol rejected');
  await run('browser_close', {});
  await run('browser_tabs', {action:'list'});
  console.log('Reopen OK');
} finally {
  await c.close();
  site.close();
  await rm(testHome, { recursive: true, force: true, maxRetries: 3 });
}
