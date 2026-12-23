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
    <main></main><input id="q" aria-label="查询"><button id="go" onclick="document.querySelector('main').textContent=q.value">Go</button>
    <section><p>列表</p><p id="value">旧值</p><p>结尾</p></section>
    <button onclick="const el=go.cloneNode(true);el.disabled=true;go.replaceWith(el);
      document.querySelector('section').after(el);setTimeout(()=>el.disabled=false,150);
      document.querySelector('#value').textContent='新值'">重绘</button>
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
    {tool:'browser_click',args:{target:'#go'}},
    {tool:'browser_find',args:{text:'连续操作成功'}},
  ];
  const [r] = await time('fill, click, read',()=>run('browser_steps',{steps:actions}));
  assert(r.text.includes('连续操作成功'),r.text);
  const json = async (tool, args) => {
    const [part] = await run(tool, args);
    assert.equal(part.type, 'text');
    return JSON.parse(part.text);
  };
  const js = async (code, reset = false) => (await json('browser_js', { code, reset })).value;
  const read = (args = {}) => json('browser_read', { selector: 'section', ...args });
  assert.equal((await read()).status, 'full');
  assert.deepEqual(await read(), {status:'unchanged'});
  assert.match((await read({format:'aria'})).content, /旧值/);
  assert.deepEqual(await js(`const submit = role('button','Go'); const field = label('查询');
    let n = 1; [typeof process, typeof require, typeof window, submit.count()]`),
    ['undefined', 'undefined', 'undefined', 1]);
  assert.equal(await js(`role('button','重绘').click(); field.fill('第'+(++n)+'次');
    submit.click(); css('main').text()`), '第2次');
  const change = await read();
  assert.equal(change.status, 'changed');
  assert.equal(change.content, '新值');
  assert.equal(change.removedLines, 1);
  assert.equal(change.addedLines, 1);
  assert.equal((await read({diff:false, maxChars:1})).truncated, true);
  assert.equal((await read({diff:false})).status, 'full');
  const error = await c.callTool({name:'browser_js',arguments:{code:`css('button').click(); n = 99`}});
  assert(error.isError && error.content[0].text.includes('strict mode'));
  const quota = await c.callTool({name:'browser_js',arguments:{code:'for(let i=0;i<13;i++) submit.count()'}});
  assert(quota.isError && quota.content[0].text.includes('12 DOM operations'));
  assert.equal(await js('n'), 2);
  const sliced = await json('browser_steps',{steps:[
    {tool:'browser_type',args:{target:'#q',text:'局部结果'}},
    {tool:'browser_click',args:{target:'#go'}},
    {tool:'browser_read',args:{selector:'main'}},
  ]});
  assert.equal(sliced.content, '局部结果');
  await run('browser_tabs', {action:'new',url:urls[1]});
  assert.equal(await js('typeof n'), 'undefined');
  assert.equal((await read()).status, 'full');
  await run('browser_tabs', {action:'select', index:0});
  assert.equal(await js('n'), 2);
  assert.equal((await read()).status, 'unchanged');
  await run('browser_tabs', {action:'close', index:1});
  await run('browser_navigate', {url:urls[2]});
  assert.equal(await js('n'), 2);
  assert.equal((await read()).status, 'full');
  assert.equal(await js('typeof n', true), 'undefined');
  await js('const secretMarker = 42');
  const other = http.createServer((req,res) => res.end('new origin'));
  await new Promise(r => other.listen(0, '127.0.0.1', r));
  try {
    await run('browser_navigate', {url:'http://127.0.0.1:' + other.address().port});
    assert.equal(await js('typeof secretMarker'), 'undefined');
  } finally {
    other.close();
  }
  console.log('DOM diff, persistent locators, strict matching, reset, tabs and origin isolation OK');
  const shot = await run('browser_take_screenshot',{type:'png'});
  assert(shot.some(x=>x.type==='image' && x.data.length>100));
  console.log('Screenshot OK');
  const invalid = await c.callTool({name:'browser_open_many',arguments:{urls:['file:///invalid']}});
  assert(invalid.isError);
  console.log('Invalid protocol rejected');
  assert.equal(await js('const beforeClose = 42; beforeClose'), 42);
  await run('browser_close', {});
  await run('browser_tabs', {action:'list'});
  assert.equal(await js('typeof beforeClose'), 'undefined');
  console.log('Reopen OK');
} finally {
  await c.close();
  site.close();
  await rm(testHome, { recursive: true, force: true, maxRetries: 3 });
}
