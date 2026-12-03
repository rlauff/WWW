const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
(async()=>{
  const b=await chromium.launch({headless:true,args:['--no-sandbox']});
  const ctx=await b.newContext(); const page=await ctx.newPage();
  const errs=[]; page.on('pageerror',e=>errs.push(String(e)));
  const base = process.env.DAEDALUS_TEST_URL || 'http://127.0.0.1:8765';
  await page.goto(base + '/index.html');
  await page.waitForSelector('#flip-board');
  const files = () => page.$$eval('.board-axis.top span', n=>n.map(e=>e.textContent).join(''));
  const ranks = () => page.$$eval('.board-axis.left span', n=>n.map(e=>e.textContent).join(''));
  const rot   = () => page.$eval('#board', e=>getComputedStyle(e).transform);
  // flex `order` moves things visually, not in the DOM, so compare rendered tops
  const stack = () => page.evaluate(() => [...document.querySelectorAll('.board-area > *')]
    .filter(e => e.id === 'board-player1' || e.id === 'board-player2' || e.classList.contains('board-row'))
    .sort((a,b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
    .map(e => e.id || 'board').join(' -> '));

  assert.equal(await files(),'abcdefghi','files unflipped'); 
  assert.equal(await ranks(),'987654321','ranks unflipped');
  assert.equal(await rot(),'none','no rotation initially');
  const before = await stack();
  console.log('PASS unflipped: files abcdefghi, ranks 987654321, no transform');

  for (const sect of ['play','study','puzzles']) {
    await page.click(`[data-section="${sect}"]`);
    assert.ok(await page.isVisible('#flip-board'), 'flip button visible in '+sect);
  }
  console.log('PASS flip button present in play, study and puzzles');

  await page.click('#flip-board');
  assert.equal(await files(),'ihgfedcba','files flipped');
  assert.equal(await ranks(),'123456789','ranks flipped');
  assert.match(await rot(),/matrix\(-1, 0, 0, -1/,'board rotated 180');
  assert.equal(await page.getAttribute('#flip-board','aria-pressed'),'true');
  const after = await stack();
  assert.equal(before, 'board-player2 -> board -> board-player1', 'p2 on top unflipped');
  assert.equal(after,  'board-player1 -> board -> board-player2', 'p1 on top flipped');
  console.log('PASS flipped: files ihgfedcba, ranks 123456789, rotate(180), strips swapped');
  console.log('   unflipped:', before, '\n   flipped:  ', after);

  await page.reload(); await page.waitForSelector('#flip-board');
  assert.equal(await page.getAttribute('#flip-board','aria-pressed'),'true','flip persisted');
  assert.equal(await files(),'ihgfedcba','files still flipped after reload');
  console.log('PASS flip persists across reload');

  await page.click('#flip-board');
  assert.equal(await files(),'abcdefghi'); assert.equal(await rot(),'none');
  console.log('PASS unflips cleanly');
  assert.deepEqual(errs,[],'no page errors');
  console.log('PASS no uncaught browser errors');
  await b.close();
})().catch(e=>{console.error('FAIL',e.message);process.exit(1)});
