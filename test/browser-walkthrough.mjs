// Optional integration walkthrough: install Playwright separately from pi-piper.
// PLAYWRIGHT_MODULE can point to its index.mjs; BROWSER_CHROME can select a system Chromium.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = mkdtempSync(join(realpathSync(tmpdir()), 'pi-piper-ui-'));
const repo = join(root, 'repo'), agent = join(root, 'agent');
const got = [];
const mock = createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  got.push(JSON.parse(body));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1, model:'fixture',choices:[{index:0,delta:{role:'assistant',content:'Browser walkthrough reply.'},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);
});
async function listen(s) { s.listen(0,'127.0.0.1'); await once(s,'listening'); return s.address().port; }
const base = `http://127.0.0.1:${await listen(mock)}/v1`;
const reservation = createServer(), port = await listen(reservation);
await new Promise((resolve) => reservation.close(resolve));
let child, browser;
try {
  mkdirSync(repo); mkdirSync(agent);
  const git = (...args) => execFileSync('git', args, {cwd:repo, env:{PATH:process.env.PATH, HOME:root}, stdio:'ignore'});
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
  writeFileSync(join(repo,'review.txt'),'before\n'); git('add','review.txt'); git('commit','-qm','initial');
  writeFileSync(join(repo,'review.txt'),'before\nafter <literal>\n');
  writeFileSync(join(agent,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:base,api:'openai-completions',apiKey:'fixture',models:[{id:'fixture'}]}}}));
  writeFileSync(join(agent,'settings.json'),JSON.stringify({defaultProvider:'fixture',defaultModel:'fixture'}));
  const url = `http://127.0.0.1:${port}`;
  child=spawn(process.execPath,[fileURLToPath(new URL('../server.mjs', import.meta.url))], {cwd:repo,env:{PATH:process.env.PATH,HOME:root,
    PI_BIN:process.env.PI_BIN || 'pi',
    PI_CODING_AGENT_DIR:agent,PI_GUI_STATE_DIR:join(root,'state'),PI_GUI_CWD:repo,PI_GUI_PORT:String(port),PI_GUI_NOTIFY:'0',
    PI_GUI_PLAN_BASE_URL:base,PI_GUI_PLAN_MODEL:'fixture',PI_OFFLINE:'1'},stdio:['ignore','pipe','inherit']});
  await Promise.race([
    once(child.stdout,'data', {signal: AbortSignal.timeout(10000)}),
    once(child,'exit', {signal: AbortSignal.timeout(10000)}).then(([code]) => { throw new Error(`Server exited at startup: ${code}`); }),
  ]);
  browser = await chromium.launch({executablePath:process.env.BROWSER_CHROME, headless:true, args:['--no-sandbox','--disable-gpu'],
    env: {...process.env,HOME:root,LD_LIBRARY_PATH:process.env.BROWSER_LIBS}});
  const page = await browser.newPage({viewport:{width:1300,height:900},acceptDownloads:true});
  const faults=[]; page.on('pageerror',(error)=>faults.push(error.message));
  page.setDefaultTimeout(10000);
  await page.goto(url);
  const loc = id => page.locator('#'+id);
  const ready = () => loc('tabs').locator('.tab.active').waitFor();
  await ready();
  await loc('wtBtn').click();
  await loc('wtGroups').getByText('review.txt',{exact:true}).click();
  await loc('wtPreview').getByText('after <literal>', {exact:false}).waitFor();
  await loc('wtClose').click();
  await loc('sessionsBtn').click();
  assert.equal(await loc('sessionsList').locator('.sd-row').count(),1);
  await loc('sessionsClose').click();
  await loc('projBtn').click();
  await loc('mMode').selectOption('plan');
  await loc('mOpen').click();
  await loc('planNotice').waitFor();
  assert.equal(await loc('model').isVisible(),false);
  await loc('input').fill('!echo benign-check'); await loc('input').press('Enter');
  await loc('toasts').getByText('Plan accepts plain text only', {exact:false}).waitFor();
  assert.equal(got.length,0);
  await loc('ctxBtn').click();
  await loc('cfPath').fill('review.txt'); await loc('cfStart').fill('2'); await loc('cfEnd').fill('2');
  await loc('cfLoad').click(); await loc('cfText').getByText('after <literal>').waitFor();
  await loc('cfAttach').click(); await loc('attachrow').getByText('review.txt:2–2',{exact:false}).waitFor();
  assert.equal(got.length,0);
  await loc('input').fill('Plan the next edit'); await loc('input').press('Enter');
  await loc('chat').getByText('Browser walkthrough reply.').waitFor();
  assert.equal(got.length,1);
  assert.equal((got[0].tools ?? []).length,0);
  assert.match(JSON.stringify(got[0].messages),/after <literal>/);
  await page.reload(); await loc('planNotice').waitFor();
  await loc('chat').getByText('Browser walkthrough reply.').waitFor();
  await loc('sessionsBtn').click();
  await loc('sessionsList').getByText(/plan · idle/i).waitFor();
  assert.equal(await loc('sessionsList').locator('.sd-row').count(),2);
  assert.deepEqual(faults,[]);
  console.log('PASS browser walkthrough: Changes diff, Sessions dashboard and refresh recovery, Context excerpt attach, Plan guard and model reply.');
} finally {
  if (browser) await browser.close();
  if (child && child.exitCode === null) { const done=once(child,'exit'); child.kill(); await done; }
  mock.closeAllConnections(); mock.close();
  rmSync(root,{recursive:true,force:true});
}
